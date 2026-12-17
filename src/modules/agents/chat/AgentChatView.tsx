import { MessageResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import { ptyIdForLeaf } from "@/modules/terminal";
import { useLeafView } from "@/modules/terminal/lib/leafView";
import { requestTerminalAutomation } from "@/modules/terminal/lib/terminalAutomationBridge";
import {
  AlertCircleIcon,
  ArrowUp02Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentIcon } from "../lib/agentIcon";
import { displayAgent } from "../lib/format";
import { useAgentStore } from "../store/agentStore";
import {
  applyBatch,
  type ChatBatch,
  type ChatItem,
  type ChatList,
  groupRows,
  relativeSummary,
} from "./chatItems";

type Props = {
  leafId: number;
  spaceId: string;
  agent: "claude" | "codex";
  sessionId: string;
  accountDir: string | null;
  cwd: string | null;
  className?: string;
};

/** Rows drawn at first; older ones come in steps of the same size. */
const PAGE = 120;
/** Tool calls of a group shown before it is opened. */
const TOOLS_SHOWN = 3;
const MAX_MESSAGE_CHARS = 8_000;

type Load = "loading" | "ready" | "waiting";

/**
 * Follows the session's transcript while mounted. The watch is started again
 * when the agent's process changes, since closing a PTY ends its watches.
 */
function useChatTranscript(props: Props, processKey: number | undefined) {
  const { leafId, agent, sessionId, accountDir, cwd } = props;
  const [list, setList] = useState<ChatList>({ items: [], truncated: false });
  const [load, setLoad] = useState<Load>("loading");

  // biome-ignore lint/correctness/useExhaustiveDependencies: processKey restarts the watch on purpose
  useEffect(() => {
    if (!cwd) {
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
      invoke("anbo_watch_agent_chat", {
        key: current,
        ptyId,
        cwd,
        agent,
        sessionId,
        accountDir,
        onBatch: channel,
      })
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
          // Before its first answer a session has no transcript yet.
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
  }, [leafId, agent, sessionId, accountDir, cwd, processKey]);

  return { list, load };
}

export default function AgentChatView(props: Props) {
  const { leafId, spaceId, agent, cwd, className } = props;
  const session = useAgentStore((s) => s.sessions[leafId]);
  const showTerminal = useLeafView((s) => s.showTerminal);
  const { list, load } = useChatTranscript(props, session?.startedAt);
  const name = session?.name || displayAgent(agent);

  const [shown, setShown] = useState(PAGE);
  const rows = useMemo(() => groupRows(list.items), [list.items]);
  const hidden = Math.max(0, rows.length - shown);
  const visibleRows = hidden ? rows.slice(hidden) : rows;

  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll after each change of the list
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [list.items, session?.phase, session?.status]);

  const attention = session?.phase === "attention";
  const working = session?.status === "working" && !attention;

  return (
    <section
      aria-label={`Chat with ${name}`}
      className={cn("flex min-h-0 flex-col bg-background", className)}
    >
      <div
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget;
          stick.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            48;
        }}
        className="panel-scrollbar min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4">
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
            <EmptyState load={load} name={name} agent={agent} />
          ) : null}

          {visibleRows.map((row) =>
            row.kind === "tools" ? (
              <ToolGroup key={row.id} items={row.items} cwd={cwd} />
            ) : (
              <MessageRow key={row.item.id} item={row.item} />
            ),
          )}

          {working ? (
            <div className="flex items-center gap-2 text-chrome text-muted-foreground">
              <HugeiconsIcon
                icon={Loading03Icon}
                size={13}
                className="motion-safe:animate-spin"
              />
              {name} is working
            </div>
          ) : null}
        </div>
      </div>

      {attention ? (
        <div className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-chrome">
          <HugeiconsIcon
            icon={AlertCircleIcon}
            size={14}
            className="shrink-0 text-primary"
          />
          <span className="min-w-0 flex-1">
            {name} is waiting for you in the terminal.
          </span>
          <button
            type="button"
            onClick={() => {
              showTerminal(leafId, true);
              // The answer is typed there, so the terminal takes the keys.
              requestAnimationFrame(() => {
                document
                  .querySelector<HTMLTextAreaElement>(
                    `[data-pane-leaf="${leafId}"] .xterm-helper-textarea`,
                  )
                  ?.focus({ preventScroll: true });
              });
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-1 font-medium text-primary-foreground hover:bg-primary/90"
          >
            <HugeiconsIcon icon={ComputerTerminal01Icon} size={12} />
            Show terminal
          </button>
        </div>
      ) : null}

      <Composer
        name={name}
        spaceId={spaceId}
        leafId={leafId}
        onSent={() => {
          stick.current = true;
        }}
      />
    </section>
  );
}

