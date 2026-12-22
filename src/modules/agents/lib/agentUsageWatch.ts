import type { Tab } from "@/modules/tabs";
import { ptyIdForLeaf } from "@/modules/terminal";
import { Channel, invoke } from "@tauri-apps/api/core";
import { type AgentUsage, useAgentUsageStore } from "./agentUsage";
import { collectAgentResumeLeaves } from "./resume";

/** CLIs whose usage Anbo reads: from the transcript (Claude, Codex) or from
 *  the session's database (OpenCode, Antigravity). */
const READABLE = new Set(["claude", "codex", "opencode", "antigravity"]);

/** How long to wait before looking again at a leaf that could not be watched. */
const RETRY_MS = 3000;
/** Retries per leaf before giving up until the tabs change again. */
const MAX_RETRIES = 40;
/**
 * How often a leaf whose process has not started is looked at once the quick
 * tries are spent. It starts when its workspace is resumed or first opened,
 * which may be long after its tab came back: the pause before a workspace's
 * saved tabs return waits for the user.
 */
const IDLE_RETRY_MS = 10_000;

/**
 * Keeps one transcript watch per agent leaf whose session is known, and drops
 * it when the leaf, its process or its session changes. The watch itself runs
 * in Rust and reads only what the CLI appends.
 *
 * A resumed agent's process starts after its tab is restored, and its
 * transcript may appear later still, so a leaf that cannot be watched yet is
 * looked at again a few seconds later.
 */
export class AgentUsageWatch {
  private readonly entries = new Map<
    number,
    { identity: string; key: string }
  >();
  private lastTabs: Tab[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAt = 0;
  private readonly retries = new Map<number, number>();

  /** `waiting`: the leaf has no process yet, which is no failure: it is
   *  looked at again, more slowly, until it starts. */
  private scheduleRetry(leaf: number, waiting = false) {
    const tries = (this.retries.get(leaf) ?? 0) + 1;
    this.retries.set(leaf, tries);
    if (tries > MAX_RETRIES && !waiting) return;
    const delay = tries > MAX_RETRIES ? IDLE_RETRY_MS : RETRY_MS;
    const at = Date.now() + delay;
    if (this.retryTimer) {
      if (this.retryAt <= at) return;
      clearTimeout(this.retryTimer);
    }
    this.retryAt = at;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.sync(this.lastTabs, true);
    }, delay);
  }

  sync(tabs: Tab[], retry = false) {
    this.lastTabs = tabs;
    if (!retry) this.retries.clear();
    const retained = new Set<number>();
    for (const tab of tabs) {
      if (tab.kind !== "terminal" || tab.private) continue;
      for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
        const agent = leaf.resume.agent;
        const sessionId = leaf.resume.sessionId;
        const ptyId = ptyIdForLeaf(leaf.id);
        const cwd = leaf.cwd ?? tab.cwd;
        if (!READABLE.has(agent) || !sessionId || !cwd) continue;
        if (ptyId === null) {
          this.scheduleRetry(leaf.id, true);
          continue;
        }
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
            useAgentUsageStore.getState().set(leaf.id, { ...usage, agent });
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
            if (this.entries.get(leaf.id)?.key !== key) return;
            // Forget the failed watch so a later look starts it again.
            this.entries.delete(leaf.id);
            useAgentUsageStore.getState().drop(leaf.id);
            this.scheduleRetry(leaf.id);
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
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retries.clear();
    for (const leaf of [...this.entries.keys()]) this.stop(leaf);
  }
}
