import { describe, expect, it } from "vitest";
import { ago, countdown } from "./remoteShared";

describe("remote lists", () => {
  it("says how long ago, never in the future", () => {
    const now = 10_000_000;
    expect(ago(now + 5_000, now)).toBe("just now");
    expect(ago(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(ago(now - 3 * 3_600_000, now)).toBe("3 h ago");
  });

  it("counts a code down to zero and not past it", () => {
    expect(countdown(545_900)).toBe("9:05");
    expect(countdown(600_000)).toBe("10:00");
    expect(countdown(-1)).toBe("0:00");
  });
});
