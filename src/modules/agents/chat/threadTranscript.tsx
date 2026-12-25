import { ptyIdForLeaf } from "@/modules/terminal/lib/terminalBridge";
import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  applyBatch,
  type ChatBatch,
  type ChatList,
  type EarlierPage,
  earlierFrom,
  prependEarlier,
} from "./chatItems";
import { useThreadAwake } from "./threadAwake";
import type { ThreadAgent } from "./threadInput";

/** What a thread view gets from its pane. */
export type ThreadProps = {
  leafId: number;
  spaceId: string;
  agent: ThreadAgent;
  /** Unknown until the agent's first answer writes its transcript. */
  sessionId: string | null;
  /** A fork with no session of its own yet reads the one it came from. */
  forkedFrom?: string | null;
  accountDir: string | null;
  /** The tab's name, for an agent that does not run now. */
  tabName?: string;
  cwd: string | null;
  className?: string;
};

/** Which transcript to follow: a thread's, or a side chat's. */
export type TranscriptSource = Pick<
  ThreadProps,
  "leafId" | "agent" | "accountDir" | "cwd" | "sessionId" | "forkedFrom"
>;

export type Load = "loading" | "ready" | "waiting";

/** Loading the messages from before the ones a thread holds. */
export type Earlier = {
  /** There are some, and they can be loaded here. */
  can: boolean;
  state: "idle" | "loading" | "failed";
  /** `shown` runs right before they join the list. */
  load: (shown: () => void) => void;
};

const NOTHING: ChatList = { items: [], truncated: false };

/**
 * Follows a transcript while mounted: the session's own, or with `subagent`
 * the transcript of the subagent that tool call started. The watch is started
 * again when the agent's process changes, since closing a PTY ends its
 * watches. While the thread rests (`ThreadAwake`) what comes in is kept and
 * not drawn; only a new title is, for the Agents list.
 */
export function useChatTranscript(
  props: TranscriptSource,
  processKey: number | undefined,
  subagent: string | null = null,
) {
  const { leafId, agent, accountDir, cwd } = props;
  const sessionId = props.sessionId ?? props.forkedFrom ?? null;
  const awake = useThreadAwake();
  const [list, setList] = useState<ChatList>(NOTHING);
  const [load, setLoad] = useState<Load>("loading");
  const [earlierState, setEarlierState] = useState<Earlier["state"]>("idle");
  const latest = useRef<ChatList>(NOTHING);
  const drawing = useRef(awake);
  const show = useRef((next: ChatList) => {
    const before = latest.current;
    latest.current = next;
    if (drawing.current || next.info?.title !== before.info?.title)
      setList(next);
  }).current;
  // Before the paint, so a thread that shows again never shows an old list.
  useLayoutEffect(() => {
    drawing.current = awake;
    if (awake) setList(latest.current);
  }, [awake]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: processKey restarts the watch on purpose
  useEffect(() => {
    setEarlierState("idle");
    if (!cwd || !sessionId) {
      show(NOTHING);
      setLoad("waiting");
      return;
    }
    let disposed = false;
    let key: string | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    show(NOTHING);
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
        show(applyBatch(latest.current, batch));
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

  const earlier: Earlier = {
    can: !subagent && earlierFrom(list) !== null,
    state: earlierState,
    load: (shown) => {
      const held = latest.current;
      const before = earlierFrom(held);
      if (before === null || earlierState === "loading") return;
      setEarlierState("loading");
      invoke<EarlierPage>("anbo_earlier_agent_chat", {
        cwd,
        agent,
        sessionId,
        accountDir,
        before,
      })
        .then((page) => {
          setEarlierState("idle");
          // Another session, or a rewind, since: that page fits no longer.
          if (earlierFrom(latest.current) !== before) return;
          shown();
          show(prependEarlier(latest.current, page));
        })
        .catch(() => setEarlierState("failed"));
    },
  };
  return { list, load, earlier };
}

/** Keeps a scroller at its bottom while the user has not scrolled up. */
export function useStickToBottom() {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const fromEnd = useRef<number | null>(null);
  // After every render: while stuck to the end, new rows stay in view.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (fromEnd.current !== null)
      element.scrollTop = element.scrollHeight - fromEnd.current;
    else if (stick.current) element.scrollTop = element.scrollHeight;
    fromEnd.current = null;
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
    /** Rows join on top at the next render: what is in view stays there. */
    hold: () => {
      const element = scroller.current;
      if (element) fromEnd.current = element.scrollHeight - element.scrollTop;
    },
    /** Puts the scroller back where the user left it. */
    restore: (top: number) => {
      stick.current = false;
      setAway(true);
      const element = scroller.current;
      if (element) element.scrollTop = top;
    },
  };
}

export function ScrollToEnd({ onClick }: { onClick: () => void }) {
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
