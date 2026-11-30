import { describe, expect, it } from "vitest";
import { planDiffTabs } from "./diffTabPlan";

const ask = (approvalId: string, state: string) => ({ approvalId, state });

describe("planDiffTabs", () => {
  it("opens a tab for an ask that waits, once", () => {
    const asks = [ask("a", "approval-requested")];
    expect(planDiffTabs(asks, new Set())).toEqual({ open: asks, close: [] });
    expect(planDiffTabs(asks, new Set(["a"]))).toEqual({ open: [], close: [] });
  });

  // With the chat's renders throttled, a denied ask went from waiting to
  // `output-denied` in one render, and its tab stayed open for good.
  it("closes the tab of a denied ask, whether or not the answer was seen on its way", () => {
    const opened = new Set(["a"]);
    expect(planDiffTabs([ask("a", "output-denied")], opened).close).toEqual([
      "a",
    ]);
    expect(
      planDiffTabs([ask("a", "approval-responded")], opened).close,
    ).toEqual(["a"]);
  });

  it("closes the tab of an ask that ran or failed", () => {
    const opened = new Set(["a", "b"]);
    expect(
      planDiffTabs(
        [ask("a", "output-available"), ask("b", "output-error")],
        opened,
      ).close,
    ).toEqual(["a", "b"]);
  });

  it("leaves alone an ask it opened no tab for", () => {
    expect(planDiffTabs([ask("a", "output-denied")], new Set())).toEqual({
      open: [],
      close: [],
    });
  });

  it("handles a run's asks one by one: a denied one closes while the next opens", () => {
    const next = ask("b", "approval-requested");
    expect(
      planDiffTabs([ask("a", "output-denied"), next], new Set(["a"])),
    ).toEqual({ open: [next], close: ["a"] });
  });

  // A user message sent while an ask waited starts a new run: the ask is no
  // longer among the run's parts, and its tab stood there for good.
  it("closes the tab of an ask that is no longer among the run's", () => {
    const next = ask("b", "approval-requested");
    expect(planDiffTabs([], new Set(["a"]))).toEqual({ open: [], close: ["a"] });
    expect(planDiffTabs([next], new Set(["a", "b"]))).toEqual({
      open: [],
      close: ["a"],
    });
  });
});
