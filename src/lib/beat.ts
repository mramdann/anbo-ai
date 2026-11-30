/** On an indicator the shared beat holds at its low level. */
export const BEAT_ATTRIBUTE = "data-beat";
/** On an element whose animation runs one pass at a time: "a" or "b". */
export const PASS_ATTRIBUTE = "data-pass";
/** A beat stays this long at each of its two levels. */
const BEAT_MS = 1000;

type Marked = Pick<Element, "setAttribute" | "removeAttribute">;

const beating = new Set<Marked>();
let low = false;
let beatTimer: ReturnType<typeof setInterval> | undefined;

function show(element: Marked) {
  if (low) element.setAttribute(BEAT_ATTRIBUTE, "low");
  else element.removeAttribute(BEAT_ATTRIBUTE);
}

/**
 * A ref for an indicator that beats: two levels, switched once a second by one
 * timer for all of them, so the window draws one frame a second however many
 * show. A pulse by an animation that never ends drew it at the display rate:
 * a working agent's 6 px badge cost about 3% of a core in the renderer and 7%
 * over all of the app's processes (round 111). The timer runs only while
 * something beats.
 */
export function joinBeat(element: Marked | null) {
  if (!element) return;
  beating.add(element);
  show(element);
  beatTimer ??= setInterval(() => {
    low = !low;
    for (const member of beating) show(member);
  }, BEAT_MS);
  return () => {
    beating.delete(element);
    element.removeAttribute(BEAT_ATTRIBUTE);
    if (beating.size > 0) return;
    clearInterval(beatTimer);
    beatTimer = undefined;
    low = false;
  };
}

/** On a spinner that turns in steps: the place it stands at, 0 to 7. */
export const TURN_ATTRIBUTE = "data-turn";
const TURN_PLACES = 8;
/** Eight places a second: one turn a second, as the rotation it replaces. */
const TURN_MS = 125;

const turning = new Set<Marked>();
let place = 0;
let turnTimer: ReturnType<typeof setInterval> | undefined;

/**
 * A ref for a spinner that turns in steps: eight places, moved on by one timer
 * for all of them, so every spinner changes in the same frame and the window
 * draws eight frames a second however many turn. A rotation by an animation
 * that never ends drew it at the display rate: where the page is drawn in
 * software, the working AI's three spinners of 10 to 16 px cost 32 to 41% of a
 * core over all of the app's processes, and 8 to 9% in steps (round 141). The
 * timer runs only while something turns.
 */
export function joinTurn(element: Marked | null) {
  if (!element) return;
  turning.add(element);
  element.setAttribute(TURN_ATTRIBUTE, String(place));
  turnTimer ??= setInterval(() => {
    place = (place + 1) % TURN_PLACES;
    for (const member of turning) {
      member.setAttribute(TURN_ATTRIBUTE, String(place));
    }
  }, TURN_MS);
  return () => {
    turning.delete(element);
    element.removeAttribute(TURN_ATTRIBUTE);
    if (turning.size > 0) return;
    clearInterval(turnTimer);
    turnTimer = undefined;
    place = 0;
  };
}

/**
 * A ref for an element whose animation runs one pass now and one every
 * `everyMs` after. The mark flips between two values that name the same
 * keyframes twice, which starts the animation over; between passes nothing
 * animates. One animation that never ends keeps the renderer drawing at the
 * display rate through the rests in its own keyframes (round 110).
 */
export function passesEvery(everyMs: number) {
  return (element: Marked | null) => {
    if (!element) return;
    let pass = "b";
    const run = () => {
      pass = pass === "a" ? "b" : "a";
      element.setAttribute(PASS_ATTRIBUTE, pass);
    };
    run();
    const timer = setInterval(run, everyMs);
    return () => {
      clearInterval(timer);
      element.removeAttribute(PASS_ATTRIBUTE);
    };
  };
}
