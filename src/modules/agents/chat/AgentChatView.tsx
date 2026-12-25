import { RunCommandProvider } from "@/components/ai-elements/chat-code";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useClock } from "@/lib/useClock";
import { cn } from "@/lib/utils";
import { useLeafWorktree } from "@/modules/agents/lib/agentWorktree";
import { COMPACT_CONTENT } from "@/modules/explorer/lib/menuItemClass";
import { useScheduledTasks } from "@/modules/schedule/scheduleStore";
import { useLeafView } from "@/modules/terminal/lib/leafView";
import {
  readTerminalScreen,
  shellStartError,
} from "@/modules/terminal/lib/terminalBridge";
import {
  ComputerTerminal01Icon,
  GitBranchIcon,
  GitCompareIcon,
  GitPullRequestIcon,
  MoreHorizontalIcon,
  Search01Icon,
  SidebarRightIcon,
  ViewIcon,
  ViewOffSlashIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  DROPDOWN_KIT,
  ThreadMenuItems,
  type ThreadMenuTarget,
} from "../components/ThreadMenus";
import { AgentIcon } from "../lib/agentIcon";
import { readAgentScreen } from "../lib/agentScreenClassifier";
import {
  type AgentUsage,
  currentLimits,
  formatTokens,
  limitLabel,
  usageSummary,
  useAgentUsageStore,
} from "../lib/agentUsage";
import { displayAgent } from "../lib/format";
import {
  FIND_IN_THREAD_EVENT,
  RENAME_THREAD_EVENT,
  threadActions,
} from "../lib/threadActions";
import { type ThreadKey, threadKey, useThreadMeta } from "../lib/threadMeta";
import { useAgentResumeStatus } from "../store/agentResumeStatus";
import { useAgentStore } from "../store/agentStore";
import {
  buildTurns,
  type ChatItem,
  type ChatList,
  latestTodos,
  pendingQuestion,
} from "./chatItems";
import { useFreshSessions } from "./freshSession";
import { effortLabel, useModelName } from "./modelChoices";
import { startSideChat } from "./sideChat";
import { PromptCard, QuestionCard, ScreenCard, TodoCard } from "./ThreadCards";
import { ThreadComposer } from "./ThreadComposer";
import { EarlierSessions } from "./ThreadEarlier";
import { revealItem, ThreadFindBar, ThreadRail } from "./ThreadNav";
import {
  BackgroundLine,
  GoalRow,
  QueuedBubbles,
  ReadAloudBar,
  stopReading,
  useReadAloud,
} from "./ThreadRows";
import {
  type PanelState,
  SubagentThread,
  ThreadSidePanel,
  usePanelBusy,
} from "./ThreadSidePanel";
import {
  type BranchActions,
  ThreadTimeline,
  type ToolView,
} from "./ThreadTimeline";
import {
  type ClaudeMode,
  cliFooterModel,
  declineOption,
  isModelPrompt,
  isPermissionPrompt,
  sameState,
  type TerminalPrompt,
} from "./terminalPrompt";
import { ThreadAwake, useThreadAwake } from "./threadAwake";
import {
  type TurnChanges,
  useTurnRanges,
  useTurnRevert,
} from "./threadChanges";
import { queueOf } from "./threadDrafts";
import { type CliProblem, cliProblemOf, liveTailOf } from "./threadExtras";
import { runInTerminalBeside } from "./threadFiles";
import {
  answerTerminalPrompt,
  cancelTerminalPrompt,
  claudeModeOf,
  sendThreadMessage,
  setClaudeMode,
  type ThreadAgent,
  terminalPromptOf,
} from "./threadInput";
import {
  type Load,
  ScrollToEnd,
  type ThreadProps,
  useChatTranscript,
  useStickToBottom,
} from "./threadTranscript";

type Props = ThreadProps;

/** Turns drawn at first; older ones come in steps of the same size. */
const PAGE = 40;

/** How often the terminal is read for a menu while the agent may wait. */
const PROMPT_POLL_MS = 600;

/**
 * The menu the agent's terminal shows (a permission, a trust question, a
 * picker), read while `active`: only while the agent is not busy or waits
 * for the user, so a working agent costs nothing.
 */
function useTerminalScreen(
  leafId: number,
  active: boolean,
  agent: ThreadAgent,
): {
  prompt: TerminalPrompt | null;
  mode: ClaudeMode | null;
  problem: CliProblem | null;
  footer: { model: string; effort?: string } | null;
} {
  const claude = agent === "claude";
  const footerOf = agent === "claude" ? null : agent;
  const [prompt, setPrompt] = useState<TerminalPrompt | null>(null);
  const [mode, setMode] = useState<ClaudeMode | null>(null);
  const [problem, setProblem] = useState<CliProblem | null>(null);
  // Their footers name the model they run now; their transcripts do not
  // (Antigravity's) or only from the next message.
  const [footer, setFooter] = useState<{
    model: string;
    effort?: string;
  } | null>(null);
  const awake = useThreadAwake();
  useEffect(() => {
    if (!awake) return;
    if (!active) {
      setPrompt(null);
      setProblem(null);
      return;
    }
    const read = () => {
      const tail = readTerminalScreen(leafId, 30);
      setProblem(cliProblemOf(tail, agent));
      if (footerOf) {
        const shown = cliFooterModel(
          readTerminalScreen(leafId, 64) ?? "",
          footerOf,
        );
        if (shown) {
          setFooter((previous) =>
            previous?.model === shown.model && previous?.effort === shown.effort
              ? previous
              : shown,
          );
        }
      }
      const next = terminalPromptOf(leafId);
      setPrompt((previous) =>
        previous && next && sameState(previous, next) ? previous : next,
      );
      if (claude) {
        const shown = claudeModeOf(leafId);
        if (shown) setMode(shown);
      }
    };
    read();
    const timer = setInterval(read, PROMPT_POLL_MS);
    return () => clearInterval(timer);
  }, [leafId, active, claude, agent, footerOf, awake]);
  return { prompt, mode, problem, footer };
}

/** How long a screen nothing here can read stands still before it shows in
 *  the thread: an agent at work or starting up keeps drawing. */
const STUCK_MS = 8_000;
/** The same once the agent has been ready: a command opened that screen. */
const OPENED_MS = 2_500;
/** An agent known to wait, whose question has not been read by now. */
const UNREAD_MS = 1_200;

