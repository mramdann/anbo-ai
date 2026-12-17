import { cn } from "@/lib/utils";
import { ptyIdForLeaf } from "@/modules/terminal";
import { useLeafView } from "@/modules/terminal/lib/leafView";
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ComputerTerminal01Icon,
  Search01Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usageSummary, useAgentUsageStore } from "../lib/agentUsage";
import { AgentIcon } from "../lib/agentIcon";
import { displayAgent } from "../lib/format";
import { useAgentResumeStatus } from "../store/agentResumeStatus";
import { useAgentStore } from "../store/agentStore";
import {
  applyBatch,
  buildTurns,
  type ChatBatch,
  type ChatItem,
  type ChatList,
  latestTodos,
  modelLabel,
  pendingQuestion,
  type SubagentMeta,
} from "./chatItems";
import {
  AttentionBanner,
  PromptCard,
  QuestionCard,
  TodoCard,
} from "./ThreadCards";
import { ThreadComposer } from "./ThreadComposer";
import { effortLabel } from "./modelChoices";
import { revealItem, ThreadFindBar, ThreadRail } from "./ThreadNav";
import { ThreadTimeline, type ToolView } from "./ThreadTimeline";
import {
  type ClaudeMode,
  declineOption,
  isPermissionPrompt,
  samePrompt,
  type TerminalPrompt,
} from "./terminalPrompt";
import {
  answerTerminalPrompt,
  claudeModeOf,
  sendThreadMessage,
  setClaudeMode,
  terminalPromptOf,
} from "./threadInput";

type Props = {
  leafId: number;
  spaceId: string;
  agent: "claude" | "codex";
  /** Unknown until the agent's first answer writes its transcript. */
  sessionId: string | null;
  accountDir: string | null;
  cwd: string | null;
  className?: string;
};

/** Turns drawn at first; older ones come in steps of the same size. */
const PAGE = 40;

type Load = "loading" | "ready" | "waiting";

/**
 * Follows a transcript while mounted: the session's own, or with `subagent`
 * the transcript of the subagent that tool call started. The watch is started
 * again when the agent's process changes, since closing a PTY ends its
 * watches.
 */
function useChatTranscript(
  props: Props,
  processKey: number | undefined,
  subagent: string | null = null,
) {
  const { leafId, agent, sessionId, accountDir, cwd } = props;
  const [list, setList] = useState<ChatList>({ items: [], truncated: false });
  const [load, setLoad] = useState<Load>("loading");

  // biome-ignore lint/correctness/useExhaustiveDependencies: processKey restarts the watch on purpose
  useEffect(() => {
    if (!cwd || !sessionId) {
      setList({ items: [], truncated: false });
      setLoad("waiting");
      return;
    }
    let disposed = false;
    let key: string | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setList({ items: [], truncated: false });
    setLoad("loading");

    const start = (attempt: number) => {
      if (disposed) return;
      const ptyId = ptyIdForLeaf(leafId);
      const again = () => {
        retry = setTimeout(
          () => start(attempt + 1),
          Math.min(10_000, 1_000 * (attempt + 1)),
        );
      };
      if (ptyId === null) {
        again();
        return;
      }
      const current = crypto.randomUUID();
      key = current;
      const channel = new Channel<ChatBatch>();
      channel.onmessage = (batch) => {
        if (disposed || key !== current) return;
        setList((previous) => applyBatch(previous, batch));
        setLoad("ready");
      };
      const watch = subagent
        ? invoke("anbo_watch_agent_subchat", {
            key: current,
            ptyId,
            cwd,
            sessionId,
            accountDir,
            toolUseId: subagent,
            onBatch: channel,
          })
        : invoke("anbo_watch_agent_chat", {
            key: current,
            ptyId,
            cwd,
            agent,
            sessionId,
            accountDir,
            onBatch: channel,
          });
      watch
        .then(() => {
          if (disposed || key !== current) {
            void invoke("anbo_unwatch_agent_chat", { key: current }).catch(
              () => {},
            );
            return;
          }
          setLoad("ready");
        })
        .catch(() => {
          if (disposed || key !== current) return;
          key = null;
          // Before its first answer a session has no transcript yet, and a
          // subagent's file comes a moment after its call.
          setLoad("waiting");
          again();
        });
    };
    start(0);
    return () => {
      disposed = true;
      clearTimeout(retry);
      if (key) void invoke("anbo_unwatch_agent_chat", { key }).catch(() => {});
    };
  }, [leafId, agent, sessionId, accountDir, cwd, processKey, subagent]);

  return { list, load };
}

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
  claude: boolean,
): { prompt: TerminalPrompt | null; mode: ClaudeMode | null } {
  const [prompt, setPrompt] = useState<TerminalPrompt | null>(null);
  const [mode, setMode] = useState<ClaudeMode | null>(null);
  useEffect(() => {
    if (!active) {
      setPrompt(null);
      return;
    }
    const read = () => {
      const next = terminalPromptOf(leafId);
      setPrompt((previous) =>
        previous &&
        next &&
        samePrompt(previous, next) &&
        previous.selected === next.selected
          ? previous
          : next,
      );
      if (claude) {
        const shown = claudeModeOf(leafId);
        if (shown) setMode(shown);
      }
    };
    read();
    const timer = setInterval(read, PROMPT_POLL_MS);
    return () => clearInterval(timer);
  }, [leafId, active, claude]);
  return { prompt, mode };
}

