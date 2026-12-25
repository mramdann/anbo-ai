import type { UIMessage } from "ai";

type AskPart = { state?: string; approval?: { id?: string } };

const partsOf = (message: UIMessage) => message.parts as readonly AskPart[];

const waits = (part: AskPart) => part.state === "approval-requested";

/** How many tool calls of these messages still wait for the user's answer. */
export function countPendingAsks(messages: readonly UIMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of partsOf(message)) if (waits(part)) count += 1;
  }
  return count;
}

/** True when these messages hold the pending ask `approvalId`. */
export function holdsAsk(
  messages: readonly UIMessage[],
  approvalId: string,
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const found = partsOf(messages[index]).some(
      (part) => waits(part) && part.approval?.id === approvalId,
    );
    if (found) return true;
  }
  return false;
}

const SUPERSEDED = "The user sent a new message instead of answering.";
const CUT_SHORT =
  "Stopped before a result came back; it may have run in part or not at all.";

/** A call that was at work, asked about or not, when its run ended. */
const cutShort = (part: AskPart) =>
  part.state === "approval-responded" || part.state === "input-available";

function close(
  messages: UIMessage[],
  isOpen: (part: AskPart) => boolean,
): UIMessage[] {
  const closes = (m: UIMessage) =>
    m.role === "assistant" && partsOf(m).some(isOpen);
  if (!messages.some(closes)) return messages;
  return messages.map((message) => {
    if (!closes(message)) return message;
    const parts = message.parts.map((part) => {
      const ask = part as AskPart;
      if (!isOpen(ask)) return part;
      if (!waits(ask)) {
        return { ...part, state: "output-error", errorText: CUT_SHORT };
      }
      return {
        ...part,
        state: "output-denied",
        approval: { ...ask.approval, approved: false, reason: SUPERSEDED },
      };
    });
    return { ...message, parts } as UIMessage;
  });
}

/**
 * The messages with every call that was at work closed as failed, the same
 * array when there is none: for the end of a run that was stopped or broke
 * off. Left open, a call without an ask (a read, or anything in Yolo) stood
 * as running for good and failed every later request with "Tool result is
 * missing" (round 210). What still waits for the user's answer stays.
 */
export const withCutCallsClosed = (messages: UIMessage[]) =>
  close(messages, cutShort);

/**
 * The messages with every call that has no result closed, a waiting ask as
 * denied, the same array when there is none. The SDK runs an approved call
 * only while its answer is the last message, so a user message behind an open
 * ask left a tool call with no result in every following request ("Tool
 * result is missing"): the conversation could not be used again (round 144).
 */
export const withAsksDenied = (messages: UIMessage[]) =>
  close(messages, (part) => waits(part) || cutShort(part));
