import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminalMayTakeFocus } from "./focusGuard";

const here = path.dirname(fileURLToPath(import.meta.url));
const body = { closest: () => null };

function focusOn(active: unknown) {
  vi.stubGlobal("document", { activeElement: active, body });
}

function inside(...selectors: string[]) {
  return {
    closest: (asked: string) =>
      asked.split(",").some((one) => selectors.includes(one.trim()))
        ? {}
        : null,
  };
}

describe("a terminal taking the focus by itself", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("may when the focus is nowhere", () => {
    focusOn(null);
    expect(terminalMayTakeFocus()).toBe(true);
    focusOn(body);
    expect(terminalMayTakeFocus()).toBe(true);
  });

  it("may when the focus is in a terminal or in the Blocks input", () => {
    focusOn(inside(".xterm"));
    expect(terminalMayTakeFocus()).toBe(true);
    focusOn(inside("[data-block-input-bar]"));
    expect(terminalMayTakeFocus()).toBe(true);
  });

  it("may not while the user types in the AI panel or anywhere else", () => {
    focusOn(inside("[data-ai-panel]"));
    expect(terminalMayTakeFocus()).toBe(false);
    focusOn(inside(".cm-editor"));
    expect(terminalMayTakeFocus()).toBe(false);
  });
});

type Guard = typeof import("./focusGuard");
type Listener = (event: Event) => void;

const COMPOSER = inside("[data-ai-panel]", "textarea");
const input = (target: unknown, held: Partial<KeyboardEvent> = {}) =>
  ({ target, ...held }) as unknown as Event;

