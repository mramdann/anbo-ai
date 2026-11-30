type Ask = { approvalId: string; state: string };

/**
 * Which diff tabs a run's file asks need: one for each ask still waiting, none
 * for an ask in any other state. A denial ends in `output-denied`, and the
 * short `approval-responded` before it is not always rendered since the chat's
 * renders are throttled: listing the answered states left a denied ask's tab
 * open (round 143).
 */
export function planDiffTabs<T extends Ask>(
  asks: readonly T[],
  opened: ReadonlySet<string>,
): { open: T[]; close: string[] } {
  const open: T[] = [];
  const close = new Set<string>();
  for (const ask of asks) {
    if (ask.state === "approval-requested") {
      if (!opened.has(ask.approvalId)) open.push(ask);
    } else if (opened.has(ask.approvalId)) {
      close.add(ask.approvalId);
    }
  }
  return { open, close: [...close] };
}
