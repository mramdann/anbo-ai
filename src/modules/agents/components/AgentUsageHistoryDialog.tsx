import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { Coins01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { formatTokens, formatUsd } from "../lib/agentUsage";
import {
  type DayTotal,
  formatBytes,
  type GroupTotal,
  summarizeHistory,
  type Totals,
  type UsageHistory,
  type UsageHistoryProgress,
} from "../lib/agentUsageHistory";

const RANGES = [7, 30, 90] as const;
type Range = (typeof RANGES)[number];

/** Validated against Anbo's light and dark dialog surfaces (3:1 or more). */
const BAR = "bg-[#257de0] dark:bg-[#338ced]";

const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex" };

function costText(totals: Totals): string {
  return `${formatUsd(totals.usd)}${totals.complete ? "" : "+"}`;
}

export default function AgentUsageHistoryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [range, setRange] = useState<Range>(30);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-3 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.75">
            <HugeiconsIcon icon={Coins01Icon} size={16} strokeWidth={1.75} />
            Agent usage
          </DialogTitle>
          <DialogDescription>
            What Claude Code and Codex used, read from their transcripts on this
            computer. Costs are estimates at API prices, not a plan's bill.
          </DialogDescription>
        </DialogHeader>
        {open ? <HistoryBody range={range} onRange={setRange} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function HistoryBody({
  range,
  onRange,
}: {
  range: Range;
  onRange: (range: Range) => void;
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
  const [history, setHistory] = useState<UsageHistory | null>(null);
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
        if (current) setHistory(value);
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
      <fieldset className="m-0 flex min-w-0 items-center gap-1 border-0 p-0">
        <legend className="sr-only">Range</legend>
        {RANGES.map((days) => (
          <button
            key={days}
            type="button"
            aria-pressed={range === days}
            onClick={() => onRange(days)}
            className={cn(
              "h-7 rounded-md px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
              range === days && "bg-accent text-foreground",
            )}
          >
            {days} days
          </button>
        ))}
        {progress && progress.totalBytes > 0 && !history ? (
          <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
            Reading transcripts: {formatBytes(progress.readBytes)} of{" "}
            {formatBytes(progress.totalBytes)}
          </span>
        ) : null}
      </fieldset>
      {error ? (
        <p className="text-[12px] text-destructive">
          Could not read the transcripts: {error}
        </p>
      ) : !summary ? (
        <p className="py-10 text-center text-[12px] text-muted-foreground">
          Reading transcripts…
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
          <DayBars days={summary.days} />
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

/** One bar per day: cost, or tokens when no model in range has a price. */
function DayBars({ days }: { days: DayTotal[] }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const byCost = days.some((day) => day.usd > 0);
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
              <td className="max-w-0 truncate py-1 pr-2" title={group.key}>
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
