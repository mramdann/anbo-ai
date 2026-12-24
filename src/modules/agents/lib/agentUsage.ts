import { MODEL_PRICING } from "@/modules/ai/config";
import { create } from "zustand";

/** Token counts as the transcript reader sends them (`transcript.rs`). */
export type UsageTokens = {
  /** Input the model read fresh, not from the prompt cache. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` kept for an hour. */
  cacheWriteLong: number;
  output: number;
};

export type ModelUsage = {
  model: string;
  tokens: UsageTokens;
  requests: number;
};

export type PlanLimit = {
  windowMinutes: number;
  usedPercent: number;
  /** Unix seconds. */
  resetsAt: number | null;
  /** What the limit is of when it is no window of time: Antigravity keeps
   *  a quota per family of models ("Gemini", "Claude"). */
  label?: string;
};

/** What one agent session used so far, read from its CLI's transcript. */
export type AgentUsage = {
  models: ModelUsage[];
  model: string | null;
  contextTokens: number;
  contextWindow: number | null;
  limits: PlanLimit[];
  plan: string | null;
  /** Unix milliseconds. */
  limitsAt: number | null;
  /** Claude's effort level, from its status line. */
  effort?: string | null;
  /** The model Claude's status line names now (newer than `model`). */
  liveModel?: string | null;
  /** What the CLI itself says the session cost, in USD (OpenCode). */
  costUsd?: number | null;
  /** The CLI it is of, which Anbo's watch adds. */
  agent?: string;
  /** The account folder it runs with, null for the CLI's own. */
  accountDir?: string | null;
};

type AgentUsageState = {
  byLeaf: Record<number, AgentUsage>;
  set: (leafId: number, usage: AgentUsage) => void;
  drop: (leafId: number) => void;
};

export const useAgentUsageStore = create<AgentUsageState>((set) => ({
  byLeaf: {},
  set: (leafId, usage) =>
    set((state) => ({ byLeaf: { ...state.byLeaf, [leafId]: usage } })),
  drop: (leafId) =>
    set((state) => {
      if (!(leafId in state.byLeaf)) return state;
      const byLeaf = { ...state.byLeaf };
      delete byLeaf[leafId];
      return { byLeaf };
    }),
}));

type Price = { input: number; output: number; cacheRead: number };

/**
 * USD per million tokens for the models agent CLIs run that the AI panel's
 * table leaves out. Anthropic's first-party rates as of Nov 3 2026. A model
 * found in neither table gets no cost, only tokens: a guessed price would
 * look like a fact.
 */
const CLI_PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
};

function priceFor(model: string): Price | null {
  const own = CLI_PRICES[model];
  if (own) return own;
  const shared = MODEL_PRICING[model];
  if (!shared) return null;
  return {
    input: shared.input,
    output: shared.output,
    cacheRead: shared.cacheRead ?? shared.input,
  };
}

/**
 * What the tokens would cost at API prices: not the user's bill on a plan.
 * Anthropic bills cache writes at 1.25 times input, or twice for an hour.
 */
export function usageCost(usage: Pick<AgentUsage, "models" | "costUsd">): {
  usd: number;
  complete: boolean;
} {
  // A CLI that reckons the cost itself knows the provider's real price.
  if (typeof usage.costUsd === "number")
    return { usd: usage.costUsd, complete: true };
  let usd = 0;
  let complete = true;
  for (const entry of usage.models) {
    const price = priceFor(entry.model);
    if (!price) {
      if (totalTokens(entry.tokens) > 0) complete = false;
      continue;
    }
    const t = entry.tokens;
    const shortWrite = Math.max(0, t.cacheWrite - t.cacheWriteLong);
    usd +=
      (t.input * price.input +
        t.cacheRead * price.cacheRead +
        shortWrite * price.input * 1.25 +
        t.cacheWriteLong * price.input * 2 +
        t.output * price.output) /
      1_000_000;
  }
  return { usd, complete };
}

export function totalTokens(tokens: UsageTokens): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
}

export function formatTokens(count: number): string {
  if (count >= 999_500) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return String(count);
}

export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** "5h", "7d" or "90m" for a plan window. */
export function limitWindowLabel(minutes: number): string {
  if (minutes > 0 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes > 0 && minutes % 60 === 0) return `${minutes / 60}h`;
  return minutes > 0 ? `${minutes}m` : "limit";
}

