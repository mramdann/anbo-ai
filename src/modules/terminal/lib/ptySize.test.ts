import { describe, expect, it } from "vitest";
import {
  focusReportHeldBack,
  heldPtySize,
  holdPtySize,
  releasePtySize,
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
