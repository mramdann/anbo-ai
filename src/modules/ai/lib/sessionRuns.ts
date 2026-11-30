import type { AgentRunStatus } from "../store/chatStore";

/** The status of each conversation that is not idle, by its id. */
export type SessionStatuses = Readonly<Record<string, AgentRunStatus>>;

const atWork = (status: AgentRunStatus | undefined) =>
  status === "thinking" ||
  status === "streaming" ||
  status === "awaiting-approval";

/**
 * The conversations that need a bridge: the one shown and every other one at
 * work. A run goes on when another conversation is shown, and with a bridge
 * for the shown one alone its ask reached nobody, nothing of it was saved and
 * its status stood in the other conversation's panel (round 144).
 */
export function bridgedSessions(
  shown: string | null,
  statuses: SessionStatuses,
): string[] {
  const ids = shown ? [shown] : [];
  for (const id of Object.keys(statuses)) {
    if (id !== shown && atWork(statuses[id])) ids.push(id);
  }
  return ids;
}

/** The built-in agent as a whole: a conversation that waits wins over work. */
export function localAgentStatus(
  statuses: SessionStatuses,
): "waiting" | "working" | null {
  let working = false;
  for (const status of Object.values(statuses)) {
    if (status === "awaiting-approval") return "waiting";
    if (atWork(status)) working = true;
  }
  return working ? "working" : null;
}

export type RunNotice = {
  id: string;
  kind: "attention" | "error" | "finished";
};

/**
 * What to tell the user after the statuses changed, one conversation each. A
 * run ends from work, not from waiting: between an answer and the request it
 * sets off the conversation is idle for a moment, which read "finished".
 */
export function runNotices(
  before: SessionStatuses,
  after: SessionStatuses,
): RunNotice[] {
  const notices: RunNotice[] = [];
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[id] ?? "idle";
    const now = after[id] ?? "idle";
    if (was === now) continue;
    if (now === "awaiting-approval") notices.push({ id, kind: "attention" });
    else if (now === "error") notices.push({ id, kind: "error" });
    else if (now === "idle" && (was === "thinking" || was === "streaming")) {
      notices.push({ id, kind: "finished" });
    }
  }
  return notices;
}