function EmptyState({
  load,
  name,
  agent,
}: {
  load: Load;
  name: string;
  agent: string;
}) {
  return (
    <div className="flex flex-col items-center gap-2 py-12 text-center text-chrome text-muted-foreground">
      <AgentIcon agent={agent} size={22} />
      {load === "loading" ? (
        <span>Reading {name}'s conversation…</span>
      ) : (
        <span>
          No messages yet. What you send here is typed into {name}'s terminal.
        </span>
      )}
    </div>
  );
}

const MessageRow = memo(function MessageRow({ item }: { item: ChatItem }) {
  if (item.kind === "user")
    return (
      <div className="ml-auto max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-muted px-3 py-2 text-body text-foreground">
        {item.text}
      </div>
    );
  if (item.kind === "note")
    return (
      <div className="flex items-center gap-2 text-note text-muted-foreground">
        <span className="h-px flex-1 bg-border/70" />
        {item.text}
        <span className="h-px flex-1 bg-border/70" />
      </div>
    );
  return (
    <div className="min-w-0 text-body leading-relaxed text-foreground">
      <MessageResponse>{item.text}</MessageResponse>
    </div>
  );
});

function ToolGroup({ items, cwd }: { items: ChatItem[]; cwd: string | null }) {
  const [open, setOpen] = useState(false);
  const extra = items.length - TOOLS_SHOWN;
  const shown = open || extra <= 0 ? items : items.slice(-TOOLS_SHOWN);
  const failed = items.filter((item) => item.status === "error").length;
  return (
    <div className="flex flex-col gap-0.5 border-l border-border/70 pl-3">
      {extra > 0 ? (
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="w-fit rounded px-1 text-left text-note text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {open
            ? "Show fewer"
            : `${items.length} tool calls${failed ? `, ${failed} failed` : ""}: show ${extra} more`}
        </button>
      ) : null}
      {shown.map((item) => (
        <ToolRow key={item.id} item={item} cwd={cwd} />
      ))}
    </div>
  );
}

const ToolRow = memo(function ToolRow({
  item,
  cwd,
}: {
  item: ChatItem;
  cwd: string | null;
}) {
  const icon =
    item.status === "running"
      ? Loading03Icon
      : item.status === "error"
        ? Cancel01Icon
        : Tick02Icon;
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-chrome">
        <HugeiconsIcon
          icon={icon}
          size={12}
          className={cn(
            "shrink-0",
            item.status === "running" &&
              "text-muted-foreground motion-safe:animate-spin",
            item.status === "error" && "text-destructive",
            item.status === "done" && "text-muted-foreground/70",
          )}
        />
        <span className="shrink-0 font-medium text-foreground/80">
          {item.tool}
        </span>
        <span className="min-w-0 truncate font-mono text-note text-muted-foreground">
          {relativeSummary(item.text, cwd)}
        </span>
      </div>
      {item.detail ? (
        <p className="ml-[18px] line-clamp-2 whitespace-pre-wrap break-words font-mono text-note text-destructive/90">
          {item.detail}
        </p>
      ) : null}
    </div>
  );
});

function Composer({
  name,
  spaceId,
  leafId,
  onSent,
}: {
  name: string;
  spaceId: string;
  leafId: number;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  });

  const send = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setError(null);
    try {
      const response = await requestTerminalAutomation("agent_send", {
        workspace: spaceId,
        agentId: `agent:${encodeURIComponent(spaceId)}:${leafId}`,
        message,
      });
      if (response.error) throw new Error(response.error.message);
      setText("");
      onSent();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
      input.current?.focus({ preventScroll: true });
    }
  };

  return (
    <div className="px-3 pb-3">
      {error ? (
        <p className="mb-1 px-1 text-note text-destructive">{error}</p>
      ) : null}
      <div className="flex items-end gap-2 rounded-xl border border-border/70 bg-card px-3 py-2 focus-within:border-ring">
        <textarea
          ref={input}
          rows={1}
          value={text}
          maxLength={MAX_MESSAGE_CHARS}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder={`Message ${name}`}
          aria-label={`Message ${name}`}
          className="max-h-40 min-h-5 flex-1 resize-none bg-transparent text-body leading-5 text-foreground outline-none placeholder:text-muted-foreground"
        />
        <button
          type="button"
          onClick={() => void send()}
          disabled={!text.trim() || sending}
          aria-label="Send"
          title="Send (Enter)"
          className="grid size-6 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground disabled:opacity-40"
        >
          <HugeiconsIcon
            icon={sending ? Loading03Icon : ArrowUp02Icon}
            size={14}
            className={sending ? "motion-safe:animate-spin" : undefined}
          />
        </button>
      </div>
    </div>
  );
}
