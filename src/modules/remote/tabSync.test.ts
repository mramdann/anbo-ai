import type { EditorTab, Tab, TerminalTab } from "@/modules/tabs/lib/useTabs";
import type { PaneNode } from "@/modules/terminal/lib/panes";
import { describe, expect, it } from "vitest";
import { applyTabOps, diffTabs, goneLeaves, mirrorHostTabs } from "./tabSync";

const leaf = (id: number, cwd?: string): PaneNode => ({
  kind: "leaf",
  id,
  ...(cwd && { cwd }),
});

function terminal(
  id: number,
  tree: PaneNode,
  extra: Partial<TerminalTab> = {},
) {
  const first = tree.kind === "leaf" ? tree.id : (tree.children[0]?.id ?? 0);
  return {
    id,
    kind: "terminal",
    title: "pwsh",
    spaceId: "s1",
    paneTree: tree,
    activeLeafId: first,
    ...extra,
  } as TerminalTab;
}

function editor(id: number, extra: Partial<EditorTab> = {}): EditorTab {
  return {
    id,
    kind: "editor",
    title: "a.ts",
    path: "C:/w/a.ts",
    dirty: false,
    preview: false,
    spaceId: "s1",
    ...extra,
  };
}

const split = (id: number, ...children: PaneNode[]): PaneNode => ({
  kind: "split",
  id,
  dir: "row",
  children,
});

describe("diffTabs", () => {
  it("leaves out what is each screen's own and what output tells", () => {
    const base: Tab[] = [terminal(1, leaf(10)), editor(2)];
    const local: Tab[] = [
      terminal(1, leaf(10, "C:/w/sub"), {
        cold: true,
        layoutKey: "k",
        title: "node",
        cwd: "C:/w/sub",
      }),
      editor(2, { dirty: true }),
    ];
    expect(diffTabs(local, base)).toEqual([]);
  });

  it("sends a new tab, a closed one and a renamed one", () => {
    const base: Tab[] = [terminal(1, leaf(10)), editor(2)];
    const added = terminal(2 ** 40, leaf(2 ** 40 + 1));
    const renamed = terminal(1, leaf(10), { customTitle: "build" });
    expect(diffTabs([renamed, added], base)).toEqual([
      { op: "remove", id: 2 },
      { op: "patch", tab: renamed },
      { op: "add", tab: added },
    ]);
  });

  it("sends a split pane", () => {
    const base: Tab[] = [terminal(1, leaf(10))];
    const local: Tab[] = [terminal(1, split(11, leaf(10), leaf(12)))];
    expect(diffTabs(local, base)).toHaveLength(1);
  });
});

describe("applyTabOps", () => {
  it("adds a device's tab awake", () => {
    const added = terminal(2 ** 40, leaf(2 ** 40 + 1), {
      cold: true,
      layoutKey: "device",
    });
    const done = applyTabOps([], [{ op: "add", tab: added }]);
    expect(done.tabs).toHaveLength(1);
    expect(done.tabs[0]?.cold).toBeUndefined();
    expect(done.tabs[0]?.layoutKey).toBeUndefined();
  });

  it("closes a tab, but not an editor with unsaved changes here", () => {
    const tabs: Tab[] = [terminal(1, leaf(10)), editor(2, { dirty: true })];
    const done = applyTabOps(tabs, [
      { op: "remove", id: 1 },
      { op: "remove", id: 2 },
    ]);
    expect(done.close).toEqual([1]);
    expect(done.refused).toHaveLength(1);
  });

  it("keeps what this window knows of a patched terminal", () => {
    const mine = terminal(1, leaf(10, "C:/w/sub"), {
      title: "node",
      cwd: "C:/w/sub",
      layoutKey: "host",
    });
    const theirs = terminal(1, split(11, leaf(10), leaf(12)), {
      customTitle: "build",
      title: "pwsh",
      layoutKey: "device",
      activeLeafId: 12,
    });
    const done = applyTabOps([mine], [{ op: "patch", tab: theirs }]);
    const tab = done.tabs[0] as TerminalTab;
    expect(tab.customTitle).toBe("build");
    expect(tab.title).toBe("node");
    expect(tab.cwd).toBe("C:/w/sub");
    expect(tab.layoutKey).toBe("host");
    expect(tab.activeLeafId).toBe(10);
    expect(tab.paneTree).toEqual(split(11, leaf(10, "C:/w/sub"), leaf(12)));
  });

  it("ends the terminals of panes a device closed", () => {
    const mine = terminal(1, split(11, leaf(10), leaf(12)), {
      activeLeafId: 12,
    });
    const done = applyTabOps(
      [mine],
      [{ op: "patch", tab: terminal(1, leaf(10)) }],
    );
    expect(done.endLeaves).toEqual([12]);
    expect((done.tabs[0] as TerminalTab).activeLeafId).toBe(10);
  });
});

