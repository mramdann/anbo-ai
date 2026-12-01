import type { UIMessage } from "ai";

/** A run that has heard nothing from its provider for this long says so. */
export const QUIET_AFTER_MS = 60_000;
/** How often a run that waits on its provider looks at the clock. */
export const QUIET_CHECK_MS = 5_000;

type Part = { type?: string; state?: string };

// A tool call that is ours to carry out now: its input is complete (or its
// ask was answered) and no result is back yet.
const atWork = (part: Part) =>
  typeof part.type === "string" &&
  (part.type.startsWith("tool-") || part.type === "dynamic-tool") &&
  (part.state === "input-available" || part.state === "approval-responded");

/**
 * Whether a run waits on its provider now: a request is out, and none of its
 * tool calls is at work on our side. A shell command can take minutes, and
 * the provider is not expected to say anything meanwhile.
 */
export function waitsOnProvider(
  status: string,
  messages: readonly UIMessage[],
): boolean {
  if (status !== "submitted" && status !== "streaming") return false;
  const last = messages[messages.length - 1];
  if (last?.role !== "assistant") return true;
  return !(last.parts as readonly Part[]).some(atWork);
}

/**
 * The whole minutes since the provider was last heard, null under one. A
 * provider that takes a request and then stays silent was waited for with
 * "Thinking…" and nothing else, for as long as it took.
 */
export function quietMinutes(heardAt: number, now: number): number | null {
  const minutes = Math.floor((now - heardAt) / QUIET_AFTER_MS);
  return minutes >= 1 ? minutes : null;
}

/** What the header and the status pill say of a run at work. */
export function busyLabel(step: string | null, quiet: number | null): string {
  return quiet === null ? (step ?? "Thinking…") : `No data for ${quiet} min`;
}
