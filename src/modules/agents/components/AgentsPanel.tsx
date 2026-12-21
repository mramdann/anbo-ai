import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useLeafWorktree } from "@/modules/agents/lib/agentWorktree";
import { COMPACT_CONTENT } from "@/modules/explorer/lib/menuItemClass";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  GitBranchIcon,
  MoreHorizontalIcon,
  PinIcon,
  PlusSignIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { discardDraft, useUnsentDrafts } from "../chat/threadDrafts";
import { AgentIcon } from "../lib/agentIcon";
import { usageSummary, useAgentUsageStore } from "../lib/agentUsage";
import { agentStatusLabel, nextDurationTickMs } from "../lib/bell";
import { displayAgent, displayAgentInstance } from "../lib/format";
import type { AgentLaunchRequest } from "../lib/launcher";
import { FIND_IN_THREAD_EVENT, threadActions } from "../lib/threadActions";
import {
  isSnoozed,
  type ThreadKey,
  type ThreadMeta,
  threadKey,
  threadTitle,
  useThreadMeta,
} from "../lib/threadMeta";
import type { AgentSession } from "../lib/types";
import { useAgentStore } from "../store/agentStore";
import { AgentLauncherPanel } from "./AgentLauncherPanel";
import {
  CONTEXT_KIT,
  DROPDOWN_KIT,
  ThreadMenuItems,
  type ThreadMenuTarget,
} from "./ThreadMenus";
import type { ThreadAgentId } from "@/modules/terminal/lib/leafView";

/** A pane of this workspace with an agent's thread, running or not. */
export type LeafThread = {
  leafId: number;
  tabId: number;
  agent: ThreadAgentId;
  /** The name Anbo gave the agent in that tab. */
  name: string;
  sessionId: string | null;
  accountDir: string | null;
};

/** A session of this workspace's folder, as `anbo_list_agent_sessions` reads it. */
export type PastSession = {
  agent: "claude" | "codex";
  sessionId: string;
  accountDir: string | null;
  title: string | null;
  firstPrompt: string | null;
  startedMs: number;
  updatedMs: number;
  bytes: number;
};

type SessionHit = {
  agent: "claude" | "codex";
  sessionId: string;
  accountDir: string | null;
  role: "user" | "assistant";
  snippet: string;
};

type Props = {
  /** The tabs of the workspace on show; agents in other workspaces stay out. */
  tabIds: ReadonlySet<number>;
  /** The terminal pane in front, so its agent's row reads as the current one. */
  activeLeafId: number | null;
  /** False while the sidebar is folded away: no clock runs for the rows. */
  visible: boolean;
  onActivate: (tabId: number, leafId: number) => void;
  onLaunch: (request: AgentLaunchRequest) => void;
  /** The panes of these tabs with an agent's thread, running or not. */
  threads?: readonly LeafThread[];
  /** The workspace folder when it is local: its past sessions are listed. */
  root?: string | null;
  /** Account folders of the launchers, whose sessions list too. */
  accountDirs?: readonly string[];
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

/** One row of the open list: an agent that runs, or a thread whose CLI quit. */
export type OpenRow = {
  leafId: number;
  tabId: number;
  agent: string;
  name: string;
  key: ThreadKey;
  session: AgentSession | null;
  thread: LeafThread | null;
};

export type RowSections = {
  pinned: OpenRow[];
  working: OpenRow[];
  ready: OpenRow[];
  snoozed: OpenRow[];
};

/**
 * Where each open thread lists, as T3 sorts them: pinned on top in the order
 * they were pinned, then those at work or waiting for the user, then the
 * rest. A snoozed thread stays below until its time, or until it needs the
 * user.
 */
export function sortRows(
  rows: readonly OpenRow[],
  meta: Record<ThreadKey, ThreadMeta>,
  now: number,
): RowSections {
  const sections: RowSections = {
    pinned: [],
    working: [],
    ready: [],
    snoozed: [],
  };
  for (const row of rows) {
    const entry = meta[row.key];
    const needsYou = row.session?.phase === "attention";
    if (entry?.pinnedAt) sections.pinned.push(row);
    else if (isSnoozed(entry, now) && !needsYou) sections.snoozed.push(row);
    else if (needsYou || row.session?.status === "working")
      sections.working.push(row);
    else sections.ready.push(row);
  }
  sections.pinned.sort(
    (a, b) => (meta[a.key]?.pinnedAt ?? 0) - (meta[b.key]?.pinnedAt ?? 0),
  );
  return sections;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ago(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(at).toLocaleDateString();
}

function matches(query: string, ...texts: Array<string | null | undefined>) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = texts.filter(Boolean).join(" ").toLowerCase();
  return words.every((word) => hay.includes(word));
}

/**
 * Working beats, a question waits in the accent colour, and a finished turn
 * rests in green. Only the working dot moves, and not when the system asks
 * for less motion. A thread whose CLI quit shows a hollow dot.
 */
function StatusDot({ session }: { session: AgentSession | null }) {
  const attention = session?.phase === "attention";
  const working = !attention && session?.status === "working";
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        !session
          ? "border border-muted-foreground/50"
          : attention
            ? "bg-primary"
            : working
              ? "bg-amber-500 shadow-[0_0_0_3px] shadow-amber-500/20 motion-safe:animate-pulse"
              : "bg-emerald-500",
      )}
    />
  );
}

