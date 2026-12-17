import { cn } from "@/lib/utils";
import { ptyIdForLeaf } from "@/modules/terminal";
import { useLeafView } from "@/modules/terminal/lib/leafView";
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ComputerTerminal01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usageSummary, useAgentUsageStore } from "../lib/agentUsage";
import { AgentIcon } from "../lib/agentIcon";
import { displayAgent } from "../lib/format";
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
import { AttentionBanner, QuestionCard, TodoCard } from "./ThreadCards";
import { ThreadComposer } from "./ThreadComposer";
import { ThreadTimeline } from "./ThreadTimeline";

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

function ThreadHeader({
  agent,
  name,
  leafId,
  model,
  effort,
  status,
  onShowTerminal,
}: {
  agent: string;
  name: string;
  leafId: number;
  model?: string;
  effort?: string;
  status: string;
  onShowTerminal: () => void;
}) {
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
        {effort ? ` ${effort}` : ""}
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
        onClick={onShowTerminal}
        title="Show this agent's terminal"
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground",
          !usageText && "ml-auto",
        )}
      >
        <HugeiconsIcon icon={ComputerTerminal01Icon} size={13} />
        Terminal
      </button>
    </div>
  );
}

function EmptyState({
  load,
  name,
  agent,
  quiet,
  onShowTerminal,
}: {
  load: Load;
  name: string;
  agent: string;
  /** A message went out a while ago and nothing came back here. */
  quiet: boolean;
  onShowTerminal: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-2 py-16 text-center text-chrome text-muted-foreground">
      <AgentIcon agent={agent} size={22} />
      {load === "loading" ? (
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
  const subagentItem = subagent
    ? list.items.find((item) => item.id === subagent)
    : undefined;

  const attention = session?.phase === "attention";
  const working = session?.status === "working" && !attention;
  const status = attention
    ? "Needs you"
    : working
      ? "Working"
      : session?.status === "waiting"
        ? "Ready"
        : (session?.status ?? "Starting");
  const { scroller, away, onScroll, toEnd } = useStickToBottom();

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
            onShowTerminal={showTerminal}
          />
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
                    onShowTerminal={showTerminal}
                  />
                ) : null}
                <ThreadTimeline
                  turns={turns}
                  cwd={cwd}
                  working={working}
                  onOpenSubagent={(item) => setSubagent(item.id)}
                />
              </div>
            </div>
            {away ? <ScrollToEnd onClick={toEnd} /> : null}
          </div>
          <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-2 px-5 pb-4">
            {todos ? <TodoCard todos={todos} /> : null}
            {question ? (
              <QuestionCard
                leafId={leafId}
                name={name}
                item={question.item}
                meta={question.meta}
                onShowTerminal={showTerminal}
              />
            ) : attention ? (
              <AttentionBanner name={name} onShowTerminal={showTerminal} />
            ) : null}
            <ThreadComposer
              agent={agent}
              name={name}
              spaceId={spaceId}
              leafId={leafId}
              cwd={cwd}
              working={working}
              waiting={attention || !!question}
              model={model}
              effort={effort}
              onSent={() => {
                toEnd();
                setSentAt(Date.now());
              }}
              onShowTerminal={showTerminal}
            />
          </div>
        </>
      )}
    </section>
  );
}
