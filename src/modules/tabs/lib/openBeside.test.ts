import { describe, expect, it } from "vitest";
import { openNextBeside, takeOpenBeside } from "./openBeside";

describe("openBeside", () => {
  it("holds one ask for the file named, once, for a short while", () => {
    openNextBeside("D:/w/a.md", 12, 1000);
    expect(takeOpenBeside("D:/w/b.md", 1100)).toBeNull();
    expect(takeOpenBeside("D:/w/a.md", 1200)).toEqual({ leaf: 12 });
    expect(takeOpenBeside("D:/w/a.md", 1300)).toBeNull();
    openNextBeside("D:/w/a.md", null, 2000);
    expect(takeOpenBeside("D:/w/a.md", 6000)).toBeNull();
  });
});
