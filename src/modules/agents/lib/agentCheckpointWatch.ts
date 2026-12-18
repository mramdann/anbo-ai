import { usePreferencesStore } from "@/modules/settings/preferences";
import type { Tab } from "@/modules/tabs";
import { ptyIdForLeaf } from "@/modules/terminal";
import { useAgentStore } from "../store/agentStore";
import { captureCheckpoint, instanceFor } from "./checkpoints";
import { collectAgentResumeLeaves } from "./resume";
import type { PaneNode } from "@/modules/terminal/lib/panes";

/** CLIs whose turns a thread shows. */
const THREADED = new Set(["claude", "codex"]);

type Leaf = { cwd: string; sessionId: string | null };

function leavesOf(
  tree: PaneNode,
  cwd: string | undefined,
  into: Map<number, Leaf>,
) {
  if (tree.kind === "leaf") {
    const where = tree.cwd ?? cwd;
    if (where) into.set(tree.id, { cwd: where, sessionId: null });
    return;
  }
  for (const child of tree.children) leavesOf(child, cwd, into);
}

/**
 * Takes a git checkpoint as a Claude or Codex turn starts and as it ends, from
 * the agent status Anbo reads anyway, so it works in Code and Threads alike.
 * A leaf's captures run one after another; a failed one is noted once per
 * folder and reason.
 */
export class AgentCheckpointWatch {
  private leaves = new Map<number, Leaf>();
  private phases = new Map<number, string>();
  private chains = new Map<number, Promise<unknown>>();
  private noted = new Set<string>();
  private readonly unsubscribe: () => void;

  constructor() {
    for (const session of Object.values(useAgentStore.getState().sessions))
      this.phases.set(session.leafId, session.phase);
    this.unsubscribe = useAgentStore.subscribe((state) => {
      const live = new Set<number>();
      for (const session of Object.values(state.sessions)) {
        live.add(session.leafId);
        const before = this.phases.get(session.leafId);
        const now = session.phase;
        if (before === now) continue;
        this.phases.set(session.leafId, now);
        if (!THREADED.has(session.agent)) continue;
        if (now === "working" && before !== "attention")
          this.capture(session.leafId, "start");
        else if (
          now === "finished" &&
          (before === "working" || before === "attention")
        )
          this.capture(session.leafId, "end");
      }
      for (const leafId of this.phases.keys())
        if (!live.has(leafId)) this.phases.delete(leafId);
    });
  }

  sync(tabs: Tab[]) {
    const next = new Map<number, Leaf>();
    for (const tab of tabs) {
      if (tab.kind !== "terminal" || tab.private) continue;
      leavesOf(tab.paneTree, tab.cwd, next);
      for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
        const known = next.get(leaf.id);
        if (known) known.sessionId = leaf.resume.sessionId ?? null;
      }
    }
    this.leaves = next;
  }

  private capture(leafId: number, kind: "start" | "end") {
    if (!usePreferencesStore.getState().agentCheckpoints) return;
    const leaf = this.leaves.get(leafId);
    const ptyId = ptyIdForLeaf(leafId);
    if (!leaf || ptyId === null) return;
    const instance = instanceFor(leafId, ptyId);
    const previous = this.chains.get(leafId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => captureCheckpoint(leaf.cwd, kind, instance, leaf.sessionId))
      .catch((error) => {
        const reason = `${leaf.cwd}: ${String(error)}`;
        if (this.noted.has(reason)) return;
        this.noted.add(reason);
        console.warn("agent checkpoint", kind, reason);
      });
    this.chains.set(leafId, run);
  }

  dispose() {
    this.unsubscribe();
    this.leaves.clear();
    this.phases.clear();
  }
}
