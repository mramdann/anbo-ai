import { describe, expect, it } from "vitest";
import type { AgentSession } from "../lib/types";
import { agentsInTabs } from "./AgentsPanel";

function session(
  leafId: number,
  tabId: number,
  startedAt: number,
): AgentSession {
  return {
    leafId,
    tabId,
    agent: "claude",
    name: `Agent ${leafId}`,
    status: "working",
    phase: "working",
    startedAt,
    lastActivityAt: startedAt,
    attentionSince: null,
  };
}

describe("agentsInTabs", () => {
  it("keeps the agents of the given tabs, oldest first", () => {
    const sessions = {
      1: session(1, 10, 300),
      2: session(2, 20, 100),
      3: session(3, 10, 200),
    };
    const rows = agentsInTabs(sessions, new Set([10]));
    expect(rows.map((row) => row.leafId)).toEqual([3, 1]);
  });

  it("orders agents started together by their pane", () => {
    const sessions = { 7: session(7, 1, 50), 4: session(4, 1, 50) };
    expect(
      agentsInTabs(sessions, new Set([1])).map((row) => row.leafId),
    ).toEqual([4, 7]);
  });
});