/** Keeps a scroller at its bottom while the user has not scrolled up. */
function useStickToBottom() {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  // After every render: while stuck to the end, new rows stay in view.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  });
  return {
    scroller,
    away,
    onScroll: (event: React.UIEvent<HTMLDivElement>) => {
      const element = event.currentTarget;
      const atEnd =
        element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      stick.current = atEnd;
      setAway(!atEnd);
    },
    toEnd: () => {
      stick.current = true;
      setAway(false);
      const element = scroller.current;
      if (element) element.scrollTop = element.scrollHeight;
    },
  };
}

/** The last choice of tool visibility, for threads opened after it. */
let lastToolView: ToolView = "all";

const TOOL_VIEWS: { view: ToolView; label: string; next: ToolView }[] = [
  { view: "all", label: "All tool calls", next: "failed" },
  { view: "failed", label: "Failed tool calls only", next: "none" },
  { view: "none", label: "Tool calls hidden", next: "all" },
];

function ThreadHeader({
  agent,
  name,
  leafId,
  model,
  effort,
  status,
  toolView,
  onToolView,
  onFind,
  onShowTerminal,
}: {
  agent: string;
  name: string;
  leafId: number;
  model?: string;
  effort?: string;
  status: string;
  toolView: ToolView;
  onToolView: (view: ToolView) => void;
  onFind: () => void;
  onShowTerminal: () => void;
}) {
  const view =
    TOOL_VIEWS.find((entry) => entry.view === toolView) ?? TOOL_VIEWS[0];
  const usage = useAgentUsageStore((s) => s.byLeaf[leafId]);
  const usageText = usage ? usageSummary(usage).join(" · ") : null;
  const label = modelLabel(model);
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-border/50 border-b px-3">
      <AgentIcon agent={agent} size={14} />
      <span className="truncate text-body text-foreground">{name}</span>
      <span className="shrink-0 text-chrome text-muted-foreground">
        {displayAgent(agent)}
        {label ? ` · ${label}` : ""}
        {effort ? ` ${effortLabel(effort)}` : ""}
      </span>
      <span className="shrink-0 text-chrome text-muted-foreground">
        · {status}
      </span>
      {usageText ? (
        <span className="ml-auto hidden min-w-0 truncate text-note text-muted-foreground @[34rem]/thread:inline">
          {usageText}
        </span>
      ) : null}
      <button
        type="button"
        onClick={onFind}
        aria-label="Find in this thread"
        title="Find in this thread (Ctrl+F)"
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
          !usageText && "ml-auto",
        )}
      >
        <HugeiconsIcon icon={Search01Icon} size={13} />
      </button>
      <button
        type="button"
        onClick={() => onToolView(view.next)}
        aria-label={view.label}
        title={`${view.label}. Click for: ${TOOL_VIEWS.find((entry) => entry.view === view.next)?.label}`}
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-md hover:bg-accent hover:text-foreground",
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
        onClick={onShowTerminal}
        title="Show this agent's terminal"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
        Terminal
      </button>
    </div>
  );
}

/** How long a tab may show no agent before the thread says none runs. */
const START_GRACE_MS = 12_000;