/** A limit's name: what it is of, or its window. */
export function limitLabel(limit: PlanLimit): string {
  return limit.label || limitWindowLabel(limit.windowMinutes);
}

/** A limit's name in full, for the usage dialog. */
export function limitTitle(limit: PlanLimit): string {
  if (limit.label) return limit.label;
  if (limit.windowMinutes === 7 * 1440) return "Weekly";
  if (limit.windowMinutes === 30 * 1440) return "Monthly";
  if (limit.windowMinutes > 0 && limit.windowMinutes % 60 === 0)
    return `${limit.windowMinutes / 60}-hour`;
  return limitWindowLabel(limit.windowMinutes);
}

/** "resets in 2h 5m", or null when the CLI does not say when. */
export function limitResetsIn(limit: PlanLimit, now: number): string | null {
  if (limit.resetsAt === null) return null;
  const minutes = Math.round((limit.resetsAt * 1000 - now) / 60_000);
  if (minutes <= 0) return "resets now";
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `resets in ${hours}h ${minutes % 60}m`;
  return `resets in ${Math.round(hours / 24)}d`;
}

/**
 * How much of a limit's window is still to come, 0 to 100: where its bar
 * would stand if it were spent evenly. Null without a window or a reset.
 */
export function limitTimeLeft(limit: PlanLimit, now: number): number | null {
  if (limit.resetsAt === null || limit.windowMinutes <= 0) return null;
  const left = (limit.resetsAt * 1000 - now) / (limit.windowMinutes * 60_000);
  return Math.max(0, Math.min(1, left)) * 100;
}

/** The limits as they stand at `now`: a window that has reset since it was
 *  read counts as unused until it is read again. */
export function currentLimits(limits: PlanLimit[], now: number): PlanLimit[] {
  return limits.map((limit) =>
    limit.resetsAt !== null && limit.resetsAt * 1000 <= now
      ? { ...limit, usedPercent: 0, resetsAt: null }
      : limit,
  );
}

/** One account's plan limits, as the session that read them last has them. */
export type PlanUsage = {
  agent: string;
  accountDir: string | null;
  plan: string | null;
  limits: PlanLimit[];
  /** When they were read, Unix milliseconds. */
  at: number | null;
};

/**
 * The plan limits of each CLI's accounts with a session open, the shortest
 * window first. A plan's limits are its account's, the same in each session,
 * so the newest read stands for all.
 */
export function planUsageByAgent(
  usages: AgentUsage[],
  now = Date.now(),
): PlanUsage[] {
  const newest = new Map<string, AgentUsage>();
  for (const usage of usages) {
    if (!usage.agent || usage.limits.length === 0) continue;
    const account = `${usage.agent}\n${usage.accountDir ?? ""}`;
    const seen = newest.get(account);
    if (!seen || (usage.limitsAt ?? 0) > (seen.limitsAt ?? 0))
      newest.set(account, usage);
  }
  return [...newest.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, usage]) => ({
      agent: usage.agent ?? "",
      accountDir: usage.accountDir ?? null,
      plan: usage.plan,
      at: usage.limitsAt,
      limits: currentLimits(usage.limits, now).sort(
        (a, b) => a.windowMinutes - b.windowMinutes,
      ),
    }));
}

/**
 * The short form of an agent's usage, as a thread's header shows it: the
 * context now, the cost at API prices, and the plan limit
 * closest to running out. Empty when nothing has been counted yet.
 */
export function usageSummary(usage: AgentUsage, now = Date.now()): string[] {
  const used = usage.models.reduce(
    (sum, entry) => sum + totalTokens(entry.tokens),
    0,
  );
  if (used === 0 && usage.limits.length === 0) return [];
  const cost = usageCost(usage);
  const tightest = currentLimits(usage.limits, now).reduce<PlanLimit | null>(
    (worst, limit) =>
      worst === null || limit.usedPercent > worst.usedPercent ? limit : worst,
    null,
  );
  return [
    usage.contextTokens > 0 ? `${formatTokens(usage.contextTokens)} ctx` : null,
    cost.usd > 0 ? `${cost.complete ? "" : "≥"}${formatUsd(cost.usd)}` : null,
    tightest
      ? `${limitLabel(tightest)} ${Math.round(Math.max(0, 100 - tightest.usedPercent))}% left`
      : null,
  ].filter((part): part is string => part !== null);
}
