import { describe, expect, it } from "vitest";
import { clearCommand, isClearCommand } from "./freshSession";

describe("a fresh session", () => {
  it("starts with the command that asks nothing", () => {
    // Codex 0.179's /new asks where to run in a Git folder, and the message
    // sent after it met that question.
    expect(clearCommand("codex")).toBe("/clear");
    expect(clearCommand("claude")).toBe("/clear");
    expect(clearCommand("antigravity")).toBe("/clear");
    expect(clearCommand("opencode")).toBe("/new");
  });

  it("is what /new and /clear ask for, alone", () => {
    for (const text of ["/new", "/clear", " /new "])
      expect(isClearCommand("codex", text)).toBe(true);
    expect(isClearCommand("codex", "/new thread")).toBe(false);
    expect(isClearCommand("codex", "/reset")).toBe(false);
    expect(isClearCommand("claude", "/reset")).toBe(true);
    expect(isClearCommand("opencode", "/new")).toBe(true);
    expect(isClearCommand("opencode", "/clear")).toBe(false);
  });
});
