export const PANEL_MIN_WIDTH = 340;
export const PANEL_MAX_WIDTH = 760;
export const PANEL_DEFAULT_WIDTH = 420;
export const PANEL_KEY_STEP = 16;
/** The open panel's width in layout pixels; unset while it is closed. */
export const PANEL_WIDTH_VAR = "--anbo-ai-panel-width";
/** A CSS length: the screen pixels the panel takes at the window's right. */
export const PANEL_SCREEN_WIDTH = `calc(var(${PANEL_WIDTH_VAR}, 0px) * var(--app-zoom, 1))`;

// What the sidebar and the workspace keep between them beside the panel.
const REST_MIN_WIDTH = 560;
const STORE_KEY = "anbo-ui-ai-panel-width";

/** The panel's width in a row `rowWidth` wide, in layout pixels. */
export function clampPanelWidth(width: number, rowWidth: number): number {
  const most = Math.max(
    PANEL_MIN_WIDTH,
    Math.min(PANEL_MAX_WIDTH, rowWidth - REST_MIN_WIDTH),
  );
  return Math.round(Math.min(most, Math.max(PANEL_MIN_WIDTH, width)));
}

/**
 * The width after the panel's left edge moved `dx` screen pixels. The pointer
 * moves in screen pixels and the panel is laid out in zoomed ones, so `scale`
 * (screen pixels per layout pixel) converts between them.
 */
export function draggedPanelWidth(
  start: number,
  dx: number,
  scale: number,
  rowWidth: number,
): number {
  return clampPanelWidth(start - dx / (scale > 0 ? scale : 1), rowWidth);
}

export function loadPanelWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(STORE_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : PANEL_DEFAULT_WIDTH;
  } catch {
    return PANEL_DEFAULT_WIDTH;
  }
}

export function savePanelWidth(width: number): void {
  try {
    window.localStorage.setItem(STORE_KEY, String(Math.round(width)));
  } catch {
    // Storage refused: the width lasts for this session only.
  }
}
