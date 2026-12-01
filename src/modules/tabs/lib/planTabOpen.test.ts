import { describe, expect, it } from "vitest";
import {
  aiDiffTabInView,
  aiDiffTabOf,
  applyTabOpen,
  type EditorTab,
  noteCameOver,
  onceId,
  planAiDiffClose,
  planAiDiffOpen,
  planFileOpen,
  planMarkdownOpen,
  type Tab,
  takeReturnTab,
} from "./useTabs";

function terminal(id: number, spaceId = "default"): Tab {
  return {
    id,
    kind: "terminal",
    spaceId,
    title: "shell",
    paneTree: { kind: "leaf", id: id * 10 },
    activeLeafId: id * 10,
  };
}

function editor(id: number, path: string, preview: boolean): EditorTab {
  return {
    id,
    kind: "editor",
    spaceId: "default",
    title: path,
    path,
    dirty: false,
    preview,
  };
}

/**
 * Stands in for React's two useState hooks. `deferred` holds updaters until
 * the next render, as React does while the component has a pending update,
 * and a render runs them in hook order: tabs before `activeId`.
 */
function hookState(tabs: Tab[], activeId: number, deferred: boolean) {
  const state = { tabs, activeId };
  const tabUpdates: ((tabs: Tab[]) => Tab[])[] = [];
  const activeUpdates: ((id: number) => number)[] = [];
  return {
    state,
    tabsRef: { current: tabs },
    setTabs(update: (tabs: Tab[]) => Tab[]) {
      if (deferred) tabUpdates.push(update);
      else state.tabs = update(state.tabs);
    },
    setActiveId(update: (id: number) => number) {
      if (deferred) activeUpdates.push(update);
      else state.activeId = update(state.activeId);
    },
    render() {
      for (const update of tabUpdates.splice(0))
        state.tabs = update(state.tabs);
      for (const update of activeUpdates.splice(0)) {
        state.activeId = update(state.activeId);
      }
    },
  };
}

describe("applyTabOpen", () => {
  for (const deferred of [false, true]) {
    it(`activates a new tab when React runs updaters ${deferred ? "later" : "at once"}`, () => {
      // Deferred is the case that broke: a file opened after the window came
      // back from minimized was added but stayed behind the current tab.
      const hook = hookState([terminal(1)], 1, deferred);
      const allocId = onceId({ current: 7 });
      const id = applyTabOpen(
        (tabs) => planMarkdownOpen(tabs, "D:/notes/a.md", "default", allocId),
        hook.tabsRef,
        hook.setTabs,
        hook.setActiveId,
      );
      hook.render();
      expect(id).toBe(7);
      expect(hook.state.activeId).toBe(7);
      expect(hook.state.tabs.map((tab) => tab.id)).toEqual([1, 7]);
      expect(hook.tabsRef.current.map((tab) => tab.id)).toEqual([1, 7]);
    });
  }

  it("follows the updater when a pending update already opened the path", () => {
    // The tabs the hook knows lack a tab a queued update adds; the updater
    // finds it, so that tab is activated rather than an id never created.
    const hook = hookState([terminal(1)], 1, true);
    hook.setTabs((tabs) => [
      ...tabs,
      { id: 4, kind: "markdown", spaceId: "default", title: "a.md", path: "a" },
    ]);
    const allocId = onceId({ current: 9 });
    applyTabOpen(
      (tabs) => planMarkdownOpen(tabs, "a", "default", allocId),
      hook.tabsRef,
      hook.setTabs,
      hook.setActiveId,
    );
    hook.render();
    expect(hook.state.activeId).toBe(4);
    expect(hook.state.tabs.map((tab) => tab.id)).toEqual([1, 4]);
  });

  it("opens one tab for two opens of a path before a render", () => {
    const hook = hookState([terminal(1)], 1, true);
    const allocator = { current: 5 };
    const open = () => {
      const allocId = onceId(allocator);
      return applyTabOpen(
        (tabs) => planFileOpen(tabs, "b.ts", true, "default", allocId),
        hook.tabsRef,
        hook.setTabs,
        hook.setActiveId,
      );
    };
    expect([open(), open()]).toEqual([5, 5]);
    hook.render();
    expect(hook.state.tabs.map((tab) => tab.id)).toEqual([1, 5]);
    expect(hook.state.activeId).toBe(5);
  });
});

