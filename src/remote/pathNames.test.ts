import { describe, expect, it } from "vitest";
import { joinPath, pathName } from "./pathNames";

describe("the computer's paths on a device's page", () => {
  it("are joined the computer's way", () => {
    expect(joinPath("C:\\", "Users")).toBe("C:\\Users");
    expect(joinPath("C:\\Users", "Ana")).toBe("C:\\Users\\Ana");
    expect(joinPath("\\\\nas\\share", "app")).toBe("\\\\nas\\share\\app");
    expect(joinPath("/", "home")).toBe("/home");
    expect(joinPath("/home/ana", "a\\b")).toBe("/home/ana/a\\b");
  });

  it("are named by their last part", () => {
    expect(pathName("C:\\Users\\Ana")).toBe("Ana");
    expect(pathName("C:\\")).toBe("C:\\");
    expect(pathName("/home/ana")).toBe("ana");
    expect(pathName("/")).toBe("/");
  });
});
