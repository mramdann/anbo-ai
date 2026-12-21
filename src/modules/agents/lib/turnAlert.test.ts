import { describe, expect, it } from "vitest";
import { turnAlert } from "./turnAlert";
import type { AgentSession } from "./types";

const session = (fields: Partial<AgentSession>): AgentSession => ({
  leafId: 1,
  tabId: 2,
  agent: "claude",
  name: "Ezra",
  status: "working",
  phase: "working",
  startedAt: 0,
  lastActivityAt: 0,
  attentionSince: null,
  turnStartedAt: null,
  background: null,
  ...fields,
});

describe("turnAlert", () => {
  const working = session({ turnStartedAt: 1_000 });
  const finished = session({
    status: "waiting",
    phase: "finished",
    lastActivityAt: 5_000,
  });

  it("says a turn finished, and how long it took", () => {
    expect(turnAlert(working, finished)).toEqual({
      kind: "finished",
      durationMs: 4_000,
    });
  });

  it("says an agent asks", () => {
    const asks = session({ status: "waiting", phase: "attention" });
    expect(turnAlert(working, asks)?.kind).toBe("attention");
    expect(turnAlert(asks, asks)).toBeNull();
  });

  it("is quiet for an agent that only became ready", () => {
    expect(turnAlert(session({}), finished)).toBeNull();
  });

  it("is quiet for what a page sees first when it opens", () => {
    expect(turnAlert(undefined, finished)).toBeNull();
    expect(turnAlert(finished, working)).toBeNull();
  });
});
