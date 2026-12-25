import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { joinBeat } from "@/lib/beat";
import { cn } from "@/lib/utils";
import type { WorkspaceEnv } from "@/modules/workspace";
import {
  CheckmarkCircle02Icon,
  Notification01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useState } from "react";
import { AgentIcon } from "../lib/agentIcon";
import {
  agentStatusLabel,
  bellBadgeCount,
  nextDurationTickMs,
  notificationLabel,
} from "../lib/bell";
import { displayAgentInstance } from "../lib/format";
import type { AgentNotification, AgentPhase, AgentStatus } from "../lib/types";
import { useAgentStore } from "../store/agentStore";

type Props = {
  onActivate: (tabId: number, leafId: number) => void;
  onActivateLocal: () => void;
  workspaceRoot: string | null;
  workspace: WorkspaceEnv;
  /**
   * Folds the button away while nothing is unread or waiting (round 167's
   * calm title bar); it shows again with a count, or when opened elsewhere.
   */
  quiet?: boolean;
  /** Set both to open the list from another control, e.g. a menu. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

function relativeTime(ts: number): string {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function StatusRow({
  agent,
  name,
  status,
  phase,
  workingForMs = null,
  background,
  onClick,
}: {
  agent: string;
  name?: string;
  status: AgentStatus;
  phase: AgentPhase;
  /** How long the turn in progress has been running. */
  workingForMs?: number | null;
  background?: string | null;
  onClick: () => void;
}) {
  // Waiting and blocked are not the same thing to the person reading this. One
  // means the agent is done and the next move is theirs whenever they like;
  // the other means it is standing at a prompt and nothing moves until they
  // answer. Both were called "waiting", which is why a stuck agent looked
  // exactly like a finished one.
  const attention = phase === "attention";
  const waiting = status === "waiting";
  const idle = attention || waiting;
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-accent"
    >
      <AgentIcon
        agent={agent}
        size={14}
        className="shrink-0 text-muted-foreground"
      />
      <span className="flex-1 truncate text-xs text-foreground">
        {displayAgentInstance(agent, name)}
      </span>
      <span
        className={cn(
          "flex items-center gap-1.5 text-[11px]",
          idle ? "font-medium text-primary" : "text-muted-foreground",
        )}
      >
        {idle ? (
          <span
            ref={attention ? joinBeat : undefined}
            className={cn(
              "size-1.5 rounded-full bg-primary",
              // Only the blocked one beats: a finished agent is not asking for
              // anything, and a list of pulsing dots would say nothing at all.
              attention && "anbo-beat",
            )}
          />
        ) : null}
        <span className="tabular-nums">
          {agentStatusLabel({ status, phase, background }, workingForMs)}
        </span>
      </span>
    </button>
  );
}

