import { useChat, type UIMessage } from "@ai-sdk/react";
import type { ToolUIPart, UIMessagePart } from "ai";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { WorkspaceEnv } from "@/modules/workspace";
import { countPendingAsks } from "../lib/asks";
import {
  diffTabMayComeForward,
  planDiffTabs,
  watchOwnInput,
} from "../lib/diffTabPlan";
import { QUIET_CHECK_MS, quietMinutes, waitsOnProvider } from "../lib/quiet";
import { bridgedSessions } from "../lib/sessionRuns";
import { native } from "../lib/native";
import { runPath } from "../lib/runContext";
import { runSnapshot } from "../lib/runs";
import { checkReadable } from "../lib/security";
import { activeRunMessages } from "../lib/messageWindow";
import {
  flushPersist,
  sessionMetaOf,
  useChatStore,
  type AgentRunStatus,
} from "../store/chatStore";
import { getOrCreateChat, STREAM_RENDER_MS } from "../store/chatRuntime";
import { queuedFile } from "../store/planStore";

/**
 * Headless bridges that mirror chat lifecycle into the store, so the status
 * pill and the panel can react without being inside the chat hook tree. One
 * for the conversation shown and one for every other conversation at work
 * (`bridgedSessions`): a run goes on while another conversation is shown.
 *
 * Side effects, for each conversation:
 *  - Patches its own meta on every status / approvals change.
 *  - Persists its messages on every change.
 * And for the conversation shown alone:
 *  - Auto-opens the panel when an approval is pending — the user has
 *    to act on it; hiding it would be hostile.
 *  - For pending file writes and edits, opens an AI diff tab in the workspace
 *    in view so the user can review the proposed change before approving.
 */

type DiffOpenInput = {
  path: string;
  originalContent: string;
  proposedContent: string;
  approvalId: string;
  isNewFile: boolean;
};

export type AgentRunBridgeProps = {
  /** The workspace in view: the shown conversation's diff tabs stand there. */
  spaceId: string;
  /** Its layout keeps web pages in a panel of their own, beside the other tabs. */
  pagesApart: boolean;
  /** `behind`: added without taking the place of the tab in view. */
  openAiDiffTab: (input: DiffOpenInput, behind?: boolean) => number | null;
  closeAiDiffTab: (approvalId: string) => void;
};

export function AgentRunBridge(props: AgentRunBridgeProps) {
  const shown = useChatStore((s) => s.activeSessionId);
  const statuses = useChatStore((s) => s.sessionStatus);
  // Where the user's own keys and presses go decides whether an ask's diff
  // tab may come in front (`diffTabMayComeForward`).
  useEffect(() => watchOwnInput(), []);
  return bridgedSessions(shown, statuses).map((id) => (
    <Bridge key={id} sessionId={id} shown={id === shown} {...props} />
  ));
}

type BridgeProps = { sessionId: string; shown: boolean } & AgentRunBridgeProps;

type WriteFileInput = { path?: unknown; content?: unknown };

type ToolPartLike = ToolUIPart & {
  approval?: { id: string };
  input?: WriteFileInput;
};

type AnyPart = UIMessagePart<Record<string, never>, Record<string, never>>;

