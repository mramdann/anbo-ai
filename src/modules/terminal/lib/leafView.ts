import type { AgentResumeState } from "@/modules/agents/lib/resume";
import type { AgentViewMode } from "@/modules/settings/store";
import { create } from "zustand";

type State = {
  /**
   * Agents the user took back to their terminal while Threads is on, say to
   * answer a question there. Cleared when the mode changes.
   */
  terminalLeaves: Record<number, true>;
  showTerminal: (leafId: number, on: boolean) => void;
  clear: () => void;
};

export const useLeafView = create<State>((set) => ({
  terminalLeaves: {},
  showTerminal: (leafId, on) =>
    set((state) => {
      if (!!state.terminalLeaves[leafId] === on) return state;
      const terminalLeaves = { ...state.terminalLeaves };
      if (on) terminalLeaves[leafId] = true;
      else delete terminalLeaves[leafId];
      return { terminalLeaves };
    }),
  clear: () =>
    set((state) =>
      Object.keys(state.terminalLeaves).length ? { terminalLeaves: {} } : state,
    ),
}));

export type ThreadAgentId = "claude" | "codex" | "opencode" | "antigravity";

/**
 * The CLIs whose conversation the chat view can show. Before the first
 * message there is no transcript yet: the thread then waits for it, and what
 * the user sends from there starts it.
 */
export function threadAgent(
  resume: AgentResumeState | undefined,
): resume is AgentResumeState & {
  agent: ThreadAgentId;
} {
  return /^(claude|codex|opencode|antigravity)$/.test(resume?.agent ?? "");
}

/**
 * Whether a pane shows its agent's thread: only in Threads mode, only for an
 * agent whose conversation Anbo can read, never in a private tab, and not
 * while the user has taken it back to its terminal. An agent that has ended
 * with no conversation known leaves nothing to show but its terminal.
 */
export function showsThread(
  mode: AgentViewMode,
  resume: AgentResumeState | undefined,
  isPrivate: boolean,
  inTerminal: boolean,
): boolean {
  if (mode !== "threads" || isPrivate || inTerminal) return false;
  if (!threadAgent(resume)) return false;
  return resume.armed !== false || !!(resume.sessionId ?? resume.pastSessionId);
}

/**
 * Threads shown now, by leaf: a file dropped on one goes to its message box
 * as an attachment instead of being typed into the terminal behind it.
 */
const threadDropHandlers = new Map<number, (paths: string[]) => void>();

export function setThreadDropHandler(
  leafId: number,
  handler: ((paths: string[]) => void) | null,
): void {
  if (handler) threadDropHandlers.set(leafId, handler);
  else threadDropHandlers.delete(leafId);
}

export function threadDropHandler(
  leafId: number,
): ((paths: string[]) => void) | undefined {
  return threadDropHandlers.get(leafId);
}
