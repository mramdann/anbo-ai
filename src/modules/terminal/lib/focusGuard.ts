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
