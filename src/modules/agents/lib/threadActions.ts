import type { ThreadAgentId } from "@/modules/terminal/lib/leafView";

/**
 * What a thread can ask of the app around it (round 174): open a session
 * again, fork it, restart its CLI, archive it. App registers the handlers;
 * the thread list and a thread's own menu call them. Nothing here acts
 * before App has registered.
 */
export type PastSessionRef = {
  agent: ThreadAgentId;
  sessionId: string;
  accountDir?: string | null;
};

export type ThreadActions = {
  /** Opens a past session in a new tab with its CLI's own resume, or fork. */
  openSession: (session: PastSessionRef, options?: { fork?: boolean }) => void;
  /**
   * A new thread that goes on from this one's conversation; with `before`,
   * the fork is rewound to before that prompt (Claude), so it ends at the
   * answer before it. `skip` passes over later prompts with the same text.
   */
  forkThread: (
    leafId: number,
    options?: { before?: string; skip?: number },
  ) => void;
  /** Quits the CLI in this tab and resumes the same session there. */
  restartThread: (leafId: number) => void;
  /** Closes the tab; the session then lists as archived. */
  archiveThread: (leafId: number) => void;
  /**
   * The same message to other models (round 178, as T3): a new Claude for
   * each, in a worktree of its own, given the message once it is ready.
   */
  sendToModels: (leafId: number, message: string, models: string[]) => void;
  /**
   * After /clear (Codex: /new) sent at `since`: the thread moves to the
   * session the CLI starts, once its file shows up.
   */
  followFreshSession: (leafId: number, since: number) => void;
};

let actions: ThreadActions | null = null;

export function registerThreadActions(next: ThreadActions | null): void {
  actions = next;
}

export function threadActions(): ThreadActions | null {
  return actions;
}

/** Asks a thread's header to rename it: detail `{ key }` (F2, the menu). */
export const RENAME_THREAD_EVENT = "anbo:rename-thread";

/** Opens a thread's find bar on a query: detail `{ leafId, query }`. */
export const FIND_IN_THREAD_EVENT = "anbo:find-in-thread";
