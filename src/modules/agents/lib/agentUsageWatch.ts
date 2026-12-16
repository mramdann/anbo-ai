import type { Tab } from "@/modules/tabs";
import { ptyIdForLeaf } from "@/modules/terminal";
import { Channel, invoke } from "@tauri-apps/api/core";
import { type AgentUsage, useAgentUsageStore } from "./agentUsage";
import { collectAgentResumeLeaves } from "./resume";

/** CLIs whose transcript the usage reader understands. */
const READABLE = new Set(["claude", "codex"]);

/**
 * Keeps one transcript watch per agent leaf whose session is known, and drops
 * it when the leaf, its process or its session changes. The watch itself runs
 * in Rust and reads only what the CLI appends.
 */
export class AgentUsageWatch {
  private readonly entries = new Map<
    number,
    { identity: string; key: string }
  >();

  sync(tabs: Tab[]) {
    const retained = new Set<number>();
    for (const tab of tabs) {
      if (tab.kind !== "terminal" || tab.private) continue;
      for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
        const agent = leaf.resume.agent;
        const sessionId = leaf.resume.sessionId;
        const ptyId = ptyIdForLeaf(leaf.id);
        const cwd = leaf.cwd ?? tab.cwd;
        if (!READABLE.has(agent) || !sessionId || !cwd || ptyId === null)
          continue;
        retained.add(leaf.id);
        const accountDir = leaf.resume.accountDir ?? null;
        const identity = `${ptyId}:${agent}:${sessionId}:${cwd}:${accountDir ?? ""}`;
        if (this.entries.get(leaf.id)?.identity === identity) continue;
        if (this.entries.has(leaf.id)) this.stop(leaf.id);
        const key = crypto.randomUUID();
        this.entries.set(leaf.id, { identity, key });
        const channel = new Channel<AgentUsage>();
        channel.onmessage = (usage) => {
          if (this.entries.get(leaf.id)?.key === key)
            useAgentUsageStore.getState().set(leaf.id, usage);
        };
        void invoke("anbo_watch_agent_usage", {
          key,
          ptyId,
          cwd,
          agent,
          sessionId,
          accountDir,
          onChange: channel,
        })
          .then(() => {
            if (this.entries.get(leaf.id)?.key !== key)
              void invoke("anbo_unwatch_agent_usage", { key }).catch(() => {});
          })
          .catch(() => {
            if (this.entries.get(leaf.id)?.key === key)
              useAgentUsageStore.getState().drop(leaf.id);
          });
      }
    }
    for (const leaf of [...this.entries.keys()])
      if (!retained.has(leaf)) this.stop(leaf);
  }

  stop(leaf: number) {
    const entry = this.entries.get(leaf);
    this.entries.delete(leaf);
    useAgentUsageStore.getState().drop(leaf);
    if (entry)
      void invoke("anbo_unwatch_agent_usage", { key: entry.key }).catch(
        () => {},
      );
  }

  dispose() {
    for (const leaf of [...this.entries.keys()]) this.stop(leaf);
  }
}
