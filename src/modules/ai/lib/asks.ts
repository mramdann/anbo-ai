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
