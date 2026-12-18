import { cn } from "@/lib/utils";
import { scrollSidewaysOnWheel } from "@/lib/wheelSideways";
import {
  AlertCircleIcon,
  ArrowLeft01Icon,
  BubbleChatAddIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Loading03Icon,
  QuoteDownIcon,
  SentIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { type SideChatRef, threadKey, useThreadMeta } from "../lib/threadMeta";
import {
  buildTurns,
  type ChatItem,
  formatDuration,
  modelLabel,
  relativeSummary,
  type SubagentMeta,
} from "./chatItems";
import {
  askSideChat,
  partialShown,
  sideChatQuote,
  startSideChat,
  stopSideChat,
  useSideChatRuns,
} from "./sideChat";
import type { DiffSource, TurnOption } from "./ThreadDiffPanel";
import { ThreadTimeline, useNow } from "./ThreadTimeline";
import {
  ScrollToEnd,
  type ThreadProps,
  useChatTranscript,
  useStickToBottom,
} from "./threadTranscript";

const ThreadDiffPanel = lazy(() =>
  import("./ThreadDiffPanel").then((m) => ({ default: m.ThreadDiffPanel })),
);
const ThreadTasksPanel = lazy(() =>
  import("@/modules/schedule/ThreadTasksPanel").then((m) => ({
    default: m.ThreadTasksPanel,
  })),
);
const ThreadServersPanel = lazy(() =>
  import("./ThreadServersPanel").then((m) => ({
    default: m.ThreadServersPanel,
  })),
);

/**
 * A thread's side panel (round 175), as T3's right panel: the subagents its
 * agent started, with what each does now, and side chats asked beside it;
 * since round 177 also the changes its turns made, and the servers it runs.
 */

export type PanelTab = "subagents" | "side" | "diff" | "servers" | "tasks";

/** What the Diff tab needs from the thread. */
export type DiffContext = {
  /** Turns with checkpoints, newest first. */
  turns: TurnOption[];
  /** A worktree's base commit. */
  baseHint: string | null;
  onRevertTurn?: (turnId: string) => void;
};

export type PanelState = {
  tab: PanelTab;
  /** The subagent open in the panel, by its tool call. */
  subagent?: string | null;
  /** The side chat open in the panel; "new" for one not asked yet. */
  side?: string | null;
  /** Text a new side chat starts with, such as a quoted reply. */
  seed?: { text: string; at: number } | null;
  /** What the Diff tab shows. */
  diff?: DiffSource;
};

type SubagentSummary = {
  toolUseId: string;
  agentType: string | null;
  model: string | null;
  activity: string | null;
  updatedMs: number | null;
  finished: boolean;
};

/** A subagent's last words read as a line: Markdown's marks left out. */
export function plainActivity(text: string): string {
  return text
    .replace(/\*\*|`/g, "")
    .replace(/^\s*(?:#{1,6}|>|[-*])\s+/, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
}

/** How often the list is read again while a subagent runs. */
const OVERVIEW_POLL_MS = 3_000;

function useSubagentOverview(
  props: ThreadProps,
  subagents: ChatItem[],
  active: boolean,
): Map<string, SubagentSummary> {
  const { cwd, accountDir } = props;
  const sessionId = props.sessionId;
  const running = subagents.some((item) => item.status === "running");
  const count = subagents.length;
  const [byId, setById] = useState<Map<string, SubagentSummary>>(
    () => new Map(),
  );
  // A new subagent (count) reads the list again.
  useEffect(() => {
    if (!active || !cwd || !sessionId || props.agent !== "claude" || !count)
      return;
    let disposed = false;
    const read = () =>
      invoke<SubagentSummary[]>("anbo_subagent_overview", {
        cwd,
        sessionId,
        accountDir,
      })
        .then((list) => {
          if (!disposed)
            setById(new Map(list.map((entry) => [entry.toolUseId, entry])));
        })
        .catch(() => {});
    void read();
    if (!running)
      return () => {
        disposed = true;
      };
    const timer = setInterval(read, OVERVIEW_POLL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [active, cwd, sessionId, accountDir, props.agent, running, count]);
  return byId;
}

export function SubagentThread({
  props,
  processKey,
  item,
  parentName,
  onBack,
  compact = false,
}: {
  props: ThreadProps;
  processKey: number | undefined;
  item: ChatItem;
  parentName: string;
  onBack: () => void;
  /** Drawn in the side panel: narrower, no centered column. */
  compact?: boolean;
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
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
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
          <div
            className={cn(
              "w-full",
              compact ? "px-3 py-3" : "mx-auto max-w-[46rem] px-5 py-5",
            )}
          >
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
      <div
        className={cn(
          "w-full pb-3",
          compact ? "px-3" : "mx-auto max-w-[46rem] px-5 pb-4",
        )}
      >
        <div className="rounded-xl border border-border/60 bg-card/40 px-3 py-2 text-chrome text-muted-foreground">
          This subagent runs on its own. Its result goes back to {parentName}.
        </div>
      </div>
    </>
  );
}

function SubagentRow({
  item,
  summary,
  cwd,
  onOpen,
}: {
  item: ChatItem;
  summary: SubagentSummary | undefined;
  cwd: string | null;
  onOpen: (event: React.MouseEvent) => void;
}) {
  const meta = item.meta as SubagentMeta;
  const running = item.status === "running";
  const now = useNow(running);
  const elapsed = running
    ? item.at
      ? now - item.at
      : undefined
    : meta.durationMs;
  const facts = [
    meta.agentType || summary?.agentType,
    modelLabel(summary?.model ?? undefined),
    elapsed !== undefined ? formatDuration(elapsed) : null,
    meta.toolUses
      ? `${meta.toolUses} tool call${meta.toolUses === 1 ? "" : "s"}`
      : null,
  ].filter(Boolean);
  const activity = summary?.activity
    ? plainActivity(relativeSummary(summary.activity, cwd))
    : null;
  return (
    <button
      type="button"
      onClick={onOpen}
      onAuxClick={(event) => {
        if (event.button === 1) onOpen(event);
      }}
      title="Open its work here. Ctrl+click opens it in the thread's place."
      className="flex w-full min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent/60"
    >
      <span
        className={cn(
          "mt-0.5 grid size-4 shrink-0 place-items-center",
          item.status === "error"
            ? "text-destructive"
            : running
              ? "text-primary"
              : "text-muted-foreground",
        )}
      >
        <HugeiconsIcon
          icon={
            item.status === "error"
              ? AlertCircleIcon
              : running
                ? Loading03Icon
                : CheckmarkCircle02Icon
          }
          size={13}
          className={running ? "motion-safe:animate-spin" : undefined}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body text-foreground">
          {meta.description || item.text || "Subagent"}
        </span>
        <span className="truncate text-note text-muted-foreground">
          {[
            running
              ? meta.background
                ? "Running in the background"
                : "Running"
              : item.status === "error"
                ? "Failed"
                : "Done",
            ...facts,
          ].join(" · ")}
        </span>
        {activity ? (
          <span className="truncate text-note text-muted-foreground/80">
            {running ? "Now: " : "Last: "}
            {activity}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function SideChatRow({
  chat,
  onOpen,
  onDelete,
}: {
  chat: SideChatRef;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const run = useSideChatRuns((s) => s.runs[chat.id]);
  return (
    <div className="group/side flex min-w-0 items-center gap-1 rounded-lg hover:bg-accent/60">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
      >
        <span className="grid size-4 shrink-0 place-items-center text-muted-foreground">
          <HugeiconsIcon
            icon={run?.running ? Loading03Icon : BubbleChatAddIcon}
            size={13}
            className={run?.running ? "motion-safe:animate-spin" : undefined}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body text-foreground">
            {chat.title}
          </span>
          <span className="truncate text-note text-muted-foreground">
            {run?.running
              ? "Answering…"
              : new Date(chat.createdAt).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={onDelete}
        aria-label={`Delete side chat ${chat.title}`}
        title="Delete this side chat from the list"
        className="mr-1 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/side:opacity-100"
      >
        <HugeiconsIcon icon={Delete02Icon} size={12} />
      </button>
    </div>
  );
}

function SideChatView({
  props,
  processKey,
  chat,
  seed,
  parentName,
  model,
  effort,
  onBack,
  onCreated,
  onAddToChat,
}: {
  props: ThreadProps;
  processKey: number | undefined;
  /** Null until its first question is asked. */
  chat: SideChatRef | null;
  seed?: { text: string; at: number } | null;
  parentName: string;
  model?: string;
  effort?: string;
  onBack: () => void;
  onCreated: (id: string) => void;
  onAddToChat: (text: string) => void;
}) {
  const parentSession = props.sessionId;
  const key = threadKey("claude", parentSession, props.leafId);
  const run = useSideChatRuns((s) => (chat ? s.runs[chat.id] : undefined));
  const { list, load } = useChatTranscript(
    {
      leafId: props.leafId,
      agent: "claude",
      accountDir: props.accountDir,
      cwd: props.cwd,
      sessionId: chat?.sessionId ?? null,
      forkedFrom: null,
    },
    processKey,
  );
  // A fork holds the conversation it came from: the side chat starts at its
  // first question, asked after the side chat was made.
  const own = useMemo(() => {
    if (!chat) return [];
    const at = list.items.findIndex(
      (item) => item.kind === "user" && (item.at ?? 0) >= chat.createdAt - 1000,
    );
    return at < 0 ? [] : list.items.slice(at);
  }, [list.items, chat]);
  const turns = useMemo(() => buildTurns(own), [own]);
  const running = !!run?.running;
  const asked =
    !!run &&
    own.some(
      (item) => item.kind === "user" && (item.at ?? 0) >= run.askedAt - 1000,
    );
  const answers = useMemo(
    () =>
      own
        .filter(
          (item) =>
            item.kind === "assistant" &&
            (item.at ?? 0) >= (run?.askedAt ?? 0) - 1000,
        )
        .map((item) => item.text),
    [own, run?.askedAt],
  );
  const lastAnswer = [...own]
    .reverse()
    .find((item) => item.kind === "assistant");
  const [text, setText] = useState(() =>
    seed?.text ? `${seed.text}\n\n` : "",
  );
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  const { scroller, away, onScroll, toEnd } = useStickToBottom();

  const send = () => {
    const question = text.trim();
    if (!question || running || !parentSession || !props.cwd) return;
    setText("");
    toEnd();
    const options = {
      threadKey: key,
      cwd: props.cwd,
      parentSessionId: parentSession,
      text: question,
      model,
      effort,
      accountDir: props.accountDir,
    };
    if (!chat) {
      onCreated(startSideChat(options));
      return;
    }
    void askSideChat({
      ...options,
      chatId: chat.id,
      sideSessionId: chat.sessionId,
    });
  };

  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-1 border-border/50 border-b px-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to the side chats"
          title="Side chats"
          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={ArrowLeft01Icon} size={12} />
        </button>
        <span className="min-w-0 flex-1 truncate text-body text-foreground">
          {chat?.title ?? "New side chat"}
        </span>
        <button
          type="button"
          disabled={!lastAnswer}
          onClick={() =>
            lastAnswer &&
            onAddToChat(sideChatQuote(chat?.title ?? "", lastAnswer.text))
          }
          title={`Add the last answer to ${parentName}'s message box`}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <HugeiconsIcon icon={QuoteDownIcon} size={12} />
          Add to chat
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={onScroll}
          className="panel-scrollbar h-full overflow-y-auto"
        >
          <div className="flex w-full flex-col gap-4 px-3 py-3">
            {!chat ? (
              <p className="text-chrome text-muted-foreground">
                Ask something beside this conversation without interrupting{" "}
                {parentName}. A side chat knows the conversation and can read
                files; it does not change them or run commands.
              </p>
            ) : load === "loading" && !own.length && !running ? (
              <p className="text-chrome text-muted-foreground">
                Reading the side chat…
              </p>
            ) : null}
            <ThreadTimeline
              turns={turns}
              cwd={props.cwd}
              working={running}
              onOpenSubagent={() => {}}
            />
            {running && !asked ? (
              <div className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-2xl bg-muted px-3 py-2 text-body text-foreground/80">
                {run?.question}
              </div>
            ) : null}
            {running && run?.partial && !partialShown(run.partial, answers) ? (
              <div className="whitespace-pre-wrap text-body text-foreground">
                {run.partial}
                <span className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 animate-pulse bg-foreground/50" />
              </div>
            ) : running ? (
              <div className="flex items-center gap-1.5 text-chrome text-muted-foreground">
                <HugeiconsIcon
                  icon={Loading03Icon}
                  size={12}
                  className="motion-safe:animate-spin"
                />
                Thinking…
              </div>
            ) : null}
            {!running && run?.error ? (
              <div
                className={cn(
                  "text-chrome",
                  run.error === "Stopped"
                    ? "text-muted-foreground"
                    : "text-destructive",
                )}
              >
                {run.error === "Stopped"
                  ? "Stopped."
                  : `The side chat could not answer: ${run.error}`}
              </div>
            ) : null}
          </div>
        </div>
        {away ? <ScrollToEnd onClick={toEnd} /> : null}
      </div>
      <div className="px-3 pb-3">
        <div className="flex items-end gap-1 rounded-xl border border-border/70 bg-card/40 px-2 py-1.5 focus-within:border-primary/50">
          <textarea
            ref={field}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send();
              } else if (event.key === "Escape") {
                event.preventDefault();
                if (running && chat) stopSideChat(chat.id);
                else onBack();
              }
            }}
            rows={2}
            aria-label="Side question"
            placeholder={chat ? "Ask a follow-up…" : "Ask a side question…"}
            className="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-1 py-1 text-body text-foreground outline-none placeholder:text-muted-foreground/60"
          />
          {running && chat ? (
            <button
              type="button"
              onClick={() => stopSideChat(chat.id)}
              aria-label="Stop the side chat"
              title="Stop (Esc)"
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-foreground text-background hover:bg-foreground/85"
            >
              <HugeiconsIcon icon={StopIcon} size={13} />
            </button>
          ) : (
            <button
              type="button"
              onClick={send}
              disabled={!text.trim() || !parentSession}
              aria-label="Ask"
              title="Ask (Enter)"
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
            >
              <HugeiconsIcon icon={SentIcon} size={13} />
            </button>
          )}
        </div>
      </div>
    </>
  );
}