/** Whether the agent stands on a screen the thread has no card for. */
function useStuckScreen(
  leafId: number,
  agent: ThreadAgent,
  running: boolean,
  attention: boolean,
  working: boolean,
): boolean {
  const [stuck, setStuck] = useState(false);
  const last = useRef({ screen: "", since: 0, known: false, stuck: false });
  // biome-ignore lint/correctness/useExhaustiveDependencies: another run starts over
  useEffect(() => {
    last.current = {
      screen: "",
      since: Date.now(),
      known: false,
      stuck: false,
    };
    setStuck(false);
  }, [leafId, running]);
  const awake = useThreadAwake();
  const rested = useRef(false);
  useEffect(() => {
    if (!awake) {
      rested.current = true;
      return;
    }
    // A screen not looked at for a while has not been seen standing still.
    if (rested.current) last.current.since = Date.now();
    rested.current = false;
    if (!running) return;
    const read = () => {
      const now = last.current;
      const screen = readTerminalScreen(leafId, 64) ?? "";
      const { state } = readAgentScreen(agent, screen);
      const asks = attention || state === "attention";
      now.known ||= state !== null;
      // Before the agent draws, the screen holds the shell's line alone.
      const drawn = screen.split("\n").filter((row) => row.trim()).length > 3;
      const readable = asks
        ? !!terminalPromptOf(leafId)
        : state !== null || !(drawn || now.known);
      if (readable || (!now.stuck && !asks && screen !== now.screen))
        now.since = Date.now();
      now.screen = screen;
      const wait = asks
        ? UNREAD_MS
        : now.known && !working
          ? OPENED_MS
          : STUCK_MS;
      // Once it shows, it stays while keys are pressed there.
      now.stuck = !readable && (now.stuck || Date.now() - now.since >= wait);
      setStuck(now.stuck);
    };
    read();
    const timer = setInterval(read, 600);
    return () => clearInterval(timer);
  }, [leafId, agent, running, attention, working, awake]);
  return stuck;
}

/** How often the terminal is read for the work in progress. */
const TAIL_POLL_MS = 1_000;

/**
 * What the terminal shows of the agent's work while it works, as a preview
 * of the answer being written: the transcript has a message only once it is
 * whole.
 */
function useLiveTail(leafId: number, agent: ThreadAgent, busy: boolean) {
  const working = useThreadAwake() && busy;
  const [tail, setTail] = useState<{
    status: string | null;
    lines: string[];
  } | null>(null);
  useEffect(() => {
    if (!working) {
      setTail(null);
      return;
    }
    const read = () => {
      const next = liveTailOf(readTerminalScreen(leafId, 40), agent);
      setTail((previous) =>
        previous &&
        previous.status === next.status &&
        previous.lines.join("\n") === next.lines.join("\n")
          ? previous
          : next,
      );
    };
    read();
    const timer = setInterval(read, TAIL_POLL_MS);
    return () => clearInterval(timer);
  }, [leafId, agent, working]);
  return tail;
}

/** Where each thread was scrolled to; null at its end. */
const scrollPlaces = new Map<number, number | null>();

/** Resumes planned for when a usage limit resets, by leaf. */
const resumePlans = new Map<
  number,
  { at: number; timer: ReturnType<typeof setTimeout> }
>();

/** A limit's window, what it used and when it resets, as a sentence. */
function limitLine(limit: AgentUsage["limits"][number], now: number): string {
  const parts = [
    `${limitLabel(limit)}: ${Math.round(limit.usedPercent)}% used`,
  ];
  if (limit.resetsAt) {
    const left = limit.resetsAt * 1000 - now;
    const window = limit.windowMinutes * 60_000;
    const gone = window > 0 ? 1 - left / window : 0;
    if (gone > 0.05 && gone < 1) {
      const pace = Math.round(limit.usedPercent / gone);
      parts.push(`on pace for ${pace}% by the reset`);
    }
    parts.push(
      `resets ${new Date(limit.resetsAt * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`,
    );
  }
  return parts.join(", ");
}

/** The usage card's text: context, cost and each limit's pace. */
function usageDetail(usage: AgentUsage, now: number): string {
  const lines: string[] = [];
  if (usage.contextTokens > 0) {
    const share = usage.contextWindow
      ? ` (${Math.round((usage.contextTokens / usage.contextWindow) * 100)}% of ${formatTokens(usage.contextWindow)})`
      : "";
    lines.push(`Context: ${formatTokens(usage.contextTokens)}${share}`);
  }
  for (const limit of currentLimits(usage.limits, now))
    lines.push(limitLine(limit, now));
  return lines.join("\n");
}

/** The last choice of tool visibility, for threads opened after it. */
let lastToolView: ToolView = "all";

const TOOL_VIEWS: { view: ToolView; label: string; next: ToolView }[] = [
  { view: "all", label: "All tool calls", next: "failed" },
  { view: "failed", label: "Failed tool calls only", next: "none" },
  { view: "none", label: "Tool calls hidden", next: "all" },
];

function ThreadTitle({
  threadKeyValue,
  autoTitle,
}: {
  threadKeyValue: ThreadKey;
  autoTitle: string | null | undefined;
}) {
  const meta = useThreadMeta((s) => s.meta[threadKeyValue]);
  const [renaming, setRenaming] = useState(false);
  const title = meta?.title || autoTitle || null;
  useEffect(() => {
    const rename = (event: Event) => {
      if (
        (event as CustomEvent<{ key: string }>).detail?.key === threadKeyValue
      )
        setRenaming(true);
    };
    window.addEventListener(RENAME_THREAD_EVENT, rename);
    return () => window.removeEventListener(RENAME_THREAD_EVENT, rename);
  }, [threadKeyValue]);
  if (renaming) {
    return (
      <input
        // biome-ignore lint/a11y/noAutofocus: the user asked to rename it now
        autoFocus
        defaultValue={meta?.title ?? ""}
        placeholder={autoTitle ?? "Thread name"}
        aria-label="Thread name"
        maxLength={120}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            useThreadMeta
              .getState()
              .rename(threadKeyValue, event.currentTarget.value);
            setRenaming(false);
          } else if (event.key === "Escape") setRenaming(false);
        }}
        onBlur={(event) => {
          useThreadMeta
            .getState()
            .rename(threadKeyValue, event.currentTarget.value);
          setRenaming(false);
        }}
        className="h-6 min-w-24 flex-1 rounded-md border border-primary/50 bg-background px-1.5 text-chrome text-foreground outline-none"
      />
    );
  }
  return (
    <button
      type="button"
      onDoubleClick={() => setRenaming(true)}
      title={
        title
          ? `${title}. Double-click to rename (F2)`
          : "Double-click to name this thread (F2)"
      }
      className="min-w-12 cursor-text truncate rounded px-1 text-left text-chrome text-foreground/70 hover:bg-accent/60"
    >
      {title ?? <span className="text-muted-foreground/60">Untitled</span>}
    </button>
  );
}

