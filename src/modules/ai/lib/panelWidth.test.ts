import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clampPanelWidth,
  draggedPanelWidth,
  loadPanelWidth,
  PANEL_DEFAULT_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  savePanelWidth,
} from "./panelWidth";

describe("clampPanelWidth", () => {
  it("keeps a width that fits", () => {
    expect(clampPanelWidth(420, 1920)).toBe(420);
  });

  it("never goes under the minimum or over the maximum", () => {
    expect(clampPanelWidth(10, 1920)).toBe(PANEL_MIN_WIDTH);
    expect(clampPanelWidth(5000, 4000)).toBe(PANEL_MAX_WIDTH);
  });

  it("leaves the sidebar and the workspace their room in a narrow row", () => {
    expect(clampPanelWidth(700, 1100)).toBe(540);
  });

  it("keeps its minimum when the row is too narrow for both", () => {
    expect(clampPanelWidth(700, 600)).toBe(PANEL_MIN_WIDTH);
  });

  it("gives back a wide choice once the row is wide again", () => {
    const chosen = 700;
    expect(clampPanelWidth(chosen, 1000)).toBe(440);
    expect(clampPanelWidth(chosen, 1920)).toBe(chosen);
  });

  it("answers whole pixels", () => {
    expect(clampPanelWidth(400.6, 1920)).toBe(401);
  });
});

describe("draggedPanelWidth", () => {
  it("widens as the left edge moves left and narrows as it moves right", () => {
    expect(draggedPanelWidth(420, -80, 1, 1920)).toBe(500);
    expect(draggedPanelWidth(420, 60, 1, 1920)).toBe(360);
  });

  it("converts the pointer's screen pixels at the content zoom", () => {
    expect(draggedPanelWidth(420, -80, 2, 1920)).toBe(460);
    expect(draggedPanelWidth(420, -80, 0.5, 1920)).toBe(580);
  });

  it("stops at the limits however far the pointer goes", () => {
    expect(draggedPanelWidth(420, 900, 1, 1920)).toBe(PANEL_MIN_WIDTH);
    expect(draggedPanelWidth(420, -2000, 1, 1920)).toBe(PANEL_MAX_WIDTH);
  });

  it("treats a scale it cannot use as no zoom", () => {
    expect(draggedPanelWidth(420, -40, 0, 1920)).toBe(460);
  });
});

describe("the stored width", () => {
  afterEach(() => vi.unstubAllGlobals());

  const withStorage = (initial: Record<string, string>) => {
    const items = new Map(Object.entries(initial));
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
      },
    });
    return items;
  };

  it("is the default until one was saved", () => {
    withStorage({});
    expect(loadPanelWidth()).toBe(PANEL_DEFAULT_WIDTH);
  });

  it("comes back as it was saved", () => {
    withStorage({});
    savePanelWidth(512.4);
    expect(loadPanelWidth()).toBe(512);
  });

  it("ignores an entry that is not a width", () => {
    withStorage({ "anbo-ui-ai-panel-width": "wide" });
    expect(loadPanelWidth()).toBe(PANEL_DEFAULT_WIDTH);
    withStorage({ "anbo-ui-ai-panel-width": "-20" });
    expect(loadPanelWidth()).toBe(PANEL_DEFAULT_WIDTH);
  });

  it("falls back to the default where storage is refused", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("refused");
        },
        setItem: () => {
          throw new Error("refused");
        },
      },
    });
    expect(() => savePanelWidth(500)).not.toThrow();
    expect(loadPanelWidth()).toBe(PANEL_DEFAULT_WIDTH);
  });
});