function Bridge({
  sessionId,
  shown,
  spaceId,
  pagesApart,
  openAiDiffTab,
  closeAiDiffTab,
}: BridgeProps) {
  const chat = useMemo(() => getOrCreateChat(sessionId), [sessionId]);
  const { status, messages } = useChat<UIMessage>({
    chat,
    throttle: STREAM_RENDER_MS,
  });
  const patch = useChatStore((s) => s.patchSessionMeta);
  const openPanel = useChatStore((s) => s.openPanel);
  const persistMessages = useChatStore((s) => s.persistMessages);

  useEffect(() => {
    persistMessages(sessionId, messages);
  }, [sessionId, messages, persistMessages]);

  const runMessages = useMemo(() => activeRunMessages(messages), [messages]);

  // Write the chat's own messages (the throttled copy can lag by a render)
  // whenever it goes idle or errors, and when this bridge goes: a closed app
  // or a conversation that finished unseen never loses the tail.
  const save = useCallback(() => {
    persistMessages(sessionId, chat.messages);
    flushPersist(sessionId);
  }, [sessionId, chat, persistMessages]);
  useEffect(() => {
    if (status !== "submitted" && status !== "streaming") save();
  }, [status, save]);
  useEffect(() => save, [save]);

  const approvalsPending = useMemo(
    () => countPendingAsks(runMessages),
    [runMessages],
  );

  useEffect(() => {
    let runStatus: AgentRunStatus;
    if (approvalsPending > 0) runStatus = "awaiting-approval";
    else if (status === "submitted") runStatus = "thinking";
    else if (status === "streaming") runStatus = "streaming";
    else if (status === "error") runStatus = "error";
    else runStatus = "idle";
    patch(sessionId, {
      status: runStatus,
      approvalsPending,
      ...(runStatus === "idle" || runStatus === "error"
        ? { step: null }
        : {}),
      ...(runStatus === "idle" ? { error: null } : {}),
    });
  }, [sessionId, status, approvalsPending, patch]);

  // A provider that takes a request and then says nothing was waited for
  // with "Thinking…" alone, for as long as it took. The run notes when it
  // last heard anything (a piece of text, a tool call, a result of ours) and,
  // while it waits on the provider, looks at the clock now and then: after a
  // minute of nothing its meta says so, and the panel tells the two apart.
  const heard = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: messages and status are the trigger: each change of them is something heard
  useEffect(() => {
    heard.current = Date.now();
    if (sessionMetaOf(sessionId).quietMinutes !== null) {
      patch(sessionId, { quietMinutes: null });
    }
  }, [sessionId, messages, status, patch]);
  const waits = useMemo(
    () => waitsOnProvider(status, messages),
    [status, messages],
  );
  useEffect(() => {
    if (!waits) return;
    const timer = setInterval(() => {
      const minutes = quietMinutes(heard.current, Date.now());
      if (minutes !== sessionMetaOf(sessionId).quietMinutes) {
        patch(sessionId, { quietMinutes: minutes });
      }
    }, QUIET_CHECK_MS);
    return () => {
      clearInterval(timer);
      if (sessionMetaOf(sessionId).quietMinutes !== null) {
        patch(sessionId, { quietMinutes: null });
      }
    };
  }, [waits, sessionId, patch]);

  useEffect(() => {
    if (shown && approvalsPending > 0) openPanel();
  }, [shown, approvalsPending, openPanel]);

  // ---- AI diff tab management ----------------------------------------------
  // We track which approvalIds have already opened a tab so re-renders don't
  // open duplicates. The tabs belong to the conversation shown and stand in
  // the workspace in view: they close when either changes and open again
  // there, so the card's "review in the diff tab" always has its tab at hand.
  const openedRef = useRef<Set<string>>(new Set());
  const fileMutationFingerprintRef = useRef<string>("");
  const placeRef = useRef<string | null>(null);
  const closeOpened = useCallback(() => {
    for (const id of openedRef.current) closeAiDiffTab(id);
    openedRef.current = new Set();
    fileMutationFingerprintRef.current = "";
  }, [closeAiDiffTab]);
  useEffect(() => closeOpened, [closeOpened]);

  // Cheap fingerprint of file-mutation tool parts only. The diff-tab effect
  // is the most expensive thing on the streaming path, so we skip it when
  // only text/reasoning tokens have arrived (the common case).
  const fileMutationFingerprint = useMemo(() => {
    let fp = "";
    for (const m of runMessages) {
      if (m.role !== "assistant") continue;
      for (const p of m.parts as AnyPart[]) {
        const t = (p as { type?: string }).type;
        if (
          t === "tool-write_file" ||
          t === "tool-edit" ||
          t === "tool-multi_edit"
        ) {
          const state = (p as { state?: string }).state ?? "";
          const id =
            (p as { approval?: { id?: string } }).approval?.id ?? "";
          fp += `${id}:${state}|`;
        }
      }
    }
    return fp;
  }, [runMessages]);

  useEffect(() => {
    type Pending = {
      approvalId: string;
      path: string;
      /**
       * Either a literal proposed content (write_file), or a function that
       * derives proposed content from the on-disk original (edit/multi_edit).
       */
      derive:
        | { kind: "literal"; content: string }
        | { kind: "edits"; edits: EditOp[] };
    };
    const place = shown ? spaceId : null;
    if (placeRef.current !== place) {
      placeRef.current = place;
      closeOpened();
    }
    if (!shown) return;
    if (fileMutationFingerprint === fileMutationFingerprintRef.current) {
      return;
    }
    fileMutationFingerprintRef.current = fileMutationFingerprint;

    const asks: (Pending & { state: string })[] = [];
    for (const m of runMessages) {
      if (m.role !== "assistant") continue;
      for (const part of m.parts as AnyPart[]) {
        const info = extractFileMutation(part);
        if (!info?.approvalId) continue;
        asks.push({ ...info, approvalId: info.approvalId });
      }
    }
    const { open: pending, close } = planDiffTabs(asks, openedRef.current);

    for (const id of close) {
      openedRef.current.delete(id);
      closeAiDiffTab(id);
    }

    if (pending.length === 0) return;

    // Mark as opened up-front so a re-render mid-await doesn't double-open.
    for (const p of pending) openedRef.current.add(p.approvalId);
    void (async () => {
      // The file the tool will write, not one of the workspace in view now.
      const run = runSnapshot(sessionId);
      const liveCwd = () => useChatStore.getState().live.getCwd();
      for (const p of pending) {
        const abs = runPath(sessionId, p.path, liveCwd);
        const original = await readOriginal(abs, run?.workspaceEnv);
        // Answered, hidden or moved while the original was read. A cancel
        // flag set by this effect's next run lost the tab for good instead:
        // that run found the ask marked as opened and did nothing.
        if (!openedRef.current.has(p.approvalId)) continue;
        let proposed = "";
        if (p.derive.kind === "literal") {
          proposed = p.derive.content;
        } else {
          const r = applyEditsLocally(original.content, p.derive.edits);
          if (!r.ok) {
            // Edit precondition failed (string not found / not unique).
            // Skip opening the tab; the approval modal will surface the error.
            continue;
          }
          proposed = r.content;
        }
        // In front only while the user is with the agent or nowhere: a tab
        // that takes a terminal's or an editor's place takes their keys too,
        // and one that takes a web page's place hides what they type into.
        openAiDiffTab(
          {
            path: abs,
            originalContent: original.content,
            proposedContent: proposed,
            approvalId: p.approvalId,
            isNewFile: original.isNewFile,
          },
          !diffTabMayComeForward(pagesApart),
        );
      }
    })();
  }, [
    sessionId,
    shown,
    spaceId,
    pagesApart,
    runMessages,
    fileMutationFingerprint,
    openAiDiffTab,
    closeAiDiffTab,
    closeOpened,
  ]);

  return null;
}