function NotRunning({
  name,
  onShowTerminal,
}: {
  name: string;
  onShowTerminal: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-chrome text-muted-foreground">
      <span className="min-w-0 flex-1">
        {name} is not running in this tab. Its conversation stays here; start it
        again from the terminal, or open a new one from Launch.
      </span>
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
  onShowTerminal,
}: {
  load: Load;
  name: string;
  agent: string;
  /** A message went out a while ago and nothing came back here. */
  quiet: boolean;
  /** No agent runs in this tab. */
  offline: boolean;
  onShowTerminal: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-2 py-16 text-center text-chrome text-muted-foreground">
      <AgentIcon agent={agent} size={22} />
      {offline ? (
        <span>No messages, and {name} is not running in this tab.</span>
      ) : load === "loading" ? (
        <span>Reading {name}'s conversation…</span>
      ) : quiet ? (
        <>
          <span>
            {name} has not answered here yet. Its terminal may say why, such as
            a sign-in or a usage limit.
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

function ScrollToEnd({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-translate-x-1/2 absolute bottom-2 left-1/2 z-10 inline-flex items-center gap-1 rounded-full border border-border/70 bg-popover px-2.5 py-1 text-chrome text-muted-foreground shadow-md hover:text-foreground"
    >
      <HugeiconsIcon icon={ArrowDown01Icon} size={12} />
      Latest
    </button>
  );
}

function SubagentThread({
  props,
  processKey,
  item,
  parentName,
  onBack,
}: {
  props: Props;
  processKey: number | undefined;
  item: ChatItem;
  parentName: string;
  onBack: () => void;
}) {
  const meta = item.meta as SubagentMeta;
  const { list, load } = useChatTranscript(props, processKey, item.id);
  const turns = useMemo(() => buildTurns(list.items), [list.items]);
  const running = item.status === "running";
  const { scroller, away, onScroll, toEnd } = useStickToBottom();
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 border-border/50 border-b px-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={ArrowLeft01Icon} size={12} />
          {parentName}
        </button>
        <span className="min-w-0 truncate text-body text-foreground">
          {meta.description || "Subagent"}
        </span>
        {meta.agentType ? (
          <span className="shrink-0 text-chrome text-muted-foreground">
            · {meta.agentType}
          </span>
        ) : null}
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={onScroll}
          className="panel-scrollbar h-full overflow-y-auto"
        >
          <div className="mx-auto w-full max-w-[46rem] px-5 py-5">
            {load !== "ready" && list.items.length === 0 ? (
              <div className="py-16 text-center text-chrome text-muted-foreground">
                {load === "loading"
                  ? "Reading the subagent's work…"
                  : "The subagent's work shows here once it starts."}
              </div>
            ) : null}
            <ThreadTimeline
              turns={turns}
              cwd={props.cwd}
              working={running}
              onOpenSubagent={() => {}}
            />
          </div>
        </div>
        {away ? <ScrollToEnd onClick={toEnd} /> : null}
      </div>
      <div className="mx-auto w-full max-w-[46rem] px-5 pb-4">
        <div className="rounded-xl border border-border/60 bg-card/40 px-3 py-2 text-chrome text-muted-foreground">
          This subagent runs on its own. Its result goes back to {parentName}.
        </div>
      </div>
    </>
  );
}

export default function AgentChatView(props: Props) {
  const { leafId, spaceId, agent, cwd, className } = props;
  const session = useAgentStore((s) => s.sessions[leafId]);
  const showTerminalFor = useLeafView((s) => s.showTerminal);
  const { list, load } = useChatTranscript(props, session?.startedAt);
  const name = session?.name || displayAgent(agent);
  const [subagent, setSubagent] = useState<string | null>(null);
  // Claude's status line names its model and effort as they are now, also
  // after a resume; the transcript is the fallback when there is no tap.
  const tapped = useAgentUsageStore((s) =>
    agent === "claude" ? s.byLeaf[leafId] : undefined,
  );
  const model = tapped?.liveModel || list.model;
  const effort = tapped?.effort || list.effort || undefined;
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

  const allTurns = useMemo(() => buildTurns(list.items), [list.items]);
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
  // A tab whose agent was not started again, or whose agent quit.
  const resuming = useAgentResumeStatus((s) => s.status[leafId] === "resuming");
  const [graceOver, setGraceOver] = useState(false);
  useEffect(() => {
    if (session) return;
    setGraceOver(false);
    const timer = setTimeout(() => setGraceOver(true), START_GRACE_MS);
    return () => clearTimeout(timer);
  }, [session]);
  const offline = !session && graceOver && !resuming;
  const status = offline
    ? "Not running"
    : attention
      ? "Needs you"
      : working
        ? "Working"
        : session?.status === "waiting"
          ? "Ready"
          : (session?.status ?? "Starting");
  const { scroller, away, onScroll, toEnd } = useStickToBottom();
  const section = useRef<HTMLElement>(null);
  const [toolView, setToolView] = useState<ToolView>(lastToolView);
  const [finding, setFinding] = useState(false);
  const [insert, setInsert] = useState<{ text: string; at: number } | null>(
    null,
  );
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
  const screen = useTerminalScreen(
    leafId,
    attention || !working,
    agent === "claude",
  );
  const prompt = screen.prompt;
  // The footer is fresher than the transcript, which notes a mode change only
  // with the next message.
  const mode = screen.mode ?? list.mode;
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
  const showQuestion = !!question && (simpleQuestion || !prompt);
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
          event.altKey &&
          (event.key === "PageUp" || event.key === "PageDown")
        ) {
          event.preventDefault();
          stepPrompt(event.key === "PageUp" ? -1 : 1);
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
      aria-label={`Thread with ${name}`}
      className={cn(
        "@container/thread flex min-h-0 flex-col bg-background",
        className,
      )}
    >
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
            model={model}
            effort={effort}
            status={status}
            toolView={toolView}
            onToolView={(view) => {
              lastToolView = view;
              setToolView(view);
            }}
            onFind={() => setFinding(true)}
            onShowTerminal={showTerminal}
          />
          {finding ? (
            <ThreadFindBar
              items={list.items}
              onReveal={reveal}
              onClose={() => {
                setFinding(false);
                section.current
                  ?.querySelector<HTMLTextAreaElement>("[data-thread-composer]")
                  ?.focus({ preventScroll: true });
              }}
            />
          ) : null}
          <div className="relative min-h-0 flex-1">
            <div
              ref={scroller}
              onScroll={onScroll}
              className="panel-scrollbar h-full overflow-y-auto"
            >
              <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-5 px-5 py-5">
                {list.truncated || hidden > 0 ? (
                  <div className="flex justify-center">
                    {hidden > 0 ? (
                      <button
                        type="button"
                        onClick={() => setShown((count) => count + PAGE)}
                        className="rounded-md px-2 py-1 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        Show earlier messages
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
                    onShowTerminal={showTerminal}
                  />
                ) : null}
                <ThreadTimeline
                  turns={turns}
                  cwd={cwd}
                  working={working}
                  toolView={toolView}
                  onOpenSubagent={(item) => setSubagent(item.id)}
                  onQuote={(text) => setInsert({ text, at: Date.now() })}
                />
              </div>
            </div>
            <ThreadRail prompts={prompts} current={railAt} onGo={reveal} />
            {away ? <ScrollToEnd onClick={toEnd} /> : null}
          </div>
          <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-2 px-5 pb-4">
            {todos ? <TodoCard todos={todos} /> : null}
            {question && showQuestion ? (
              <QuestionCard
                leafId={leafId}
                name={name}
                item={question.item}
                meta={question.meta}
                onShowTerminal={showTerminal}
              />
            ) : prompt ? (
              <PromptCard
                leafId={leafId}
                name={name}
                prompt={prompt}
                pending={pending}
                onShowTerminal={showTerminal}
              />
            ) : attention ? (
              <AttentionBanner name={name} onShowTerminal={showTerminal} />
            ) : offline ? (
              <NotRunning name={name} onShowTerminal={showTerminal} />
            ) : null}
            <ThreadComposer
              agent={agent}
              name={name}
              spaceId={spaceId}
              leafId={leafId}
              cwd={cwd}
              working={working}
              waiting={attention || !!question || !!prompt}
              onDecline={decline}
              model={model}
              effort={effort}
              mode={mode}
              onClaudeMode={(next) => setClaudeMode(leafId, next)}
              history={history}
              insert={insert}
              offline={offline}
              onSent={() => {
                toEnd();
                setSentAt(Date.now());
              }}
            />
          </div>
        </>
      )}
    </section>
  );
}
