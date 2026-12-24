import { describe, expect, it } from "vitest";
import {
  coveredSize,
  focusReportHeldBack,
  heldPtySize,
  heldScale,
  holdPtySize,
  releasePtySize,
  roomToType,
} from "./ptySize";

describe("who speaks for a shared terminal's focus", () => {
  it("is the screen that sizes it, not the one that follows", () => {
    expect(focusReportHeldBack(7, "\x1b[O")).toBe(false);
    holdPtySize(7, { cols: 80, rows: 24 });
    expect(focusReportHeldBack(7, "\x1b[O")).toBe(true);
    expect(focusReportHeldBack(7, "\x1b[I")).toBe(true);
    expect(focusReportHeldBack(8, "\x1b[I")).toBe(false);
    expect(releasePtySize(7)).toBe(true);
    expect(focusReportHeldBack(7, "\x1b[I")).toBe(false);
  });

  it("lets keys and other answers through while following", () => {
    holdPtySize(9, { cols: 80, rows: 24 });
    for (const data of ["a", "\x1b[A", "\x1b[1;1R", "\x1b[Is", "I"]) {
      expect(focusReportHeldBack(9, data)).toBe(false);
    }
    expect(heldPtySize(9)).toEqual({ cols: 80, rows: 24 });
  });
});

describe("a terminal behind its thread", () => {
  it("is never smaller than a PTY starts, whatever its pane", () => {
    expect(coveredSize({ cols: 17, rows: 45 })).toEqual({ cols: 80, rows: 45 });
    expect(coveredSize({ cols: 120, rows: 9 })).toEqual({
      cols: 120,
      rows: 24,
    });
    expect(coveredSize({ cols: 119, rows: 35 })).toEqual({
      cols: 119,
      rows: 35,
    });
  });
});

describe("the size a phone gave a terminal", () => {
  it("gives way before a long message is typed", () => {
    const long = "a message too long to be read back in it ".repeat(4);
    expect(roomToType(21, long)).toBeNull();
    holdPtySize(21, { cols: 17, rows: 27 });
    expect(roomToType(21, "/clear")).toBeNull();
    expect(roomToType(21, long)).toEqual({ cols: 80, rows: 27 });
    holdPtySize(21, { cols: 100, rows: 30 });
    expect(roomToType(21, long)).toBeNull();
    releasePtySize(21);
  });
});

describe("a terminal sized by another screen", () => {
  const pane = { clientWidth: 1000, clientHeight: 600 };
  it("is drawn small enough for all of it to show", () => {
    const scale = (offsetWidth: number, offsetHeight: number) =>
      heldScale(pane, { offsetWidth, offsetHeight });
    expect(scale(2000, 600)).toBe(0.5);
    expect(scale(1000, 800)).toBe(0.75);
    // One that fits is left as it is, never blown up.
    expect(scale(400, 300)).toBe(1);
    expect(scale(1000, 600)).toBe(1);
  });

  it("is left alone while its size or its pane's is not known", () => {
    expect(heldScale(pane, { offsetWidth: 0, offsetHeight: 0 })).toBe(1);
    expect(
      heldScale(
        { clientWidth: 0, clientHeight: 0 },
        { offsetWidth: 900, offsetHeight: 500 },
      ),
    ).toBe(1);
  });
});
