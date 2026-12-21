import { create } from "zustand";

/**
 * `/clear` as T3 has it (round 178): typed in a thread, it does not go at
 * once; the box says the next message starts a fresh session, which the user
 * may take back. Once the agent is in a new session, the earlier one stays
 * readable above a "New session" divider.
 */

export type EarlierSession = { sessionId: string; endedAt: number };

const KEEP = 3;

export const useFreshSessions = create<{
  /** Threads whose next message goes after `/clear`. */
  armed: Record<number, true>;
  /** Earlier sessions of a thread, oldest first. */
  earlier: Record<number, EarlierSession[]>;
  arm: (leafId: number) => void;
  disarm: (leafId: number) => void;
  /** The thread moved from `previous` to a new session. */
  moved: (leafId: number, previous: string) => void;
}>((set) => ({
  armed: {},
  earlier: {},
  arm: (leafId) => set((s) => ({ armed: { ...s.armed, [leafId]: true } })),
  disarm: (leafId) =>
    set((s) => {
      if (!s.armed[leafId]) return s;
      const { [leafId]: _, ...rest } = s.armed;
      return { armed: rest };
    }),
  moved: (leafId, previous) =>
    set((s) => {
      const list = s.earlier[leafId] ?? [];
      if (list.some((session) => session.sessionId === previous)) return s;
      return {
        earlier: {
          ...s.earlier,
          [leafId]: [
            ...list,
            { sessionId: previous, endedAt: Date.now() },
          ].slice(-KEEP),
        },
      };
    }),
}));

/**
 * The command each CLI starts a fresh session with. Codex takes both, but in a
 * Git folder its /new asks first where to run (0.179), and the message after
 * it would meet that question.
 */
export function clearCommand(agent: string): string {
  return agent === "opencode" ? "/new" : "/clear";
}

/** Whether the message is that command, alone. */
export function isClearCommand(agent: string, message: string): boolean {
  const text = message.trim();
  if (agent === "opencode") return text === "/new";
  return (agent === "codex" ? /^\/(clear|new)$/ : /^\/(clear|reset|new)$/).test(
    text,
  );
}
