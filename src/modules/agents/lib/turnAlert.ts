import type { AgentSession } from "./types";

/**
 * What changed for the user between two looks at an agent, from its stored
 * state alone: a paired device gets that state from Anbo, not the agent's
 * screen (round 190). The times are the computer's, so a device's clock does
 * not count.
 */
export function turnAlert(
  before: AgentSession | undefined,
  now: AgentSession,
): { kind: "attention" | "finished"; durationMs: number | null } | null {
  if (!before || before.phase === now.phase) return null;
  if (now.phase === "attention") return { kind: "attention", durationMs: null };
  // An agent that only became ready never had a turn.
  if (now.phase !== "finished" || !before.turnStartedAt) return null;
  return {
    kind: "finished",
    durationMs: Math.max(0, now.lastActivityAt - before.turnStartedAt),
  };
}
