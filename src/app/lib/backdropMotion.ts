/** How long the backdrop keeps moving after the pointer last moved. */
export const BACKDROP_IDLE_MS = 30_000;
const ASK_EVERY_MS = 1_000;

type Host = {
  /** Anbo's window is shown and the user is in it, by the last word. */
  watched: () => boolean;
  /** Asks again where the user is; a change comes back through `presence`. */
  ask: () => void;
  now: () => number;
  /** Starts the frame loop; nothing while it runs. */
  run: () => void;
  halt: () => void;
};

/**
 * The launch screen's backdrop moves only while the user is in Anbo's window
 * and the pointer moved in the last half minute: its canvas, the size of the
 * workspace, cost 13 to 15% of a core at rest (round 142).
 */
export function backdropMotion(host: Host) {
  let moved = host.now();
  let asked = Number.NEGATIVE_INFINITY;
  return {
    /** Asked by the loop before each next frame. */
    awake: () => host.watched() && host.now() - moved <= BACKDROP_IDLE_MS,
    /** The pointer moved over the window. */
    pointer() {
      moved = host.now();
      if (host.watched()) return host.run();
      // The foreground watch can miss the user coming in: their pointer asks.
      if (moved - asked < ASK_EVERY_MS) return;
      asked = moved;
      host.ask();
    },
    /** The user came into the window or left it, or it was shown or hidden. */
    presence() {
      if (!host.watched()) return host.halt();
      moved = host.now();
      host.run();
    },
  };
}
