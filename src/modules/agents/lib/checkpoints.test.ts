import { describe, expect, it } from "vitest";
import {
  type Checkpoint,
  instanceFor,
  instancesOf,
  numstatTotals,
  threadCheckpoints,
  turnCheckpoints,
} from "./checkpoints";

const cp = (
  at: number,
  kind: Checkpoint["kind"],
  extra: Partial<Checkpoint> = {},
): Checkpoint => ({
  id: `${at}-${kind}`,
  commit: `c${at}`,
  tree: `t${at}`,
  head: null,
  at,
  kind,
  instance: "7-abc",
  session: "s1",
  root: "r",
  skipped: [],
  ...extra,
});

describe("turnCheckpoints", () => {
  it("gives each turn the start taken as it began and the last end before the next", () => {
    const list = [
      cp(1_000, "start"),
      cp(9_000, "end"),
      cp(60_500, "start"),
      cp(70_000, "end"),
      // Ended twice: a question in between, then more work.
      cp(80_000, "end"),
      cp(85_000, "before-revert"),
    ];
    const found = turnCheckpoints(
      [
        { id: "t1", at: 800 },
        { id: "t2", at: 60_000 },
      ],
      list,
    );
    expect(found.get("t1")?.start?.at).toBe(1_000);
    expect(found.get("t1")?.end?.at).toBe(9_000);
    expect(found.get("t2")?.start?.at).toBe(60_500);
    expect(found.get("t2")?.end?.at).toBe(80_000);
  });

  it("gives none to a prompt sent while the agent worked, and none without a time", () => {
    const found = turnCheckpoints(
      [
        { id: "t1", at: 1_000 },
        { id: "steer", at: 40_000 },
        { id: "late", at: undefined },
      ],
      [cp(1_200, "start"), cp(90_000, "end")],
    );
    expect(found.get("t1")?.end?.at).toBe(90_000);
    expect(found.has("steer")).toBe(false);
    expect(found.has("late")).toBe(false);
  });

  it("leaves the end out while the turn still runs", () => {
    const found = turnCheckpoints(
      [{ id: "t1", at: 5_000 }],
      [cp(5_400, "start")],
    );
    expect(found.get("t1")).toEqual({
      start: expect.objectContaining({ at: 5_400 }),
      end: undefined,
    });
  });

  it("never gives one start to two turns", () => {
    const found = turnCheckpoints(
      [
        { id: "a", at: 1_000 },
        { id: "b", at: 2_000 },
      ],
      [cp(1_500, "start")],
    );
    expect(found.has("a")).toBe(true);
    expect(found.has("b")).toBe(false);
  });
});

describe("threadCheckpoints", () => {
  it("keeps the session's, and its processes' from before the session had an id", () => {
    const list = [
      cp(1, "start", { session: null, instance: "7-abc" }),
      cp(2, "end", { session: "s1", instance: "7-abc" }),
      cp(3, "start", { session: "s2", instance: "9-xyz" }),
      cp(4, "start", { session: null, instance: "9-xyz" }),
    ];
    expect(threadCheckpoints(list, "s1", []).map((c) => c.at)).toEqual([1, 2]);
    expect(threadCheckpoints(list, null, ["9-xyz"]).map((c) => c.at)).toEqual([
      3, 4,
    ]);
  });
});

describe("instances and counts", () => {
  it("names a leaf's process once, and anew for a new process", () => {
    const first = instanceFor(41, 3);
    expect(instanceFor(41, 3)).toBe(first);
    const second = instanceFor(41, 4);
    expect(second).not.toBe(first);
    expect(second.startsWith("4-")).toBe(true);
    expect(instancesOf(41).sort()).toEqual([first, second].sort());
  });

  it("adds up a numstat", () => {
    expect(numstatTotals("3\t1\ta.ts\n-\t-\tlogo.png\n0\t5\tb.ts\n")).toEqual({
      files: 3,
      adds: 3,
      dels: 6,
    });
  });
});
