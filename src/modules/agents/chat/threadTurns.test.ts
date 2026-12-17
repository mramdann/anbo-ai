import { describe, expect, it } from "vitest";
import { applyBatch, buildTurns, type ChatItem } from "./chatItems";
import { optionWarning } from "./ThreadCards";

const user = (id: string, at: number, meta?: ChatItem["meta"]): ChatItem => ({
  id,
  kind: "user",
  text: id,
  at,
  meta,
});
const tool = (id: string, at: number): ChatItem => ({
  id,
  kind: "tool",
  text: "ls",
  tool: "Bash",
  status: "done",
  at,
});
const answer = (id: string, at: number): ChatItem => ({
  id,
  kind: "assistant",
  text: id,
  at,
});

describe("turns", () => {
  it("keeps a steer inside the turn it was read in", () => {
    const turns = buildTurns([
      user("u1", 1),
      tool("t1", 2),
      user("s1", 3, { kind: "steer" }),
      tool("t2", 4),
      answer("a1", 5),
    ]);
    expect(turns).toHaveLength(1);
    const turn = turns[0];
    if (turn.kind !== "turn") throw new Error("turn");
    expect(turn.work.map((entry) => entry.kind)).toEqual([
      "group",
      "steer",
      "group",
    ]);
    expect(turn.answer.map((item) => item.id)).toEqual(["a1"]);
  });

  it("shows a branch change after its turn instead of cutting it", () => {
    const turns = buildTurns([
      user("u1", 1),
      tool("t1", 2),
      {
        id: "b1",
        kind: "note",
        text: "Branch changed from main to x",
        at: 3,
        meta: { kind: "branch", from: "main", to: "x" },
      },
      answer("a1", 4),
    ]);
    expect(turns.map((turn) => turn.kind)).toEqual(["turn", "note"]);
  });

  it("marks a stopped turn the next message cut off", () => {
    const turns = buildTurns([
      user("u1", 1_000),
      tool("t1", 2_000),
      { id: "x", kind: "note", text: "", at: 3_000, meta: { kind: "stopped" } },
      user("u2", 5_000),
      answer("a2", 6_000),
    ]);
    const first = turns[0];
    if (first.kind !== "turn") throw new Error("turn");
    expect(first.cutOff).toBe(true);
  });
});

describe("thread info", () => {
  it("keeps the info until a batch brings new info", () => {
    const info = { prs: [], derivedFrom: [], queued: ["later"] };
    const list = applyBatch(
      { items: [], truncated: false },
      { reset: true, truncated: false, items: [], info },
    );
    expect(list.info).toBe(info);
    const next = applyBatch(list, {
      reset: false,
      truncated: false,
      items: [answer("a", 1)],
    });
    expect(next.info).toBe(info);
  });
});

describe("option warnings", () => {
  it("warns about options that last beyond this once", () => {
    expect(
      optionWarning("Yes, and don't ask again for this session", "Claude"),
    ).toBe("From now on Claude does this without asking for this session.");
    expect(optionWarning("Yes", "Claude")).toBeNull();
    expect(optionWarning("Yes, bypass permissions", "Claude")).toBe(
      "Claude will run everything without asking.",
    );
  });
});
