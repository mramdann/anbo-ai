/**
 * The little that the app shell needs of scheduled tasks (round 179), kept
 * apart so the startup bundle carries only this: the event that opens the
 * Scheduled tasks dialog, and the actions App registers for the scheduler.
 * The scheduler, its store and its dialog load later, on their own.
 */
import { create } from "zustand";
import type { AgentKind, ScheduleBadge, ScheduledTask } from "./scheduleModel";

/**
 * The sidebar button's summary of the tasks (round 184). The store fills it
 * once it has loaded, a few seconds after start, so the button needs none of
 * the scheduler's code in the startup bundle.
 */
export const useScheduleBadge = create<ScheduleBadge & { paused: boolean }>(
  () => ({ scheduled: 0, running: 0, attention: 0, paused: false }),
);

export const OPEN_SCHEDULED_TASKS_EVENT = "anbo:open-scheduled-tasks";

/** A thread a new task starts from: "New task for this thread". */
export type TaskThreadSeed = {
  spaceId: string;
  agent: string;
  sessionId: string | null;
  accountDir?: string | null;
  leafId: number;
  name: string;
};

export type OpenScheduledTasks = {
  /** Opens this task's editor. */
  taskId?: string;
  /** Opens a new task's editor, set to continue this thread. */
  newFor?: TaskThreadSeed;
};

let pending: OpenScheduledTasks | null = null;

/** Opens the Scheduled tasks dialog, loading it first if it has not loaded. */
export function openScheduledTasks(detail: OpenScheduledTasks = {}): void {
  pending = detail;
  window.dispatchEvent(
    new CustomEvent<OpenScheduledTasks>(OPEN_SCHEDULED_TASKS_EVENT, { detail }),
  );
}

/** An open asked before the dialog's code had loaded. */
export function takePendingOpen(): OpenScheduledTasks | null {
  const asked = pending;
  pending = null;
  return asked;
}

export type LaunchedRun = {
  leafId: number;
  tabId: number;
  spaceId: string;
  worktree?: { path: string; branch: string };
};

export type LeafSession = {
  /** The resume agent: claude, codex... */
  agent: string;
  /** The launcher that started it (a custom one keeps its account). */
  launcher: string | null;
  /** Its callsign. */
  name: string;
  sessionId: string | null;
  cwd: string | null;
  accountDir: string | null;
  spaceId: string;
};

/** What the scheduler asks of App: tabs, panes and launchers live there. */
export type ScheduleActions = {
  /**
   * Starts the task's agent with `command` in a new background tab of its
   * workspace, or with `resumeSessionId` that session again: in the pane
   * that had it, if one still does.
   */
  launch: (
    task: ScheduledTask,
    options: { command: string; resumeSessionId?: string },
  ) => Promise<LaunchedRun | null>;
  /** The open pane that runs this session, if one does. */
  findLeaf: (agent: string, sessionId: string) => number | null;
  leafSession: (leafId: number) => LeafSession | null;
  /** Shows the pane's tab. */
  focus: (leafId: number) => void;
  /** The workspace, while Anbo has it open. */
  space: (
    spaceId: string,
    root: string,
  ) => { id: string; root: string; name: string } | null;
  /** The command a launcher runs and which CLI it is. */
  launcher: (
    agent: string,
  ) => { command: string; kind: AgentKind; label: string } | null;
};

let actions: ScheduleActions | null = null;

export function registerScheduleActions(next: ScheduleActions | null): void {
  actions = next;
}

export function scheduleActions(): ScheduleActions | null {
  return actions;
}
