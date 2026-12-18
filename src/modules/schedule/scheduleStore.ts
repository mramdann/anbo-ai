import { LocalLazyStore } from "@/lib/localStore";
import { create } from "zustand";
import { useScheduleBadge } from "./scheduleBridge";
import {
  badgeOf,
  MAX_RUNS,
  MAX_TASKS,
  nextRunAt,
  type RunStatus,
  type Schedule,
  type ScheduledTask,
  type TaskRun,
} from "./scheduleModel";

/**
 * Scheduled tasks as saved (round 179): `anbo-scheduled-tasks.json` in the
 * app's local data, with the pause-all switch. The scheduler and the dialog
 * share this store; the MCP schedule_* tools edit it too.
 */
const STORE_PATH = "anbo-scheduled-tasks.json";
const store = new LocalLazyStore(STORE_PATH, { defaults: {}, autoSave: 300 });

const UNFINISHED: RunStatus[] = ["running", "queued"];

type ScheduleState = {
  hydrated: boolean;
  tasks: ScheduledTask[];
  /** Pause all: nothing runs until it is switched off again. */
  paused: boolean;
  /** When the list was last open: a failure before it was seen. */
  seenAt: number;
  hydrate: () => Promise<void>;
  /** The list is open: what failed until now has been seen. */
  markSeen: () => void;
  /** Adds the task or replaces the one with its id. */
  save: (task: ScheduledTask) => void;
  remove: (id: string) => void;
  setEnabled: (id: string, enabled: boolean) => void;
  setPaused: (paused: boolean) => void;
  patch: (id: string, patch: Partial<ScheduledTask>) => void;
  addRun: (id: string, run: TaskRun) => void;
  /** Changes the run that started at `at`. */
  updateRun: (id: string, at: number, patch: Partial<TaskRun>) => void;
};

export function newTaskId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function sameSchedule(a: Schedule, b: Schedule): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function persist(tasks: ScheduledTask[], paused: boolean): void {
  void store.set("tasks", tasks).catch(() => {});
  void store.set("paused", paused).catch(() => {});
}

function looksLikeTask(value: unknown): value is ScheduledTask {
  if (!value || typeof value !== "object") return false;
  const task = value as Partial<ScheduledTask>;
  return (
    typeof task.id === "string" &&
    typeof task.prompt === "string" &&
    typeof task.spaceId === "string" &&
    typeof task.agent === "string" &&
    !!task.schedule &&
    typeof task.schedule === "object"
  );
}

let hydrating: Promise<void> | null = null;

export const useScheduledTasks = create<ScheduleState>((set, get) => {
  const commit = (tasks: ScheduledTask[]) => {
    set({ tasks });
    persist(tasks, get().paused);
  };
  const change = (id: string, edit: (task: ScheduledTask) => ScheduledTask) =>
    commit(get().tasks.map((task) => (task.id === id ? edit(task) : task)));
  return {
    hydrated: false,
    tasks: [],
    paused: false,
    seenAt: 0,
    hydrate: () => {
      hydrating ??= Promise.all([
        store.get<unknown[]>("tasks"),
        store.get<boolean>("paused"),
        store.get<number>("seenAt"),
      ])
        .then(([saved, paused, seenAt]) => {
          const now = Date.now();
          const tasks = (Array.isArray(saved) ? saved : [])
            .filter(looksLikeTask)
            .slice(0, MAX_TASKS)
            .map((task) => ({
              ...task,
              runs: (Array.isArray(task.runs) ? task.runs : []).map((run) =>
                UNFINISHED.includes(run.status)
                  ? {
                      ...run,
                      status: "failed" as const,
                      endedAt: run.endedAt ?? now,
                      note: "Anbo closed before this run ended.",
                    }
                  : run,
              ),
            }));
          set({
            hydrated: true,
            tasks,
            paused: paused === true,
            // The list may have opened before the file was read.
            seenAt: Math.max(
              get().seenAt,
              typeof seenAt === "number" ? seenAt : 0,
            ),
          });
        })
        .catch(() => set({ hydrated: true }));
      return hydrating;
    },
    save: (task) => {
      const now = Date.now();
      const existing = get().tasks.find(
        (candidate) => candidate.id === task.id,
      );
      const keepNext =
        existing &&
        existing.enabled === task.enabled &&
        sameSchedule(existing.schedule, task.schedule) &&
        existing.nextRunAt !== null &&
        existing.nextRunAt > now;
      const next: ScheduledTask = {
        ...task,
        updatedAt: now,
        nextRunAt: !task.enabled
          ? null
          : keepNext
            ? existing.nextRunAt
            : nextRunAt(task.schedule, now),
      };
      const tasks = existing
        ? get().tasks.map((candidate) =>
            candidate.id === task.id ? next : candidate,
          )
        : [...get().tasks, next].slice(-MAX_TASKS);
      commit(tasks);
    },
    remove: (id) => commit(get().tasks.filter((task) => task.id !== id)),
    setEnabled: (id, enabled) =>
      change(id, (task) => ({
        ...task,
        enabled,
        updatedAt: Date.now(),
        nextRunAt: enabled ? nextRunAt(task.schedule, Date.now()) : null,
      })),
    markSeen: () => {
      const seenAt = Date.now();
      set({ seenAt });
      void store.set("seenAt", seenAt).catch(() => {});
    },
    setPaused: (paused) => {
      set({ paused });
      persist(get().tasks, paused);
    },
    patch: (id, patch) => change(id, (task) => ({ ...task, ...patch })),
    addRun: (id, run) =>
      change(id, (task) => ({
        ...task,
        runs: [...task.runs, run].slice(-MAX_RUNS),
        runCount: task.runCount + 1,
      })),
    updateRun: (id, at, patch) =>
      change(id, (task) => ({
        ...task,
        runs: task.runs.map((run) =>
          run.at === at ? { ...run, ...patch } : run,
        ),
      })),
  };
});

// The sidebar's button reads this summary rather than the store.
useScheduledTasks.subscribe((state, previous) => {
  if (
    state.tasks === previous.tasks &&
    state.paused === previous.paused &&
    state.seenAt === previous.seenAt
  )
    return;
  useScheduleBadge.setState({
    ...badgeOf(state.tasks, state.seenAt),
    paused: state.paused,
  });
});
