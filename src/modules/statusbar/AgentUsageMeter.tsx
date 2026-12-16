import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type AgentUsage,
  formatTokens,
  formatUsd,
  limitWindowLabel,
  type PlanLimit,
  totalTokens,
  usageCost,
  useAgentUsageStore,
} from "@/modules/agents/lib/agentUsage";

function resetIn(limit: PlanLimit, now: number): string | null {
  if (limit.resetsAt === null) return null;
  const minutes = Math.round((limit.resetsAt * 1000 - now) / 60_000);
  if (minutes <= 0) return "resets now";
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `resets in ${hours}h ${minutes % 60}m`;
  return `resets in ${Math.round(hours / 24)}d`;
}

function Details({ usage }: { usage: AgentUsage }) {
  const cost = usageCost(usage);
  const now = Date.now();
  return (
    <div className="flex flex-col gap-1.5 text-[11px] leading-relaxed">
      <div>
        Context: {formatTokens(usage.contextTokens)}
        {usage.contextWindow ? ` of ${formatTokens(usage.contextWindow)}` : ""}
        {usage.model ? ` · ${usage.model}` : ""}
      </div>
      {usage.models.map((entry) => (
        <div key={entry.model} className="text-muted-foreground">
          {entry.model || "model"}: {formatTokens(entry.tokens.input)} in ·{" "}
          {formatTokens(entry.tokens.cacheRead)} cached ·{" "}
          {formatTokens(entry.tokens.cacheWrite)} cache write ·{" "}
          {formatTokens(entry.tokens.output)} out · {entry.requests} requests
        </div>
      ))}
      {usage.models.length > 0 ? (
        <div>
          {cost.complete
            ? `About ${formatUsd(cost.usd)} at API prices`
            : cost.usd > 0
              ? `At least ${formatUsd(cost.usd)} at API prices`
              : "No API price known for this model"}
          <span className="text-muted-foreground">
            {" "}
            (an estimate, not a plan's bill)
          </span>
        </div>
      ) : null}
      {usage.limits.map((limit) => (
        <div key={limit.windowMinutes}>
          {limitWindowLabel(limit.windowMinutes)} limit:{" "}
          {Math.round(limit.usedPercent)}% used
          {resetIn(limit, now) ? `, ${resetIn(limit, now)}` : ""}
          {usage.plan ? ` · ${usage.plan}` : ""}
        </div>
      ))}
    </div>
  );
}

/**
 * Tokens, cost and plan limits of the agent in the active terminal pane. It
 * reads only the store; the transcript watch fills it.
 */
export function AgentUsageMeter({
  leafId,
  onOpen,
}: {
  leafId: number | null;
  /** Opens the usage history. */
  onOpen?: () => void;
}) {
  const usage = useAgentUsageStore((s) =>
    leafId === null ? undefined : s.byLeaf[leafId],
  );
  if (!usage) return null;
  const used = usage.models.reduce(
    (sum, entry) => sum + totalTokens(entry.tokens),
    0,
  );
  if (used === 0 && usage.limits.length === 0) return null;
  const cost = usageCost(usage);
  const tightest = usage.limits.reduce<PlanLimit | null>(
    (worst, limit) =>
      worst === null || limit.usedPercent > worst.usedPercent ? limit : worst,
    null,
  );
  const parts = [
    usage.contextTokens > 0 ? `${formatTokens(usage.contextTokens)} ctx` : null,
    cost.usd > 0 ? `${cost.complete ? "" : "≥"}${formatUsd(cost.usd)}` : null,
    tightest
      ? `${limitWindowLabel(tightest.windowMinutes)} ${Math.round(tightest.usedPercent)}%`
      : null,
  ].filter((part): part is string => part !== null);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpen}
          className="flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border/60 bg-card px-2 text-xs tabular-nums text-muted-foreground transition-colors hover:text-foreground"
        >
          <span className="sr-only">Agent usage: </span>
          {parts.join(" · ")}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-96">
        <Details usage={usage} />
      </TooltipContent>
    </Tooltip>
  );
}
