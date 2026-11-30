import { beforeEach, describe, expect, it } from "vitest";
import { useChatStore } from "./chatStore";

describe("the AI panel's state", () => {
  beforeEach(() => {
    useChatStore.setState({
      panelOpen: false,
      focusSignal: 0,
      focusPending: false,
      pendingPrefill: null,
      pendingSelections: [],
    });
  });

  it("opens at a focus request and hands the focus over once", () => {
    const store = useChatStore.getState();
    store.focusInput("Explain the last error");

    expect(useChatStore.getState().panelOpen).toBe(true);
    expect(useChatStore.getState().focusSignal).toBe(1);
    expect(useChatStore.getState().pendingPrefill).toBe(
      "Explain the last error",
    );
    // The composer mounts after the panel opened and takes what was asked.
    expect(store.takeFocus()).toBe(true);
    expect(store.takeFocus()).toBe(false);
  });

  it("opens for a pending approval without asking for the focus", () => {
    const store = useChatStore.getState();
    store.openPanel();

    expect(useChatStore.getState().panelOpen).toBe(true);
    // Whoever is typing in a terminal keeps typing there.
    expect(store.takeFocus()).toBe(false);
  });

  it("forgets a focus request when the panel is closed before it was taken", () => {
    const store = useChatStore.getState();
    store.focusInput(null);
    store.closePanel();
    store.openPanel();

    expect(store.takeFocus()).toBe(false);
  });

  it("opens and asks for the focus when a selection is attached", () => {
    const store = useChatStore.getState();
    store.attachSelection("  cargo test failed  ", "terminal");

    const state = useChatStore.getState();
    expect(state.panelOpen).toBe(true);
    expect(state.pendingSelections.map((one) => one.text)).toEqual([
      "cargo test failed",
    ]);
    expect(store.takeFocus()).toBe(true);
  });
});