describe("applyTabOpen behind the tab in view", () => {
  const input = {
    path: "D:/p/a.ts",
    originalContent: "",
    proposedContent: "x",
    approvalId: "ap-1",
    isNewFile: true,
  };
  const open = (hook: ReturnType<typeof hookState>, id = 7) => {
    const allocId = onceId({ current: id });
    return applyTabOpen(
      (tabs) => planAiDiffOpen(tabs, input, "default", allocId),
      hook.tabsRef,
      hook.setTabs,
      hook.setActiveId,
      true,
    );
  };

  // An agent's ask opened its diff tab over the terminal the user typed in:
  // the keys that followed reached nothing.
  for (const deferred of [false, true]) {
    it(`adds the tab and keeps the one in view when React runs updaters ${deferred ? "later" : "at once"}`, () => {
      const hook = hookState([terminal(1), terminal(3, "other")], 1, deferred);
      expect(open(hook)).toBe(7);
      hook.render();
      expect(hook.state.tabs.map((tab) => tab.id)).toEqual([1, 3, 7]);
      expect(hook.tabsRef.current.map((tab) => tab.id)).toEqual([1, 3, 7]);
      expect(hook.state.activeId).toBe(1);
    });
  }

  it("shows the tab when its workspace has no tab in view", () => {
    const none = hookState([terminal(3, "other")], -1, true);
    open(none);
    none.render();
    expect(none.state.activeId).toBe(7);

    // The tab in view is another workspace's: nothing to stay behind.
    const elsewhere = hookState([terminal(3, "other")], 3, true);
    open(elsewhere);
    elsewhere.render();
    expect(elsewhere.state.activeId).toBe(7);
  });

  it("opens no second tab for an ask and moves nothing", () => {
    const hook = hookState([terminal(1)], 1, true);
    open(hook);
    hook.render();
    expect(open(hook, 9)).toBe(7);
    hook.render();
    expect(hook.state.tabs.map((tab) => tab.id)).toEqual([1, 7]);
    expect(hook.state.activeId).toBe(1);

    // In view already, as after its card's link: it stays in view.
    hook.setActiveId(() => 7);
    hook.render();
    open(hook, 9);
    hook.render();
    expect(hook.state.activeId).toBe(7);
  });
});

describe("onceId", () => {
  it("keeps one id however often a plan runs", () => {
    const allocator = { current: 3 };
    const allocId = onceId(allocator);
    expect([allocId(), allocId()]).toEqual([3, 3]);
    expect(onceId(allocator)()).toBe(4);
  });
});

describe("planFileOpen", () => {
  const next = () => 20;

  it("pins a preview tab of the path in place", () => {
    const plan = planFileOpen(
      [editor(2, "a.ts", true)],
      "a.ts",
      true,
      "default",
      next,
    );
    expect(plan.targetId).toBe(2);
    expect(plan.tabs).toEqual([editor(2, "a.ts", false)]);
  });

  it("keeps a persistent tab of the path for a preview open", () => {
    const tabs = [editor(2, "a.ts", false)];
    expect(planFileOpen(tabs, "a.ts", false, "default", next)).toEqual({
      tabs,
      targetId: 2,
    });
  });

  it("takes the preview slot for a new preview path", () => {
    const plan = planFileOpen(
      [terminal(1), editor(2, "a.ts", true)],
      "b.ts",
      false,
      "default",
      next,
    );
    expect(plan.targetId).toBe(20);
    expect(plan.tabs.map((tab) => tab.id)).toEqual([1, 20]);
    expect(plan.tabs[1]).toMatchObject({ path: "b.ts", preview: true });
  });

  it("appends a persistent tab in the given space", () => {
    const plan = planFileOpen([terminal(1)], "c.ts", true, "sp-2", next);
    expect(plan.tabs[1]).toMatchObject({
      id: 20,
      kind: "editor",
      spaceId: "sp-2",
      preview: false,
    });
  });
});