function RenameField({
  initial,
  placeholder,
  onDone,
}: {
  initial: string;
  placeholder: string;
  onDone: (title: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  return (
    <input
      ref={field}
      value={value}
      placeholder={placeholder}
      aria-label="Thread name"
      maxLength={120}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") onDone(value);
        else if (event.key === "Escape") onDone(null);
      }}
      onBlur={() => onDone(value)}
      className="h-6 w-full min-w-0 rounded-md border border-primary/50 bg-background px-1.5 text-body text-foreground outline-none"
    />
  );
}

/** A row with the thread menu on right-click and on its "⋯" button. */
function WithThreadMenu({
  target,
  onRename,
  children,
}: {
  target: ThreadMenuTarget;
  onRename: () => void;
  children: React.ReactNode;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="group/thread relative flex flex-col">
          {children}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Thread actions"
                className="absolute top-1 right-1 grid size-6 place-items-center rounded-md text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/thread:opacity-100 data-[state=open]:opacity-100"
              >
                <HugeiconsIcon icon={MoreHorizontalIcon} size={14} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className={cn(COMPACT_CONTENT, "[zoom:var(--app-zoom)]")}
            >
              <ThreadMenuItems
                kit={DROPDOWN_KIT}
                target={target}
                onRename={onRename}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className={cn(COMPACT_CONTENT, "[zoom:var(--app-zoom)]")}
      >
        <ThreadMenuItems
          kit={CONTEXT_KIT}
          target={target}
          onRename={onRename}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function AgentRow({
  row,
  current,
  now,
  hit,
  query,
  onActivate,
}: {
  row: OpenRow;
  current: boolean;
  now: number;
  hit: SessionHit | undefined;
  query: string;
  onActivate: (tabId: number, leafId: number) => void;
}) {
  const { session, thread } = row;
  const usage = useAgentUsageStore((s) => s.byLeaf[row.leafId]);
  const worktree = useLeafWorktree(row.leafId);
  const summary = usage ? usageSummary(usage) : [];
  const meta = useThreadMeta((s) => s.meta[row.key]);
  const autoTitle = useThreadMeta((s) => s.autoTitles[row.key]);
  const title = threadTitle(meta, autoTitle);
  const [renaming, setRenaming] = useState(false);
  const workingForMs =
    session?.status === "working" && session.turnStartedAt != null
      ? Math.max(0, now - session.turnStartedAt)
      : null;
  const draft = useUnsentDrafts((s) => s.previews[row.leafId]);
  const snoozed = isSnoozed(meta, now) && meta?.snoozedUntil;
  const target: ThreadMenuTarget = {
    key: row.key,
    leafId: row.leafId,
    session:
      thread?.sessionId != null
        ? {
            agent: thread.agent,
            sessionId: thread.sessionId,
            accountDir: thread.accountDir,
          }
        : null,
  };
  const status = session
    ? sentence(agentStatusLabel(session, workingForMs))
    : "Not running";
  return (
    <WithThreadMenu target={target} onRename={() => setRenaming(true)}>
      {renaming ? (
        <div className="px-2 py-1.5">
          <RenameField
            initial={meta?.title ?? ""}
            placeholder={autoTitle ?? row.name}
            onDone={(value) => {
              setRenaming(false);
              if (value !== null)
                useThreadMeta.getState().rename(row.key, value);
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          aria-current={current ? "true" : undefined}
          data-thread-key={row.key}
          onClick={() => {
            onActivate(row.tabId, row.leafId);
            // A hit in what was said opens the thread's find on it.
            if (hit && query)
              window.setTimeout(
                () =>
                  window.dispatchEvent(
                    new CustomEvent(FIND_IN_THREAD_EVENT, {
                      detail: { leafId: row.leafId, query },
                    }),
                  ),
                120,
              );
          }}
          onKeyDown={(event) => {
            if (event.key === "F2") {
              event.preventDefault();
              setRenaming(true);
            }
          }}
          className={cn(
            "grid w-full cursor-pointer grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 pr-8 text-left outline-none transition-colors duration-[var(--dur-fast)]",
            "focus-visible:ring-2 focus-visible:ring-primary/40",
            current ? "bg-foreground/[0.07]" : "hover:bg-foreground/[0.04]",
          )}
        >
          <StatusDot session={session} />
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate text-body font-medium text-foreground">
              {row.name}
            </span>
            {meta?.pinnedAt ? (
              <HugeiconsIcon
                icon={PinIcon}
                size={11}
                className="shrink-0 text-muted-foreground"
                aria-label="Pinned"
              />
            ) : null}
            {worktree ? (
              <HugeiconsIcon
                icon={GitBranchIcon}
                size={11}
                className="shrink-0 text-primary"
                aria-label={`In its own worktree, branch ${worktree.branch}`}
              />
            ) : null}
          </span>
          <span className="flex items-center gap-1 text-note text-muted-foreground">
            <AgentIcon agent={row.agent} size={12} className="shrink-0" />
            {displayAgent(row.agent)}
          </span>
          {title ? (
            <span
              className="col-span-2 col-start-2 truncate text-chrome text-foreground/80"
              title={title}
            >
              {title}
            </span>
          ) : null}
          <span
            className={cn(
              "col-span-2 col-start-2 truncate text-chrome tabular-nums",
              session?.phase === "attention"
                ? "font-medium text-primary"
                : "text-muted-foreground",
            )}
          >
            {status}
            {snoozed
              ? ` · snoozed until ${new Date(snoozed).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`
              : ""}
          </span>
          {worktree ? (
            <span
              className="col-span-2 col-start-2 truncate text-note text-muted-foreground"
              title={worktree.path}
            >
              {worktree.branch}
            </span>
          ) : null}
          {summary.length > 0 ? (
            <span className="col-span-2 col-start-2 truncate text-note tabular-nums text-muted-foreground/80">
              {summary.join(" · ")}
            </span>
          ) : null}
          {hit ? (
            <span
              className="col-span-2 col-start-2 line-clamp-2 text-note text-muted-foreground"
              title={hit.snippet}
            >
              {hit.role === "user" ? "You: " : ""}“{hit.snippet}”
            </span>
          ) : null}
        </button>
      )}
      {draft ? (
        <div className="flex min-w-0 items-center gap-1 pr-1 pl-6 text-note text-muted-foreground">
          <span className="min-w-0 flex-1 truncate" title={draft}>
            Unsent draft: {draft}
          </span>
          <button
            type="button"
            onClick={() => discardDraft(row.leafId)}
            className="shrink-0 rounded px-1 hover:bg-accent hover:text-foreground"
          >
            Discard
          </button>
        </div>
      ) : null}
    </WithThreadMenu>
  );
}

function PastRow({
  session,
  now,
  hit,
}: {
  session: PastSession;
  now: number;
  hit: SessionHit | undefined;
}) {
  const key = threadKey(session.agent, session.sessionId, 0);
  const meta = useThreadMeta((s) => s.meta[key]);
  const [renaming, setRenaming] = useState(false);
  const title =
    meta?.title || session.title || session.firstPrompt || "Untitled session";
  const ref = {
    agent: session.agent,
    sessionId: session.sessionId,
    accountDir: session.accountDir,
  };
  return (
    <WithThreadMenu
      target={{ key, leafId: null, session: ref }}
      onRename={() => setRenaming(true)}
    >
      {renaming ? (
        <div className="px-2 py-1.5">
          <RenameField
            initial={meta?.title ?? ""}
            placeholder={session.title ?? session.firstPrompt ?? ""}
            onDone={(value) => {
              setRenaming(false);
              if (value !== null) useThreadMeta.getState().rename(key, value);
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => threadActions()?.openSession(ref)}
          onKeyDown={(event) => {
            if (event.key === "F2") {
              event.preventDefault();
              setRenaming(true);
            }
          }}
          title={`Open this ${displayAgent(session.agent)} session again in a new tab`}
          className="grid w-full cursor-pointer grid-cols-[12px_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 pr-8 text-left outline-none transition-colors duration-[var(--dur-fast)] hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <AgentIcon agent={session.agent} size={12} className="shrink-0" />
          <span className="truncate text-chrome text-foreground/90">
            {title}
          </span>
          <span className="col-start-2 truncate text-note text-muted-foreground">
            {displayAgent(session.agent)} · {ago(session.updatedMs, now)}
            {meta?.archivedAt ? " · archived" : ""}
            {session.accountDir ? " · other account" : ""}
          </span>
          {hit ? (
            <span
              className="col-start-2 line-clamp-2 text-note text-muted-foreground"
              title={hit.snippet}
            >
              {hit.role === "user" ? "You: " : ""}“{hit.snippet}”
            </span>
          ) : null}
        </button>
      )}
    </WithThreadMenu>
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

function SectionLabel({
  label,
  count,
  open,
  onToggle,
}: {
  label: string;
  count?: number;
  open?: boolean;
  onToggle?: () => void;
}) {
  const content = (
    <>
      {onToggle ? (
        <HugeiconsIcon
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          size={11}
          className="shrink-0"
        />
      ) : null}
      <span>{label}</span>
      {count !== undefined ? (
        <span className="tabular-nums text-muted-foreground/60">{count}</span>
      ) : null}
    </>
  );
  const className =
    "flex h-6 w-full items-center gap-1 px-2 pt-1 text-note font-semibold uppercase tracking-wide text-muted-foreground/70";
  return onToggle ? (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(className, "cursor-pointer hover:text-foreground")}
    >
      {content}
    </button>
  ) : (
    <div className={className}>{content}</div>
  );
}

const PAST_PAGE = 20;

/**
 * The sidebar's agents view (round 167), a thread list since round 174:
 * every agent working in this workspace by the name Anbo gave it, with what
 * it is doing and what it has used, sorted as T3 sorts threads (pinned,
 * working, ready, snoozed), a search through names and what was said, and
 * the folder's earlier Claude and Codex sessions to open again.
 */
export function AgentsPanel({
  tabIds,
  activeLeafId,
  visible,
  onActivate,
  onLaunch,
  threads = [],
  root = null,
  accountDirs = [],
}: Props) {
  const sessions = useAgentStore((s) => s.sessions);
  const meta = useThreadMeta((s) => s.meta);
  const autoTitles = useThreadMeta((s) => s.autoTitles);
  useEffect(() => {
    void useThreadMeta.getState().hydrate();
  }, []);

  const rows = useMemo<OpenRow[]>(() => {
    const byLeaf = new Map(threads.map((thread) => [thread.leafId, thread]));
    const list: OpenRow[] = agentsInTabs(sessions, tabIds).map((session) => {
      const thread = byLeaf.get(session.leafId) ?? null;
      return {
        leafId: session.leafId,
        tabId: session.tabId,
        agent: session.agent,
        name: displayAgentInstance(session.agent, session.name),
        key: threadKey(
          thread?.agent ?? session.agent,
          thread?.sessionId,
          session.leafId,
        ),
        session,
        thread,
      };
    });
    for (const thread of threads) {
      if (sessions[thread.leafId] || !tabIds.has(thread.tabId)) continue;
      list.push({
        leafId: thread.leafId,
        tabId: thread.tabId,
        agent: thread.agent,
        name: thread.name,
        key: threadKey(thread.agent, thread.sessionId, thread.leafId),
        session: null,
        thread,
      });
    }
    return list;
  }, [sessions, tabIds, threads]);

  // Working rows show how long their turn has run: a tick each second under a
  // minute and each minute after, only while the list is in view. Snoozes end
  // on the same clock.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible) return;
    const starts = rows.flatMap((row) =>
      row.session?.status === "working" && row.session.turnStartedAt != null
        ? [row.session.turnStartedAt]
        : [],
    );
    setNow(Date.now());
    let timer = 0;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const wait = nextDurationTickMs(starts, current) ?? 60_000;
      timer = window.setTimeout(tick, wait + 15);
    };
    timer = window.setTimeout(tick, starts.length ? 0 : 60_000);
    return () => window.clearTimeout(timer);
  }, [visible, rows]);

  // Search: names and titles at once, what was said after a pause.
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Record<ThreadKey, SessionHit>>({});
  const [searching, setSearching] = useState(false);
  const accountKey = accountDirs.join("\n");
  useEffect(() => {
    const text = query.trim();
    setHits({});
    if (!root || text.length < 2) {
      setSearching(false);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      setSearching(true);
      const channel = new Channel<SessionHit>();
      channel.onmessage = (hit) => {
        if (!live) return;
        setHits((current) => ({
          ...current,
          [threadKey(hit.agent, hit.sessionId, 0)]: hit,
        }));
      };
      invoke("anbo_search_agent_sessions", {
        root,
        accountDirs: accountKey ? accountKey.split("\n") : [],
        query: text,
        onHit: channel,
      })
        .catch(() => {})
        .finally(() => {
          if (live) setSearching(false);
        });
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, root, accountKey]);

  // The folder's earlier sessions, read when that section opens or a search
  // runs; read again when a thread opens or closes.
  const [pastOpen, setPastOpen] = useState(false);
  const [pastShown, setPastShown] = useState(PAST_PAGE);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [past, setPast] = useState<PastSession[] | null>(null);
  const openKeys = useMemo(
    () =>
      new Set(
        threads.flatMap((thread) =>
          thread.sessionId
            ? [threadKey(thread.agent, thread.sessionId, thread.leafId)]
            : [],
        ),
      ),
    [threads],
  );
  const openSignature = [...openKeys].sort().join("|");
  const wantPast = visible && !!root && (pastOpen || query.trim().length > 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when a thread opens or closes (openSignature)
  useEffect(() => {
    if (!wantPast || !root) return;
    let live = true;
    invoke<PastSession[]>("anbo_list_agent_sessions", {
      root,
      accountDirs: accountKey ? accountKey.split("\n") : [],
    })
      .then((list) => {
        if (!live) return;
        setPast(list);
        for (const session of list) {
          if (session.title)
            useThreadMeta
              .getState()
              .noteAutoTitle(
                threadKey(session.agent, session.sessionId, 0),
                session.title,
              );
        }
      })
      .catch(() => live && setPast([]));
    return () => {
      live = false;
    };
  }, [wantPast, root, accountKey, openSignature]);

  const text = query.trim();
  const filteredRows = rows.filter(
    (row) =>
      !text ||
      hits[row.key] !== undefined ||
      matches(
        text,
        row.name,
        displayAgent(row.agent),
        meta[row.key]?.title,
        autoTitles[row.key],
      ),
  );
  const sections = sortRows(filteredRows, meta, now);
  const pastList = (past ?? [])
    .filter(
      (session) =>
        !openKeys.has(threadKey(session.agent, session.sessionId, 0)),
    )
    .filter((session) => {
      const key = threadKey(session.agent, session.sessionId, 0);
      return (
        !text ||
        hits[key] !== undefined ||
        matches(
          text,
          meta[key]?.title,
          session.title,
          session.firstPrompt,
          displayAgent(session.agent),
        )
      );
    });
  const showPast = pastOpen || text.length > 0;

  const renderRows = (list: OpenRow[]) => (
    <div className="flex flex-col gap-0.5">
      {list.map((row) => (
        <AgentRow
          key={row.leafId}
          row={row}
          current={row.leafId === activeLeafId}
          now={now}
          hit={hits[row.key]}
          query={text}
          onActivate={onActivate}
        />
      ))}
    </div>
  );

  const anyOpen = rows.length > 0;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center px-3">
        <span className="text-note font-semibold uppercase tracking-wide text-muted-foreground/70">
          Agents in this workspace
        </span>
      </div>
      <div className="shrink-0 px-2 pb-1.5">
        <label className="flex h-7 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2 text-chrome text-muted-foreground focus-within:border-primary/50">
          <HugeiconsIcon icon={Search01Icon} size={12} className="shrink-0" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="Search threads and messages"
            aria-label="Search threads and what was said in them"
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground/70"
          />
          {searching ? (
            <span className="shrink-0 text-note text-muted-foreground/70">
              Searching…
            </span>
          ) : null}
        </label>
      </div>
      <div className="panel-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {!anyOpen && !text ? (
          <p className="px-2 pt-1 pb-2 text-chrome leading-relaxed text-muted-foreground">
            No agents here yet. Launch one to see its name, what it is doing and
            what it has used.
          </p>
        ) : null}
        {sections.pinned.length > 0 ? (
          <>
            <SectionLabel label="Pinned" />
            {renderRows(sections.pinned)}
          </>
        ) : null}
        {sections.working.length > 0 ? (
          <>
            <SectionLabel label="Working" />
            {renderRows(sections.working)}
          </>
        ) : null}
        {sections.ready.length > 0 ? (
          <>
            {sections.pinned.length + sections.working.length > 0 ? (
              <SectionLabel label="Ready" />
            ) : null}
            {renderRows(sections.ready)}
          </>
        ) : null}
        {sections.snoozed.length > 0 ? (
          <>
            <SectionLabel
              label="Snoozed"
              count={sections.snoozed.length}
              open={snoozedOpen || !!text}
              onToggle={() => setSnoozedOpen((open) => !open)}
            />
            {snoozedOpen || text ? renderRows(sections.snoozed) : null}
          </>
        ) : null}
        {text && filteredRows.length === 0 && pastList.length === 0 ? (
          <p className="px-2 pt-1 text-chrome text-muted-foreground">
            {searching ? "Searching what was said…" : "No thread matches."}
          </p>
        ) : null}
        <NewAgentButton onLaunch={onLaunch} />
        {root ? (
          <div className="mt-2">
            <SectionLabel
              label="Past sessions"
              count={past ? pastList.length : undefined}
              open={showPast}
              onToggle={() => setPastOpen((open) => !open)}
            />
            {showPast ? (
              past === null ? (
                <p className="px-2 py-1 text-note text-muted-foreground">
                  Reading this folder's sessions…
                </p>
              ) : pastList.length === 0 ? (
                <p className="px-2 py-1 text-note text-muted-foreground">
                  {text
                    ? "No past session matches."
                    : "No other Claude or Codex sessions in this folder."}
                </p>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {pastList.slice(0, text ? 40 : pastShown).map((session) => (
                    <PastRow
                      key={`${session.agent}:${session.sessionId}`}
                      session={session}
                      now={now}
                      hit={hits[threadKey(session.agent, session.sessionId, 0)]}
                    />
                  ))}
                  {!text && pastList.length > pastShown ? (
                    <button
                      type="button"
                      onClick={() => setPastShown((count) => count + PAST_PAGE)}
                      className="rounded-md px-2 py-1 text-left text-note text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      Show more ({pastList.length - pastShown})
                    </button>
                  ) : null}
                </div>
              )
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** How many agents in these tabs wait for the user, on the rail's button. */
/** How many agents of the workspace wait for the user, beside Agents. */
export function AgentsWaitingBadge({
  tabIds,
}: {
  tabIds: ReadonlySet<number>;
}) {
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
    <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none tabular-nums text-primary-foreground">
      {count > 9 ? "9+" : count}
    </span>
  );
}
