import { cn } from "@/lib/utils";
import { threadActions } from "@/modules/agents/lib/threadActions";
import { useThreadTarget } from "@/modules/agents/lib/threadTarget";
import { remoteForward } from "@/modules/remote/forward";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { setThreadDropHandler } from "@/modules/terminal/lib/leafView";
import { readPromptGhost } from "@/modules/terminal/lib/terminalBridge";
import {
  ArrowUp02Icon,
  Attachment01Icon,
  Cancel01Icon,
  Comment01Icon,
  ComputerTerminal01Icon,
  File01Icon,
  Folder01Icon,
  Image01Icon,
  Loading03Icon,
  MusicNote01Icon,
  PlayListAddIcon,
  StopIcon,
  Video01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { applyBlockEdit, ComposerHighlight } from "./ComposerHighlight";
import { continueBlock, indentListItem } from "./composerMarkdown";
import {
  type MentionItem,
  modelMentions,
  projectMentions,
  pullRequestMentions,
  threadMentions,
  withModelMentions,
} from "./composerMentions";
import { clearCommand, isClearCommand, useFreshSessions } from "./freshSession";
import { ModelPicker } from "./ModelPicker";
import { useClaudeCatalog } from "./modelChoices";
import { PermissionPicker } from "./PermissionPicker";
import {
  reviewLabel,
  useLeafReviewComments,
  useReviewComments,
  withReviews,
} from "./reviewComments";
import { sideQuestion } from "./sideChat";
import type { ClaudeMode } from "./terminalPrompt";
import { useThreadAwake } from "./threadAwake";
import {
  draftOf,
  keepDraft,
  keepQueue,
  keepStash,
  type QueuedMessage,
  queued,
  queueOf,
  stashOf,
  useUnsentDrafts,
} from "./threadDrafts";
import { mediaKindOf, openFileRef } from "./threadFiles";
import {
  type Attachment,
  attachmentFor,
  composeMessage,
  forceStopAgent,
  interruptAgent,
  LONG_PASTE,
  pickOpencodeModel,
  SLASH_COMMANDS,
  saveAttachment,
  sendThreadMessage,
  type ThreadAgent,
} from "./threadInput";
import { AttachmentThumb } from "./threadMedia";
import { SnapshotButton } from "./windowSnapshot";

/** A browser's file picker: what the remote page attaches with. */
function pickLocalFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const field = document.createElement("input");
    field.type = "file";
    field.multiple = true;
    field.addEventListener("change", () => resolve([...(field.files ?? [])]));
    field.addEventListener("cancel", () => resolve([]));
    field.click();
  });
}

/** Anbo's own commands for a side chat, ahead of the CLI's. */
const SIDE_COMMANDS = [
  { name: "/btw", hint: "Ask a side question in a chat beside this one" },
  { name: "/side", hint: "Open a side chat beside this one" },
];

const MAX_MESSAGE_CHARS = 8_000;
const MAX_ATTACHMENTS = 20;

type MenuItem = {
  key: string;
  label: string;
  hint: string;
  insert: string;
  attach?: MentionItem["attach"];
};
type Menu = {
  kind: "slash" | "mention" | "pr";
  /** Where the replaced text starts and ends in the message. */
  from: number;
  to: number;
  items: MenuItem[];
};

type SearchHit = { path: string; rel: string; name: string; is_dir: boolean };

/** The "@word", "#word" or leading "/word" the caret is in, if any. */
function tokenAtCaret(
  text: string,
  caret: number,
): { kind: "slash" | "mention" | "pr"; from: number; query: string } | null {
  const before = text.slice(0, caret);
  const slash = /^\/([\w:.-]*)$/.exec(before);
  if (slash) return { kind: "slash", from: 0, query: slash[1] };
  const pr = /(^|\s)#([^\s#]*)$/.exec(before);
  if (pr)
    return { kind: "pr", from: before.length - pr[2].length - 1, query: pr[2] };
  const mention = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mention)
    return {
      kind: "mention",
      from: before.length - mention[2].length - 1,
      query: mention[2],
    };
  return null;
}

/** A message or a command pressed while the agent asks something. */
const ANSWER_FIRST = "is waiting for your answer. Answer it first";