describe("planAiDiffOpen", () => {
  it("reuses the tab of an approval", () => {
    const input = {
      path: "D:/p/a.ts",
      originalContent: "",
      proposedContent: "x",
      approvalId: "ap-1",
      isNewFile: true,
    };
    const first = planAiDiffOpen([], input, "default", () => 11);
    expect(first.tabs[0]).toMatchObject({
      title: "a.ts (AI diff)",
      status: "pending",
    });
    const again = planAiDiffOpen(first.tabs, input, "default", () => 12);
    expect(again).toEqual({ tabs: first.tabs, targetId: 11 });
  });
});

describe("planAiDiffClose", () => {
  const diff = (id: number, approvalId: string, spaceId = "default") =>
    planAiDiffOpen(
      [],
      {
        path: `D:/p/${approvalId}.ts`,
        originalContent: "",
        proposedContent: "x",
        approvalId,
        isNewFile: true,
      },
      spaceId,
      () => id,
    ).tabs[0];

  it("closes the tab and names its neighbour in the same workspace", () => {
    const tabs = [terminal(1), diff(2, "ap-1"), terminal(3, "other")];
    expect(planAiDiffClose(tabs, "ap-1")).toEqual({
      tabs: [tabs[0], tabs[2]],
      closedId: 2,
      fallback: 1,
    });
  });

  // An agent asked from a workspace with no tab: its diff tab stayed after the
  // answer and read "Applied", after a denial too.
  it("closes the last tab of a workspace as well", () => {
    const tabs = [diff(2, "ap-1"), terminal(3, "other")];
    expect(planAiDiffClose(tabs, "ap-1")).toEqual({
      tabs: [tabs[1]],
      closedId: 2,
      fallback: -1,
    });
  });

  it("does nothing for an approval that has no tab", () => {
    expect(planAiDiffClose([terminal(1), diff(2, "ap-1")], "ap-9")).toBeNull();
  });

  // With two tabs in a workspace and the user on the first, an answered ask
  // showed the second: the diff tab's neighbour, not the tab it came over.
  it("gives the view back to the tab the diff tab took it from", () => {
    const tabs = [terminal(1), terminal(2), diff(3, "ap-1")];
    expect(planAiDiffClose(tabs, "ap-1")?.fallback).toBe(2);
    expect(planAiDiffClose(tabs, "ap-1", 1)?.fallback).toBe(1);
  });

  it("shows the neighbour when that tab is gone, another workspace's, or none", () => {
    const tabs = [terminal(1), terminal(2), diff(3, "ap-1"), terminal(4, "other")];
    for (const back of [9, 4, 3, -1, null]) {
      expect(planAiDiffClose(tabs, "ap-1", back)?.fallback, `${back}`).toBe(2);
    }
  });
});

