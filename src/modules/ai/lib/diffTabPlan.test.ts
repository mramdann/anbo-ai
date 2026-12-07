import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  noteUserInPage,
  noteUserLeftPage,
  registerPageKeyboard,
} from "@/modules/tabs/lib/browserTabShow";
import {
  diffTabMayComeForward,
  noteLeftPage,
  noteOwnInput,
  noteOwnPressEnded,
  noteWentIntoPage,
  planDiffTabs,
  watchOwnInput,
} from "./diffTabPlan";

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

const body = { closest: () => null };

function focusOn(active: unknown) {
  vi.stubGlobal("document", { activeElement: active, body });
}

// An element inside the places named: `closest` finds any of them.
function inside(...places: string[]) {
  return {
    closest: (asked: string) =>
      asked.split(",").some((one) => places.includes(one.trim())) ? {} : null,
  } as unknown as EventTarget;
}

const EDITABLE = "[contenteditable]:not([contenteditable='false'])";
const TYPING_PLACES = [
  ".xterm",
  "[data-block-input-bar]",
  ".cm-editor",
  "input",
  "textarea",
  EDITABLE,
];
// The AI panel's own box is a textarea, and it is the panel's.
const COMPOSER = inside("[data-ai-panel]", "textarea");

describe("an ask's diff tab coming in front", () => {
  // The module remembers the last key or press: each test starts with the
  // user in the AI panel.
  beforeEach(() => noteOwnInput(COMPOSER));
  afterEach(() => vi.unstubAllGlobals());

  it("may while the focus is nowhere, in the AI panel or in a diff tab", () => {
    noteOwnInput(inside(".xterm"));
    focusOn(null);
    expect(diffTabMayComeForward()).toBe(true);
    focusOn(body);
    expect(diffTabMayComeForward()).toBe(true);
    focusOn(COMPOSER);
    expect(diffTabMayComeForward()).toBe(true);
    // The diff of an earlier ask is an editor too, and it is the agent's.
    focusOn(inside("[data-ai-diff]", ".cm-editor"));
    expect(diffTabMayComeForward()).toBe(true);
  });

  // The tab that took the terminal's place took the keys too, and the Blocks
  // command line went out of view with its tab.
  it("may not while the user types in a terminal, an editor or a field", () => {
    for (const place of TYPING_PLACES) {
      noteOwnInput(COMPOSER);
      noteOwnInput(inside(place));
      focusOn(inside(place));
      expect(diffTabMayComeForward(), place).toBe(false);
    }
  });

  it("may from a place that takes no typing", () => {
    noteOwnInput(inside(".xterm"));
    focusOn(inside("button", ".dv-tab"));
    expect(diffTabMayComeForward()).toBe(true);
  });

  // A terminal takes the focus by itself as its tab comes back into view, so
  // after the first answer the next ask of a run opened behind for a user who
  // had only pressed the cards.
  it("may when the focus is in a terminal the user did not go to", () => {
    for (const place of TYPING_PLACES) {
      focusOn(inside(place));
      expect(diffTabMayComeForward(), place).toBe(true);
    }
  });

  it("follows the last key or press of the user's own", () => {
    focusOn(inside(".xterm"));
    noteOwnInput(inside(".xterm"));
    expect(diffTabMayComeForward()).toBe(false);
    // A press on a card or its link: with the agent again.
    noteOwnInput(inside("[data-ai-panel]", "button"));
    expect(diffTabMayComeForward()).toBe(true);
    noteOwnInput(inside("[data-block-input-bar]"));
    expect(diffTabMayComeForward()).toBe(false);
    // Accept in the diff tab, or a press into its text.
    noteOwnInput(inside("[data-ai-diff]", ".cm-editor"));
    expect(diffTabMayComeForward()).toBe(true);
  });

  // A card's answers leave the focus where the user types. Counted as "with
  // the agent", an Approve in passing from a terminal brought the next ask's
  // diff tab in front of that terminal before the user's next key.
  it("is not moved by a press on a card's answer", () => {
    const answer = inside("[data-ai-panel]", "[data-ai-answer]", "button");
    focusOn(inside(".xterm"));
    noteOwnInput(inside(".xterm"));
    noteOwnInput(answer);
    expect(diffTabMayComeForward()).toBe(false);

    // From the AI panel's own box it changes nothing either.
    noteOwnInput(COMPOSER);
    noteOwnInput(answer);
    expect(diffTabMayComeForward()).toBe(true);
  });

  it("is not moved by a press that says nothing", () => {
    focusOn(inside(".xterm"));
    noteOwnInput(inside(".xterm"));
    // A tab's head, the sidebar, the window itself.
    noteOwnInput(inside(".dv-tab", "button"));
    noteOwnInput(null);
    noteOwnInput({} as EventTarget);
    expect(diffTabMayComeForward()).toBe(false);

    noteOwnInput(COMPOSER);
    noteOwnInput(inside(".dv-tab", "button"));
    expect(diffTabMayComeForward()).toBe(true);
  });

  // A page is a document of its own: this one's focus stays in the AI panel's
  // box while the user types into the page. The diff tab took the page's
  // place and the keys went on into a page out of sight.
  it("may not while the user is in a web page that shares the panel", () => {
    for (const place of [COMPOSER, null, body, inside("button")]) {
      noteOwnInput(COMPOSER);
      focusOn(place);
      noteWentIntoPage(7);
      expect(diffTabMayComeForward()).toBe(false);
    }
  });

  // With the pages in a panel of their own the diff tab opens beside the
  // page, which keeps the keyboard: the rule of this document's focus holds.
  it("may beside a web page that has a panel of its own", () => {
    focusOn(COMPOSER);
    noteWentIntoPage(7);
    expect(diffTabMayComeForward(true)).toBe(true);

    noteOwnInput(inside(".xterm"));
    focusOn(inside(".xterm"));
    noteWentIntoPage(7);
    expect(diffTabMayComeForward(true)).toBe(false);
  });

  it("is out of the page at any key or press in this document", () => {
    for (const back of [COMPOSER, inside(".dv-tab"), null]) {
      for (const pressed of [false, true]) {
        noteOwnInput(COMPOSER);
        focusOn(COMPOSER);
        noteWentIntoPage(7);
        expect(diffTabMayComeForward()).toBe(false);
        noteOwnInput(back, pressed);
        expect(diffTabMayComeForward()).toBe(true);
      }
    }
  });

  // The page that left the screen, or the docked one the user left for
  // another program: only that page's word counts.
  it("is out of the page once that page is none to be in", () => {
    focusOn(COMPOSER);
    noteWentIntoPage(7);
    noteLeftPage(8);
    expect(diffTabMayComeForward()).toBe(false);
    noteLeftPage(7);
    expect(diffTabMayComeForward()).toBe(true);
  });
});

