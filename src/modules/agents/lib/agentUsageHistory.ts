import { totalTokens, type UsageTokens, usageCost } from "./agentUsage";

/** One hour of one CLI's use in one folder with one model. */
export type UsageHistoryRow = {
  /** The hour's start, in Unix milliseconds. */
  hour: number;
  cli: string;
  cwd: string | null;
  model: string;
  tokens: UsageTokens;
  requests: number;
};

export type UsageHistory = {
  rows: UsageHistoryRow[];
  files: number;
  readBytes: number;
  elapsedMs: number;
};

export type UsageHistoryProgress = { readBytes: number; totalBytes: number };

export type Totals = {
  usd: number;
  tokens: number;
  requests: number;
  /** False when some tokens came from a model with no known price. */
  complete: boolean;
};

export type DayTotal = Totals & {
  /** Local date, YYYY-MM-DD. */
  day: string;
  byCli: Record<string, Totals>;
};

export type GroupTotal = Totals & { key: string; label: string };

export type HistorySummary = {
  days: DayTotal[];
  total: Totals;
  byWorkspace: GroupTotal[];
  byModel: GroupTotal[];
};

const empty = (): Totals => ({
  usd: 0,
  tokens: 0,
  requests: 0,
  complete: true,
});

function add(into: Totals, from: Totals) {
  into.usd += from.usd;
  into.tokens += from.tokens;
  into.requests += from.requests;
  into.complete &&= from.complete;
}

function localDay(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The last folder name of a path, the workspace as people call it. */
export function folderLabel(cwd: string | null): string {
  if (!cwd) return "Unknown folder";
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

function rowTotals(row: UsageHistoryRow): Totals {
  const cost = usageCost({
    models: [{ model: row.model, tokens: row.tokens, requests: row.requests }],
  });
  return {
    usd: cost.usd,
    tokens: totalTokens(row.tokens),
    requests: row.requests,
    complete: cost.complete,
  };
}

function ranked(groups: Map<string, GroupTotal>, limit: number): GroupTotal[] {
  const sorted = [...groups.values()].sort(
    (a, b) => b.usd - a.usd || b.tokens - a.tokens,
  );
  if (sorted.length <= limit) return sorted;
  const other: GroupTotal = { ...empty(), key: "other", label: "Other" };
  for (const group of sorted.slice(limit - 1)) add(other, group);
  return [...sorted.slice(0, limit - 1), other];
}

/**
 * Totals per local day for the last `days` days (today included), and per
 * workspace folder and model over the whole range.
 */
export function summarizeHistory(
  rows: readonly UsageHistoryRow[],
  days: number,
  now: number = Date.now(),
  limit = 8,
): HistorySummary {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const byDay = new Map<string, DayTotal>();
  for (let index = 0; index < days; index += 1) {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const day = localDay(date.getTime());
    byDay.set(day, { ...empty(), day, byCli: {} });
  }
  const total = empty();
  const workspaces = new Map<string, GroupTotal>();
  const models = new Map<string, GroupTotal>();
  for (const row of rows) {
    const entry = byDay.get(localDay(row.hour));
    if (!entry) continue;
    const totals = rowTotals(row);
    add(entry, totals);
    entry.byCli[row.cli] ??= empty();
    add(entry.byCli[row.cli], totals);
    add(total, totals);
    const workspaceKey = (row.cwd ?? "").toLowerCase().replace(/[\\/]+$/, "");
    if (!workspaces.has(workspaceKey))
      workspaces.set(workspaceKey, {
        ...empty(),
        key: workspaceKey,
        label: folderLabel(row.cwd),
      });
    add(workspaces.get(workspaceKey) as GroupTotal, totals);
    const modelKey = `${row.cli}:${row.model}`;
    if (!models.has(modelKey))
      models.set(modelKey, {
        ...empty(),
        key: modelKey,
        label: row.model || `${row.cli} (model unknown)`,
      });
    add(models.get(modelKey) as GroupTotal, totals);
  }
  return {
    days: [...byDay.values()],
    total,
    byWorkspace: ranked(workspaces, limit),
    byModel: ranked(models, limit),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}
