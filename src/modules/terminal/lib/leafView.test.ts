import { describe, expect, it } from "vitest";
import { showsThread, threadAgent } from "./leafView";

describe("showsThread", () => {
  const claude = { agent: "claude", command: "claude" } as const;

  it("shows Claude and Codex as threads before their first message", () => {
    expect(threadAgent(claude)).toBe(true);
    expect(threadAgent({ agent: "codex", command: "codex" })).toBe(true);
    expect(showsThread("threads", claude, false, false)).toBe(true);
  });

  it("keeps other agents, private tabs and Code mode in the terminal", () => {
    expect(threadAgent({ agent: "opencode", command: "opencode" })).toBe(true);
    expect(threadAgent({ agent: "antigravity", command: "agy" })).toBe(true);
    expect(threadAgent({ agent: "kimi", command: "kimi" })).toBe(false);
    expect(threadAgent(undefined)).toBe(false);
    expect(showsThread("code", claude, false, false)).toBe(false);
    expect(showsThread("threads", claude, true, false)).toBe(false);
    expect(showsThread("threads", claude, false, true)).toBe(false);
  });
});