// Round 157. One who types in a web page and answers an ask with the mouse
// had their keys in the AI panel's box afterwards, and the next ask's diff
// tab over the page: the press on the answer counted as the user leaving
// the page, which it is not. A page of the embedded browser and the page a
// docked Chrome or Edge shows alike.
describe("an answer pressed from a web page", () => {
  const CARD = inside("[data-ai-panel]", "[data-ai-answer]", "button");
  const DIFF = inside("[data-ai-diff]", "[data-ai-diff-answer]", "button");
  let stop = () => {};
  const give = vi.fn();

  beforeEach(() => {
    noteOwnInput(COMPOSER);
    focusOn(COMPOSER);
    give.mockClear();
    stop = registerPageKeyboard(7, give);
    noteWentIntoPage(7);
  });
  afterEach(() => {
    stop();
    noteOwnPressEnded();
    vi.unstubAllGlobals();
  });

  it("leaves the user in the page, which takes the keyboard back as the press ends", () => {
    for (const answer of [CARD, DIFF]) {
      give.mockClear();
      noteWentIntoPage(7);
      noteOwnInput(answer, true);
      // The answer's own click comes after the press ended: nothing moves
      // the keyboard before it.
      expect(give).not.toHaveBeenCalled();
      expect(diffTabMayComeForward()).toBe(false);
      noteOwnPressEnded();
      expect(give).toHaveBeenCalledTimes(1);
      // The next ask of the run: its diff tab stays behind the page.
      expect(diffTabMayComeForward()).toBe(false);
      // Once only, whatever presses end after it.
      noteOwnPressEnded();
      expect(give).toHaveBeenCalledTimes(1);
    }
  });

  // The keys that led to the button were typed in this document.
  it("is no such press when it is a key on the answer", () => {
    noteOwnInput(CARD);
    expect(diffTabMayComeForward()).toBe(true);
    noteOwnPressEnded();
    expect(give).not.toHaveBeenCalled();
  });

  it("gives nothing back to a user who was in no page", () => {
    noteOwnInput(COMPOSER, true);
    noteOwnInput(CARD, true);
    noteOwnPressEnded();
    expect(give).not.toHaveBeenCalled();
    expect(diffTabMayComeForward()).toBe(true);
  });

  it("gives nothing back after a press elsewhere", () => {
    noteOwnInput(CARD, true);
    noteOwnInput(inside(".dv-tab"), true);
    noteOwnPressEnded();
    expect(give).not.toHaveBeenCalled();
    expect(diffTabMayComeForward()).toBe(true);
  });

  // No pane shows the page any more: the keyboard stays in this document,
  // and so does the user.
  it("leaves the user in this document when no pane takes the keyboard", () => {
    noteOwnInput(CARD, true);
    stop();
    noteOwnPressEnded();
    expect(give).not.toHaveBeenCalled();
    expect(diffTabMayComeForward()).toBe(true);
  });

  it("gives nothing to a page that left the screen during the press", () => {
    noteOwnInput(CARD, true);
    noteLeftPage(7);
    noteOwnPressEnded();
    expect(give).not.toHaveBeenCalled();
    expect(diffTabMayComeForward()).toBe(true);
  });
});

