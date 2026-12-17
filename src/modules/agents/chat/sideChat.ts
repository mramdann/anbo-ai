import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { type ThreadKey, useThreadMeta } from "../lib/threadMeta";

/**
 * Side chats (round 175): a question asked beside a Claude thread while its
 * agent works. Claude Code answers headless from a fork of the thread's
 * session, so the side chat knows the conversation; it reads files but does
 * not change them. Its transcript is a session file like any other.
 */

type SideEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "block" }
  | { kind: "delta"; text: string }
  | { kind: "done"; error: string | null };

export type SideRun = {
  running: boolean;
  /** The question that went out last. */
  question: string;
  /** When it went out. */
  askedAt: number;
  /** The block of the answer being written, until the transcript has it. */
  partial: string;
  error?: string;
};

export const useSideChatRuns = create<{ runs: Record<string, SideRun> }>(
  () => ({ runs: {} }),
);

function patch(id: string, next: Partial<SideRun>) {
  useSideChatRuns.setState((state) => ({
    runs: {
      ...state.runs,
      [id]: {
        ...{ running: false, question: "", askedAt: 0, partial: "" },
        ...state.runs[id],
        ...next,
      },
    },
  }));
}

/** `/btw question` and `/side question`: the question, possibly empty. */
export function sideQuestion(text: string): string | null {
  const match = /^\/(?:btw|side)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}

/** A new side chat's id: its runs are keyed by it before its session is known. */
export function newSideChatId(): string {
  return `side-${crypto.randomUUID()}`;
}

/**
 * Asks a side chat: the first question forks the thread's session, later
 * ones resume the side chat's own. Resolves once Claude Code started.
 */
export async function askSideChat(options: {
  threadKey: ThreadKey;
  chatId: string;
  cwd: string;
  parentSessionId: string;
  sideSessionId?: string;
  text: string;
  model?: string;
  effort?: string;
  accountDir: string | null;
}): Promise<void> {
  const { chatId } = options;
  patch(chatId, {
    running: true,
    question: options.text,
    askedAt: Date.now(),
    partial: "",
    error: undefined,
  });
  const channel = new Channel<SideEvent>();
  channel.onmessage = (event) => {
    if (event.kind === "session") {
      useThreadMeta
        .getState()
        .setSideChatSession(options.threadKey, chatId, event.sessionId);
    } else if (event.kind === "block") {
      patch(chatId, { partial: "" });
    } else if (event.kind === "delta") {
      patch(chatId, {
        partial:
          (useSideChatRuns.getState().runs[chatId]?.partial ?? "") + event.text,
      });
    } else {
      patch(chatId, {
        running: false,
        partial: "",
        error: event.error ?? undefined,
      });
    }
  };
  try {
    await invoke("anbo_side_chat_run", {
      key: chatId,
      cwd: options.cwd,
      parentSessionId: options.parentSessionId,
      sideSessionId: options.sideSessionId ?? null,
      text: options.text,
      model: options.model ?? null,
      effort: options.effort ?? null,
      accountDir: options.accountDir,
      onEvent: channel,
    });
  } catch (caught) {
    patch(chatId, {
      running: false,
      error: caught instanceof Error ? caught.message : String(caught),
    });
  }
}

/** Makes a side chat for a thread and asks its first question; its id. */
export function startSideChat(
  options: Omit<Parameters<typeof askSideChat>[0], "chatId" | "sideSessionId">,
): string {
  const chat = {
    id: newSideChatId(),
    title: options.text.replace(/\s+/g, " ").trim(),
    createdAt: Date.now(),
  };
  useThreadMeta.getState().addSideChat(options.threadKey, chat);
  void askSideChat({ ...options, chatId: chat.id });
  return chat.id;
}

export function stopSideChat(chatId: string): void {
  void invoke("anbo_side_chat_stop", { key: chatId }).catch(() => {});
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** Whether the transcript already holds the text being written. */
export function partialShown(partial: string, answers: string[]): boolean {
  const head = squash(partial).slice(0, 80);
  return !head || answers.some((text) => squash(text).includes(head));
}

/** What "Add to chat" puts in the thread's message box. */
export function sideChatQuote(question: string, answer: string): string {
  return `Side chat: ${squash(question).slice(0, 160)}\n\n${answer.trim()}`;
}