type EditOp = { old_string: string; new_string: string; replace_all?: boolean };

type FileMutation =
  | {
      state: string;
      approvalId: string | null;
      path: string;
      derive: { kind: "literal"; content: string };
    }
  | {
      state: string;
      approvalId: string | null;
      path: string;
      derive: { kind: "edits"; edits: EditOp[] };
    };

function extractFileMutation(part: AnyPart): FileMutation | null {
  const type = (part as { type?: string }).type;
  const p = part as ToolPartLike;
  const state = (p as { state?: string }).state ?? "";
  const approvalId = p.approval?.id ?? null;

  if (type === "tool-write_file") {
    const input = (p.input ?? {}) as WriteFileInput;
    const path = typeof input.path === "string" ? input.path : "";
    const content = typeof input.content === "string" ? input.content : "";
    if (!path) return null;
    return { state, approvalId, path, derive: { kind: "literal", content } };
  }
  if (type === "tool-edit") {
    const input = (p.input ?? {}) as {
      path?: unknown;
      old_string?: unknown;
      new_string?: unknown;
      replace_all?: unknown;
    };
    const path = typeof input.path === "string" ? input.path : "";
    const oldStr = typeof input.old_string === "string" ? input.old_string : "";
    const newStr = typeof input.new_string === "string" ? input.new_string : "";
    if (!path) return null;
    return {
      state,
      approvalId,
      path,
      derive: {
        kind: "edits",
        edits: [
          {
            old_string: oldStr,
            new_string: newStr,
            replace_all: Boolean(input.replace_all),
          },
        ],
      },
    };
  }
  if (type === "tool-multi_edit") {
    const input = (p.input ?? {}) as { path?: unknown; edits?: unknown };
    const path = typeof input.path === "string" ? input.path : "";
    if (!path || !Array.isArray(input.edits)) return null;
    const edits: EditOp[] = (input.edits as Record<string, unknown>[])
      .map((e) => ({
        old_string: typeof e.old_string === "string" ? e.old_string : "",
        new_string: typeof e.new_string === "string" ? e.new_string : "",
        replace_all: Boolean(e.replace_all),
      }))
      .filter((e) => e.old_string.length > 0);
    if (edits.length === 0) return null;
    return { state, approvalId, path, derive: { kind: "edits", edits } };
  }
  return null;
}

function applyEditsLocally(
  original: string,
  edits: EditOp[],
): { ok: true; content: string } | { ok: false } {
  let content = original;
  for (const e of edits) {
    if (e.old_string === e.new_string || e.old_string.length === 0)
      return { ok: false };
    if (e.replace_all) {
      if (!content.includes(e.old_string)) return { ok: false };
      content = content.split(e.old_string).join(e.new_string);
    } else {
      const first = content.indexOf(e.old_string);
      if (first === -1) return { ok: false };
      const second = content.indexOf(e.old_string, first + 1);
      if (second !== -1) return { ok: false };
      content =
        content.slice(0, first) +
        e.new_string +
        content.slice(first + e.old_string.length);
    }
  }
  return { ok: true, content };
}

async function readOriginal(
  abs: string,
  workspace: WorkspaceEnv | undefined,
): Promise<{ content: string; isNewFile: boolean }> {
  // A file the plan has queued: the change asked about applies to that.
  const queued = queuedFile(abs, workspace);
  if (queued) return { content: queued.proposedContent, isNewFile: false };
  // The fs guard rejects sensitive paths even on read; mirror that here so
  // the user sees an empty "before" rather than an error tab.
  const safety = checkReadable(abs);
  if (!safety.ok) return { content: "", isNewFile: false };
  try {
    const r = await native.readFile(abs, workspace);
    if (r.kind === "text") return { content: r.content, isNewFile: false };
    // Binary or oversized — we can't render the original sensibly. Show the
    // proposed content as a "new" view; the user can still cancel.
    return { content: "", isNewFile: false };
  } catch (e) {
    const msg = String(e).toLowerCase();
    const notFound =
      msg.includes("no such file") ||
      msg.includes("not found") ||
      msg.includes("os error 2");
    return { content: "", isNewFile: notFound };
  }
}
