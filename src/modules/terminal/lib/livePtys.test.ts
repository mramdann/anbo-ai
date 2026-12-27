import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

async function page(start: unknown) {
  vi.resetModules();
  const live = await import("./livePtys");
  invoke.mockResolvedValue(start);
  await live.startPage();
  invoke.mockReset().mockResolvedValue(undefined);
  return live;
}

describe("terminals that outlive their page", () => {
  beforeEach(() => void invoke.mockReset());

  it("come back to the pane they were in, once, whatever its new id", async () => {
    const before = await page({ recovered: false, live: [] });
    const pane = before.paneName(41);
    const after = await page({ recovered: true, live: [{ id: 7, pane }] });
    // The same number on the new page is another pane.
    expect(after.leafOutlivedPage(41)).toBe(false);
    after.restorePaneName(2, pane);
    expect(after.paneName(2)).toBe(pane);
    expect(after.leafOutlivedPage(2)).toBe(true);
    expect(after.claimLivePty(2)).toBe(7);
    expect(after.claimLivePty(2)).toBeNull();
    expect(after.takeKeptAgent(2)).toBe(true);
    expect(after.takeKeptAgent(2)).toBe(false);
  });

  it("are closed when no tab came back for them", async () => {
    const live = await page({
      recovered: true,
      live: [
        { id: 7, pane: "kept" },
        { id: 8, pane: "private" },
      ],
    });
    live.restorePaneName(2, "kept");
    expect(live.closeUnclaimed([2, 3])).toBe(1);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("pty_close_left", {
      left: [8],
    });
    expect(live.claimLivePty(2)).toBe(7);
  });

  it("leaves a saved name with the first pane that carries it", async () => {
    const live = await page({ recovered: false, live: [] });
    live.restorePaneName(2, "twice");
    live.restorePaneName(3, "twice");
    live.restorePaneName(4, 12);
    expect(live.paneName(2)).toBe("twice");
    expect(live.paneName(3)).not.toBe("twice");
    expect(live.paneName(4)).toMatch(/:4$/);
    expect(live.closeUnclaimed([])).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
  });
});