export function ThreadComposer({
  agent,
  name,
  spaceId,
  leafId,
  cwd,
  working,
  waiting,
  onDecline,
  model,
  effort,
  modelMenu,
  mode,
  onClaudeMode,
  onSent,
  history,
  insert,
  offline = false,
  onQueue,
  compactHint = false,
  onSideChat,
  sessionId = null,
  accountDir = null,
}: {
  agent: ThreadAgent;
  name: string;
  spaceId: string;
  leafId: number;
  cwd: string | null;
  working: boolean;
  /** The agent waits for an answer in its terminal: what is typed now would
   *  land in that prompt, not as a message. */
  waiting: boolean;
  /** Says no to the permission the agent asks for, with this message. */
  onDecline?: ((message: string) => Promise<void>) | null;
  model?: string;
  effort?: string;
  /** Closes the model menu the agent shows in its terminal, when one is up. */
  modelMenu?: (() => Promise<boolean>) | null;
  mode?: string;
  onClaudeMode: (mode: ClaudeMode) => Promise<boolean>;
  onSent: () => void;
  /** Messages the user sent in this thread, oldest first, for ArrowUp. */
  history: string[];
  /** Text to add to the draft: a quoted reply, or with `plain` text pasted
   *  or typed elsewhere in the thread. */
  insert?: {
    text: string;
    at: number;
    plain?: boolean;
    /** The draft becomes the text: a message taken back to edit. */
    replace?: boolean;
    /** Files pasted elsewhere in the thread. */
    files?: File[];
  } | null;
  /** No agent runs in this tab: a message would reach its shell, which would
   *  run it as a command, so nothing is sent. */
  offline?: boolean;
  /** Whether a message waits here for the agent's turn to end. */
  onQueue: (waiting: boolean) => void;
  /** The session sat idle a long while with a large context: compacting
   *  first saves reading it all again. */
  compactHint?: boolean;
  /** `/btw` and `/side`: a question for a side chat, which may be empty. */
  onSideChat?: (question: string) => void;
  /** This thread's own session, left out of `@` threads. */
  sessionId?: string | null;
  accountDir?: string | null;
}) {
  const [text, setText] = useState(() => draftOf(leafId).text);
  const [focused, setFocused] = useState(true);
  const [compactFirst, setCompactFirst] = useState(false);
  // After /compact the queue waits for the compaction: "sent" until the agent
  // starts on it, "busy" while it runs.
  const [afterCompact, setAfterCompact] = useState<"sent" | "busy" | null>(
    null,
  );
  const [attachments, setAttachments] = useState<Attachment[]>(
    () => draftOf(leafId).attachments,
  );
  const reviews = useLeafReviewComments(leafId);
  /** What goes to the agent: review comments, the text, the files. */
  const compose = () =>
    withReviews(
      agent === "claude" && catalog.models.length
        ? withModelMentions(composeMessage(text, attachments), catalog.models)
        : composeMessage(text, attachments),
      reviews,
    );
  const [queue, setQueue] = useState<QueuedMessage[]>(() => queueOf(leafId));
  const [queuePaused, setQueuePaused] = useState(false);
  const [stash, setStash] = useState(() => stashOf(leafId));
  const [stashOpen, setStashOpen] = useState(false);
  const [stopAt, setStopAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [wantCommands, setWantCommands] = useState(false);
  const catalog = useClaudeCatalog(agent === "claude" && wantCommands);
  // Where ArrowUp is in the history: -1 is the draft itself.
  const recall = useRef({ at: -1, draft: "" });
  const inlinePaste = useRef(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fresh = useFreshSessions((s) => !!s.armed[leafId]);
  // Models the next message also goes to, each in a thread of its own.
  const [alsoTo, setAlsoTo] = useState<string[]>([]);
  // The prompt Claude suggests next, read from its input row while the box
  // is empty: Tab or → takes it, Esc puts it away (round 178).
  const [ghost, setGhost] = useState<string | null>(null);
  const putAway = useRef<string | null>(null);
  const empty = text === "";
  const awake = useThreadAwake();
  useEffect(() => {
    if (!awake) return;
    if (agent !== "claude" || working || waiting || offline || !empty) {
      setGhost(null);
      return;
    }
    const look = () => {
      const found = readPromptGhost(leafId);
      setGhost(found && found !== putAway.current ? found : null);
    };
    look();
    const timer = setInterval(look, 1500);
    return () => clearInterval(timer);
  }, [agent, working, waiting, offline, empty, leafId, awake]);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  const [modelSignal, setModelSignal] = useState<{
    kind: "open" | "down" | "up";
    at: number;
  } | null>(null);
  const [accessSignal, setAccessSignal] = useState(0);
  const searchGeneration = useRef(0);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  // A quote from the thread goes at the end of the draft, as a Markdown quote.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new insert acts
  useEffect(() => {
    if (insert?.files?.length) {
      void savePasted(insert.files);
      return;
    }
    if (!insert?.text) return;
    if (insert.replace) {
      setText(insert.text);
    } else if (insert.plain) {
      setText((draft) => draft + insert.text);
    } else {
      const quote = insert.text
        .trim()
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      setText(
        (draft) => `${draft ? `${draft.trimEnd()}\n\n` : ""}${quote}\n\n`,
      );
    }
    requestAnimationFrame(() => {
      const field = input.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    });
  }, [insert]);

  // The thread written in last takes a selection or a snapshot sent from
  // elsewhere; files for it wait in its inbox until this box is here.
  useEffect(() => {
    useThreadTarget.getState().set({ leafId, spaceId, name });
  }, [leafId, spaceId, name]);
  const delivered = useThreadTarget((s) => s.inbox[leafId]?.length ?? 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on a delivery
  useEffect(() => {
    if (!delivered) return;
    const files = useThreadTarget.getState().take(leafId);
    if (files.length) addAttachments(files);
  }, [delivered, leafId]);

  // A draft thrown away from the Agents list leaves this box too.
  const discarded = useUnsentDrafts((s) => s.discarded[leafId]);
  const firstDiscard = useRef(discarded);
  useEffect(() => {
    if (discarded === firstDiscard.current) return;
    firstDiscard.current = discarded;
    setText("");
    setAttachments([]);
  }, [discarded]);

  // The draft and the queue outlive this view.
  useEffect(
    () => keepDraft(leafId, { text, attachments }),
    [leafId, text, attachments],
  );
  useEffect(() => keepQueue(leafId, queue), [leafId, queue]);
  const queueWaits = queue.length > 0 || afterCompact !== null || sending;
  useEffect(() => onQueue(queueWaits), [onQueue, queueWaits]);
  useEffect(() => keepStash(leafId, stash), [leafId, stash]);

  // Stop turns into Force stop when the agent goes on after it.
  useEffect(() => {
    if (!working) {
      setStopAt(null);
      return;
    }
    if (stopAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [working, stopAt]);
  const forceStop = stopAt !== null && working && now - stopAt > 4000;

  // The compaction's own turn: the queue goes on once it has run.
  useEffect(() => {
    if (afterCompact === "sent" && working) setAfterCompact("busy");
    if (afterCompact === "busy" && !working) setAfterCompact(null);
    if (afterCompact !== "sent") return;
    // A /compact the agent never started (nothing to compact) holds nothing.
    const timer = setTimeout(() => setAfterCompact(null), 20_000);
    return () => clearTimeout(timer);
  }, [afterCompact, working]);
  useEffect(() => {
    if (!waiting) setError((now) => (now?.includes(ANSWER_FIRST) ? null : now));
  }, [waiting]);
  useEffect(() => {
    if (!compactHint) setCompactFirst(false);
  }, [compactHint]);

  /** Sends a queued message; one that does not get there goes back to the
   *  front of the queue, which waits for the user. */
  const sendQueued = async (entry: QueuedMessage, steer = false) => {
    setQueue((list) => list.filter((each) => each.id !== entry.id));
    try {
      await sendThreadMessage(spaceId, leafId, entry.message, { steer });
      onSent();
    } catch (caught) {
      setQueue((list) => [entry, ...list]);
      setQueuePaused(true);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  // The queue goes out one message at a time, each once the agent has
  // finished its turn and waits for nothing.
  const flushing = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on the agent's state
  useEffect(() => {
    if (
      offline ||
      working ||
      waiting ||
      afterCompact ||
      queuePaused ||
      !queue.length ||
      flushing.current
    )
      return;
    flushing.current = true;
    void sendQueued(queue[0]).finally(() => {
      flushing.current = false;
    });
  }, [offline, working, waiting, afterCompact, queuePaused, queue.length]);

  // At rest, a long draft folds to its first line, as T3's composer does.
  const lines = text.split("\n").length;
  const folded = !focused && lines > 2;
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = folded
      ? "24px"
      : `${Math.min(element.scrollHeight, 220)}px`;
  });

  const addAttachments = (more: Attachment[]) => {
    setAttachments((list) => {
      const known = new Set(list.map((file) => file.path));
      const fresh = more.filter((file) => !known.has(file.path));
      return [...list, ...fresh].slice(0, MAX_ATTACHMENTS);
    });
  };

  // Files dropped on this thread come here instead of into the terminal.
  useEffect(() => {
    setThreadDropHandler(leafId, (paths) => {
      const dropped = paths.map(attachmentFor);
      setAttachments((list) => {
        const known = new Set(list.map((file) => file.path));
        const fresh = dropped.filter((file) => !known.has(file.path));
        return [...list, ...fresh].slice(0, MAX_ATTACHMENTS);
      });
      input.current?.focus({ preventScroll: true });
    });
    return () => setThreadDropHandler(leafId, null);
  }, [leafId]);

  const updateMenu = (value: string, caret: number) => {
    // Each change makes any search still under way stale: its answer must
    // not open a menu the text no longer asks for.
    const generation = ++searchGeneration.current;
    const token = tokenAtCaret(value, caret);
    if (!token) {
      setMenu(null);
      return;
    }
    if (token.kind === "slash") {
      setWantCommands(true);
      const query = token.query.toLowerCase();
      // Claude's own list, skills included, once it has answered; the
      // short list before that and for Codex.
      let listed =
        agent === "claude" && catalog.commands.length
          ? catalog.commands.map((command) => ({
              name: `/${command.name}`,
              hint: command.hint
                ? `${command.hint} · ${command.description}`
                : command.description,
            }))
          : SLASH_COMMANDS[agent];
      if (onSideChat) listed = [...SIDE_COMMANDS, ...listed];
      const starts = listed.filter((command) =>
        command.name.slice(1).toLowerCase().startsWith(query),
      );
      const inside = query
        ? listed.filter(
            (command) =>
              !command.name.slice(1).toLowerCase().startsWith(query) &&
              command.name.toLowerCase().includes(query),
          )
        : [];
      const items = [...starts, ...inside].slice(0, 60).map((command) => ({
        key: command.name,
        label: command.name,
        hint: command.hint,
        insert: `${command.name} `,
      }));
      setMenu(
        items.length ? { kind: "slash", from: 0, to: caret, items } : null,
      );
      setActive(0);
      return;
    }
    if (!cwd) {
      setMenu(null);
      return;
    }
    const from = token.from;
    if (token.kind === "pr") {
      void pullRequestMentions(cwd, token.query)
        .then((items) => {
          if (generation !== searchGeneration.current) return;
          setMenu(items.length ? { kind: "pr", from, to: caret, items } : null);
          setActive(0);
        })
        .catch(() => {
          if (generation === searchGeneration.current) setMenu(null);
        });
      return;
    }
    if (agent === "claude") setWantCommands(true);
    const quiet = <T,>(work: Promise<T[]>) => work.catch(() => [] as T[]);
    void Promise.all([
      quiet(
        invoke<{ hits: SearchHit[] }>("fs_search", {
          root: cwd,
          query: token.query,
          limit: 10,
        }).then((result) =>
          result.hits.map((hit) => ({
            key: hit.path,
            label: hit.rel || hit.name,
            hint: hit.is_dir ? "folder" : "",
            insert: `@${hit.rel || hit.name}${hit.is_dir ? "/" : ""} `,
          })),
        ),
      ),
      quiet(
        threadMentions(
          cwd,
          accountDir ? [accountDir] : [],
          sessionId,
          token.query,
        ).then((list) => list.slice(0, token.query ? 6 : 3)),
      ),
      Promise.resolve(
        projectMentions(useSpaces.getState().spaces, spaceId, token.query),
      ),
      Promise.resolve(
        agent === "claude"
          ? modelMentions(catalog.models, token.query).slice(
              0,
              token.query ? 6 : 2,
            )
          : [],
      ),
    ]).then(([files, threads, projects, models]) => {
      if (generation !== searchGeneration.current) return;
      const items: MenuItem[] = [...files, ...threads, ...projects, ...models];
      setMenu(
        items.length ? { kind: "mention", from, to: caret, items } : null,
      );
      setActive(0);
    });
  };

  const pick = (item: MenuItem) => {
    if (!menu) return;
    if (item.attach) {
      void item.attach().then(
        (file) => {
          if (file)
            addAttachments([{ ...attachmentFor(file.path), name: file.name }]);
        },
        (error) => setError(`Could not attach that thread: ${String(error)}`),
      );
    }
    const next = text.slice(0, menu.from) + item.insert + text.slice(menu.to);
    setText(next);
    setMenu(null);
    const caret = menu.from + item.insert.length;
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(caret, caret);
    });
  };

  const clearDraft = (keepReviews = false) => {
    setText("");
    setAttachments([]);
    setMenu(null);
    recall.current = { at: -1, draft: "" };
    if (!keepReviews) useReviewComments.getState().clear(leafId);
  };

  /** Holds the message until the agent finishes its turn. */
  const enqueue = () => {
    const message = compose();
    if (!message) return;
    setQueue((list) => [...list, queued(message)]);
    setQueuePaused(false);
    clearDraft();
  };

  /** Sends, then shows the next thread that waits (Alt+Enter). */
  const sendAndNext = async () => {
    if (await send(false))
      window.dispatchEvent(
        new CustomEvent("anbo:thread-next", { detail: { leafId } }),
      );
  };

  const send = async (now = false): Promise<boolean> => {
    // A side question goes to a side chat, not to the agent.
    const side = onSideChat ? sideQuestion(text) : null;
    if (side !== null && onSideChat) {
      onSideChat(side ? composeMessage(side, attachments) : "");
      clearDraft(true);
      return true;
    }
    // /clear does not go at once: the next message starts a fresh session.
    if (isClearCommand(agent, text) && !attachments.length && !reviews.length) {
      useFreshSessions.getState().arm(leafId);
      clearDraft(true);
      return true;
    }
    // OpenCode's /models and Antigravity's bare /model and /effort open a
    // dialog in the terminal, out of sight here: the thread's picker opens
    // instead.
    if (
      !attachments.length &&
      ((agent === "opencode" && /^\/models?\s*$/.test(text.trim())) ||
        (agent === "antigravity" &&
          /^\/(?:model|effort)\s*$/.test(text.trim())))
    ) {
      clearDraft(true);
      setModelSignal({ kind: "open", at: Date.now() });
      return true;
    }
    const message = compose();
    if (!message || sending) return false;
    if (offline) {
      setError(
        `${name} is not running in this tab, so nothing was sent: its shell would run the message as a command. Your message stays here.`,
      );
      return false;
    }
    // While the agent works, a message waits its turn unless the user steers
    // with Ctrl+Enter: then it goes in now, as typing in the terminal would.
    if (working && !now && !waiting) {
      enqueue();
      return true;
    }
    if (waiting && !onDecline) {
      setError(`${name} ${ANSWER_FIRST}; your message stays here.`);
      return false;
    }
    setSending(true);
    setError(null);
    try {
      if (compactFirst && !waiting) {
        // Compact, then the message from the queue once that has run.
        await sendThreadMessage(spaceId, leafId, "/compact");
        setAfterCompact("sent");
        setCompactFirst(false);
        setQueue((list) => [...list, queued(message)]);
        setQueuePaused(false);
        clearDraft();
        onSent();
        return true;
      }
      if (waiting && onDecline) await onDecline(message);
      else if (fresh && !working) {
        const clearedAt = Date.now();
        await sendThreadMessage(spaceId, leafId, clearCommand(agent));
        useFreshSessions.getState().disarm(leafId);
        await sendThreadMessage(spaceId, leafId, message);
        threadActions()?.followFreshSession(leafId, clearedAt);
      } else
        await sendThreadMessage(spaceId, leafId, message, {
          steer: working && now,
        });
      if (alsoTo.length) {
        threadActions()?.sendToModels(leafId, message, alsoTo);
        setAlsoTo([]);
      }
      clearDraft();
      onSent();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setSending(false);
      input.current?.focus({ preventScroll: true });
    }
  };

  // A second press while Codex's /model goes in would queue another one, which
  // opens the list again once the first is answered.
  const underWay = useRef<string | null>(null);
  /** Types one of the CLI's own commands, such as a model switch. */
  const runCommand = (command: string) => {
    if (underWay.current === command) return;
    if (waiting) {
      setError(`${name} ${ANSWER_FIRST}.`);
      return;
    }
    setError(null);
    underWay.current = command;
    void sendThreadMessage(spaceId, leafId, command)
      .catch((caught) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      )
      // By then the thread has seen the menu, and a press closes it.
      .finally(() => setTimeout(() => (underWay.current = null), 800));
  };

  /** OpenCode's model, picked in its own /models dialog. */
  const pickModel = (label: string) => {
    if (waiting || working) return;
    setError(null);
    void pickOpencodeModel(leafId, label).then(
      (done) => {
        if (!done) {
          setError(
            `OpenCode did not switch to ${label}. Its /models dialog may still be open in the terminal.`,
          );
        }
      },
      (caught) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
    );
  };

  /** Keeps pasted files as attachments, named the way T3 names them. */
  const savePasted = async (files: File[]) => {
    setError(null);
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const saved = await Promise.all(
        files.map((file, at) =>
          saveAttachment(
            file,
            file.name && file.name !== "image.png"
              ? file.name
              : `pasted-${stamp}${at ? `-${at}` : ""}.${(file.type.split("/")[1] || "png").replace("jpeg", "jpg")}`,
          ),
        ),
      );
      addAttachments(saved);
      input.current?.focus({ preventScroll: true });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const paste = async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    const pastedText = event.clipboardData.getData("text/plain");
    if (
      !files.length &&
      (pastedText.length < LONG_PASTE || inlinePaste.current)
    )
      return;
    event.preventDefault();
    setError(null);
    try {
      if (files.length) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const saved = await Promise.all(
          files.map((file, at) =>
            saveAttachment(
              file,
              file.name && file.name !== "image.png"
                ? file.name
                : `pasted-${stamp}${at ? `-${at}` : ""}.${(file.type.split("/")[1] || "png").replace("jpeg", "jpg")}`,
            ),
          ),
        );
        addAttachments(saved);
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        addAttachments([
          await saveAttachment(
            new Blob([pastedText], { type: "text/plain" }),
            `pasted-${stamp}.txt`,
          ),
        ]);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const browse = async () => {
    if (remoteForward()) {
      // The remote page (round 180): the device's own files, sent to Anbo.
      const files = await pickLocalFiles();
      if (!files.length) return;
      try {
        addAttachments(
          await Promise.all(
            files.map((file) => saveAttachment(file, file.name)),
          ),
        );
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
      return;
    }
    const picked = await openDialog({ multiple: true, directory: false }).catch(
      () => null,
    );
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    addAttachments(paths.map((path) => attachmentFor(String(path))));
    input.current?.focus({ preventScroll: true });
  };

  const pickFolder = async () => {
    const picked = await openDialog({ multiple: false, directory: true }).catch(
      () => null,
    );
    if (!picked) return;
    addAttachments([attachmentFor(String(picked))]);
    input.current?.focus({ preventScroll: true });
  };

  /** ArrowUp and ArrowDown walk through the messages sent here. */
  const walkHistory = (step: -1 | 1): boolean => {
    if (!history.length) return false;
    const state = recall.current;
    if (state.at === -1 && step === 1) return false;
    if (state.at === -1) state.draft = text;
    const from = state.at === -1 ? history.length : state.at;
    const next = from + step;
    if (next < 0) return true;
    if (next >= history.length) {
      state.at = -1;
      setText(state.draft);
      return true;
    }
    state.at = next;
    setText(history[next]);
    return true;
  };

  const hasMessage = !!compose();
  const canSend = hasMessage && !sending;
  // As T3: while the agent works, Stop takes the send button's place until
  // there is something to queue.
  const stopInPlace = working && !hasMessage && !sending;

  // T3's shortcuts while the composer has focus: Ctrl+Shift+M the model,
  // Ctrl+Shift+A the permissions, Ctrl+Shift+, and . the effort.
  const shortcut = (event: React.KeyboardEvent) => {
    // Ctrl+Shift+V pastes long text as text, not as a file.
    inlinePaste.current =
      event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "v";
    // Ctrl+S stashes the draft, as T3 does.
    if (
      event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "s"
    ) {
      event.preventDefault();
      if (text.trim() || attachments.length) {
        setStash((list) => [...list, { text, attachments }]);
        clearDraft();
      }
      return;
    }
    if (!event.ctrlKey || !event.shiftKey || event.altKey) return;
    const key = event.key.toLowerCase();
    // Ctrl+Shift+E stays Anbo's sidebar key; the effort column is in the
    // Ctrl+Shift+M menu.
    const kind =
      key === "m"
        ? "open"
        : key === "," || key === "<"
          ? "down"
          : key === "." || key === ">"
            ? "up"
            : null;
    if (kind) {
      event.preventDefault();
      setModelSignal({ kind, at: Date.now() });
    } else if (key === "a") {
      event.preventDefault();
      setAccessSignal(Date.now());
    }
  };

  return (
    <div className="relative" onKeyDownCapture={shortcut}>
      {error ? (
        <p className="mb-1 px-1 text-note text-destructive">{error}</p>
      ) : null}
      {menu ? (
        <div
          role="listbox"
          aria-label={
            menu.kind === "slash"
              ? "Commands"
              : menu.kind === "pr"
                ? "Pull requests"
                : "Files, threads, projects and models"
          }
          className="panel-scrollbar absolute right-0 bottom-full left-0 z-20 mb-1 max-h-64 overflow-y-auto rounded-lg border border-border/70 bg-popover p-1 shadow-lg"
        >
          {menu.items.map((item, at) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={at === active}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(item);
              }}
              onMouseEnter={() => setActive(at)}
              className={cn(
                "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-chrome",
                at === active
                  ? "bg-accent text-foreground"
                  : "text-foreground/90",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  menu.kind === "mention" &&
                    !item.hint.includes(" · ") &&
                    !item.hint.startsWith("project") &&
                    "font-mono text-note",
                )}
              >
                {item.label}
              </span>
              {item.hint ? (
                <span className="ml-auto shrink-0 truncate text-note text-muted-foreground">
                  {item.hint}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      {alsoTo.length ? (
        <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border/60 bg-card/60 px-3 py-1.5 text-chrome text-foreground/90">
          <span className="min-w-[10rem] flex-1">
            Also sends to {alsoTo.join(", ")}: each in a new thread and worktree
          </span>
          <button
            type="button"
            onClick={() => setAlsoTo([])}
            className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 hover:bg-accent"
          >
            Only here
          </button>
        </div>
      ) : null}
      {fresh ? (
        <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-primary/30 bg-primary/5 px-3 py-1.5 text-chrome text-foreground/90">
          <span className="min-w-[10rem] flex-1">
            Your next message starts a fresh session. This one stays above.
          </span>
          <button
            type="button"
            disabled={working || offline}
            onClick={() => {
              setError(null);
              const clearedAt = Date.now();
              void sendThreadMessage(spaceId, leafId, clearCommand(agent)).then(
                () => {
                  useFreshSessions.getState().disarm(leafId);
                  threadActions()?.followFreshSession(leafId, clearedAt);
                },
                (caught) =>
                  setError(
                    caught instanceof Error ? caught.message : String(caught),
                  ),
              );
            }}
            className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 hover:bg-accent disabled:opacity-50"
          >
            Start it now
          </button>
          <button
            type="button"
            onClick={() => useFreshSessions.getState().disarm(leafId)}
            className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 hover:bg-accent"
          >
            Keep the current session
          </button>
        </div>
      ) : null}
      {queue.length ? (
        <div className="mb-1.5 flex flex-col gap-0.5 rounded-xl border border-border/60 bg-card/60 p-1">
          <div className="flex items-center gap-2 px-2 pt-0.5 text-note text-muted-foreground">
            <span className="min-w-0 flex-1">
              {queuePaused
                ? `Queue paused: ${queue.length} waiting`
                : `Queued for after this turn: ${queue.length}`}
            </span>
            {queuePaused ? (
              <button
                type="button"
                onClick={() => setQueuePaused(false)}
                className="rounded px-1.5 py-0.5 text-foreground hover:bg-accent"
              >
                Resume
              </button>
            ) : null}
          </div>
          {queue.map((entry, at) => (
            <div
              key={entry.id}
              className="group flex min-w-0 items-center gap-1 rounded-md px-2 py-1 text-chrome hover:bg-accent/50"
            >
              <span className="min-w-0 flex-1 truncate">{entry.message}</span>
              <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                <button
                  type="button"
                  title="Send it now, into this turn"
                  disabled={waiting}
                  onClick={() => void sendQueued(entry, working)}
                  className="rounded px-1.5 py-0.5 text-note hover:bg-accent disabled:opacity-40"
                >
                  Send now
                </button>
                <button
                  type="button"
                  title="Edit it in the box below"
                  onClick={() => {
                    setQueue((list) => list.filter((e) => e.id !== entry.id));
                    setText(entry.message);
                    input.current?.focus({ preventScroll: true });
                  }}
                  className="rounded px-1.5 py-0.5 text-note hover:bg-accent"
                >
                  Edit
                </button>
                {at > 0 ? (
                  <button
                    type="button"
                    title="Move up"
                    aria-label="Move up"
                    onClick={() =>
                      setQueue((list) => {
                        const next = list.slice();
                        [next[at - 1], next[at]] = [next[at], next[at - 1]];
                        return next;
                      })
                    }
                    className="rounded px-1.5 py-0.5 text-note hover:bg-accent"
                  >
                    ↑
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="Remove from the queue"
                  onClick={() =>
                    setQueue((list) => list.filter((e) => e.id !== entry.id))
                  }
                  className="grid size-5 place-items-center rounded hover:bg-accent"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={10} />
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {compactHint && !offline ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-xl border border-border/60 bg-card/60 px-3 py-1.5 text-note text-muted-foreground">
          <span className="min-w-0 flex-1">
            This conversation is long and has waited a while. Compacting first
            keeps {name} from reading all of it again.
          </span>
          <button
            type="button"
            aria-pressed={compactFirst}
            onClick={() => setCompactFirst((value) => !value)}
            className={cn(
              "shrink-0 rounded-md border px-2 py-0.5",
              compactFirst
                ? "border-primary/60 bg-primary/10 text-foreground"
                : "border-border/70 text-foreground hover:bg-accent",
            )}
          >
            {compactFirst ? "Will compact, then send" : "Compact, then send"}
          </button>
        </div>
      ) : null}
      {afterCompact ? (
        <p className="mb-1 px-1 text-note text-muted-foreground">
          Compacting the conversation. Your message goes out after it.
        </p>
      ) : null}
      <div className="flex flex-col gap-1.5 rounded-2xl border border-border/70 bg-card px-3 pt-2.5 pb-2 shadow-sm focus-within:border-ring/70">
        {reviews.length ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {reviews.map((review) => (
              <span
                key={review.id}
                title={`${review.excerpt}${review.comment ? `\n\n${review.comment}` : ""}`}
                className="inline-flex max-w-72 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 py-0.5 pr-0.5 pl-1.5 text-note text-foreground"
              >
                <HugeiconsIcon
                  icon={
                    review.kind === "terminal"
                      ? ComputerTerminal01Icon
                      : review.kind === "file"
                        ? File01Icon
                        : Comment01Icon
                  }
                  size={12}
                  className="shrink-0 text-primary"
                />
                <span className="min-w-0 truncate">
                  {reviewLabel(review)}
                  {review.comment ? (
                    <span className="text-muted-foreground">
                      {" "}
                      · {review.comment}
                    </span>
                  ) : null}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${reviewLabel(review)}`}
                  onClick={() =>
                    useReviewComments.getState().remove(leafId, review.id)
                  }
                  className="grid size-4 shrink-0 place-items-center rounded hover:bg-accent"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={10} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {attachments.length ? (
          <div className="flex flex-wrap items-end gap-1.5">
            {attachments.map((file) => {
              const kind = mediaKindOf(file.path);
              const remove = () =>
                setAttachments((list) =>
                  list.filter((other) => other.path !== file.path),
                );
              const chip = (
                <span
                  key={file.path}
                  className="inline-flex max-w-56 items-center gap-1 rounded-md border border-border/60 bg-muted/50 py-0.5 pr-0.5 pl-1.5 text-note text-foreground"
                >
                  <button
                    type="button"
                    title={`Open ${file.path}`}
                    onClick={() =>
                      void openFileRef({ path: file.path, line: null })
                    }
                    className="inline-flex min-w-0 items-center gap-1 hover:underline"
                  >
                    <HugeiconsIcon
                      icon={
                        kind === "image"
                          ? Image01Icon
                          : kind === "video"
                            ? Video01Icon
                            : kind === "audio"
                              ? MusicNote01Icon
                              : File01Icon
                      }
                      size={12}
                      className="shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 truncate">{file.name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    onClick={remove}
                    className="grid size-4 shrink-0 place-items-center rounded hover:bg-accent"
                  >
                    <HugeiconsIcon icon={Cancel01Icon} size={10} />
                  </button>
                </span>
              );
              return kind === "image" ? (
                <AttachmentThumb
                  key={file.path}
                  path={file.path}
                  name={file.name}
                  onRemove={remove}
                  onDrawn={async (png) => {
                    const base = file.name.replace(/\.[^.]+$/, "");
                    const saved = await saveAttachment(
                      png,
                      `${base} (marked).png`,
                    );
                    setAttachments((list) =>
                      list.map((other) =>
                        other.path === file.path ? saved : other,
                      ),
                    );
                  }}
                  fallback={chip}
                />
              ) : (
                chip
              );
            })}
          </div>
        ) : null}
        <div className="relative">
          {text ? (
            <ComposerHighlight
              ref={highlight}
              text={text}
              className="text-main leading-6"
            />
          ) : null}
          <textarea
            ref={input}
            rows={1}
            value={text}
            onScroll={(event) => {
              if (highlight.current)
                highlight.current.scrollTop = event.currentTarget.scrollTop;
            }}
            maxLength={MAX_MESSAGE_CHARS}
            onChange={(event) => {
              setText(event.target.value);
              updateMenu(
                event.target.value,
                event.target.selectionStart ?? event.target.value.length,
              );
            }}
            onPaste={(event) => void paste(event)}
            onFocus={() => {
              setFocused(true);
              useThreadTarget.getState().set({ leafId, spaceId, name });
            }}
            onBlur={() => {
              setMenu(null);
              setFocused(false);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (ghost && !text && !event.ctrlKey && !event.altKey) {
                if (
                  (event.key === "Tab" && !event.shiftKey) ||
                  event.key === "ArrowRight"
                ) {
                  event.preventDefault();
                  setText(ghost);
                  setGhost(null);
                  const caret = ghost.length;
                  requestAnimationFrame(() =>
                    input.current?.setSelectionRange(caret, caret),
                  );
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  putAway.current = ghost;
                  setGhost(null);
                  return;
                }
              }
              if (menu) {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActive((at) => (at + 1) % menu.items.length);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActive(
                    (at) => (at - 1 + menu.items.length) % menu.items.length,
                  );
                  return;
                }
                const item = menu.items[active];
                if (
                  event.key === "Enter" &&
                  text.startsWith("/") &&
                  item?.insert.trim() === text.trim()
                ) {
                  // Typed in full: Enter runs it, as in the CLI itself.
                  setMenu(null);
                } else if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  if (item) pick(item);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setMenu(null);
                  return;
                }
              }
              // Markdown as T3's composer has it: Shift+Enter goes on with a
              // list, a quote or a fence; Tab moves a list item in and out.
              if (
                event.key === "Enter" &&
                event.shiftKey &&
                !event.ctrlKey &&
                !event.altKey
              ) {
                const field = event.currentTarget;
                const change = continueBlock(
                  field.value,
                  field.selectionStart,
                  field.selectionEnd,
                );
                if (change) {
                  event.preventDefault();
                  applyBlockEdit(field, change, setText);
                  return;
                }
              }
              if (event.key === "Tab" && !event.ctrlKey && !event.altKey) {
                const field = event.currentTarget;
                const change = indentListItem(
                  field.value,
                  field.selectionStart,
                  field.selectionEnd,
                  event.shiftKey,
                );
                if (change) {
                  event.preventDefault();
                  applyBlockEdit(field, change, setText);
                  return;
                }
              }
              if (
                (event.key === "ArrowUp" || event.key === "ArrowDown") &&
                !event.shiftKey &&
                !event.altKey &&
                !event.ctrlKey
              ) {
                const field = event.currentTarget;
                const atEdge =
                  event.key === "ArrowUp"
                    ? field.selectionStart === 0 && field.selectionEnd === 0
                    : field.selectionStart === field.value.length;
                const fresh = !text || recall.current.at !== -1;
                if (
                  atEdge &&
                  fresh &&
                  walkHistory(event.key === "ArrowUp" ? -1 : 1)
                )
                  event.preventDefault();
                return;
              }
              if (
                event.key === "Escape" &&
                working &&
                !text &&
                !attachments.length
              ) {
                event.preventDefault();
                interruptAgent(leafId);
                setStopAt(Date.now());
                setQueuePaused(true);
                return;
              }
              if (event.key === "Enter" && event.altKey && !event.shiftKey) {
                event.preventDefault();
                void sendAndNext();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (event.ctrlKey && !text.trim() && queue.length) {
                  // Ctrl+Enter with nothing typed: the first queued one now.
                  void sendQueued(queue[0], working);
                  return;
                }
                void send(event.ctrlKey);
              }
            }}
            data-thread-composer=""
            placeholder={
              offline
                ? `${name} is not running in this tab`
                : waiting && onDecline
                  ? `Say no, and tell ${name} what to do instead`
                  : ghost
                    ? `${ghost}   (Tab to use)`
                    : `Message ${name}. @ files, # PRs, / commands`
            }
            aria-label={`Message ${name}`}
            className={cn(
              "relative block max-h-56 min-h-6 w-full resize-none bg-transparent text-main leading-6 caret-foreground outline-none selection:bg-primary/25 placeholder:text-muted-foreground",
              text ? "text-transparent" : "text-foreground",
              folded && "overflow-hidden",
            )}
          />
        </div>
        {folded ? (
          <span className="-mt-1 text-note text-muted-foreground">
            {lines - 1} more line{lines === 2 ? "" : "s"}
          </span>
        ) : null}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void browse()}
            aria-label="Attach files"
            title="Attach files (or drop or paste them here)"
            className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon icon={Attachment01Icon} size={15} />
          </button>
          <button
            type="button"
            onClick={() => void pickFolder()}
            aria-label="Attach a folder"
            title="Attach a folder"
            className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon icon={Folder01Icon} size={15} />
          </button>
          <SnapshotButton
            onFiles={(files) => {
              addAttachments(files);
              input.current?.focus({ preventScroll: true });
            }}
            onError={setError}
          />
          {stash.length ? (
            <div className="relative">
              <button
                type="button"
                onClick={() => setStashOpen((value) => !value)}
                aria-expanded={stashOpen}
                title="Stashed drafts (Ctrl+S stashes the draft)"
                className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                Stash
                <span className="rounded bg-muted px-1 text-foreground">
                  {stash.length}
                </span>
              </button>
              {stashOpen ? (
                <div className="absolute bottom-full left-0 z-30 mb-1 w-72 rounded-lg border border-border/70 bg-popover p-1 shadow-lg">
                  {stash
                    .map((draft, at) => ({ draft, at }))
                    .reverse()
                    .map(({ draft, at }) => (
                      <div
                        key={at}
                        className="flex items-center gap-1 rounded-md px-2 py-1 text-chrome hover:bg-accent/60"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setStash((list) => {
                              const next = list.filter((_, i) => i !== at);
                              // The draft being replaced is stashed in turn.
                              return text.trim() || attachments.length
                                ? [...next, { text, attachments }]
                                : next;
                            });
                            setText(draft.text);
                            setAttachments(draft.attachments);
                            setStashOpen(false);
                            input.current?.focus({ preventScroll: true });
                          }}
                          className="min-w-0 flex-1 truncate text-left"
                        >
                          {draft.text.trim() ||
                            `${draft.attachments.length} file(s)`}
                        </button>
                        <button
                          type="button"
                          aria-label="Delete this stashed draft"
                          onClick={() =>
                            setStash((list) => list.filter((_, i) => i !== at))
                          }
                          className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent"
                        >
                          <HugeiconsIcon icon={Cancel01Icon} size={10} />
                        </button>
                      </div>
                    ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {agent === "claude" || agent === "codex" ? (
            <PermissionPicker
              agent={agent}
              mode={mode}
              disabled={working || waiting}
              onClaudeMode={onClaudeMode}
              onCommand={runCommand}
              signal={accessSignal}
            />
          ) : null}
          <div className="ml-auto min-w-0">
            <ModelPicker
              agent={agent}
              model={model}
              effort={effort}
              menu={modelMenu ?? null}
              // OpenCode and Antigravity are switched by keys in their
              // terminal: only while they wait at their input.
              disabled={
                (waiting && !modelMenu) ||
                ((agent === "opencode" || agent === "antigravity") &&
                  (working || offline))
              }
              onCommand={runCommand}
              onOpencodeModel={pickModel}
              signal={modelSignal}
              alsoTo={agent === "claude" ? alsoTo : undefined}
              onAlsoTo={agent === "claude" ? setAlsoTo : undefined}
            />
          </div>
          {stopInPlace ? (
            forceStop ? (
              <button
                type="button"
                onClick={() => {
                  forceStopAgent(leafId);
                  setStopAt(Date.now());
                }}
                title={`${name} went on after Stop. Force stop sends Ctrl+C.`}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-destructive px-2.5 text-chrome text-white hover:bg-destructive/90"
              >
                <HugeiconsIcon icon={StopIcon} size={12} />
                Force stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  interruptAgent(leafId);
                  setStopAt(Date.now());
                  setQueuePaused(true);
                }}
                aria-label="Stop"
                title="Stop (Esc)"
                className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-background hover:bg-foreground/85"
              >
                <HugeiconsIcon icon={StopIcon} size={13} />
              </button>
            )
          ) : (
            <button
              type="button"
              onClick={(event) => void send(event.ctrlKey)}
              disabled={!canSend}
              aria-label={working ? "Queue" : "Send"}
              title={
                working
                  ? "Queue it for after this turn (Enter). Ctrl+click or Ctrl+Enter sends it now."
                  : "Send (Enter). Alt+Enter sends and opens the next thread."
              }
              className="grid size-7 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
            >
              <HugeiconsIcon
                icon={
                  sending
                    ? Loading03Icon
                    : working
                      ? PlayListAddIcon
                      : ArrowUp02Icon
                }
                size={15}
                className={sending ? "motion-safe:animate-spin" : undefined}
              />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
