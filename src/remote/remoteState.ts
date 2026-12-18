/**
 * The remote page's copy of what Anbo shows (round 180): the workspaces and
 * their threads, the stores the Threads view reads, and the agents' screens.
 * Anbo sends it; the page puts it in the same stores, so the components read
 * it as they do in Anbo. What the page changes goes to Anbo, and the next
 * state from Anbo is what counts.
 */
import { useAgentUsageStore } from "@/modules/agents/lib/agentUsage";
import { useAgentWorktrees } from "@/modules/agents/lib/agentWorktree";
import { useCheckpointVersions } from "@/modules/agents/lib/checkpoints";
import { registerThreadActions } from "@/modules/agents/lib/threadActions";
import { useThreadMeta } from "@/modules/agents/lib/threadMeta";
import { useAgentResumeStatus } from "@/modules/agents/store/agentResumeStatus";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import type { RemoteSpace } from "@/modules/remote/appHooks";
import { setRemoteForward } from "@/modules/remote/forward";
import { useScheduledTasks } from "@/modules/schedule/scheduleStore";
import { setTerminalBridge } from "@/modules/terminal/lib/terminalBridge";
import { toast } from "sonner";
import { create } from "zustand";
import { call, type LinkState } from "./connection";

type Snapshot = {
  spaces: RemoteSpace[];
  accountDirs: string[];
  ptyIds: Record<string, number | null>;
  stores: {
    agent: { sessions: Record<number, unknown> };
    usage: { byLeaf: Record<number, unknown> };
    meta: {
      meta: Record<string, unknown>;
      autoTitles: Record<string, string>;
      hydrated: boolean;
    };
    worktrees: { byLeaf: Record<number, unknown> };
    resume: { status: Record<number, unknown> };
    checkpoints: { versions: Record<string, number> };
    schedule: { tasks: unknown[]; paused: boolean; hydrated: boolean };
  };
};

type Screen = { text: string | null; ghost: string | null };

export const useRemote = create<{
  link: LinkState;
  ready: boolean;
  spaces: RemoteSpace[];
  accountDirs: string[];
}>(() => ({ link: "connecting", ready: false, spaces: [], accountDirs: [] }));

let ptyIds: Record<string, number | null> = {};
const screens = new Map<number, Screen>();

export function applySnapshot(raw: unknown): void {
  const state = raw as Snapshot;
  if (!state?.stores) return;
  ptyIds = state.ptyIds ?? {};
  const s = state.stores;
  useAgentStore.setState({
    sessions: s.agent.sessions as ReturnType<
      typeof useAgentStore.getState
    >["sessions"],
  });
  useAgentUsageStore.setState({
    byLeaf: s.usage.byLeaf as ReturnType<
      typeof useAgentUsageStore.getState
    >["byLeaf"],
  });
  useThreadMeta.setState({
    meta: s.meta.meta as ReturnType<typeof useThreadMeta.getState>["meta"],
    autoTitles: s.meta.autoTitles,
    hydrated: true,
  });
  useAgentWorktrees.setState({
    byLeaf: s.worktrees.byLeaf as ReturnType<
      typeof useAgentWorktrees.getState
    >["byLeaf"],
  });
  useAgentResumeStatus.setState({
    status: s.resume.status as ReturnType<
      typeof useAgentResumeStatus.getState
    >["status"],
  });
  useCheckpointVersions.setState({ versions: s.checkpoints.versions });
  useScheduledTasks.setState({
    tasks: s.schedule.tasks as ReturnType<
      typeof useScheduledTasks.getState
    >["tasks"],
    paused: s.schedule.paused,
    hydrated: true,
  });
  useRemote.setState({
    spaces: state.spaces ?? [],
    accountDirs: state.accountDirs ?? [],
    ready: true,
  });
}

export function applyScreens(
  changed: Record<string, Screen> | null | undefined,
): void {
  for (const [leaf, screen] of Object.entries(changed ?? {})) {
    screens.set(Number(leaf), screen);
  }
}

export function screenOf(leafId: number): Screen | null {
  return screens.get(leafId) ?? null;
}

/** Tells Anbo which agents' screens this page shows now. */
export async function watchScreens(leafIds: number[]): Promise<void> {
  const now = await call<Record<string, Screen>>("view.screens", {
    leafIds,
  }).catch(() => null);
  applyScreens(now);
}

function forwarded<A extends unknown[], R>(
  local: (...args: A) => R,
  method: string,
): (...args: A) => R {
  return (...args: A) => {
    // At once here, so the page answers the tap; Anbo's state follows.
    const result = local(...args);
    void call(method, args).catch((error: unknown) =>
      toast.error(error instanceof Error ? error.message : String(error)),
    );
    return result;
  };
}

function editInAnbo() {
  toast.info("Edit scheduled tasks in Anbo on the computer.");
}

/** Puts Anbo in place of what the page would do itself. */
export function installRemote(): void {
  setRemoteForward((method, args) => call(method, args, 120_000));

  setTerminalBridge({
    readTerminalScreen: (leafId, maxRows) => {
      const text = screens.get(leafId)?.text;
      if (text == null) return null;
      const rows = text.split("\n");
      return rows.slice(Math.max(0, rows.length - maxRows)).join("\n");
    },
    readPromptGhost: (leafId) => screens.get(leafId)?.ghost ?? null,
    // Keys go through the thread actions, which Anbo runs.
    writeToSession: () => false,
    ptyIdForLeaf: (leafId) => ptyIds[leafId] ?? null,
  });

  const meta = useThreadMeta.getState();
  useThreadMeta.setState({
    hydrate: () => Promise.resolve(),
    rename: forwarded(meta.rename, "store.meta.rename"),
    setPinned: forwarded(meta.setPinned, "store.meta.setPinned"),
    snooze: forwarded(meta.snooze, "store.meta.snooze"),
    setArchived: forwarded(meta.setArchived, "store.meta.setArchived"),
    addSideChat: forwarded(meta.addSideChat, "store.meta.addSideChat"),
    setSideChatSession: forwarded(
      meta.setSideChatSession,
      "store.meta.setSideChatSession",
    ),
    removeSideChat: forwarded(meta.removeSideChat, "store.meta.removeSideChat"),
    noteAutoTitle: forwarded(meta.noteAutoTitle, "store.meta.noteAutoTitle"),
  });

  const tasks = useScheduledTasks.getState();
  useScheduledTasks.setState({
    hydrate: () => Promise.resolve(),
    setEnabled: forwarded(tasks.setEnabled, "store.schedule.setEnabled"),
    save: (() => editInAnbo()) as unknown as typeof tasks.save,
    remove: () => editInAnbo(),
    setPaused: () => editInAnbo(),
    patch: () => editInAnbo(),
  });

  const versions = useCheckpointVersions.getState();
  useCheckpointVersions.setState({
    bump: forwarded(versions.bump, "store.checkpoints.bump"),
  });

  const fire =
    (method: string) =>
    (...args: unknown[]) => {
      void call(method, args).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      );
    };
  registerThreadActions({
    openSession: fire("actions.openSession"),
    forkThread: fire("actions.forkThread"),
    restartThread: fire("actions.restartThread"),
    archiveThread: fire("actions.archiveThread"),
    sendToModels: fire("actions.sendToModels"),
    followFreshSession: fire("actions.followFreshSession"),
  });
}
