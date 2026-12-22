import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  bringBrowserTabForward,
  noteUserInPage,
  noteUserLeftPage,
  planBrowserTabShow,
  registerBrowserTabShow,
  registerPageKeyboard,
  returnKeyboardToPage,
  subscribeBrowserTabShown,
  subscribeUserInPage,
  subscribeUserLeftPage,
} from "./browserTabShow";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("bringBrowserTabForward", () => {
  it("asks the shown workspace's dock and tells the tab when it came forward", () => {
    const show = vi.fn((tabId: number) => (tabId === 7 ? "shown" : "in-use"));
    const unregister = registerBrowserTabShow("space-a", show);
    const shown = vi.fn();
    const unsubscribe = subscribeBrowserTabShown(shown);

    expect(bringBrowserTabForward("space-a", 7)).toBe("shown");
    expect(bringBrowserTabForward("space-a", 8)).toBe("in-use");
    expect(shown.mock.calls).toEqual([[7]]);

    unsubscribe();
    unregister();
  });

  it("never reaches the dock of another workspace or one that unmounted", () => {
    const show = vi.fn(() => "shown" as const);
    const unregister = registerBrowserTabShow("space-a", show);
    const shown = vi.fn();
    const unsubscribe = subscribeBrowserTabShown(shown);

    expect(bringBrowserTabForward("space-b", 7)).toBe("missing");
    unregister();
    expect(bringBrowserTabForward("space-a", 7)).toBe("missing");
    expect(show).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();

    unsubscribe();
  });

  it("keeps a newer dock when an older one unregisters late", () => {
    const older = registerBrowserTabShow("space-a", () => "in-use");
    const newer = registerBrowserTabShow("space-a", () => "shown");
    older();
    expect(bringBrowserTabForward("space-a", 7)).toBe("shown");
    newer();
  });
});

describe("planBrowserTabShow", () => {
  const panel = {
    found: true,
    front: false,
    groupInUse: false,
    pageInFront: true,
  };

  it("reveals the tab in a panel the user is not in, whatever it shows", () => {
    for (const pageInFront of [true, false]) {
      expect(planBrowserTabShow({ ...panel, pageInFront })).toEqual({
        outcome: "shown",
        step: "reveal",
      });
    }
  });

  it("leaves a tab already in front where it is", () => {
    for (const groupInUse of [true, false]) {
      expect(planBrowserTabShow({ ...panel, front: true, groupInUse })).toEqual(
        { outcome: "shown", step: "none" },
      );
    }
  });

  it("changes the panel in use only from another page", () => {
    expect(planBrowserTabShow({ ...panel, groupInUse: true })).toEqual({
      outcome: "shown",
      step: "select",
    });
    expect(
      planBrowserTabShow({ ...panel, groupInUse: true, pageInFront: false }),
    ).toEqual({ outcome: "in-use", step: "none" });
  });

  it("reports a tab the layout does not hold", () => {
    expect(planBrowserTabShow({ ...panel, found: false })).toEqual({
      outcome: "missing",
      step: "none",
    });
  });
});

const read = (file: string) => readFileSync(path.join(here, file), "utf8");