describe("a terminal taking the focus as its tab comes into view", () => {
  let guard: Guard;
  let heard: Map<string, Listener>;
  let added: string[];
  // What the user does next, as the window's listeners in the capture phase
  // get it.
  const user = (event: Event) => {
    for (const listener of [...heard.values()]) listener(event);
  };

  beforeEach(async () => {
    heard = new Map();
    added = [];
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: Listener, capture: boolean) => {
        expect(capture).toBe(true);
        heard.set(type, listener);
        added.push(type);
      },
      removeEventListener: (
        type: string,
        listener: Listener,
        capture: boolean,
      ) => {
        if (heard.get(type) === listener && capture) heard.delete(type);
      },
    });
    // The module remembers whether a tab came by itself: a fresh one a test.
    vi.resetModules();
    guard = await import("./focusGuard");
  });
  afterEach(() => vi.unstubAllGlobals());

  // A press on a tab's head leaves the focus where it was, in the AI panel's
  // box too: the terminal shown has to take it, or the user types to the
  // agent what was meant for the shell.
  it("may from anywhere when the user brought the tab there", () => {
    for (const place of [COMPOSER, inside(".cm-editor"), inside("button")]) {
      focusOn(place);
      expect(guard.shownTerminalMayTakeFocus()).toBe(true);
    }
    expect(added).toEqual([]);
  });

  // An ask answered from the AI panel closed its diff tab, the terminal under
  // it took the focus, and the message the user went on writing to the agent
  // landed in the shell.
  it("may not out of a field the user types in when the tab came by itself", () => {
    guard.tabShownUnasked();
    for (const field of [
      COMPOSER,
      inside(".cm-editor"),
      inside("input"),
      inside("[contenteditable]:not([contenteditable='false'])"),
    ]) {
      focusOn(field);
      expect(guard.shownTerminalMayTakeFocus()).toBe(false);
    }
  });

  // A control that takes no typing is not where the user writes: the terminal
  // takes the focus from it as it always did. Under the stricter rule of a
  // command that ends, one who answered with the focus on a button of the
  // panel had to press into the terminal again.
  it("may from nowhere, from a button and from a terminal's own field then", () => {
    guard.tabShownUnasked();
    for (const place of [
      null,
      body,
      inside("[data-ai-panel]", "button"),
      inside(".dv-tab"),
      inside(".xterm", "textarea"),
      inside("[data-block-input-bar]", ".cm-editor"),
    ]) {
      focusOn(place);
      expect(guard.shownTerminalMayTakeFocus()).toBe(true);
    }
  });

  it("holds while the user types to the agent and presses its buttons", () => {
    guard.tabShownUnasked();
    focusOn(COMPOSER);
    user(input(COMPOSER));
    user(input(inside("[data-ai-panel]", "button")));
    user(input(inside("[data-ai-diff]", "button")));
    // Shift alone is a capital letter or a new line, not a shortcut.
    user(input(COMPOSER, { shiftKey: true }));
    expect(guard.shownTerminalMayTakeFocus()).toBe(false);
    expect([...heard.keys()].sort()).toEqual(["keydown", "pointerdown"]);
  });

  it("ends with a press outside the agent's places", () => {
    for (const place of [
      inside(".dv-tab"),
      inside(".xterm"),
      inside("button"),
      {},
      null,
    ]) {
      guard.tabShownUnasked();
      focusOn(COMPOSER);
      expect(guard.shownTerminalMayTakeFocus()).toBe(false);
      user(input(place));
      expect(guard.shownTerminalMayTakeFocus()).toBe(true);
    }
  });

  // An agent closed its terminal in view, or its shell ended: the terminal
  // beside it took the focus, and what the user went on writing to the agent
  // landed on a command line.
  it("counts a tab closed by another hand as one that left the view unasked", () => {
    guard.tabClosedUnasked(7, 7);
    focusOn(COMPOSER);
    expect(guard.shownTerminalMayTakeFocus()).toBe(false);
    // The user's own exit leaves the focus nowhere: the next terminal takes it.
    focusOn(null);
    expect(guard.shownTerminalMayTakeFocus()).toBe(true);
    focusOn(inside(".xterm", "textarea"));
    expect(guard.shownTerminalMayTakeFocus()).toBe(true);
  });

  it("leaves a tab closed out of view alone", () => {
    guard.tabClosedUnasked(7, 3);
    focusOn(COMPOSER);
    expect(guard.shownTerminalMayTakeFocus()).toBe(true);
    expect(added).toEqual([]);
  });

  // Which closes are another hand's is wiring in the shell: an agent's close
  // of its page or terminal, a spawn given up, a page that opened too late, a
  // shell that ended, the built-in agent's close. The user's own stay plain.
  it("is told by every close that is not the user's own", () => {
    const tabs = readFileSync(
      path.join(here, "../../tabs/lib/useTabs.ts"),
      "utf8",
    );
    expect(tabs).toMatch(
      /const closeTabUnasked = useCallback\(\s+\(id: number\) => \{\s+tabClosedUnasked\(id, activeIdRef\.current\);\s+closeTab\(id\);/,
    );
    const app = readFileSync(path.join(here, "../../../app/App.tsx"), "utf8");
    for (const wired of [
      /closeTabUnasked\(externalTabId\);/,
      /closeTabUnasked\(payload\.tabId\);\s+automationTabSelection\.closed\(payload\.tabId\);/,
      /discardSpawn: \(tabId\) => closeTabUnasked\(tabId\),/,
      /closeTabUnasked\(tabId\);\s+automationTabSelection\.closed\(tabId\);/,
      /if \(all\.length === 1\) clearTabs\(\);\s+else closeTabUnasked\(tab\.id\);/,
      /closeTab: closeTabUnasked,/,
    ]) {
      expect(app).toMatch(wired);
    }
    for (const own of [
      /browserRefs\.current\.delete\(id\);\s+closeTab\(id\);/,
      /onCloseBrowserTab=\{closeTab\}/,
      /close: closeTab,/,
    ]) {
      expect(app).toMatch(own);
    }
  });

  it("ends with a shortcut, from the AI panel's box too", () => {
    for (const held of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      guard.tabShownUnasked();
      focusOn(COMPOSER);
      user(input(COMPOSER, held));
      expect(guard.shownTerminalMayTakeFocus()).toBe(true);
    }
  });

  it("listens to the user's input only while a tab is in view unasked", () => {
    expect(heard.size).toBe(0);
    guard.tabShownUnasked();
    guard.tabShownUnasked();
    expect(added.sort()).toEqual(["keydown", "pointerdown"]);
    user(input(inside(".dv-tab")));
    expect(heard.size).toBe(0);
    guard.tabShownUnasked();
    expect(heard.size).toBe(2);
  });
});
