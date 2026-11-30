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
const CUT_SHORT = "Stopped before a result came back; it may not have run.";

/** An ask with no result: still waiting, or answered and then cut short. */
const open = (part: AskPart) =>
  waits(part) || part.state === "approval-responded";

/**
 * The messages with every ask that has no result closed as denied, the same
 * array when there is none. The SDK runs an approved call only while its
 * answer is the last message, so a user message behind an open ask left a
 * tool call with no result in every following request ("Tool result is
 * missing"): the conversation could not be used again (round 144).
 */
export function withAsksDenied(messages: UIMessage[]): UIMessage[] {
  const closes = (m: UIMessage) =>
    m.role === "assistant" && partsOf(m).some(open);
  if (!messages.some(closes)) return messages;
  return messages.map((message) => {
    if (!closes(message)) return message;
    const parts = message.parts.map((part) => {
      const ask = part as AskPart;
      if (!open(ask)) return part;
      const reason = waits(ask) ? SUPERSEDED : CUT_SHORT;
      return {
        ...part,
        state: "output-denied",
        approval: { ...ask.approval, approved: false, reason },
      };
    });
    return { ...message, parts } as UIMessage;
  });
}
