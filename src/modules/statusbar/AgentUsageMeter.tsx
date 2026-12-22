import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { AgentIcon } from "@/modules/agents/lib/agentIcon";
import {
  type AgentUsage,
  formatTokens,
  formatUsd,
  limitLabel,
  type PlanLimit,
  type PlanUsage,
  planUsageByAgent,
  usageCost,
  useAgentUsageStore,
} from "@/modules/agents/lib/agentUsage";
import { displayAgent } from "@/modules/agents/lib/format";
import { useMemo } from "react";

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
        <div key={limit.label ?? limit.windowMinutes}>
          {limitLabel(limit)} limit: {Math.round(limit.usedPercent)}% used
          {resetIn(limit, now) ? `, ${resetIn(limit, now)}` : ""}
          {usage.plan ? ` · ${usage.plan}` : ""}
        </div>
      ))}
    </div>
  );
}

/** A plan window as T3 draws it: a bar of what is left, which drains. */
function LimitBar({ limit }: { limit: PlanLimit }) {
  const left = Math.max(0, Math.min(100, 100 - limit.usedPercent));
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="shrink-0">{limitLabel(limit)}</span>
      <span className="h-1 min-w-5 flex-1 overflow-hidden rounded-full bg-foreground/10">
        <span
          className={cn(
            "block h-full rounded-full",
            left <= 5
              ? "bg-destructive"
              : left <= 20
                ? "bg-amber-500"
                : "bg-foreground/55",
          )}
          style={{ width: `${left}%` }}
        />
      </span>
      <span className="w-8 shrink-0 text-right tabular-nums">
        {Math.round(left)}%
      </span>
    </span>
  );
}

function PlanDetails({ plan, now }: { plan: PlanUsage; now: number }) {
  return (
    <div>
      <div className="font-medium">
        {displayAgent(plan.agent)}
        {plan.plan ? ` · ${plan.plan}` : ""}
      </div>
      {plan.limits.map((limit) => (
        <div
          key={limit.label ?? limit.windowMinutes}
          className="text-muted-foreground"
        >
          {limitLabel(limit)} limit: {Math.round(100 - limit.usedPercent)}% left
          {resetIn(limit, now) ? `, ${resetIn(limit, now)}` : ""}
        </div>
      ))}
    </div>
  );
}

/**
 * Usage at the sidebar's foot, as T3 has it (round 194): each CLI's plan
 * windows as bars of what is left, and what the agent in the active pane
 * used. It reads only the store; the transcript watch fills it. A click
 * opens the usage history.
 */
export function SidebarUsage({
  leafId,
  onOpen,
}: {
  leafId: number | null;
  /** Opens the usage history. */
  onOpen?: () => void;
}) {
  const byLeaf = useAgentUsageStore((s) => s.byLeaf);
  const plans = useMemo(
    () => planUsageByAgent(Object.values(byLeaf)),
    [byLeaf],
  );
  const active = leafId === null ? undefined : byLeaf[leafId];
  const cost = active ? usageCost(active) : null;
  const session = active
    ? [
        active.contextTokens > 0
          ? `${formatTokens(active.contextTokens)} ctx`
          : null,
        cost && cost.usd > 0
          ? `${cost.complete ? "" : "≥"}${formatUsd(cost.usd)}`
          : null,
      ].filter((part): part is string => part !== null)
    : [];
  if (plans.length === 0 && session.length === 0) return null;
  const now = Date.now();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpen}
          aria-label="Agent usage: open its history"
          className="flex w-full shrink-0 flex-col gap-1 border-t border-border/60 px-2.5 py-1.5 text-left text-note text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
        >
          {plans.map((plan) => (
            <span key={plan.agent} className="flex items-center gap-2">
              <AgentIcon agent={plan.agent} size={12} className="shrink-0" />
              {plan.limits.map((limit) => (
                <LimitBar
                  key={limit.label ?? limit.windowMinutes}
                  limit={limit}
                />
              ))}
            </span>
          ))}
          {session.length ? (
            <span className="flex items-center gap-2 tabular-nums">
              {active?.agent ? (
                <AgentIcon
                  agent={active.agent}
                  size={12}
                  className="shrink-0"
                />
              ) : null}
              <span className="truncate">
                This agent: {session.join(" · ")}
              </span>
            </span>
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-96">
        <div className="flex flex-col gap-2 text-[11px] leading-relaxed">
          {plans.map((plan) => (
            <PlanDetails key={plan.agent} plan={plan} now={now} />
          ))}
          {active ? <Details usage={active} /> : null}
          <div className="text-muted-foreground">
            Click for the usage history.
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
