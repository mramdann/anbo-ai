import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "../lib/threadMeta";
import { snoozeChoices } from "../lib/threadMeta";
import type { AgentSession } from "../lib/types";
import { type OpenRow, sortRows } from "./AgentsPanel";

const NOW = 1_800_000_000_000;

function row(
  leafId: number,
  session: Partial<AgentSession> | null = {},
): OpenRow {
  return {
    leafId,
    tabId: leafId,
    agent: "claude",
    name: `Agent ${leafId}`,
    key: `claude:${leafId}`,
    session:
      session === null
        ? null
        : {
            leafId,
            tabId: leafId,
            agent: "claude",
            name: "",
            status: "waiting",
            phase: "idle",
            startedAt: 0,
            lastActivityAt: 0,
            attentionSince: null,
            ...session,
          },
    thread: null,
  } as OpenRow;
}

describe("thread list sections", () => {
  it("pins on top in pin order, then work, then the rest", () => {
    const rows = [
      row(1),
      row(2, { status: "working" }),
      row(3),
      row(4, { phase: "attention" }),
      row(5, null),
    ];
    const meta: Record<string, ThreadMeta> = {
      "claude:3": { pinnedAt: 20 },
      "claude:1": { pinnedAt: 10 },
    };
    const sections = sortRows(rows, meta, NOW);
    expect(sections.pinned.map((r) => r.leafId)).toEqual([1, 3]);
    expect(sections.working.map((r) => r.leafId)).toEqual([2, 4]);
    expect(sections.ready.map((r) => r.leafId)).toEqual([5]);
    expect(sections.snoozed).toEqual([]);
  });

  it("keeps a snoozed thread below until it needs the user", () => {
    const meta: Record<string, ThreadMeta> = {
      "claude:1": { snoozedUntil: NOW + 60_000 },
      "claude:2": { snoozedUntil: NOW + 60_000 },
      "claude:3": { snoozedUntil: NOW - 1 },
    };
    const sections = sortRows(
      [row(1), row(2, { phase: "attention" }), row(3)],
      meta,
      NOW,
    );
    expect(sections.snoozed.map((r) => r.leafId)).toEqual([1]);
    expect(sections.working.map((r) => r.leafId)).toEqual([2]);
    expect(sections.ready.map((r) => r.leafId)).toEqual([3]);
  });

  it("offers snoozes that end later today, tomorrow and next week", () => {
    const now = new Date(2026, 11, 17, 22, 30); // a Thursday evening
    const [hour, three, tomorrow, monday] = snoozeChoices(now);
    expect(hour.until - now.getTime()).toBe(3_600_000);
    expect(three.until - now.getTime()).toBe(3 * 3_600_000);
    expect(new Date(tomorrow.until)).toEqual(new Date(2026, 11, 18, 9, 0));
    expect(new Date(monday.until)).toEqual(new Date(2026, 11, 21, 9, 0));
  });
});
