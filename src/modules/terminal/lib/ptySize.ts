/**
 * Who sizes a terminal that two screens show (round 186): Anbo's window and
 * a paired device's page share one PTY, and the screen used last (typed in
 * or focused) gives it its size. While another screen's size is held here,
 * this screen draws the terminal at that size instead of fitting its pane,
 * and leaves the PTY's size alone until it is used again.
 */
export type PtySize = { cols: number; rows: number };

/** The least size of a terminal behind its thread (round 206): the size a PTY
 *  starts with. */
const COVERED_LEAST: PtySize = { cols: 80, rows: 24 };

/**
 * The size of a terminal its thread covers. Nobody sees it there, but the CLI
 * draws in it and Anbo reads what it drew. In a pane 17 columns wide Claude
 * scrolled a long message inside its own box, so Anbo saw only a part of it
 * and took it back as not typed.
 */
export function coveredSize(pane: PtySize): PtySize {
  return {
    cols: Math.max(pane.cols, COVERED_LEAST.cols),
    rows: Math.max(pane.rows, COVERED_LEAST.rows),
  };
}

const held = new Map<number, PtySize>();
let heldListener: ((ptyId: number) => void) | null = null;
let takenListener: ((ptyId: number, size: PtySize) => void) | null = null;

/** Another screen sized the PTY: this screen follows until it is used. */
export function holdPtySize(ptyId: number, size: PtySize): void {
  held.set(ptyId, size);
  heldListener?.(ptyId);
}

export function heldPtySize(ptyId: number): PtySize | null {
  return held.get(ptyId) ?? null;
}

/** A message this short can be read back in the narrowest of terminals. */
const SHORT_MESSAGE = 60;

/**
 * The size a terminal needs before a message is typed into it, or null when
 * the one it has will do. In the 17 columns a phone gave it, a long message
 * cannot be read back (coveredSize) and was refused. A phone that still shows
 * the terminal gives it its size again with the next use.
 */
export function roomToType(ptyId: number, message: string): PtySize | null {
  const size = held.get(ptyId);
  if (!size || message.length <= SHORT_MESSAGE) return null;
  const room = coveredSize(size);
  return room.cols === size.cols && room.rows === size.rows ? null : room;
}

/** This screen is used again: true when it had been following another. */
export function releasePtySize(ptyId: number): boolean {
  return held.delete(ptyId);
}

// What xterm sends for ?1004h: the terminal has the focus, or lost it.
const FOCUS_REPORT = /^\x1b\[[IO]$/;

export function isFocusReport(data: string): boolean {
  return FOCUS_REPORT.test(data);
}

/**
 * Whether this screen keeps a focus report to itself. Both screens hear a
 * program ask, and one would say "focused" while the other says "not".
 * OpenCode asks again at each change, so the two never stopped (round 190:
 * 36 reports a second). The screen that sizes the terminal speaks for it.
 */
export function focusReportHeldBack(ptyId: number, data: string): boolean {
  return held.has(ptyId) && isFocusReport(data);
}

/** How much smaller a terminal of another screen's size is drawn, so that all
 *  of it shows in this pane (round 191: a page showed its top left only). */
export function heldScale(
  pane: { clientWidth: number; clientHeight: number },
  drawn: { offsetWidth: number; offsetHeight: number },
): number {
  if (!pane.clientWidth || !pane.clientHeight) return 1;
  const by = Math.min(
    pane.clientWidth / drawn.offsetWidth,
    pane.clientHeight / drawn.offsetHeight,
  );
  return by > 0 && by < 1 ? by : 1;
}

/** The terminals redraw at a held size (useTerminalSession). */
export function onPtySizeHeld(listener: (ptyId: number) => void): void {
  heldListener = listener;
}

/** Remote access hears this screen size a PTY, to tell the other screens: Anbo
 *  its pages (host.ts), a page Anbo (devicePty.ts). */
export function onPtySizeTaken(
  listener: ((ptyId: number, size: PtySize) => void) | null,
): void {
  takenListener = listener;
}

export function ptySizeTaken(ptyId: number, size: PtySize): void {
  takenListener?.(ptyId, size);
}
