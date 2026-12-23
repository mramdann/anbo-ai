// These CLIs are found by the tab's own process (OpenCode by the title the tab
// shows), so one tab's search neither takes another's session nor makes another
// wait out its 30 seconds.
const FOUND_BY_TAB = new Set([
  "antigravity",
  "claude",
  "codex",
  "kimi",
  "opencode",
]);

export class AgentSessionDiscoveryQueue {
  private readonly requested = new Set<number>();
  private readonly running = new Map<number, string>();

  request(leafId: number) {
    this.requested.add(leafId);
  }

  cancel(leafId: number) {
    this.requested.delete(leafId);
  }

  retain(leafIds: ReadonlySet<number>) {
    for (const leafId of this.requested) {
      if (!leafIds.has(leafId)) this.requested.delete(leafId);
    }
  }

  begin(leafId: number, agent: string): boolean {
    if (!this.requested.has(leafId) || this.running.has(leafId)) return false;
    // Any other CLI's newest session goes to one tab at a time.
    if (
      !FOUND_BY_TAB.has(agent) &&
      [...this.running.values()].some((value) => !FOUND_BY_TAB.has(value))
    ) {
      return false;
    }
    this.requested.delete(leafId);
    this.running.set(leafId, agent);
    return true;
  }

  finish(leafId: number) {
    this.running.delete(leafId);
  }
}
