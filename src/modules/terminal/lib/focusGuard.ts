/**
 * Whether a terminal may take the keyboard focus by itself, as a Blocks
 * terminal does when its command ends: only while the focus is in a terminal,
 * in the Blocks command input, or nowhere. Anywhere else the user put it
 * there (the AI panel, an editor, the file tree) and keeps it.
 */
export function terminalMayTakeFocus(): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  return active.closest(".xterm, [data-block-input-bar]") !== null;
}

/** Where keys land: a terminal, the Blocks command line, an editor, a field. */
export const TYPING =
  ".xterm, [data-block-input-bar], .cm-editor, input, textarea, [contenteditable]:not([contenteditable='false'])";

// The agent's own places: a key or press there never asks for another tab.
const AGENTS = "[data-ai-panel], [data-ai-diff]";

// Whether the tab in view came there without the user asking for it.
let unasked = false;

// The user's next shortcut, or key or press outside the agent's places, may
// ask for a tab: what comes into view after it is theirs again.
function onOwnInput(event: Event): void {
  const { ctrlKey, metaKey, altKey, target } = event as KeyboardEvent;
  const place = target as { closest?: (selector: string) => unknown } | null;
  if (!(ctrlKey || metaKey || altKey) && place?.closest?.(AGENTS)) return;
  unasked = false;
  window.removeEventListener("keydown", onOwnInput, true);
  window.removeEventListener("pointerdown", onOwnInput, true);
}

/**
 * A tab came into view by itself: an ask was answered and its diff tab closed
 * over it. Holds until the user's next input that can ask for a tab.
 */
export function tabShownUnasked(): void {
  if (unasked) return;
  unasked = true;
  window.addEventListener("keydown", onOwnInput, true);
  window.addEventListener("pointerdown", onOwnInput, true);
}

/**
 * A tab went away without the user closing it: an agent closed its page or
 * its terminal, or a shell ended. When it was the tab in view, the one that
 * takes its place came there by itself.
 */
export function tabClosedUnasked(closedId: number, inViewId: number): void {
  if (closedId === inViewId) tabShownUnasked();
}

/**
 * Whether a terminal may take the focus as its tab comes into view. Always
 * when the user brought the tab there: a press on a tab's head leaves the
 * focus where it was, in the AI panel's box too. A tab that came by itself
 * does not take it out of a field the user types in: what they write to the
 * agent went to the shell.
 */
export function shownTerminalMayTakeFocus(): boolean {
  if (!unasked || !document.activeElement?.closest(TYPING)) return true;
  return terminalMayTakeFocus();
}