describe("mirrorHostTabs", () => {
  it("lets a new tab sleep here unless it is the one in view", () => {
    const host: Tab[] = [terminal(1, leaf(10)), terminal(2, leaf(20))];
    const mirrored = mirrorHostTabs(host, [], 2);
    expect(mirrored.map((tab) => tab.cold)).toEqual([true, false]);
  });

  it("wakes nothing in a workspace that waits for the user's word", () => {
    const host: Tab[] = [
      terminal(1, leaf(10), { cold: true }),
      terminal(2, leaf(20)),
      terminal(3, leaf(30), { spaceId: "s2" }),
    ];
    const mirrored = mirrorHostTabs(host, [], 1, new Set(["s1"]));
    // The tab in view sleeps on, one opened on the computer since is awake,
    // and another workspace's tab sleeps here until it is opened.
    expect(mirrored.map((tab) => tab.cold)).toEqual([true, false, true]);
    expect(
      mirrorHostTabs(host, mirrored, 1, new Set()).map((tab) => tab.cold),
    ).toEqual([false, false, true]);
  });

  it("says which tabs sleep in Anbo, whatever sleeps here", () => {
    const host: Tab[] = [
      terminal(1, leaf(10)),
      terminal(2, leaf(20), { cold: true }),
    ];
    const mirrored = mirrorHostTabs(host, [], 2);
    expect(mirrored.map((tab) => [tab.cold, tab.asleep])).toEqual([
      [true, false],
      [false, true],
    ]);
    // It is this screen's reading of Anbo's tabs: nothing to send back.
    expect(diffTabs(mirrored, host)).toEqual([]);
    const applied = applyTabOps([], [{ op: "add", tab: mirrored[1] as Tab }]);
    expect(applied.tabs[0]).not.toHaveProperty("asleep");
  });

  it("puts a tab to sleep that was paused in Anbo, but not the one in view", () => {
    const awake: Tab[] = [terminal(1, leaf(10)), terminal(2, leaf(20))];
    const shown = mirrorHostTabs(awake, [], 1).map((tab) => ({
      ...tab,
      cold: false,
    }));
    const paused = awake.map((tab) => ({ ...tab, cold: true }));
    const after = mirrorHostTabs(paused, shown, 1);
    expect(after.map((tab) => tab.cold)).toEqual([false, true]);
    // Opened here again before Anbo has woken it: it stays awake.
    const opened = after.map((tab) => ({ ...tab, cold: false }));
    expect(mirrorHostTabs(paused, opened, 2).map((tab) => tab.cold)).toEqual([
      false,
      false,
    ]);
  });

  it("keeps what is this screen's own", () => {
    const host: Tab[] = [
      terminal(1, split(11, leaf(10), leaf(12)), { activeLeafId: 10 }),
      editor(2, { dirty: true }),
    ];
    const local: Tab[] = [
      terminal(1, split(11, leaf(10), leaf(12)), {
        activeLeafId: 12,
        cold: false,
        layoutKey: "device",
      }),
      editor(2),
    ];
    const mirrored = mirrorHostTabs(host, local, 1);
    const first = mirrored[0] as TerminalTab;
    expect(first.activeLeafId).toBe(12);
    expect(first.layoutKey).toBe("device");
    expect((mirrored[1] as EditorTab).dirty).toBe(false);
  });
});

describe("goneLeaves", () => {
  it("names the panes the next tabs no longer hold", () => {
    const before: Tab[] = [
      terminal(1, split(11, leaf(10), leaf(12))),
      terminal(2, leaf(20)),
    ];
    const after: Tab[] = [terminal(1, leaf(10))];
    expect(goneLeaves(before, after)).toEqual([12, 20]);
  });
});