export function ThreadSidePanel({
  props,
  processKey,
  items,
  name,
  model,
  effort,
  state,
  onState,
  onClose,
  onOpenSubagentMain,
  onAddToChat,
  diff,
}: {
  props: ThreadProps;
  processKey: number | undefined;
  /** The thread's items, for its subagents. */
  items: ChatItem[];
  name: string;
  model?: string;
  effort?: string;
  state: PanelState;
  onState: (next: PanelState) => void;
  onClose: () => void;
  /** Ctrl+click: the subagent takes the thread's place. */
  onOpenSubagentMain: (id: string) => void;
  onAddToChat: (text: string) => void;
  diff: DiffContext;
}) {
  const claude = props.agent === "claude";
  const subagents = useMemo(
    () =>
      items
        .filter((item) => item.meta?.kind === "subagent")
        .slice()
        .reverse(),
    [items],
  );
  const overview = useSubagentOverview(
    props,
    subagents,
    state.tab === "subagents" && !state.subagent,
  );
  const key = threadKey(props.agent, props.sessionId, props.leafId);
  const sideChats = useThreadMeta((s) => s.meta[key]?.sideChats);
  const chats = useMemo(() => [...(sideChats ?? [])].reverse(), [sideChats]);
  const runningSide = useSideChatRuns(
    (s) => chats.filter((chat) => s.runs[chat.id]?.running).length,
  );
  const openSubagent = state.subagent
    ? subagents.find((item) => item.id === state.subagent)
    : undefined;
  const openChat =
    state.side && state.side !== "new"
      ? chats.find((chat) => chat.id === state.side)
      : undefined;
  const runningSubagents = subagents.filter(
    (item) => item.status === "running",
  ).length;
  const listShown =
    !openSubagent && !(state.side && (state.side === "new" || openChat));
  const tabList = useRef<HTMLDivElement>(null);
  // In a narrow panel the tabs scroll: the chosen one is kept in view, clear
  // of the close button.
  useEffect(() => {
    const list = tabList.current;
    const chosen = list?.querySelector<HTMLElement>(
      `[data-panel-tab="${state.tab}"]`,
    );
    if (!listShown || !list || !chosen) return;
    const right = chosen.offsetLeft + chosen.offsetWidth + 32;
    if (right > list.scrollLeft + list.clientWidth) {
      list.scrollLeft = right - list.clientWidth;
    } else if (chosen.offsetLeft < list.scrollLeft) {
      list.scrollLeft = Math.max(0, chosen.offsetLeft - 8);
    }
  }, [state.tab, listShown]);
  // The mouse wheel scrolls the tabs when the panel is too narrow for them.
  useEffect(() => {
    const list = tabList.current;
    if (!listShown || !list) return;
    return scrollSidewaysOnWheel(list);
  }, [listShown]);

  const tabButton = (tab: PanelTab, label: string, count: number) => (
    <button
      type="button"
      role="tab"
      data-panel-tab={tab}
      aria-selected={state.tab === tab}
      onClick={() => onState({ tab, diff: state.diff })}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-chrome",
        state.tab === tab
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
    >
      {label}
      {count ? (
        <span className="rounded bg-primary/15 px-1 text-note text-primary">
          {count}
        </span>
      ) : null}
    </button>
  );

  const wide = state.tab === "diff" && !openSubagent && !state.side;
  const fallback = (
    <p className="px-2 py-6 text-center text-chrome text-muted-foreground">
      Loading…
    </p>
  );
  return (
    <aside
      aria-label="Thread panel"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !state.subagent && !state.side) {
          event.stopPropagation();
          onClose();
        }
      }}
      className={cn(
        "flex shrink-0 flex-col border-border/50 border-l bg-background @max-[46rem]/thread:absolute @max-[46rem]/thread:inset-y-0 @max-[46rem]/thread:right-0 @max-[46rem]/thread:z-20 @max-[46rem]/thread:shadow-xl",
        wide
          ? "w-[min(52rem,60%)] @max-[46rem]/thread:left-0 @max-[46rem]/thread:w-auto"
          : // Over a thread narrower than the panel, it fits the thread;
            // on a phone-wide one it covers it, as T3's does.
            "w-[22rem] @max-[46rem]/thread:max-w-full @max-[30rem]/thread:left-0 @max-[30rem]/thread:w-auto",
      )}
    >
      {openSubagent ? (
        <SubagentThread
          props={props}
          processKey={processKey}
          item={openSubagent}
          parentName="Subagents"
          onBack={() => onState({ tab: "subagents" })}
          compact
        />
      ) : state.side && (state.side === "new" || openChat) ? (
        <SideChatView
          key={state.side}
          props={props}
          processKey={processKey}
          chat={openChat ?? null}
          seed={state.side === "new" ? state.seed : null}
          parentName={name}
          model={model}
          effort={effort}
          onBack={() => onState({ tab: "side" })}
          onCreated={(id) => onState({ tab: "side", side: id })}
          onAddToChat={onAddToChat}
        />
      ) : (
        <>
          <div
            ref={tabList}
            role="tablist"
            className="relative flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-border/50 border-b px-2"
          >
            {tabButton("subagents", "Subagents", runningSubagents)}
            {tabButton("side", "Side chats", runningSide)}
            {tabButton("diff", "Diff", 0)}
            {tabButton("servers", "Servers", 0)}
            {tabButton("tasks", "Tasks", 0)}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close the panel"
              title="Close (Ctrl+Alt+B)"
              className="sticky right-0 ml-auto grid size-6 shrink-0 place-items-center rounded-md bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <HugeiconsIcon icon={Cancel01Icon} size={12} />
            </button>
          </div>
          {state.tab === "diff" ? (
            <Suspense fallback={fallback}>
              <ThreadDiffPanel
                leafId={props.leafId}
                cwd={props.cwd}
                turns={diff.turns}
                baseHint={diff.baseHint}
                source={state.diff ?? { kind: "turn" }}
                onSource={(source) => onState({ tab: "diff", diff: source })}
                onRevertTurn={diff.onRevertTurn}
              />
            </Suspense>
          ) : state.tab === "servers" ? (
            <Suspense fallback={fallback}>
              <ThreadServersPanel leafId={props.leafId} name={name} />
            </Suspense>
          ) : state.tab === "tasks" ? (
            <Suspense fallback={fallback}>
              <ThreadTasksPanel
                leafId={props.leafId}
                spaceId={props.spaceId}
                agent={props.agent}
                sessionId={props.sessionId}
                accountDir={props.accountDir}
                name={name}
              />
            </Suspense>
          ) : (
            <div className="panel-scrollbar min-h-0 flex-1 overflow-y-auto p-2">
              {state.tab === "subagents" ? (
                subagents.length ? (
                  <div className="flex flex-col">
                    {subagents.map((item) => (
                      <SubagentRow
                        key={item.id}
                        item={item}
                        summary={overview.get(item.id)}
                        cwd={props.cwd}
                        onOpen={(event) =>
                          event.ctrlKey || event.metaKey || event.button === 1
                            ? onOpenSubagentMain(item.id)
                            : onState({ tab: "subagents", subagent: item.id })
                        }
                      />
                    ))}
                  </div>
                ) : (
                  <p className="px-2 py-6 text-center text-chrome text-muted-foreground">
                    {claude
                      ? `No subagents in this thread yet. When ${name} starts one, it shows here with what it is doing.`
                      : `${name}'s subagents do not show here yet.`}
                  </p>
                )
              ) : !claude ? (
                <p className="px-2 py-6 text-center text-chrome text-muted-foreground">
                  Side chats are for Claude threads for now.
                </p>
              ) : !props.sessionId ? (
                <p className="px-2 py-6 text-center text-chrome text-muted-foreground">
                  A side chat starts from this thread's conversation, which
                  begins with its first message.
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={() => onState({ tab: "side", side: "new" })}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 border-dashed px-2 text-chrome text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  >
                    <HugeiconsIcon icon={BubbleChatAddIcon} size={13} />
                    New side chat
                    <span className="ml-auto text-note text-muted-foreground/70">
                      or /btw in the message box
                    </span>
                  </button>
                  {chats.map((chat) => (
                    <SideChatRow
                      key={chat.id}
                      chat={chat}
                      onOpen={() => onState({ tab: "side", side: chat.id })}
                      onDelete={() => {
                        stopSideChat(chat.id);
                        useThreadMeta.getState().removeSideChat(key, chat.id);
                      }}
                    />
                  ))}
                  {!chats.length ? (
                    <p className="px-2 py-4 text-chrome text-muted-foreground">
                      Ask something beside the conversation while {name} works.
                      Side chats know the conversation and can read files; they
                      do not change them or run commands.
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </aside>
  );
}

/** How many subagents and side chats are at work, for the header's badge. */
export function usePanelBusy(
  agent: string,
  sessionId: string | null,
  leafId: number,
  items: ChatItem[],
): number {
  const key = threadKey(agent, sessionId, leafId);
  const sideChats = useThreadMeta((s) => s.meta[key]?.sideChats);
  const side = useSideChatRuns(
    (s) => (sideChats ?? []).filter((chat) => s.runs[chat.id]?.running).length,
  );
  const subagents = useMemo(
    () =>
      items.filter(
        (item) => item.meta?.kind === "subagent" && item.status === "running",
      ).length,
    [items],
  );
  return side + subagents;
}
