import type { EditorTab, Tab, TerminalTab } from "@/modules/tabs/lib/useTabs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
vi.mock("./connection", () => ({
  call: (...args: unknown[]) => call(...args),
}));
vi.mock("@/modules/terminal/lib/useTerminalSession", () => ({
  disposeSession: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

function terminal(id: number, leafId: number): TerminalTab {
  return {
    id,
    kind: "terminal",
    title: "pwsh",
    spaceId: "s1",
    paneTree: { kind: "leaf", id: leafId },
    activeLeafId: leafId,
  } as TerminalTab;
}

function editor(id: number): EditorTab {
  return {
    id,
    kind: "editor",
    title: "a.ts",
    path: "C:/w/a.ts",
    dirty: false,
    preview: false,
    spaceId: "s1",
  };
}

const settings = vi.hoisted(() => ({ askBeforeResume: true }));
vi.mock("@/modules/settings/preferences", () => ({
  usePreferencesStore: Object.assign(() => undefined, {
    getState: () => settings,
  }),
}));

const last = (list: Tab[][]): Tab[] | undefined => list[list.length - 1];

/** The computer's tabs: a terminal, an editor and another terminal. */
const host: Tab[] = [terminal(4, 3), editor(6), terminal(8, 7)];

/** A page as useTabs drives it: what it is handed, it renders. */
async function page() {
  vi.resetModules();
  const mirror = await import("./deviceTabs");
  const shown: Tab[][] = [];
  const hooks = {
    setTabs: vi.fn((tabs: Tab[]) => shown.push(tabs)),
    activeId: () => -1,
    setActiveId: vi.fn(),
  };
  return { mirror, hooks, shown };
}

const sentOps = () =>
  call.mock.calls
    .filter(([what]) => what === "tabs.apply")
    .map(([, ops]) => ops as { op: string }[]);

beforeEach(() => {
  vi.useFakeTimers();
  call.mockReset();
  call.mockResolvedValue({ tabs: host, refused: [] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a device page that starts", () => {
  it("never sends its own empty start as closing the computer's tabs (round 187)", async () => {
    const { mirror, hooks, shown } = await page();
    // The page renders its first, empty tabs.
    mirror.tabsChanged([]);
    // Anbo's tabs arrive before the page has booted.
    mirror.hostTabsArrived(host);
    // The page boots: the mirror takes Anbo's tabs...
    mirror.mirrorTabs(hooks);
    expect(last(shown)?.map((tab) => tab.id)).toEqual([4, 6, 8]);
    // ...and in the same flush an effect of an earlier render reports the
    // page's own tabs, from before Anbo's landed.
    mirror.tabsChanged([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sentOps()).toEqual([]);
    // Anbo's tabs are put back over that render.
    expect(last(shown)?.map((tab) => tab.id)).toEqual([4, 6, 8]);
  });

  it("still sends a change the user makes once Anbo's tabs show", async () => {
    const { mirror, hooks, shown } = await page();
    mirror.tabsChanged([]);
    mirror.hostTabsArrived(host);
    mirror.mirrorTabs(hooks);
    mirror.tabsChanged([]);
    // The page shows what it was handed last.
    const showing = last(shown) ?? [];
    mirror.tabsChanged(showing);
    await vi.advanceTimersByTimeAsync(200);
    expect(sentOps()).toEqual([]);
    // The user closes the editor.
    mirror.tabsChanged(showing.filter((tab) => tab.id !== 6));
    await vi.advanceTimersByTimeAsync(200);
    expect(sentOps()).toEqual([[{ op: "remove", id: 6 }]]);
  });

  it("keeps a change the user made just before Anbo's tabs came", async () => {
    const { mirror, hooks, shown } = await page();
    mirror.hostTabsArrived(host);
    mirror.mirrorTabs(hooks);
    const showing = last(shown) ?? [];
    mirror.tabsChanged(showing);
    // The user closes the editor; before it goes out, Anbo's tabs come again.
    mirror.tabsChanged(showing.filter((tab) => tab.id !== 6));
    mirror.hostTabsArrived(host);
    await vi.advanceTimersByTimeAsync(200);
    expect(sentOps()).toEqual([[{ op: "remove", id: 6 }]]);
  });
});
