import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BACKDROP_IDLE_MS, backdropMotion } from "./backdropMotion";

function host({ watched = true } = {}) {
  const state = { watched, now: 1_000, runs: 0, halts: 0, asks: 0 };
  const motion = backdropMotion({
    watched: () => state.watched,
    ask: () => {
      state.asks += 1;
    },
    now: () => state.now,
    run: () => {
      state.runs += 1;
    },
    halt: () => {
      state.halts += 1;
    },
  });
  return { state, motion };
}

describe("backdropMotion", () => {
  it("is awake for half a minute after the pointer moved, and no longer", () => {
    const { state, motion } = host();
    expect(motion.awake()).toBe(true);

    state.now += BACKDROP_IDLE_MS;
    expect(motion.awake()).toBe(true);
    state.now += 1;
    expect(motion.awake()).toBe(false);
  });

  it("starts the loop again when the pointer moves", () => {
    const { state, motion } = host();
    state.now += BACKDROP_IDLE_MS + 5_000;
    expect(motion.awake()).toBe(false);

    motion.pointer();
    expect([state.runs, state.asks]).toEqual([1, 0]);
    expect(motion.awake()).toBe(true);
    state.now += BACKDROP_IDLE_MS + 1;
    expect(motion.awake()).toBe(false);
  });

  it("stands still while the user is not in the window, whatever the pointer does", () => {
    const { state, motion } = host({ watched: false });
    expect(motion.awake()).toBe(false);

    motion.pointer();
    expect(state.runs).toBe(0);
    expect(motion.awake()).toBe(false);
  });

  // The foreground watch does not hear every change: a user it missed coming
  // in would look at a backdrop that never moves again.
  it("asks where the user is when the pointer moves over a window not known to be theirs, once a second at most", () => {
    const { state, motion } = host({ watched: false });
    motion.pointer();
    state.now += 400;
    motion.pointer();
    expect(state.asks).toBe(1);

    state.now += 600;
    motion.pointer();
    expect(state.asks).toBe(2);
    expect(state.runs).toBe(0);
  });

  it("halts when the user leaves and starts with a new half minute when they are back", () => {
    const { state, motion } = host();
    state.now += BACKDROP_IDLE_MS - 1_000;

    state.watched = false;
    motion.presence();
    expect([state.halts, state.runs]).toEqual([1, 0]);
    expect(motion.awake()).toBe(false);

    state.now += 600_000;
    state.watched = true;
    motion.presence();
    expect([state.halts, state.runs]).toEqual([1, 1]);
    expect(motion.awake()).toBe(true);
    state.now += BACKDROP_IDLE_MS;
    expect(motion.awake()).toBe(true);
  });
});

describe("the launch screen's backdrop", () => {
  const source = readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../components/WorkspaceConstellation.tsx",
    ),
    "utf8",
  );

  it("asks before every next frame, so a loop left alone ends by itself", () => {
    expect(source).toContain("if (motion.awake()) queueFrame();");
    expect(source.match(/queueFrame\(\);/g)).toHaveLength(1);
  });

  // In a window that came in front without a click the page's own focus stays
  // false, and behind another app it can stay true: Windows is asked.
  it("takes where the user is from the foreground watch, not from the page's focus", () => {
    expect(source).toContain('invoke<WindowFront>("browser_external_front")');
    expect(source).toContain('listen<WindowFront>("anbo:window-front"');
    expect(source).toContain("!document.hidden && front.current()");
    expect(source).not.toContain("hasFocus");
  });

  it("hears the window and the pointer, and lets go of them", () => {
    for (const [target, event] of [
      ["document", "visibilitychange"],
      ["window", "focus"],
      ["window", "blur"],
      ["window", "pointermove"],
    ]) {
      expect(source).toContain(`${target}.addEventListener("${event}"`);
      expect(source).toContain(`${target}.removeEventListener("${event}"`);
    }
    expect(source).toContain("unlistenFront?.();");
  });

  // A canvas that changes size is cleared: at rest no frame would fill it.
  it("draws the still picture again when its size changes at rest", () => {
    expect(source).toMatch(
      /resize\(\);\s*if \(!animationFrame && !frameTimer\) draw\(neighbors\(\)\);/,
    );
  });
});