function NotificationRow({
  n,
  onClick,
}: {
  n: AgentNotification;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-accent"
    >
      <span className="flex w-4 shrink-0 items-center justify-center">
        {n.kind === "finished" ? (
          <HugeiconsIcon
            icon={CheckmarkCircle02Icon}
            size={13}
            strokeWidth={1.75}
            className="text-muted-foreground"
          />
        ) : (
          <span
            className={cn(
              "size-1.5 rounded-full",
              n.kind === "error" ? "bg-destructive" : "bg-primary",
            )}
          />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate text-xs text-foreground">
        {displayAgentInstance(n.agent, n.name)}{" "}
        <span className="text-muted-foreground">{notificationLabel(n)}</span>
      </span>
      <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
        {relativeTime(n.at)}
      </span>
    </button>
  );
}

export function NotificationBell({
  onActivate,
  onActivateLocal,
  workspaceRoot,
  workspace,
  quiet = false,
  open: openProp,
  onOpenChange: onOpenChangeProp,
}: Props) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean) => {
    if (onOpenChangeProp) onOpenChangeProp(next);
    else setOwnOpen(next);
  };
  void workspaceRoot;
  void workspace;
  const sessions = useAgentStore((s) => s.sessions);
  const localAgent = useAgentStore((s) => s.localAgent);
  const notifications = useAgentStore((s) => s.notifications);
  const history = useMemo(
    () =>
      notifications.filter((notification) => notification.kind !== "attention"),
    [notifications],
  );
  const markAllRead = useAgentStore((s) => s.markAllRead);
  const clearNotifications = useAgentStore((s) => s.clearNotifications);

  const active = useMemo(() => Object.values(sessions), [sessions]);
  const activeCount = active.length + (localAgent ? 1 : 0);
  const badge = bellBadgeCount(active, localAgent, history);
  // Working rows show how long their turn has run. The popover only wakes
  // when one of those labels changes, once a second under a minute and once a
  // minute after, and never while it is closed.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    const starts = active.flatMap((s) =>
      s.status === "working" && s.turnStartedAt != null
        ? [s.turnStartedAt]
        : [],
    );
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
  }, [open, active]);
  // Opening reads everything, however it was opened.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    markAllRead();
  }, [open, markAllRead]);
  const onOpenChange = setOpen;
  const folded = quiet && badge === 0 && !open;

  const activate = (tabId: number, leafId: number) => {
    onActivate(tabId, leafId);
    setOpen(false);
  };

  const activateLocal = () => {
    onActivateLocal();
    setOpen(false);
  };

  const activateNotification = (n: AgentNotification) => {
    if (n.source === "local") activateLocal();
    else activate(n.tabId, n.leafId);
  };

  const empty = activeCount === 0 && history.length === 0;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={
            folded
              ? // Kept in the tree, without width, so the list still has
                // its anchor when another control opens it.
                "pointer-events-none -ml-1 h-6 w-0 min-w-0 overflow-hidden border-0 p-0 opacity-0"
              : "relative size-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          }
          title="Agent notifications"
          aria-hidden={folded || undefined}
          tabIndex={folded ? -1 : undefined}
        >
          <HugeiconsIcon
            icon={Notification01Icon}
            size={14}
            strokeWidth={1.75}
            className="size-3.5"
          />
          {badge > 0 ? (
            <span className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] font-semibold leading-none text-primary-foreground">
              {badge > 9 ? "9+" : badge}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-72 gap-0.5 overflow-hidden rounded-xl p-0 [zoom:var(--app-zoom)]"
      >
        <div className="flex h-8 items-center gap-2 px-2.5">
          <span className="flex gap-1 text-xs font-medium text-foreground">
            Notifications
          </span>
          <div className="ml-auto flex items-center gap-2">
            {activeCount > 0 ? (
              <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                {activeCount} active
              </span>
            ) : null}
            {history.length > 0 ? (
              <button
                type="button"
                onClick={clearNotifications}
                className="rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                Clear
              </button>
            ) : null}
          </div>
        </div>

        {empty ? (
          <div className="border-t border-border/60 px-3 py-4 text-center text-[11px] leading-relaxed text-muted-foreground">
            No agent activity yet.
            <br />
            Run the Anbo agent or a coding agent to track it here.
          </div>
        ) : (
          <div className="max-h-72 overflow-y-auto border-t border-border/60 p-1">
            {activeCount > 0 ? (
              <div className="px-1.5 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/60">
                Active agents
              </div>
            ) : null}
            {localAgent ? (
              <StatusRow
                agent={localAgent.agent}
                status={localAgent.status}
                // The in-app agent waits only when a tool needs approval.
                phase={
                  localAgent.status === "waiting" ? "attention" : "working"
                }
                onClick={activateLocal}
              />
            ) : null}
            {active.map((s) => (
              <StatusRow
                key={s.leafId}
                agent={s.agent}
                name={s.name}
                status={s.status}
                phase={s.phase}
                workingForMs={
                  s.status === "working" && s.turnStartedAt != null
                    ? now - s.turnStartedAt
                    : null
                }
                background={s.background}
                onClick={() => activate(s.tabId, s.leafId)}
              />
            ))}
            {activeCount > 0 && history.length > 0 ? (
              <div className="mx-1.5 my-1 h-px bg-border/50" />
            ) : null}
            {history.length > 0 ? (
              <div className="px-1.5 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/60">
                Recent alerts
              </div>
            ) : null}
            {history.map((n) => (
              <NotificationRow
                key={n.id}
                n={n}
                onClick={() => activateNotification(n)}
              />
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
