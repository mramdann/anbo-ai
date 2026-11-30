import { afterEach, describe, expect, it, vi } from "vitest";
import { terminalMayTakeFocus } from "./focusGuard";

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
