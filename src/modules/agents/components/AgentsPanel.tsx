import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useState } from "react";
import { AgentIcon } from "../lib/agentIcon";
import { usageSummary, useAgentUsageStore } from "../lib/agentUsage";
import { agentStatusLabel, nextDurationTickMs } from "../lib/bell";
import { displayAgent, displayAgentInstance } from "../lib/format";
import type { AgentLaunchRequest } from "../lib/launcher";
import type { AgentSession } from "../lib/types";
import { useAgentStore } from "../store/agentStore";
import { discardDraft, useUnsentDrafts } from "../chat/threadDrafts";
import { AgentLauncherPanel } from "./AgentLauncherPanel";

type Props = {
  /** The tabs of the workspace on show; agents in other workspaces stay out. */
  tabIds: ReadonlySet<number>;
  /** The terminal pane in front, so its agent's row reads as the current one. */
  activeLeafId: number | null;
  /** False while the sidebar is folded away: no clock runs for the rows. */
  visible: boolean;
  onActivate: (tabId: number, leafId: number) => void;
  onLaunch: (request: AgentLaunchRequest) => void;
};

/** Agents of the given tabs, oldest first, so a row keeps its place. */
export function agentsInTabs(
  sessions: Record<number, AgentSession>,
  tabIds: ReadonlySet<number>,
): AgentSession[] {
  return Object.values(sessions)
    .filter((session) => tabIds.has(session.tabId))
    .sort((a, b) => a.startedAt - b.startedAt || a.leafId - b.leafId);
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Working beats, a question waits in the accent colour, and a finished turn
 * rests in green. Only the working dot moves, and not when the system asks
 * for less motion.
 */
function StatusDot({ session }: { session: AgentSession }) {
  const attention = session.phase === "attention";
  const working = !attention && session.status === "working";
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        attention
          ? "bg-primary"
          : working
            ? "bg-amber-500 shadow-[0_0_0_3px] shadow-amber-500/20 motion-safe:animate-pulse"
            : "bg-emerald-500",
      )}
    />
  );
}

function AgentRow({
  session,
  current,
  now,
  onActivate,
}: {
  session: AgentSession;
  current: boolean;
  now: number;
  onActivate: (tabId: number, leafId: number) => void;
}) {
  const usage = useAgentUsageStore((s) => s.byLeaf[session.leafId]);
  const summary = usage ? usageSummary(usage) : [];
  const workingForMs =
    session.status === "working" && session.turnStartedAt != null
      ? Math.max(0, now - session.turnStartedAt)
      : null;
  const name = displayAgentInstance(session.agent, session.name);
  const draft = useUnsentDrafts((s) => s.previews[session.leafId]);
  return (
    <div className="flex flex-col">
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        onClick={() => onActivate(session.tabId, session.leafId)}
        className={cn(
          "grid w-full cursor-pointer grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors duration-[var(--dur-fast)]",
          "focus-visible:ring-2 focus-visible:ring-primary/40",
          current ? "bg-foreground/[0.07]" : "hover:bg-foreground/[0.04]",
        )}
      >
        <StatusDot session={session} />
        <span className="truncate text-body font-medium text-foreground">
          {name}
        </span>
        <span className="flex items-center gap-1 text-note text-muted-foreground">
          <AgentIcon agent={session.agent} size={12} className="shrink-0" />
          {displayAgent(session.agent)}
        </span>
        <span
          className={cn(
            "col-span-2 col-start-2 truncate text-chrome tabular-nums",
            session.phase === "attention"
              ? "font-medium text-primary"
              : "text-muted-foreground",
          )}
        >
          {sentence(agentStatusLabel(session, workingForMs))}
        </span>
        {summary.length > 0 ? (
          <span className="col-span-2 col-start-2 truncate text-note tabular-nums text-muted-foreground/80">
            {summary.join(" · ")}
          </span>
        ) : null}
      </button>
      {draft ? (
        <div className="flex min-w-0 items-center gap-1 pr-1 pl-6 text-note text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" title={draft}>
            Unsent draft: {draft}
          </span>
          <button
            type="button"
            onClick={() => discardDraft(session.leafId)}
            className="shrink-0 rounded px-1 hover:bg-accent hover:text-foreground"
          >
            Discard
          </button>
        </div>
      ) : null}
    </div>
  );
}

function NewAgentButton({
  onLaunch,
}: {
  onLaunch: (request: AgentLaunchRequest) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="mt-1 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-border px-2 py-1.5 text-chrome text-muted-foreground transition-colors duration-[var(--dur-fast)] hover:border-foreground/30 hover:text-foreground"
        >
          <HugeiconsIcon icon={PlusSignIcon} size={13} strokeWidth={2} />
          New agent
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={8}
        className="w-[340px] gap-0 overflow-hidden rounded-2xl p-1.5 [zoom:var(--app-zoom)]"
      >
        <AgentLauncherPanel
          onLaunch={(request) => {
            setOpen(false);
            onLaunch(request);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The sidebar's agents view (round 167): every agent working in this
 * workspace, by the name Anbo gave it, with what it is doing and what it has
 * used. A press brings its terminal forward. It reads the agent and usage
 * stores that already exist and adds no reading of its own.
 */
export function AgentsPanel({
  tabIds,
  activeLeafId,
  visible,
  onActivate,
  onLaunch,
}: Props) {
  const sessions = useAgentStore((s) => s.sessions);
  const agents = useMemo(
    () => agentsInTabs(sessions, tabIds),
    [sessions, tabIds],
  );
  // Working rows show how long their turn has run: a tick each second under a
  // minute and each minute after, only while the list is in view.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible) return;
    const starts = agents.flatMap((s) =>
      s.status === "working" && s.turnStartedAt != null
        ? [s.turnStartedAt]
        : [],
    );
    setNow(Date.now());
    if (starts.length === 0) return;
    let timer = 0;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const wait = nextDurationTickMs(starts, current);
      if (wait !== null) timer = window.setTimeout(tick, wait + 15);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [visible, agents]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center px-3">
        <span className="text-note font-semibold uppercase tracking-wide text-muted-foreground/70">
          Agents in this workspace
        </span>
      </div>
      <div className="panel-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {agents.length === 0 ? (
          <p className="px-2 pt-1 pb-2 text-chrome leading-relaxed text-muted-foreground">
            No agents here yet. Launch one to see its name, what it is doing and
            what it has used.
          </p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {agents.map((session) => (
              <AgentRow
                key={session.leafId}
                session={session}
                current={session.leafId === activeLeafId}
                now={now}
                onActivate={onActivate}
              />
            ))}
          </div>
        )}
        <NewAgentButton onLaunch={onLaunch} />
      </div>
    </div>
  );
}

/** How many agents in these tabs wait for the user, on the rail's button. */
export function AgentsRailBadge({ tabIds }: { tabIds: ReadonlySet<number> }) {
  const count = useAgentStore((s) => {
    let waiting = 0;
    for (const session of Object.values(s.sessions)) {
      if (session.phase === "attention" && tabIds.has(session.tabId))
        waiting += 1;
    }
    return waiting;
  });
  if (count === 0) return null;
  return (
    <span className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] font-semibold leading-none tabular-nums text-primary-foreground">
      {count > 9 ? "9+" : count}
    </span>
  );
}
