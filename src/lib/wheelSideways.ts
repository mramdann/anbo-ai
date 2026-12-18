/** Pixels one wheel line moves a strip, as Chromium scrolls a line. */
const LINE_PX = 40;

type WheelLike = Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode">;

/** How far an up-and-down wheel turn moves a strip sideways, in pixels, or 0
 *  when the browser should have the turn: a sideways turn (a touchpad swipe,
 *  Shift+wheel) already scrolls a strip wider than its box. */
export function sidewaysWheelDelta(
  event: WheelLike,
  pageWidth: number,
): number {
  if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return 0;
  if (event.deltaMode === 1) return event.deltaY * LINE_PX;
  if (event.deltaMode === 2) return event.deltaY * pageWidth;
  return event.deltaY;
}

/** Lets the mouse wheel scroll a strip of tabs that is wider than its box,
 *  as the up-and-down wheel alone moves nothing sideways. The listener sits
 *  on the strip only, so the wheel elsewhere (a terminal, an editor) keeps
 *  scrolling without waiting for it. Returns the clean-up. */
export function scrollSidewaysOnWheel(strip: HTMLElement): () => void {
  const onWheel = (event: WheelEvent) => {
    // Ctrl+wheel zooms; leave it to the zoom.
    if (event.ctrlKey) return;
    const room = strip.scrollWidth - strip.clientWidth;
    if (room <= 0) return;
    const delta = sidewaysWheelDelta(event, strip.clientWidth);
    if (delta === 0) return;
    const next = Math.min(room, Math.max(0, strip.scrollLeft + delta));
    if (next === strip.scrollLeft) return;
    event.preventDefault();
    strip.scrollLeft = next;
  };
  strip.addEventListener("wheel", onWheel, { passive: false });
  return () => strip.removeEventListener("wheel", onWheel);
}
