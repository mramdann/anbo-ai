import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DockviewApi } from "dockview-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  nextInPanel,
  panelFronts,
  panelsAfterClose,
  registerPanelNext,
  restorePanelFronts,
} from "./panelFronts";

const here = path.dirname(fileURLToPath(import.meta.url));

type Panel = { id: string };
// What Dockview 4.13 does with a panel it moves within a group: it takes it
// out, shows the one used last when it was in front, and puts it back in
// front of the group.
class Group {
  activePanel: Panel | undefined;
  opened: string[] = [];
  constructor(
    public panels: Panel[],
    front: number,
  ) {
    this.activePanel = panels[front];
  }
  model = {
    openPanel: (panel: Panel, options: { skipSetGroupActive?: boolean }) => {
      expect(options.skipSetGroupActive).toBe(true);
      this.opened.push(panel.id);
      this.activePanel = panel;
    },
  };
  move(panel: Panel, index: number) {
    this.panels = this.panels.filter((other) => other !== panel);
    this.panels.splice(index, 0, panel);
    this.activePanel = panel;
  }
}
const panels = (...ids: string[]) => ids.map((id) => ({ id }));
const dock = (...groups: Group[]) =>
  ({ groups }) as unknown as Pick<DockviewApi, "groups">;

describe("restorePanelFronts", () => {
  it("keeps what every panel shows while its strip is sorted", () => {
    const left = new Group(panels("t1", "t2", "t3"), 0);
    const right = new Group(panels("b1", "b2"), 0);
    const api = dock(left, right);
    const fronts = panelFronts(api);
    // A link an agent followed opened b3, which belongs beside its opener.
    const added = { id: "b3" };
    right.panels.push(added);
    right.move(added, 1);
    left.move(left.panels[2], 0);
    expect(right.activePanel?.id).toBe("b3");

    restorePanelFronts(api, fronts);
    expect(left.activePanel?.id).toBe("t1");
    expect(right.activePanel?.id).toBe("b1");
    expect(right.panels.map((panel) => panel.id)).toEqual(["b1", "b3", "b2"]);
  });

  it("leaves a panel alone that shows the same tab, or none to go back to", () => {
    const same = new Group(panels("a", "b"), 0);
    const closed = new Group(panels("c", "d"), 0);
    const gone = new Group(panels("e"), 0);
    const fronts = panelFronts(dock(same, closed, gone));
    closed.panels = closed.panels.slice(1);
    closed.activePanel = closed.panels[0];
    gone.activePanel = undefined;
    restorePanelFronts(dock(same, closed), fronts);
    expect([same, closed, gone].map((group) => group.opened)).toEqual([
      [],
      [],
      [],
    ]);
  });
});

describe("panelsAfterClose", () => {
  const strip = ["a", "b", "c", "d"];

  it("goes back to the tab the user saw last, not the one added last", () => {
    const seen = new Map([
      ["a", 5],
      ["b", 9],
      ["c", 12],
    ]);
    // d was opened behind by an agent and never seen.
    expect(panelsAfterClose(strip, "c", (id) => seen.get(id) ?? 0)).toEqual([
      "b",
      "a",
      "d",
    ]);
  });

  it("takes the nearest one, before it first, where none was seen", () => {
    expect(panelsAfterClose(strip, "b", () => 0)).toEqual(["a", "c", "d"]);
    expect(panelsAfterClose(strip, "a", () => 0)).toEqual(["b", "c", "d"]);
    expect(panelsAfterClose(["a"], "a", () => 0)).toEqual([]);
  });
});

describe("nextInPanel", () => {
  const tabs = [
    { id: 1, spaceId: "a" },
    { id: 2, spaceId: "a" },
    { id: 3, spaceId: "a" },
    { id: 9, spaceId: "b" },
  ];
  let stop = () => {};
  afterEach(() => stop());

  it("is the dock's first choice that is still open in the same workspace", () => {
    const next = vi.fn(() => [3, 7, 9, 2, 1]);
    stop = registerPanelNext("a", next);
    expect(nextInPanel(tabs, 3)).toBe(2);
    expect(next).toHaveBeenCalledWith(3);
  });

  it("knows nothing of a workspace that is not shown", () => {
    stop = registerPanelNext("a", () => [2]);
    expect(nextInPanel(tabs, 9)).toBeNull();
    expect(nextInPanel(tabs, 404)).toBeNull();
    stop();
    expect(nextInPanel(tabs, 1)).toBeNull();
  });

  it("keeps a newer dock when an older one unregisters late", () => {
    const older = registerPanelNext("a", () => [1]);
    stop = registerPanelNext("a", () => [2]);
    older();
    expect(nextInPanel(tabs, 3)).toBe(2);
  });
});

describe("the dock", () => {
  const source = readFileSync(
    path.join(here, "../WorkspaceDockview.tsx"),
    "utf8",
  );

  // Round 201. Closing the first browser tab showed the terminal before it in
  // the list of all tabs, over the one its own panel was on; a link an agent
  // followed opened its tab in front.
  it("puts every panel back on its tab after it moved any", () => {
    const moves = source.match(/position: "center", index/g) ?? [];
    expect(moves).toHaveLength(2);
    expect(source.match(/restorePanelFronts\(api, fronts\)/g)).toHaveLength(2);
    expect(source).toMatch(
      /closePanel\(api, panel, tidy, browserGroupIdRef\.current\);\s+\}\s+const fronts = panelFronts\(api\);/,
    );
  });

  it("chooses the tab after a closed one within its panel", () => {
    expect(source).toMatch(/return registerPanelNext\(props\.spaceId, /);
    const tabs = readFileSync(path.join(here, "useTabs.ts"), "utf8");
    expect(tabs.match(/nextActiveInSpace\(/g)).toHaveLength(2);
    expect(tabs).toContain(
      "return nextInPanel(tabs, closingId) ?? nextActiveInSpace(tabs, closingId);",
    );
  });

  it("shows no tab because an agent opened or used it", () => {
    expect(source).not.toContain("revealRequests");
    const app = readFileSync(path.join(here, "../../../app/App.tsx"), "utf8");
    expect(app.match(/bringBrowserTabForward\(/g)).toHaveLength(1);
    // Only the first tab of an empty workspace is in front as it opens. A step
    // that put the tab in front back two frames later undid the agent's own
    // show, and a quick click of the user's on the new tab.
    const open = app.slice(
      app.indexOf("setBrowserOpenRequestHandler("),
      app.indexOf("setBrowserCloseRequestHandler("),
    );
    expect(open.match(/setActiveId\([^)]*\)/g)).toEqual(["setActiveId(tabId)"]);
    expect(open).toContain(
      'if (placement === "visible-first-tab") setActiveId(tabId);',
    );
  });
});
