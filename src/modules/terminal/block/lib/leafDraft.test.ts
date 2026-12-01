import { describe, expect, it } from "vitest";
import { draftOnLeave } from "./leafDraft";

describe("a Blocks terminal's unsent command", () => {
  it("is the editor's text while the editor is there", () => {
    expect(draftOnLeave("echo now", "echo before")).toBe("echo now");
    expect(draftOnLeave("", "echo before")).toBe("");
  });

  // Another kind of tab in front (an editor, a browser, the AI diff tab of a
  // pending approval) unmounts the bar, and the editor goes first: the draft
  // was then saved as empty.
  it("is what was last typed when the editor is gone already", () => {
    expect(draftOnLeave(undefined, "echo half")).toBe("echo half");
    expect(draftOnLeave(undefined, "")).toBe("");
  });
});
