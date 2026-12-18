/**
 * Who sizes a terminal that two screens show (round 186): Anbo's window and
 * a paired device's page share one PTY, and the screen used last (typed in
 * or focused) gives it its size. While another screen's size is held here,
 * this screen draws the terminal at that size instead of fitting its pane,
 * and leaves the PTY's size alone until it is used again.
 */
export type PtySize = { cols: number; rows: number };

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

/** This screen is used again: true when it had been following another. */
export function releasePtySize(ptyId: number): boolean {
  return held.delete(ptyId);
}

/** The terminals redraw at a held size (useTerminalSession). */
export function onPtySizeHeld(listener: (ptyId: number) => void): void {
  heldListener = listener;
}

/** Remote access hears this screen size a PTY, to tell the other screens. */
export function onPtySizeTaken(
  listener: ((ptyId: number, size: PtySize) => void) | null,
): void {
  takenListener = listener;
}

export function ptySizeTaken(ptyId: number, size: PtySize): void {
  takenListener?.(ptyId, size);
}