describe("the watch on the user's keys and presses", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hears both in the capture phase and stops when asked", () => {
    const heard = new Map<string, (event: Event) => void>();
    const removed: string[] = [];
    vi.stubGlobal("window", {
      addEventListener: (
        type: string,
        listener: (event: Event) => void,
        capture: boolean,
      ) => {
        expect(capture).toBe(true);
        heard.set(type, listener);
      },
      removeEventListener: (
        type: string,
        listener: (event: Event) => void,
        capture: boolean,
      ) => {
        if (heard.get(type) === listener && capture) removed.push(type);
      },
    });
    const stop = watchOwnInput();
    const ALL = ["keydown", "pointercancel", "pointerdown", "pointerup"];
    expect([...heard.keys()].sort()).toEqual(ALL);

    focusOn(inside(".xterm"));
    heard.get("pointerdown")?.({ target: COMPOSER } as Event);
    expect(diffTabMayComeForward()).toBe(true);
    heard.get("keydown")?.({ target: inside(".xterm") } as Event);
    expect(diffTabMayComeForward()).toBe(false);

    // A press on an answer from a web page, to its end: the page has the
    // keyboard again. The same answer by a key is the user in this document.
    const answer = inside("[data-ai-panel]", "[data-ai-answer]", "button");
    const give = vi.fn();
    const stopKeyboard = registerPageKeyboard(7, give);
    for (const end of ["pointerup", "pointercancel"]) {
      give.mockClear();
      focusOn(COMPOSER);
      noteUserInPage(7);
      heard.get("pointerdown")?.({ target: answer } as Event);
      expect(diffTabMayComeForward()).toBe(false);
      heard.get(end)?.({ target: answer } as Event);
      expect(give, end).toHaveBeenCalledTimes(1);
      expect(diffTabMayComeForward()).toBe(false);
    }
    heard.get("keydown")?.({ target: answer } as Event);
    expect(diffTabMayComeForward()).toBe(true);
    stopKeyboard();

    stop();
    expect(removed.sort()).toEqual(ALL);
  });

  // WebView2 says when the user goes into a page of the embedded browser,
  // the dock's foreground watch when they go into the one a docked Chrome or
  // Edge shows; nothing else of a page reaches this document.
  it("hears the user going into a web page, and that page leaving, until it is stopped", () => {
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const stop = watchOwnInput();
    noteOwnInput(COMPOSER);
    focusOn(COMPOSER);
    expect(diffTabMayComeForward()).toBe(true);
    noteUserInPage(7);
    expect(diffTabMayComeForward()).toBe(false);
    noteUserLeftPage(7);
    expect(diffTabMayComeForward()).toBe(true);
    noteUserInPage(7);

    stop();
    noteUserLeftPage(7);
    expect(diffTabMayComeForward()).toBe(false);
    noteOwnInput(COMPOSER);
    noteUserInPage(7);
    expect(diffTabMayComeForward()).toBe(true);
  });
});
