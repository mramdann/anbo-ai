import { describe, expect, it } from "vitest";
import {
  bridgedSessions,
  localAgentStatus,
  runNotices,
} from "./sessionRuns";

describe("several conversations at work", () => {
  it("keeps a bridge for every conversation at work, shown or not", () => {
    const ids = bridgedSessions("shown", {
      a: "thinking",
      b: "awaiting-approval",
      c: "streaming",
      failed: "error",
      shown: "streaming",
    });

    // A failed run has nothing left to follow; the shown one is listed once.
    expect(ids).toEqual(["shown", "a", "b", "c"]);
    expect(bridgedSessions(null, {})).toEqual([]);
    expect(bridgedSessions("idle-one", {})).toEqual(["idle-one"]);
  });

  it("says the agent waits as long as one conversation waits", () => {
    expect(localAgentStatus({})).toBeNull();
    expect(localAgentStatus({ a: "error" })).toBeNull();
    expect(localAgentStatus({ a: "thinking", b: "streaming" })).toBe("working");
    expect(localAgentStatus({ a: "thinking", b: "awaiting-approval" })).toBe(
      "waiting",
    );
  });

  it("tells of each conversation's own change and of nothing else", () => {
    const notices = runNotices(
      { a: "thinking", b: "streaming", c: "streaming", d: "awaiting-approval" },
      { a: "awaiting-approval", c: "error", d: "awaiting-approval", e: "thinking" },
    );

    expect(notices).toEqual([
      { id: "a", kind: "attention" },
      { id: "b", kind: "finished" },
      { id: "c", kind: "error" },
    ]);
  });

  it("does not call a run finished because another conversation is shown", () => {
    // Showing another conversation changes no conversation's status: the
    // notice once followed the one status of the conversation shown.
    const statuses = { a: "streaming", b: "awaiting-approval" } as const;

    expect(runNotices(statuses, { ...statuses })).toEqual([]);
    // A failed run that was looked at and left goes quietly.
    expect(runNotices({ a: "error" }, {})).toEqual([]);
  });

  it("does not call a run finished in the moment after an answer", () => {
    // Answered, the conversation is idle until its next request starts.
    expect(runNotices({ a: "awaiting-approval" }, {})).toEqual([]);
    expect(runNotices({}, { a: "thinking" })).toEqual([]);
    expect(runNotices({ a: "streaming" }, {})).toEqual([
      { id: "a", kind: "finished" },
    ]);
  });
});
