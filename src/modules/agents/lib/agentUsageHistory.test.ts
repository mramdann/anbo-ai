import { describe, expect, it } from "vitest";
import {
  folderLabel,
  summarizeHistory,
  type UsageHistoryRow,
} from "./agentUsageHistory";

const tokens = (input: number, output: number) => ({
  input,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWriteLong: 0,
  output,
});

function row(
  hour: Date,
  cli: string,
  cwd: string | null,
  model: string,
  input: number,
  output: number,
): UsageHistoryRow {
  return {
    hour: hour.getTime(),
    cli,
    cwd,
    model,
    tokens: tokens(input, output),
    requests: 1,
  };
}

describe("agent usage history", () => {
  const now = new Date(2026, 11, 17, 15, 0, 0).getTime();
  const today = new Date(2026, 11, 17, 9);
  const yesterday = new Date(2026, 11, 16, 23);
  const longAgo = new Date(2026, 10, 1, 9);

  it("totals each local day, today last, and leaves out older rows", () => {
    const summary = summarizeHistory(
      [
        row(today, "claude", "C:\\work\\anbo", "claude-opus-5-5", 1_000_000, 0),
        row(yesterday, "codex", "C:\\work\\anbo", "gpt-6.1-sol", 500, 50),
        row(longAgo, "claude", "C:\\work\\old", "claude-opus-5-5", 1, 1),
      ],
      7,
      now,
    );
    expect(summary.days).toHaveLength(7);
    expect(summary.days[summary.days.length - 1]?.day).toBe("2026-12-17");
    expect(summary.days[summary.days.length - 1]?.usd).toBeCloseTo(4);
    expect(summary.days[summary.days.length - 2]?.byCli.codex.tokens).toBe(550);
    expect(summary.total.tokens).toBe(1_000_550);
    // gpt-6.1-sol has no verified price: tokens only, and the total says so.
    expect(summary.total.complete).toBe(false);
    expect(summary.byWorkspace.map((group) => group.label)).toEqual(["anbo"]);
  });

  it("folds the smallest groups into Other past the limit", () => {
    const rows = ["a", "b", "c", "d"].map((name, index) =>
      row(
        today,
        "claude",
        `C:\\w\\${name}`,
        "claude-opus-5-5",
        1000 * (index + 1),
        0,
      ),
    );
    const summary = summarizeHistory(rows, 1, now, 3);
    expect(summary.byWorkspace.map((group) => group.label)).toEqual([
      "d",
      "c",
      "Other",
    ]);
    expect(summary.byWorkspace[2].tokens).toBe(3000);
  });

  it("names a folder by its last part", () => {
    expect(folderLabel("C:\\Users\\a\\anbo-ai\\")).toBe("anbo-ai");
    expect(folderLabel("/home/a/proj")).toBe("proj");
    expect(folderLabel(null)).toBe("Unknown folder");
  });
});