describe("the tab a diff tab took the view from", () => {
  const diff = (id: number, approvalId: string) =>
    planAiDiffOpen(
      [],
      {
        path: `D:/p/${approvalId}.ts`,
        originalContent: "",
        proposedContent: "x",
        approvalId,
        isNewFile: true,
      },
      "default",
      () => id,
    ).tabs[0];
  const tabs = [terminal(1), terminal(2), diff(3, "ap-1"), diff(4, "ap-2")];

  it("is noted as a diff tab comes into view, by any way", () => {
    const over = new Map<number, number>();
    noteCameOver(over, tabs, 3, 1);
    expect([...over]).toEqual([[3, 1]]);
    // The user looks at another tab and comes back by the diff tab's head.
    noteCameOver(over, tabs, 2, 3);
    noteCameOver(over, tabs, 3, 2);
    expect([...over]).toEqual([[3, 2]]);
  });

  it("is not noted for another kind of tab, nor from a tab that is gone", () => {
    const over = new Map<number, number>([[3, 1]]);
    noteCameOver(over, tabs, 2, 1);
    noteCameOver(over, tabs, 3, 3);
    // Shown again because the diff tab over it closed: it keeps its own.
    noteCameOver(over, tabs, 3, 9);
    noteCameOver(over, tabs, 3, -1);
    expect([...over]).toEqual([[3, 1]]);
  });

  it("is taken as the diff tab closes", () => {
    const over = new Map<number, number>([[3, 1]]);
    expect(takeReturnTab(over, tabs, "ap-1")).toBe(1);
    expect(over.size).toBe(0);
    expect(takeReturnTab(over, tabs, "ap-1")).toBeNull();
    expect(takeReturnTab(over, tabs, "ap-9")).toBeNull();
  });

  // Asks that come together open their diff tabs one over the other. Answered
  // from the first on, the last one still leads back to the user's own tab.
  it("is handed on to a diff tab that came over the one that closes", () => {
    const over = new Map<number, number>([
      [3, 1],
      [4, 3],
    ]);
    expect(takeReturnTab(over, tabs, "ap-1")).toBe(1);
    expect([...over]).toEqual([[4, 1]]);
    expect(takeReturnTab(over, tabs, "ap-2")).toBe(1);
    expect(over.size).toBe(0);
  });

  it("leaves no tab pointing at itself or at nothing", () => {
    // Two diff tabs the user went between: each came over the other.
    const each = new Map<number, number>([
      [3, 4],
      [4, 3],
    ]);
    expect(takeReturnTab(each, tabs, "ap-2")).toBe(3);
    expect(each.size).toBe(0);
    // The one that closes had none of its own to hand on.
    const none = new Map<number, number>([[4, 3]]);
    expect(takeReturnTab(none, tabs, "ap-1")).toBeNull();
    expect(none.size).toBe(0);
  });
});

describe("aiDiffTabOf", () => {
  const diff = (id: number, approvalId: string, spaceId: string) =>
    planAiDiffOpen(
      [],
      {
        path: `D:/p/${approvalId}.ts`,
        originalContent: "",
        proposedContent: "x",
        approvalId,
        isNewFile: true,
      },
      spaceId,
      () => id,
    ).tabs[0];
  const tabs = [
    terminal(1),
    diff(2, "ap-1", "default"),
    diff(3, "ap-2", "default"),
    diff(4, "ap-3", "other"),
  ];

  it("finds the tab of an ask among the tabs of the workspace in view", () => {
    expect(aiDiffTabOf(tabs, "ap-2", "default")).toBe(3);
    expect(aiDiffTabOf(tabs, "ap-1", "default")).toBe(2);
  });

  // The card's link shows the tab it finds: one of another workspace would
  // be put in view where it does not stand.
  it("finds none for an ask whose tab stands in another workspace, or nowhere", () => {
    expect(aiDiffTabOf(tabs, "ap-3", "default")).toBeNull();
    expect(aiDiffTabOf(tabs, "ap-9", "default")).toBeNull();
    expect(aiDiffTabOf(tabs, "ap-3", "other")).toBe(4);
  });

  // Closed while in view, a diff tab brings the tab under it there without
  // the user asking; closed behind a terminal the user types in, nothing
  // comes into view.
  it("tells whether an ask's diff tab is the tab in view", () => {
    expect(aiDiffTabInView(tabs, "ap-2", 3)).toBe(true);
    expect(aiDiffTabInView(tabs, "ap-2", 1)).toBe(false);
    expect(aiDiffTabInView(tabs, "ap-2", 2)).toBe(false);
    expect(aiDiffTabInView(tabs, "ap-9", 3)).toBe(false);
    expect(aiDiffTabInView(tabs, "ap-2", -1)).toBe(false);
  });
});