function ThreadMenuButton({
  target,
  onFind,
}: {
  target: ThreadMenuTarget;
  onFind: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Thread actions"
          title="Thread actions"
          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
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
          onRename={() =>
            window.dispatchEvent(
              new CustomEvent(RENAME_THREAD_EVENT, {
                detail: { key: target.key },
              }),
            )
          }
          onFind={onFind}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ThreadHeader({
  agent,
  name,
  leafId,
  sessionId,
  forkPending,
  accountDir,
  model,
  effort,
  status,
  info,
  toolView,
  onToolView,
  onFind,
  onShowTerminal,
  panelOpen,
  panelBusy,
  onPanel,
  diffOpen,
  onDiff,
}: {
  agent: string;
  name: string;
  leafId: number;
  sessionId: string | null;
  /** A fork whose CLI has not written its own session yet. */
  forkPending: boolean;
  accountDir: string | null;
  model?: string;
  effort?: string;
  status: string;
  info?: ChatList["info"];
  toolView: ToolView;
  onToolView: (view: ToolView) => void;
  onFind: () => void;
  onShowTerminal: () => void;
  panelOpen: boolean;
  /** Subagents and side chats at work. */
  panelBusy: number;
  onPanel: () => void;
  diffOpen: boolean;
  onDiff: () => void;
}) {
  const view =
    TOOL_VIEWS.find((entry) => entry.view === toolView) ?? TOOL_VIEWS[0];
  const usage = useAgentUsageStore((s) => s.byLeaf[leafId]);
  const now = useClock(60_000);
  const usageText = usage ? usageSummary(usage, now).join(" · ") : null;
  const modelName = useModelName(agent, model);
  const cliAndModel = [
    displayAgent(agent),
    [modelName, effort && effortLabel(effort)].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(" · ");
  // An agent in its own worktree shows its branch at any width (r176).
  const worktree = useLeafWorktree(leafId);
  const branch = info?.branch ?? worktree?.branch ?? null;
  const origin = info?.derivedFrom[info.derivedFrom.length - 1];
  const key = threadKey(agent, sessionId, leafId);
  useEffect(() => {
    useThreadMeta.getState().noteAutoTitle(key, info?.title);
  }, [key, info?.title]);
  const target: ThreadMenuTarget = {
    key,
    leafId,
    session:
      sessionId && (agent === "claude" || agent === "codex")
        ? { agent, sessionId, accountDir }
        : null,
  };
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-border/50 border-b px-3">
      <AgentIcon agent={agent} size={14} />
      <span className="max-w-40 shrink-0 truncate text-body text-foreground">
        {name}
      </span>
      <ThreadTitle threadKeyValue={key} autoTitle={info?.title} />
      {/* The composer names the model in a thread on a phone or beside another
          pane, and the title keeps the room. */}
      <span
        className="hidden min-w-0 shrink-[4] truncate text-chrome text-muted-foreground @[42rem]/thread:inline"
        title={cliAndModel}
      >
        {cliAndModel}
      </span>
      <span className="shrink-0 text-chrome text-muted-foreground">
        · {status}
      </span>
      {worktree ? (
        <span
          className="inline-flex max-w-24 shrink-0 items-center gap-1 rounded bg-primary/10 px-1 text-note text-primary @[30rem]/thread:max-w-56"
          title={`Own worktree: ${worktree.path}\nBranch ${branch}${worktree.baseBranch ? `, from ${worktree.baseBranch}` : ""}${worktree.base ? ` at ${worktree.base.slice(0, 8)}` : ""}`}
        >
          <HugeiconsIcon icon={GitBranchIcon} size={11} className="shrink-0" />
          <span className="truncate">{branch}</span>
        </span>
      ) : branch ? (
        <span
          className="hidden min-w-0 shrink items-center gap-1 truncate text-note text-muted-foreground @[40rem]/thread:inline-flex"
          title={`Git branch: ${branch}`}
        >
          <HugeiconsIcon icon={GitBranchIcon} size={11} className="shrink-0" />
          <span className="truncate">{branch}</span>
        </span>
      ) : null}
      {info?.prs.map((pr) => (
        <a
          key={pr.url}
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          title={`Pull request #${pr.number}`}
          className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={GitPullRequestIcon} size={11} />#{pr.number}
        </a>
      ))}
      {forkPending ? (
        <span
          className="shrink-0 rounded bg-primary/15 px-1 text-note text-primary"
          title="This fork shows the conversation it came from. Its own session starts with your next message."
        >
          Fork
        </span>
      ) : origin ? (
        <span
          className="hidden shrink-0 rounded bg-muted px-1 text-note text-muted-foreground @[40rem]/thread:inline"
          title={`This session comes from session ${origin.id.slice(0, 8)} (${origin.via || "earlier session"})`}
        >
          {origin.via === "fork"
            ? "Forked"
            : origin.via === "branch"
              ? "Branched"
              : "Continued"}
        </span>
      ) : null}
      <span aria-hidden className="min-w-0 flex-1" />
      {usageText ? (
        <span
          className="hidden min-w-0 cursor-default truncate text-note text-muted-foreground @[42rem]/thread:inline"
          title={usage ? usageDetail(usage, now) : undefined}
        >
          {usageText}
        </span>
      ) : null}
      <button
        type="button"
        onClick={onFind}
        aria-label="Find in this thread"
        title="Find in this thread (Ctrl+F)"
        // Narrower than this, Find is in the thread's ⋯ menu.
        className="hidden size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground @[30rem]/thread:grid"
      >
        <HugeiconsIcon icon={Search01Icon} size={13} />
      </button>
      <button
        type="button"
        onClick={() => onToolView(view.next)}
        aria-label={view.label}
        title={`${view.label}. Click for: ${TOOL_VIEWS.find((entry) => entry.view === view.next)?.label}`}
        className={cn(
          "hidden size-6 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground @[30rem]/thread:grid",
          toolView === "all" ? "text-muted-foreground" : "text-primary",
        )}
      >
        <HugeiconsIcon
          icon={toolView === "none" ? ViewOffSlashIcon : ViewIcon}
          size={13}
        />
      </button>
      <button
        type="button"
        onClick={onDiff}
        aria-label="Changes"
        aria-pressed={diffOpen}
        title="What the turns changed (Ctrl+Alt+D)"
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground",
          diffOpen ? "bg-accent text-foreground" : "text-muted-foreground",
        )}
      >
        <HugeiconsIcon icon={GitCompareIcon} size={13} />
      </button>
      <button
        type="button"
        onClick={onPanel}
        aria-label="Subagents and side chats"
        aria-pressed={panelOpen}
        title={`Subagents and side chats${panelBusy ? `: ${panelBusy} at work` : ""} (Ctrl+Alt+B)`}
        className={cn(
          "relative grid size-6 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground",
          panelOpen ? "bg-accent text-foreground" : "text-muted-foreground",
        )}
      >
        <HugeiconsIcon icon={SidebarRightIcon} size={13} />
        {panelBusy ? (
          <span className="-right-0.5 -top-0.5 absolute grid h-3 min-w-3 place-items-center rounded-full bg-primary px-0.5 text-[9px] text-primary-foreground leading-none">
            {panelBusy}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        onClick={onShowTerminal}
        aria-label="Show this agent's terminal"
        title="Show this agent's terminal"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
        <span className="hidden @[34rem]/thread:inline">Terminal</span>
      </button>
      <ThreadMenuButton target={target} onFind={onFind} />
    </div>
  );
}

/** How long a tab may show no agent before the thread says none runs. */
const START_GRACE_MS = 12_000;
/** The same for one that ran here a moment ago: it quit. */
const QUIT_GRACE_MS = 1_500;

function NotRunning({
  name,
  leafId,
  onShowTerminal,
  onResume,
}: {
  name: string;
  leafId: number;
  onShowTerminal: () => void;
  /** Present when the session is known: its CLI's own resume. */
  onResume?: () => void;
}) {
  // The reason stands in the terminal, which a thread does not show.
  const error = shellStartError(leafId);
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-chrome text-muted-foreground">
      <span className="min-w-0 flex-1">
        {error
          ? `${name}'s terminal could not start: ${error}`
          : `${name} is not running in this tab.`}{" "}
        Its conversation stays here;
        {onResume
          ? " resume it to go on where it stopped."
          : " start it again from the terminal, or open a new one from Launch."}
      </span>
      {onResume ? (
        <button
          type="button"
          onClick={onResume}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-primary px-2 text-chrome text-primary-foreground hover:bg-primary/90"
        >
          Resume session
        </button>
      ) : null}
      <button
        type="button"
        onClick={onShowTerminal}
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 px-2 text-chrome text-foreground hover:bg-accent"
      >
        <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
        Show terminal
      </button>
    </div>
  );
}

function EmptyState({
  load,
  name,
  agent,
  quiet,
  offline,
  resuming,
  unconfirmed,
  onShowTerminal,
}: {
  load: Load;
  name: string;
  agent: string;
  /** A message went out a while ago and nothing came back here. */
  quiet: boolean;
  /** No agent runs in this tab. */
  offline: boolean;
  /** The agent is being brought back, which can wait for free memory. */
  resuming: boolean;
  /** It was, and Anbo saw no start: its shell may not tell of one. */
  unconfirmed: boolean;
  onShowTerminal: () => void;
}) {
  const unseen = unconfirmed && load !== "ready";
  return (
    <div className="flex flex-col items-center gap-2 py-16 text-center text-chrome text-muted-foreground">
      <AgentIcon agent={agent} size={22} />
      {offline ? (
        <span>
          {load === "loading"
            ? `${name}'s conversation shows here once its terminal runs.`
            : `No messages, and ${name} is not running in this tab.`}
        </span>
      ) : resuming && load !== "ready" ? (
        <span>
          Bringing {name} back. Its conversation shows here once it runs; when
          several agents start at once, each waits for free memory.
        </span>
      ) : load === "loading" && !unseen ? (
        <span>Reading {name}'s conversation…</span>
      ) : quiet || unseen ? (
        <>
          <span>
            {unseen
              ? `Anbo cannot see whether ${name} started. Its terminal shows it.`
              : `${name} has not answered here yet. Its terminal may say why, such as a sign-in or a usage limit.`}
          </span>
          <button
            type="button"
            onClick={onShowTerminal}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 px-2 text-chrome text-foreground hover:bg-accent"
          >
            <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
            Show terminal
          </button>
        </>
      ) : (
        <span>
          No messages yet. What you send here is typed into {name}'s terminal.
        </span>
      )}
    </div>
  );
}

/** How long a sent message may go unanswered before the thread says so. */
const QUIET_AFTER_MS = 15_000;

/**
 * A thread, which rests while nobody sees it (`ThreadAwake`). One with a
 * message waiting for the agent's turn to end, or in the middle of a rewind,
 * keeps working out of sight: that message has to go out.
 */
export default function AgentChatView({
  visible = true,
  ...props
}: Props & { visible?: boolean }) {
  const [held, setHeld] = useState(() => queueOf(props.leafId).length > 0);
  return (
    <ThreadAwake.Provider value={visible || held}>
      <ThreadView {...props} visible={visible} onHold={setHeld} />
    </ThreadAwake.Provider>
  );
}

function ThreadView(
  props: Props & { visible: boolean; onHold: (held: boolean) => void },
) {
  const { leafId, spaceId, agent, cwd, className, visible, onHold } = props;
  const session = useAgentStore((s) => s.sessions[leafId]);
  const showTerminalFor = useLeafView((s) => s.showTerminal);
  const { list, load, earlier } = useChatTranscript(props, session?.startedAt);
  // A new session in the same tab (after /clear): the one before stays
  // readable above a "New session" divider. A fork's first session is not a
  // move.
  const lastSession = useRef(props.sessionId);
  useEffect(() => {
    const previous = lastSession.current;
    lastSession.current = props.sessionId;
    if (previous && props.sessionId && previous !== props.sessionId)
      useFreshSessions.getState().moved(leafId, previous);
  }, [props.sessionId, leafId]);
  const name = session?.name || props.tabName || displayAgent(agent);
  const [subagent, setSubagent] = useState<string | null>(null);
  // Prompts a scheduled task sent into this thread (round 179), for the
  // "Scheduled" label above them. A string, so a run's status changes do
  // not draw the timeline again.
  const scheduledKey = useScheduledTasks((state) => {
    const ownKey = props.sessionId ? `${agent}:${props.sessionId}` : null;
    return state.tasks
      .filter((task) =>
        task.runs.some(
          (run) =>
            run.leafId === leafId ||
            (ownKey !== null && run.threadKey === ownKey),
        ),
      )
      .map((task) => `${task.prompt.trim()}\u0000${task.title}`)
      .join("\u0001");
  });
  const scheduledTitle = useMemo(() => {
    const titles = new Map(
      scheduledKey
        ? scheduledKey.split("\u0001").map((entry) => {
            const [prompt, title] = entry.split("\u0000");
            return [prompt, title] as const;
          })
        : [],
    );
    return titles.size
      ? (text: string) => titles.get(text.trim()) ?? null
      : undefined;
  }, [scheduledKey]);
  const [panel, setPanel] = useState<PanelState | null>(null);
  const panelBusy = usePanelBusy(agent, props.sessionId, leafId, list.items);
  // Claude's status line names its model and effort as they are now, also
  // after a resume; the transcript is the fallback when there is no tap.
  const tapped = useAgentUsageStore((s) =>
    agent === "claude" ? s.byLeaf[leafId] : undefined,
  );
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [quiet, setQuiet] = useState(false);
  const empty = list.items.length === 0;
  useEffect(() => {
    setQuiet(false);
    if (sentAt === null || !empty) return;
    const timer = setTimeout(
      () => setQuiet(true),
      Math.max(0, sentAt + QUIET_AFTER_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [sentAt, empty]);

  // Edit from here: until Claude's next prompt writes the cut, the thread
  // leaves out the rewound prompt and what followed it.
  const [cutAt, setCutAt] = useState<string | null>(null);
  const shownItems = useMemo(() => {
    if (!cutAt) return list.items;
    const at = list.items.findIndex((item) => item.id === cutAt);
    return at < 0 ? list.items : list.items.slice(0, at);
  }, [list.items, cutAt]);
  const allTurns = useMemo(() => buildTurns(shownItems), [shownItems]);
  const [shown, setShown] = useState(PAGE);
  const hidden = Math.max(0, allTurns.length - shown);
  const turns = hidden ? allTurns.slice(hidden) : allTurns;
  const todos = useMemo(() => latestTodos(list.items), [list.items]);
  const question = useMemo(() => pendingQuestion(list.items), [list.items]);
  const history = useMemo(
    () =>
      list.items
        .filter((item) => item.kind === "user" && item.text.trim())
        .map((item) => item.text)
        .slice(-50),
    [list.items],
  );
  const subagentItem = subagent
    ? list.items.find((item) => item.id === subagent)
    : undefined;

  const attention = session?.phase === "attention";
  const working = session?.status === "working" && !attention;
  // What each turn changed, from Anbo's checkpoints (round 177).
  const { ranges, options: turnOptions } = useTurnRanges(
    cwd,
    props.sessionId,
    leafId,
    allTurns,
    working,
  );
  const othersWorking = useAgentStore((s) => {
    let count = 0;
    for (const other of Object.values(s.sessions))
      if (other.leafId !== leafId && other.phase === "working") count += 1;
    return count;
  });
  const revert = useTurnRevert({
    cwd,
    leafId,
    sessionId: props.sessionId,
    name,
    working,
    othersWorking,
    ranges,
  });
  const revertStart = useRef(revert.start);
  revertStart.current = revert.start;
  const worktreeBase = useLeafWorktree(leafId)?.base ?? null;
  const changes = useMemo<TurnChanges | undefined>(
    () =>
      cwd && ranges.size
        ? {
            cwd,
            ranges,
            onView: (turnId) =>
              setPanel({ tab: "diff", diff: { kind: "turn", turnId } }),
            onRevert: (turnId) => void revertStart.current(turnId),
          }
        : undefined,
    [cwd, ranges],
  );
  // A tab whose agent was not started again, or whose agent quit.
  const resume = useAgentResumeStatus((s) => s.status[leafId]);
  const resuming = resume === "resuming";
  const unconfirmed = resume === "unconfirmed" && !session;
  const [graceOver, setGraceOver] = useState(false);
  const ran = useRef(false);
  useEffect(() => {
    if (session) {
      ran.current = true;
      return;
    }
    setGraceOver(false);
    const timer = setTimeout(
      () => setGraceOver(true),
      ran.current ? QUIT_GRACE_MS : START_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [session]);
  const offline = !session && graceOver && !resuming && !unconfirmed;
  const status = offline
    ? "Not running"
    : attention
      ? "Needs you"
      : working
        ? "Working"
        : session?.status === "waiting"
          ? "Ready"
          : (session?.status ?? "Starting");
  const { scroller, away, onScroll, toEnd, restore, hold } = useStickToBottom();
  // The thread opens where the user left it, once its rows are in.
  const restored = useRef(false);
  const filled = list.items.length > 0;
  useLayoutEffect(() => {
    if (restored.current || !filled) return;
    restored.current = true;
    const top = scrollPlaces.get(leafId);
    if (typeof top === "number") restore(top);
  }, [filled, leafId, restore]);
  const keepPlace = (event: React.UIEvent<HTMLDivElement>) => {
    onScroll(event);
    const element = event.currentTarget;
    const atEnd =
      element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    scrollPlaces.set(leafId, atEnd ? null : element.scrollTop);
  };
  const section = useRef<HTMLElement>(null);
  const [toolView, setToolView] = useState<ToolView>(lastToolView);
  const [finding, setFinding] = useState(false);
  // A search in the thread list opens this thread on what it found.
  const [findSeed, setFindSeed] = useState("");
  useEffect(() => {
    const find = (event: Event) => {
      const detail = (event as CustomEvent<{ leafId: number; query: string }>)
        .detail;
      if (detail?.leafId !== leafId) return;
      setFindSeed(detail.query);
      setFinding(true);
    };
    window.addEventListener(FIND_IN_THREAD_EVENT, find);
    return () => window.removeEventListener(FIND_IN_THREAD_EVENT, find);
  }, [leafId]);
  const [insert, setInsert] = useState<{
    text: string;
    at: number;
    plain?: boolean;
    replace?: boolean;
    files?: File[];
  } | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [queueHeld, setQueueHeld] = useState(() => queueOf(leafId).length > 0);
  useEffect(
    () => onHold(queueHeld || rewinding),
    [onHold, queueHeld, rewinding],
  );
  // Edit from here and Fork from here go through Claude Code's own /rewind;
  // Codex has no such menu to drive yet.
  const branch = useMemo<BranchActions | undefined>(() => {
    if (agent !== "claude") return undefined;
    const users = (items: ChatItem[]) =>
      items.filter(
        (item) =>
          item.kind === "user" && !item.text.trimStart().startsWith("/"),
      );
    const sameLater = (item: ChatItem) => {
      const all = users(list.items);
      const at = all.findIndex((entry) => entry.id === item.id);
      const key = item.text.replace(/\s+/g, " ").trim();
      return all
        .slice(at + 1)
        .filter((entry) => entry.text.replace(/\s+/g, " ").trim() === key)
        .length;
    };
    return {
      editFrom: (item) => {
        if (rewinding) return;
        if (!useAgentStore.getState().sessions[leafId]) {
          toast.error(`${name} is not running`, {
            description: "Resume the session first, then edit from here.",
          });
          return;
        }
        const rewind = () => {
          setRewinding(true);
          void import("./claudeRewind")
            .then(({ rewindClaude }) =>
              rewindClaude(leafId, item.text, { skip: sameLater(item) }),
            )
            .then((result) => {
              if (result === "ok") {
                setCutAt(item.id);
                setInsert({ text: item.text, at: Date.now(), replace: true });
                return;
              }
              toast.error("Could not go back to that message", {
                description:
                  result === "busy"
                    ? `${name} is working or has text in its input. Try again when it waits for you.`
                    : result === "not-found"
                      ? "Claude's /rewind menu does not list that message."
                      : "Claude's /rewind menu did not answer as expected. Its terminal shows where it stopped.",
              });
            })
            .finally(() => setRewinding(false));
        };
        // A prompt whose turn has a checkpoint: the files may go back too.
        const turnId = allTurns.find(
          (entry) => entry.kind === "turn" && entry.user?.id === item.id,
        );
        if (turnId?.kind === "turn" && ranges.has(turnId.id))
          void revertStart.current(turnId.id, rewind);
        else rewind();
      },
      forkFrom: (item) => {
        const items = list.items;
        const at = items.findIndex((entry) => entry.id === item.id);
        const next = users(items.slice(at + 1))[0];
        threadActions()?.forkThread(
          leafId,
          next ? { before: next.text, skip: sameLater(next) } : undefined,
        );
      },
    };
  }, [agent, leafId, list.items, name, rewinding, allTurns, ranges]);
  // The cut shows for real once Claude writes its next prompt.
  useEffect(() => {
    if (cutAt && !list.items.some((item) => item.id === cutAt)) setCutAt(null);
  }, [cutAt, list.items]);
  const [railAt, setRailAt] = useState<string | null>(null);
  const prompts = useMemo(
    () =>
      turns.flatMap((turn) =>
        turn.kind === "turn" && turn.user ? [turn.user] : [],
      ),
    [turns],
  );

  // Ctrl+F reaches the thread through the app's shortcut.
  useEffect(() => {
    const element = section.current;
    if (!element) return;
    const open = () => setFinding(true);
    element.addEventListener("anbo:thread-find", open);
    return () => element.removeEventListener("anbo:thread-find", open);
  }, []);

  /** Shows the page an item is on, then scrolls to it. */
  const reveal = (id: string) => {
    const turnAt = allTurns.findIndex((turn) =>
      turn.kind === "note"
        ? turn.item.id === id
        : turn.user?.id === id ||
          turn.answer.some((item) => item.id === id) ||
          turn.work.some((entry) =>
            entry.kind === "group"
              ? entry.items.some((item) => item.id === id)
              : entry.item.id === id,
          ),
    );
    if (turnAt >= 0 && turnAt < hidden) setShown(allTurns.length - turnAt);
    setRailAt(id);
    requestAnimationFrame(() => {
      if (!revealItem(scroller.current, id))
        requestAnimationFrame(() => revealItem(scroller.current, id));
    });
  };

  /** Alt+PageUp and Alt+PageDown step between the user's messages. */
  const stepPrompt = (by: -1 | 1) => {
    if (!prompts.length) return;
    const at = prompts.findIndex((item) => item.id === railAt);
    const next =
      at < 0
        ? by < 0
          ? prompts.length - 1
          : 0
        : Math.max(0, Math.min(prompts.length - 1, at + by));
    reveal(prompts[next].id);
  };
  const stuck = useStuckScreen(leafId, agent, !!session, attention, working);
  const screen = useTerminalScreen(
    leafId,
    attention || !working || stuck,
    agent,
  );
  const liveTail = useLiveTail(leafId, agent, working);
  const problem = screen.problem;
  const prompt = screen.prompt;
  // The footer is fresher than the transcript, which notes a mode change only
  // with the next message.
  const mode = screen.mode ?? list.mode;
  // Every other CLI's footer names the model it runs now.
  const model = tapped?.liveModel || screen.footer?.model || list.model;
  const effort =
    tapped?.effort || screen.footer?.effort || list.effort || undefined;
  const pending = useMemo(() => {
    for (let at = list.items.length - 1; at >= 0; at -= 1) {
      const item = list.items[at];
      if (item.kind === "tool") return item.status === "running" ? item : null;
    }
    return null;
  }, [list.items]);

  // A question with one part and plain options gets its own card; anything
  // else Claude asks is answered through the menu its terminal shows.
  const simpleQuestion =
    !!question &&
    question.meta.questions.length === 1 &&
    !question.meta.questions[0]?.multiSelect &&
    (question.meta.questions[0]?.options.length ?? 0) > 0;
  const showQuestion = !!question && (simpleQuestion || (!prompt && !stuck));
  const no =
    prompt && isPermissionPrompt(prompt) ? declineOption(prompt) : null;
  // Saying no with a message, as T3 does: the "No, and tell Claude" option,
  // then the message once the menu has gone.
  const decline =
    prompt && no
      ? async (message: string) => {
          if (!(await answerTerminalPrompt(leafId, prompt, no.index)))
            throw new Error(
              `${name}'s terminal shows something else now. Answer it there.`,
            );
          for (let wait = 0; wait < 30 && terminalPromptOf(leafId); wait += 1)
            await new Promise((resolve) => setTimeout(resolve, 100));
          await sendThreadMessage(spaceId, leafId, message);
        }
      : null;

  // A usage limit: resume now, or plan a "continue" for when it resets.
  const [resumeAt, setResumeAtState] = useState<number | null>(
    () => resumePlans.get(leafId)?.at ?? null,
  );
  const say = (message: string) =>
    sendThreadMessage(spaceId, leafId, message).then(() => {
      toEnd();
      setSentAt(Date.now());
    });
  const noteActions = {
    resumeAt,
    onResumeAt: (at: number | null) => {
      const old = resumePlans.get(leafId);
      if (old) clearTimeout(old.timer);
      resumePlans.delete(leafId);
      setResumeAtState(at);
      if (at === null) return;
      // A minute past the reset, so the limit has gone when it arrives.
      const timer = setTimeout(
        () => {
          resumePlans.delete(leafId);
          void sendThreadMessage(spaceId, leafId, "continue").catch(() => {});
        },
        Math.max(0, at - Date.now() + 60_000),
      );
      resumePlans.set(leafId, { at, timer });
    },
    onResumeNow: () => void say("continue").catch(() => {}),
    onSignIn: () => {
      if (agent === "claude") void say("/login").catch(() => {});
      showTerminal();
    },
    onShowTerminal: () => showTerminal(),
  };
  // The planned resume shows as done once it went out.
  useEffect(() => {
    if (resumeAt === null) return;
    const timer = setTimeout(
      () => setResumeAtState(resumePlans.get(leafId)?.at ?? null),
      Math.max(0, resumeAt - Date.now() + 61_000),
    );
    return () => clearTimeout(timer);
  }, [resumeAt, leafId]);

  // Commands it left running in the background, and messages in its queue.
  const background = useMemo(
    () =>
      list.items.filter(
        (item) =>
          item.kind === "tool" &&
          item.meta?.kind === "background" &&
          item.status === "running",
      ),
    [list.items],
  );
  const queuedTexts = list.info?.queued ?? [];
  const waiting = attention || !!question || !!prompt || stuck;

  // An MCP tool that failed for want of a sign-in since the last message.
  const mcpSignIn = useMemo(() => {
    for (let at = list.items.length - 1; at >= 0; at -= 1) {
      const item = list.items[at];
      if (item.kind === "user") return null;
      if (
        item.kind === "tool" &&
        item.status === "error" &&
        item.tool?.startsWith("mcp__") &&
        /needs? (?:you to )?(?:sign in|authentication)|authenticate with `?\/mcp|requires authentication|unauthori[sz]ed|401/i.test(
          item.detail ?? item.text,
        )
      )
        return item.tool.split("__")[1] ?? "server";
    }
    return null;
  }, [list.items]);

  // A long pause with a large context: offer to compact before sending.
  const lastAt = list.items[list.items.length - 1]?.at;
  const contextTokens = useAgentUsageStore(
    (s) => s.byLeaf[leafId]?.contextTokens ?? 0,
  );
  const compactHint =
    agent === "claude" &&
    !working &&
    contextTokens > 200_000 &&
    lastAt !== undefined &&
    Date.now() - lastAt > 60 * 60_000;

  // What changed, for screen readers.
  const [announce, setAnnounce] = useState("");
  const before = useRef(status);
  useEffect(() => {
    if (before.current === status) return;
    const was = before.current;
    before.current = status;
    if (status === "Needs you") setAnnounce(`${name} needs you`);
    else if (was === "Working" && status !== "Working")
      setAnnounce(`${name} finished`);
    else if (status === "Working") setAnnounce(`${name} is working`);
  }, [status, name]);

  // Reading aloud stops with the thread.
  const reading = useReadAloud((s) => s.id);
  const readingHere = useRef(false);
  readingHere.current =
    !!reading && list.items.some((item) => item.id === reading);
  useEffect(
    () => () => {
      if (readingHere.current) stopReading();
    },
    [],
  );

  /** A selection over several messages copies as Markdown, as T3 does. */
  const copyAsMarkdown = (event: React.ClipboardEvent<HTMLElement>) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    const rows = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(
        "[data-thread-item]",
      ),
    ].filter((row) => range.intersectsNode(row));
    if (rows.length < 2) return;
    const byId = new Map(list.items.map((item) => [item.id, item]));
    const parts = rows
      .map((row) => byId.get(row.dataset.threadItem ?? ""))
      .filter((item): item is ChatItem => !!item)
      .map((item) =>
        item.kind === "user"
          ? `**You:**\n\n${item.text}`
          : item.kind === "assistant"
            ? `**${name}:**\n\n${item.text}`
            : `_${item.text}_`,
      );
    if (parts.length < 2) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", parts.join("\n\n"));
  };

  // The side panel: subagents at work, and side chats (round 175).
  const togglePanel = () =>
    setPanel((open) =>
      open
        ? null
        : {
            tab:
              list.items.some((item) => item.meta?.kind === "subagent") ||
              agent !== "claude"
                ? "subagents"
                : "side",
          },
    );
  const toggleDiff = () =>
    setPanel((open) =>
      open?.tab === "diff" && !open.subagent && !open.side
        ? null
        : { tab: "diff", diff: open?.diff },
    );
  // Side chats fork this thread's Claude session.
  const sideChats = agent === "claude" && !!props.sessionId && !!cwd;
  const openSideChat = (question: string) => {
    if (!question || !props.sessionId || !cwd) {
      setPanel({ tab: "side", side: "new" });
      return;
    }
    const id = startSideChat({
      threadKey: threadKey(agent, props.sessionId, leafId),
      cwd,
      parentSessionId: props.sessionId,
      text: question,
      model,
      effort,
      accountDir: props.accountDir,
    });
    setPanel({ tab: "side", side: id });
  };
  // Run on a command in a reply: a new terminal beside the thread.
  const runCommand = useStableRun(cwd, leafId);
  const askInSideChat = (text: string) =>
    setPanel({
      tab: "side",
      side: "new",
      seed: {
        text: text
          .trim()
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n"),
        at: Date.now(),
      },
    });

  const showTerminal = () => {
    showTerminalFor(leafId, true);
    // The answer is typed there, so the terminal takes the keys.
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLTextAreaElement>(
          `[data-pane-leaf="${leafId}"] .xterm-helper-textarea`,
        )
        ?.focus({ preventScroll: true });
    });
  };

  return (
    <section
      ref={section}
      data-agent-thread=""
      onKeyDown={(event) => {
        if (
          event.ctrlKey &&
          event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === "b"
        ) {
          event.preventDefault();
          togglePanel();
          return;
        }
        if (
          event.ctrlKey &&
          event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === "d"
        ) {
          event.preventDefault();
          toggleDiff();
          return;
        }
        if (
          event.altKey &&
          (event.key === "PageUp" || event.key === "PageDown")
        ) {
          event.preventDefault();
          stepPrompt(event.key === "PageUp" ? -1 : 1);
          return;
        }
        if (
          event.key === "F2" &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey
        ) {
          event.preventDefault();
          window.dispatchEvent(
            new CustomEvent(RENAME_THREAD_EVENT, {
              detail: { key: threadKey(agent, props.sessionId, leafId) },
            }),
          );
          return;
        }
        const target = event.target as HTMLElement;
        if (
          event.key.length !== 1 ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          target.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
          /^[1-9]$/.test(event.key)
        )
          return;
        event.currentTarget
          .querySelector<HTMLTextAreaElement>("[data-thread-composer]")
          ?.focus({ preventScroll: true });
      }}
      onPaste={(event) => {
        const target = event.target as HTMLElement;
        if (
          target.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
        )
          return;
        // Pasted anywhere in the thread, it goes into the message box.
        const files = [...event.clipboardData.files];
        const text = event.clipboardData.getData("text/plain");
        if (!files.length && !text) return;
        event.preventDefault();
        setInsert(
          files.length
            ? { text: "", at: Date.now(), files }
            : { text, at: Date.now(), plain: true },
        );
      }}
      onCopy={copyAsMarkdown}
      aria-label={`Thread with ${name}`}
      // Out of sight nothing in it is styled, laid out, painted or animated:
      // one shimmer in a hidden workspace had the whole window drawn at the
      // display rate (round 212). Its scroll place and state stay.
      style={visible ? undefined : { contentVisibility: "hidden" }}
      className={cn(
        "@container/thread relative flex min-h-0 flex-row bg-background",
        className,
      )}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {subagentItem?.meta?.kind === "subagent" ? (
          <SubagentThread
            props={props}
            processKey={session?.startedAt}
            item={subagentItem}
            parentName={name}
            onBack={() => setSubagent(null)}
          />
        ) : (
          <>
            <ThreadHeader
              agent={agent}
              name={name}
              leafId={leafId}
              sessionId={props.sessionId}
              forkPending={!props.sessionId && !!props.forkedFrom}
              accountDir={props.accountDir}
              model={model}
              effort={effort}
              status={status}
              info={list.info}
              toolView={toolView}
              onToolView={(view) => {
                lastToolView = view;
                setToolView(view);
              }}
              onFind={() => setFinding(true)}
              onShowTerminal={showTerminal}
              panelOpen={!!panel && panel.tab !== "diff"}
              diffOpen={panel?.tab === "diff"}
              onDiff={toggleDiff}
              panelBusy={panelBusy}
              onPanel={togglePanel}
            />
            {finding ? (
              <ThreadFindBar
                key={findSeed}
                initialQuery={findSeed}
                items={list.items}
                onReveal={reveal}
                onClose={() => {
                  setFinding(false);
                  section.current
                    ?.querySelector<HTMLTextAreaElement>(
                      "[data-thread-composer]",
                    )
                    ?.focus({ preventScroll: true });
                }}
              />
            ) : null}
            <div className="relative min-h-0 flex-1">
              <div
                ref={scroller}
                onScroll={keepPlace}
                className="panel-scrollbar h-full overflow-y-auto"
              >
                <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-5 px-5 py-5">
                  {list.truncated || hidden > 0 ? (
                    <div className="flex justify-center">
                      {hidden > 0 || earlier.can ? (
                        <button
                          type="button"
                          disabled={!hidden && earlier.state === "loading"}
                          onClick={() => {
                            const more = () => {
                              hold();
                              setShown((count) => count + PAGE);
                            };
                            if (hidden > 0) more();
                            else earlier.load(more);
                          }}
                          className="rounded-md px-2 py-1 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          {hidden > 0 || earlier.state === "idle"
                            ? "Show earlier messages"
                            : earlier.state === "loading"
                              ? "Reading earlier messages…"
                              : "Could not read them. Try again"}
                        </button>
                      ) : (
                        <span className="text-note text-muted-foreground">
                          Earlier messages are in the terminal's history
                        </span>
                      )}
                    </div>
                  ) : null}
                  {load !== "ready" && list.items.length === 0 ? (
                    <EmptyState
                      load={load}
                      name={name}
                      agent={agent}
                      quiet={quiet}
                      offline={offline}
                      resuming={resuming}
                      unconfirmed={unconfirmed}
                      onShowTerminal={showTerminal}
                    />
                  ) : null}
                  <EarlierSessions
                    source={props}
                    processKey={session?.startedAt}
                  />
                  <RunCommandProvider value={runCommand}>
                    <ThreadTimeline
                      turns={turns}
                      cwd={cwd}
                      working={working}
                      toolView={toolView}
                      liveTail={liveTail}
                      noteActions={noteActions}
                      onOpenSubagent={(item) =>
                        setPanel({ tab: "subagents", subagent: item.id })
                      }
                      onAskSide={sideChats ? askInSideChat : undefined}
                      onQuote={(text) => setInsert({ text, at: Date.now() })}
                      branch={branch}
                      changes={changes}
                      scheduledTitle={scheduledTitle}
                    />
                  </RunCommandProvider>
                  <QueuedBubbles texts={queuedTexts} />
                </div>
              </div>
              <ThreadRail prompts={prompts} current={railAt} onGo={reveal} />
              {away ? <ScrollToEnd onClick={toEnd} /> : null}
            </div>
            <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-2 px-5 pb-4">
              <span className="sr-only" aria-live="polite">
                {announce}
              </span>
              {reading ? (
                <div className="flex justify-center">
                  <ReadAloudBar />
                </div>
              ) : null}
              <BackgroundLine items={background} cwd={cwd} />
              {list.info?.goal ? (
                <GoalRow
                  goal={list.info.goal}
                  disabled={offline || waiting}
                  onClear={() => void say("/goal clear").catch(() => {})}
                />
              ) : null}
              {mcpSignIn ? (
                <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-chrome text-foreground/90">
                  <span className="min-w-0 flex-1">
                    The MCP server {mcpSignIn} needs you to sign in before{" "}
                    {name} can use it.
                  </span>
                  <button
                    type="button"
                    disabled={offline || waiting}
                    onClick={() => {
                      void say("/mcp").catch(() => {});
                      showTerminal();
                    }}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-chrome hover:bg-accent disabled:opacity-40"
                  >
                    <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
                    Sign in (/mcp)
                  </button>
                </div>
              ) : null}
              {problem ? (
                <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-chrome text-foreground/90">
                  <span className="min-w-0 flex-1">
                    {problem === "missing"
                      ? `${displayAgent(agent)} is not installed here, or its folder is not on PATH. Install it, then open a new tab.`
                      : `${displayAgent(agent)} is not signed in. Sign in from its terminal.`}
                  </span>
                  {problem === "signin" ? (
                    <button
                      type="button"
                      onClick={noteActions.onSignIn}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-chrome hover:bg-accent"
                    >
                      <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
                      Sign in
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={showTerminal}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-chrome hover:bg-accent"
                    >
                      <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
                      Show terminal
                    </button>
                  )}
                </div>
              ) : null}
              {todos ? <TodoCard todos={todos} /> : null}
              {question && showQuestion ? (
                <QuestionCard
                  leafId={leafId}
                  name={name}
                  item={question.item}
                  meta={question.meta}
                  prompt={prompt}
                  onShowTerminal={showTerminal}
                />
              ) : prompt ? (
                <PromptCard
                  leafId={leafId}
                  name={name}
                  prompt={prompt}
                  pending={pending}
                  mode={mode}
                  onShowTerminal={showTerminal}
                />
              ) : stuck ? (
                <ScreenCard
                  leafId={leafId}
                  name={name}
                  onShowTerminal={showTerminal}
                />
              ) : offline ? (
                <NotRunning
                  name={name}
                  leafId={leafId}
                  onShowTerminal={showTerminal}
                  onResume={
                    props.sessionId
                      ? () => threadActions()?.restartThread(leafId)
                      : undefined
                  }
                />
              ) : null}
              <ThreadComposer
                agent={agent}
                name={name}
                spaceId={spaceId}
                leafId={leafId}
                cwd={cwd}
                working={working}
                waiting={waiting}
                onDecline={decline}
                model={model}
                effort={effort}
                modelMenu={
                  prompt && isModelPrompt(prompt)
                    ? () => cancelTerminalPrompt(leafId, prompt)
                    : null
                }
                mode={mode}
                onClaudeMode={(next) => setClaudeMode(leafId, next)}
                history={history}
                insert={insert}
                onQueue={setQueueHeld}
                offline={offline}
                compactHint={compactHint}
                onSideChat={sideChats ? openSideChat : undefined}
                sessionId={props.sessionId}
                accountDir={props.accountDir}
                onSent={() => {
                  toEnd();
                  setSentAt(Date.now());
                }}
              />
            </div>
          </>
        )}
      </div>
      {panel ? (
        <ThreadSidePanel
          props={props}
          processKey={session?.startedAt}
          items={list.items}
          name={name}
          model={model}
          effort={effort}
          state={panel}
          onState={setPanel}
          onClose={() => {
            setPanel(null);
            section.current
              ?.querySelector<HTMLTextAreaElement>("[data-thread-composer]")
              ?.focus({ preventScroll: true });
          }}
          onOpenSubagentMain={(id) => {
            setSubagent(id);
            setPanel(null);
          }}
          onAddToChat={(text) => setInsert({ text, at: Date.now() })}
          diff={{
            turns: turnOptions,
            baseHint: worktreeBase,
            onRevertTurn: (turnId) => void revertStart.current(turnId),
          }}
        />
      ) : null}
      {revert.dialog}
    </section>
  );
}

/** One function per thread, so the replies are not drawn again for it. */
function useStableRun(cwd: string | null, leafId: number) {
  const where = useRef({ cwd, leafId });
  where.current = { cwd, leafId };
  return useMemo(
    () => (command: string) => {
      void runInTerminalBeside(
        command,
        where.current.cwd,
        where.current.leafId,
      );
      return true;
    },
    [],
  );
}