describe("the user going into a web page", () => {
  it("is told with its tab to whoever listens, and no longer after they stop", () => {
    const went = vi.fn();
    const stop = subscribeUserInPage(went);
    noteUserInPage(7);
    noteUserInPage(8);
    stop();
    noteUserInPage(7);
    expect(went.mock.calls).toEqual([[7], [8]]);
  });

  it("is taken back by the page's tab, told the same way", () => {
    const left = vi.fn();
    const stop = subscribeUserLeftPage(left);
    noteUserLeftPage(7);
    stop();
    noteUserLeftPage(8);
    expect(left.mock.calls).toEqual([[7]]);
  });

  // WebView2's word for it is the embedded page taking the focus, which the
  // pane passes on while it is shown. A press on a page's tab head or in its
  // address bar is not the keyboard in the page.
  it("is said by the page's pane when WebView2 says so", () => {
    const pane = read("../../browser/BrowserPane.tsx");
    expect(pane.match(/noteUserInPage\(/g)).toHaveLength(1);
    expect(pane).toMatch(
      /isOwnBrowserFocusEvent\(payload, id, ownerIdRef\.current\)\) return;\s+noteUserInPage\(id\);/,
    );
    expect(read("../WorkspaceDockview.tsx")).not.toContain("noteUserInPage");
  });

  // Round 157. The page a docked Chrome or Edge shows is another program's
  // window: the dock's foreground watch is all that says the user is in it,
  // and it says so for their own input only. Whoever drove the tab: with
  // agents' tabs left out, an ask's diff tab took the place of every docked
  // page an agent had opened for the user.
  it("is said by the dock when its watch says so, whoever drove the tab", () => {
    const dock = read("../../browser/external/docking.ts");
    expect(dock.match(/noteUserInPage\(/g)).toHaveLength(2);
    expect(dock).toMatch(
      /const onPage = \(\) => \{\s+if \(!liveRef\.current\) return;\s+noteUserInPage\(tab\.id\);\s+\};\s+pageListeners\.add\(onPage\);/,
    );
    expect(dock).toMatch(
      /if \(!live \|\| !windowFront\.onPage\(\)\) return;\s+noteUserInPage\(tab\.id\);/,
    );
  });
});

describe("the keyboard going back into a web page", () => {
  it("goes to the pane that shows the page, for as long as it does", () => {
    const give = vi.fn();
    const stop = registerPageKeyboard(7, give);
    expect(returnKeyboardToPage(8)).toBe(false);
    expect(give).not.toHaveBeenCalled();
    expect(returnKeyboardToPage(7)).toBe(true);
    expect(give).toHaveBeenCalledTimes(1);
    stop();
    expect(returnKeyboardToPage(7)).toBe(false);
    expect(give).toHaveBeenCalledTimes(1);
  });

  it("stays with a newer pane when an older one stops late", () => {
    const older = vi.fn();
    const newer = vi.fn();
    const stopOlder = registerPageKeyboard(7, older);
    const stopNewer = registerPageKeyboard(7, newer);
    stopOlder();
    expect(returnKeyboardToPage(7)).toBe(true);
    expect(newer).toHaveBeenCalledTimes(1);
    expect(older).not.toHaveBeenCalled();
    stopNewer();
  });

  // A pane takes the keyboard only for a page in view, and a page that goes
  // out of view is none the user is in: both in the one effect that hears
  // WebView2, or in the dock's while it shows the page.
  it("is offered by the two panes only while they show the page", () => {
    const pane = read("../../browser/BrowserPane.tsx");
    const shown = pane.slice(
      pane.indexOf("listen<BrowserFocusEvent>(BROWSER_FOCUS_EVENT"),
      pane.indexOf("}, [id, native, visible]);"),
    );
    expect(pane.match(/registerPageKeyboard\(/g)).toHaveLength(1);
    expect(shown).toContain("registerPageKeyboard(id, ");
    expect(shown).toContain("browserEmbedFocus(id, ownerIdRef.current)");
    expect(shown).toMatch(/stopKeyboard\(\);\s+noteUserLeftPage\(id\);/);

    const dock = read("../../browser/external/docking.ts");
    expect(dock.match(/registerPageKeyboard\(/g)).toHaveLength(1);
    expect(dock).toMatch(
      /if \(!live\) return;\s+return registerPageKeyboard\(\s*tab\.id,\s+givePageKeyboard\(/,
    );
    expect(dock).toMatch(
      /if \(!live\) return;\s+return \(\) => noteUserLeftPage\(tab\.id\);/,
    );
    // Gone on to another program: their press back into Anbo is no answer
    // in passing from that page.
    expect(dock).toMatch(/if \(!focused\) noteUserLeftPage\(tab\.id\);/);
  });
});
