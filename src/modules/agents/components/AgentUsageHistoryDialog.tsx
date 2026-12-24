import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useClock } from "@/lib/useClock";
import { cn } from "@/lib/utils";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { Coins01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { AgentIcon } from "../lib/agentIcon";
import {
  formatTokens,
  formatUsd,
  limitResetsIn,
  limitTimeLeft,
  limitTitle,
  type PlanLimit,
  planUsageByAgent,
  useAgentUsageStore,
} from "../lib/agentUsage";
import {
  type DayTotal,
  formatBytes,
  type GroupTotal,
  summarizeHistory,
  type Totals,
  type UsageHistory,
  type UsageHistoryProgress,
} from "../lib/agentUsageHistory";
import { displayAgent } from "../lib/format";
import type { CustomCliAgent } from "../lib/launcher";

const RANGES = [7, 30, 90] as const;
type Range = (typeof RANGES)[number];

const METRICS = [
  ["cost", "Cost"],
  ["tokens", "Tokens"],
  ["limits", "Limits"],
] as const;
type Metric = (typeof METRICS)[number][0];

/** What the dialog showed last, until Anbo closes. */
let lastMetric: Metric = "limits";
let lastRange: Range = 30;

/** Validated against Anbo's light and dark dialog surfaces (3:1 or more). */
const BAR = "bg-[#257de0] dark:bg-[#338ced]";

const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };

function costText(totals: Totals): string {
  return `${formatUsd(totals.usd)}${totals.complete ? "" : "+"}`;
}

