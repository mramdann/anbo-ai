type Ask = { approvalId: string; state: string };

/**
 * Which diff tabs a run's file asks need: one for each ask still waiting, none
 * for any other. An opened tab goes when its ask is in another state (a denial
 * ends in `output-denied`, round 143) and when its ask is no longer among the
 * run's at all: a new user message leaves it behind (round 144).
 */
export function planDiffTabs<T extends Ask>(
  asks: readonly T[],
  opened: ReadonlySet<string>,
): { open: T[]; close: string[] } {
  const waiting = new Set<string>();
  const open: T[] = [];
  for (const ask of asks) {
    if (ask.state !== "approval-requested") continue;
    waiting.add(ask.approvalId);
    if (!opened.has(ask.approvalId)) open.push(ask);
  }
  return { open, close: [...opened].filter((id) => !waiting.has(id)) };
}