/** One of a few choices, as T3's segmented switches. */
function Choice<T extends string | number>({
  legend,
  options,
  value,
  onChange,
}: {
  legend: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="m-0 flex min-w-0 items-center gap-0.5 rounded-lg border border-border/60 p-0.5">
      <legend className="sr-only">{legend}</legend>
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cn(
            "h-6 rounded-md px-2.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground",
            value === option && "bg-accent text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </fieldset>
  );
}

/**
 * The agents' usage as T3 Code's Usage page shows it (round 206): cost and
 * tokens over a period, and what is left of each plan's limits.
 */
export default function AgentUsageHistoryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [range, setRange] = useState<Range>(lastRange);
  const [metric, setMetric] = useState<Metric>(lastMetric);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-3 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.75">
            <HugeiconsIcon icon={Coins01Icon} size={16} strokeWidth={1.75} />
            Agent usage
          </DialogTitle>
          <DialogDescription>
            {metric === "limits"
              ? "What is left of each agent's plan, as the agent last reported it."
              : "What Claude Code and Codex used, read from their transcripts on this computer. Costs are estimates at API prices, not a plan's bill."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Choice
            legend="Show"
            options={METRICS}
            value={metric}
            onChange={(value) => {
              lastMetric = value;
              setMetric(value);
            }}
          />
          {metric === "limits" ? null : (
            <Choice
              legend="Period"
              options={RANGES.map((days) => [days, `${days} days`] as const)}
              value={range}
              onChange={(value) => {
                lastRange = value;
                setRange(value);
              }}
            />
          )}
        </div>
        {!open ? null : metric === "limits" ? (
          <LimitsBody />
        ) : (
          <HistoryBody range={range} metric={metric} />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One window of a plan: what is left, its bar, and when it resets. */
function LimitRow({ limit, now }: { limit: PlanLimit; now: number }) {
  const left = Math.round(Math.max(0, Math.min(100, 100 - limit.usedPercent)));
  const timeLeft = limitTimeLeft(limit, now);
  const resets = limitResetsIn(limit, now);
  const title = limitTitle(limit);
  const even =
    timeLeft === null ? "" : `, ${Math.round(timeLeft)}% of the window left`;
  return (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-muted-foreground">{title}</span>
        <span className="ml-auto shrink-0 font-medium tabular-nums">
          {left}% left
        </span>
      </span>
      <span
        role="img"
        aria-label={`${title}: ${left}% left${even}`}
        title={
          timeLeft === null
            ? undefined
            : `${left}% left${even}. The line is where even spending would be.`
        }
        className="relative h-3 self-center"
      >
        <span className="absolute inset-0 overflow-hidden rounded-full bg-foreground/10">
          <span
            className={cn(
              "block h-full rounded-full",
              left <= 5 ? "bg-destructive" : left <= 20 ? "bg-amber-500" : BAR,
            )}
            style={{ width: `${left}%` }}
          />
        </span>
        {timeLeft === null ? null : (
          <span
            aria-hidden
            className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={{ left: `clamp(2px, ${timeLeft}%, calc(100% - 2px))` }}
          />
        )}
      </span>
      <span className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
        {resets ?? ""}
      </span>
    </>
  );
}

/** The account a card is of, when it is not the CLI's own: the launchers that
 *  use its folder, or the folder. */
function accountName(
  accountDir: string | null,
  launchers: CustomCliAgent[],
): string | null {
  if (!accountDir) return null;
  const own = launchers.filter((entry) => entry.accountDir === accountDir);
  return (
    own.map((entry) => entry.name).join(", ") ||
    accountDir.split(/[\\/]/).filter(Boolean).pop() ||
    accountDir
  );
}

/** Each account's plan limits, from the agents that are open. */
function LimitsBody() {
  const byLeaf = useAgentUsageStore((s) => s.byLeaf);
  const launchers = usePreferencesStore((s) => s.customCliAgents);
  const now = useClock(30_000);
  const plans = planUsageByAgent(Object.values(byLeaf), now);
  if (plans.length === 0)
    return (
      <p className="py-10 text-center text-[12px] text-muted-foreground">
        No limits yet. They show here once an agent that is open has reported
        them; an agent on an API key has none.
      </p>
    );
  return (
    <div className="flex min-h-0 flex-col gap-2 overflow-y-auto panel-scrollbar">
      {plans.map((plan) => (
        <section
          key={`${plan.agent} ${plan.accountDir ?? ""}`}
          className="rounded-md border border-border/60 bg-card px-3 py-2.5 text-[12px]"
        >
          <h3 className="mb-1.5 flex items-center gap-1.5">
            <AgentIcon agent={plan.agent} size={14} className="shrink-0" />
            <span className="font-medium">{displayAgent(plan.agent)}</span>
            {plan.accountDir ? (
              <span className="min-w-0 truncate" title={plan.accountDir}>
                {accountName(plan.accountDir, launchers)}
              </span>
            ) : null}
            {plan.plan ? (
              <span className="text-muted-foreground">{plan.plan}</span>
            ) : null}
            {plan.at === null ? null : (
              <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                Read{" "}
                {new Date(plan.at).toLocaleString([], {
                  weekday: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            )}
          </h3>
          <div className="grid grid-cols-[minmax(0,9rem)_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1.5">
            {plan.limits.map((limit) => (
              <LimitRow
                key={`${limit.label ?? limit.windowMinutes} ${limit.resetsAt} ${limit.usedPercent}`}
                limit={limit}
                now={now}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function HistoryBody({
  range,
  metric,
}: {
  range: Range;
  metric: "cost" | "tokens";
}) {
  const customAgents = usePreferencesStore((s) => s.customCliAgents);
  const accountDirs = useMemo(
    () =>
      customAgents.flatMap((agent) =>
        agent.accountDir ? [agent.accountDir] : [],
      ),
    [customAgents],
  );
  const accountKey = accountDirs.join("\n");
  const [read, setRead] = useState<{
    days: Range;
    history: UsageHistory;
  } | null>(null);
  // A shorter period read before holds only a part of a longer one.
  const history = read && read.days >= range ? read.history : null;
  const [progress, setProgress] = useState<UsageHistoryProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setError(null);
    setProgress(null);
    const channel = new Channel<UsageHistoryProgress>();
    channel.onmessage = (value) => {
      if (current) setProgress(value);
    };
    invoke<UsageHistory>("anbo_agent_usage_history", {
      days: range,
      accountDirs: accountKey ? accountKey.split("\n") : [],
      onProgress: channel,
    })
      .then((value) => {
        if (current) setRead({ days: range, history: value });
      })
      .catch((reason) => {
        if (current) setError(String(reason));
      });
    return () => {
      current = false;
    };
  }, [range, accountKey]);

  const summary = useMemo(
    () => (history ? summarizeHistory(history.rows, range) : null),
    [history, range],
  );

  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto panel-scrollbar">
      {error ? (
        <p className="text-[12px] text-destructive">
          Could not read the transcripts: {error}
        </p>
      ) : !summary ? (
        <p className="py-10 text-center text-[12px] text-muted-foreground">
          Reading transcripts
          {progress && progress.totalBytes > 0
            ? `: ${formatBytes(progress.readBytes)} of ${formatBytes(progress.totalBytes)}`
            : "…"}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2">
            <StatTile
              label="Estimated cost"
              value={costText(summary.total)}
              note={
                summary.total.complete
                  ? undefined
                  : "+ models with no known price"
              }
            />
            <StatTile
              label="Tokens"
              value={formatTokens(summary.total.tokens)}
            />
            <StatTile
              label="Requests"
              value={summary.total.requests.toLocaleString()}
            />
          </div>
          <DayBars days={summary.days} metric={metric} />
          <div className="grid gap-3 sm:grid-cols-2">
            <GroupTable title="By workspace" groups={summary.byWorkspace} />
            <GroupTable title="By model" groups={summary.byModel} />
          </div>
          {history ? (
            <p className="text-[11px] text-muted-foreground/70">
              {history.files} transcripts; read {formatBytes(history.readBytes)}{" "}
              new in {(history.elapsedMs / 1000).toFixed(1)} s. Account folders
              of your launchers are included.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

function StatTile({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="rounded-md border border-border/60 bg-card px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="text-[20px] font-semibold tabular-nums">{value}</div>
      {note ? (
        <div className="text-[11px] text-muted-foreground/70">{note}</div>
      ) : null}
    </div>
  );
}

function dayLabel(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

/** One bar per day: tokens, or cost when a model in range has a price. */
function DayBars({
  days,
  metric,
}: {
  days: DayTotal[];
  metric: "cost" | "tokens";
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const byCost = metric === "cost" && days.some((day) => day.usd > 0);
  const value = (day: DayTotal) => (byCost ? day.usd : day.tokens);
  const max = Math.max(...days.map(value), 0);
  const shown = hovered === null ? null : days[hovered];
  return (
    <figure className="flex flex-col gap-1">
      <figcaption className="flex items-baseline justify-between text-[11px] text-muted-foreground">
        <span>{byCost ? "Estimated cost per day" : "Tokens per day"}</span>
        <span className="tabular-nums">
          {max > 0
            ? `Top: ${byCost ? formatUsd(max) : formatTokens(max)}`
            : "No use in this range"}
        </span>
      </figcaption>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: leaving only hides the hover detail; each bar carries its own label. */}
      <div
        className="relative flex h-28 items-end gap-[2px] border-b border-border/60"
        onMouseLeave={() => setHovered(null)}
      >
        {days.map((day, index) => {
          const share = max > 0 ? value(day) / max : 0;
          return (
            // The whole column is the hover target, wider than the bar.
            <div
              key={day.day}
              className="flex h-full min-w-0 flex-1 items-end"
              onMouseEnter={() => setHovered(index)}
              role="img"
              aria-label={`${dayLabel(day.day)}: ${costText(day)}, ${formatTokens(day.tokens)} tokens`}
            >
              <div
                className={cn("w-full rounded-t-[4px]", BAR)}
                style={{
                  height: share > 0 ? `max(2px, ${share * 100}%)` : 0,
                  opacity: hovered === null || hovered === index ? 1 : 0.55,
                }}
              />
            </div>
          );
        })}
        {shown ? (
          <div
            className="pointer-events-none absolute top-0 z-10 rounded-md border border-border/60 bg-popover px-2 py-1.5 text-[11px] shadow-md"
            style={
              (hovered ?? 0) < days.length / 2
                ? {
                    left: `${(((hovered ?? 0) + 1) / days.length) * 100}%`,
                    marginLeft: 6,
                  }
                : {
                    right: `${((days.length - (hovered ?? 0)) / days.length) * 100}%`,
                    marginRight: 6,
                  }
            }
          >
            <div className="font-medium">{dayLabel(shown.day)}</div>
            <div className="tabular-nums">
              {costText(shown)} · {formatTokens(shown.tokens)} tokens
            </div>
            {Object.entries(shown.byCli).map(([cli, totals]) => (
              <div key={cli} className="tabular-nums text-muted-foreground">
                {CLI_NAMES[cli] ?? cli}: {costText(totals)} ·{" "}
                {formatTokens(totals.tokens)}
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex justify-between text-[11px] text-muted-foreground/70">
        <span>{dayLabel(days[0].day)}</span>
        <span>Today</span>
      </div>
    </figure>
  );
}

function GroupTable({
  title,
  groups,
}: {
  title: string;
  groups: GroupTotal[];
}) {
  return (
    <table className="w-full text-[12px]">
      <caption className="pb-1 text-left text-[11px] font-medium text-muted-foreground">
        {title}
      </caption>
      <tbody>
        {groups.length === 0 ? (
          <tr>
            <td className="py-1 text-muted-foreground">Nothing yet</td>
          </tr>
        ) : (
          groups.map((group) => (
            <tr key={group.key} className="border-t border-border/40">
              <td
                className="w-full max-w-0 truncate py-1 pr-2"
                title={group.key}
              >
                {group.label}
              </td>
              <td className="py-1 pr-2 text-right tabular-nums text-muted-foreground">
                {formatTokens(group.tokens)}
              </td>
              <td className="py-1 text-right tabular-nums">
                {costText(group)}
              </td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}
