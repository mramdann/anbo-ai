/**
 * Scheduled tasks (round 179, as T3's): a prompt that goes to an agent at a
 * time, on chosen days, or every so often, while Anbo is open. This file is
 * the plain part: what a task is, when it runs next, how it reads, and the
 * command its agent starts with. No React, no Tauri.
 */

export type Schedule =
  /** Local time, Unix milliseconds. */
  | { type: "once"; runAt: number }
  /** "HH:MM" local; weekdays 0-6 with 0 Sunday, none or all seven = daily. */
  | { type: "daily"; time: string; weekdays: number[] }
  | { type: "interval"; everyMinutes: number };

/** Where runs go: a new thread each time, or one thread kept. */
export type ThreadMode = "new_thread" | "continue" | "fresh_session";
/** queue: wait until the agent is idle; auto: join a turn already running. */
export type SendMode = "queue" | "auto";
export type Checkout = "workspace" | "worktree";
export type RunStatus =
  | "running"
  | "queued"
  | "succeeded"
  | "needs_input"
  | "failed"
  | "skipped";

export type TaskRun = {
  at: number;
  status: RunStatus;
  endedAt?: number;
  /** Why it failed or skipped, or what it waits on. */
  note?: string;
  /** Its final answer, cut short. */
  reply?: string;
  /** The pane it ran in, while this Anbo runs. */
  leafId?: number;
  /** The session it ran in, once known: "<agent>:<session id>". */
  threadKey?: string;
  /** Ran late: Anbo was closed or the computer asleep when it was due. */
  missed?: boolean;
  /** Started by Run now rather than its schedule. */
  manual?: boolean;
};

export type ScheduledTask = {
  id: string;
  title: string;
  prompt: string;
  enabled: boolean;
  schedule: Schedule;
  /** The Anbo workspace (space) and its folder. */
  spaceId: string;
  root: string;
  /** A launcher id: claude, codex, custom:... */
  agent: string;
  model?: string;
  effort?: string;
  /** Claude's --permission-mode; none: the launcher's own command decides. */
  permission?: string;
  threadMode: ThreadMode;
  sendMode: SendMode;
  checkout: Checkout;
  /** PowerShell run before each scheduled run; the run starts only on exit 0. */
  gateScript?: string;
  /** The thread a continuing task runs in, once its first run made one. */
  thread?: { agent: string; sessionId: string; accountDir?: string | null };
  /** "you", or the agent that made it through MCP. */
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** null: nothing due (disabled, or a once task that ran). */
  nextRunAt: number | null;
  /** Newest last, at most MAX_RUNS. */
  runs: TaskRun[];
  runCount: number;
};

export const MAX_RUNS = 20;
export const MAX_TASKS = 200;
export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 30 * 24 * 60;
export const MAX_PROMPT_CHARS = 8_000;
export const MAX_GATE_CHARS = 4_000;
/** A run is late by more than this: it was missed, not just slow to start. */
export const MISSED_AFTER_MS = 2 * 60_000;

const MINUTE = 60_000;

export function parseTime(
  value: string,
): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

function dayset(weekdays: readonly number[]): Set<number> | null {
  const days = new Set(weekdays.filter((day) => day >= 0 && day <= 6));
  return days.size === 0 || days.size === 7 ? null : days;
}

/**
 * When a schedule runs next after `from`. An interval counts from the slot
 * that was due (`dueAt`), so a late tick does not push every later run back;
 * slots already passed are skipped, not run in a burst.
 */
export function nextRunAt(
  schedule: Schedule,
  from: number,
  dueAt?: number | null,
): number | null {
  if (schedule.type === "once") {
    return schedule.runAt > from ? schedule.runAt : null;
  }
  if (schedule.type === "interval") {
    const every =
      Math.max(MIN_INTERVAL_MINUTES, Math.round(schedule.everyMinutes)) *
      MINUTE;
    if (dueAt === undefined || dueAt === null) return from + every;
    const elapsed = from - dueAt;
    if (elapsed < 0) return dueAt;
    return from + (every - (elapsed % every));
  }
  const time = parseTime(schedule.time);
  if (!time) return null;
  const days = dayset(schedule.weekdays);
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidate = new Date(from);
    candidate.setDate(candidate.getDate() + offset);
    candidate.setHours(time.hour, time.minute, 0, 0);
    if (candidate.getTime() <= from) continue;
    if (days && !days.has(candidate.getDay())) continue;
    return candidate.getTime();
  }
  return null;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function clockTime(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function dayAndTime(ms: number): string {
  const date = new Date(ms);
  const month = date.toLocaleString("en-US", { month: "short" });
  return `${DAY_NAMES[date.getDay()]} ${date.getDate()} ${month}, ${clockTime(ms)}`;
}

/** How a schedule reads: "Weekdays at 09:30", "Every 6 hours". */
export function describeSchedule(schedule: Schedule): string {
  if (schedule.type === "once") return `Once, ${dayAndTime(schedule.runAt)}`;
  if (schedule.type === "interval") {
    const minutes = Math.max(
      MIN_INTERVAL_MINUTES,
      Math.round(schedule.everyMinutes),
    );
    if (minutes % (24 * 60) === 0) {
      const days = minutes / (24 * 60);
      return days === 1 ? "Every day" : `Every ${days} days`;
    }
    if (minutes % 60 === 0) {
      const hours = minutes / 60;
      return hours === 1 ? "Every hour" : `Every ${hours} hours`;
    }
    return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
  }
  const days = dayset(schedule.weekdays);
  const at = schedule.time.trim();
  if (!days) return `Every day at ${at}`;
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.join() === "1,2,3,4,5") return `Weekdays at ${at}`;
  if (sorted.join() === "0,6") return `Weekends at ${at}`;
  return `${sorted.map((day) => DAY_NAMES[day]).join(", ")} at ${at}`;
}

/** "in 5 min", "in 2 h 10 min", "tomorrow at 09:30", "3 min ago". */
export function relativeTime(at: number, now: number): string {
  const delta = at - now;
  const ahead = delta >= 0;
  const minutes = Math.round(Math.abs(delta) / MINUTE);
  if (minutes < 1) return ahead ? "now" : "just now";
  if (minutes < 60) return ahead ? `in ${minutes} min` : `${minutes} min ago`;
  if (minutes < 12 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    const text = rest ? `${hours} h ${rest} min` : `${hours} h`;
    return ahead ? `in ${text}` : `${text} ago`;
  }
  const today = new Date(now);
  const target = new Date(at);
  const dayDiff = Math.round(
    (new Date(
      target.getFullYear(),
      target.getMonth(),
      target.getDate(),
    ).getTime() -
      new Date(
        today.getFullYear(),
        today.getMonth(),
        today.getDate(),
      ).getTime()) /
      (24 * 60 * MINUTE),
  );
  if (dayDiff === 0) return `today at ${clockTime(at)}`;
  if (dayDiff === 1) return `tomorrow at ${clockTime(at)}`;
  if (dayDiff === -1) return `yesterday at ${clockTime(at)}`;
  return dayAndTime(at);
}

/** The CLI a launcher runs, for its flags: claude, codex, or another. */
export type AgentKind = "claude" | "codex" | "other";

const CLAUDE_PERMISSION_MODES = [
  "manual",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
] as const;

export const PERMISSION_LABELS: Record<string, string> = {
  manual: "Ask before each action",
  default: "Ask before each action",
  acceptEdits: "Accept edits",
  plan: "Plan only",
  auto: "Auto",
  dontAsk: "Don't ask (denies what is not allowed)",
  bypassPermissions: "Bypass permissions",
};

export function isPermissionMode(value: string): boolean {
  return (CLAUDE_PERMISSION_MODES as readonly string[]).includes(value);
}

/** What a launcher's own command lets the agent do, as the task list shows. */
export function launcherPermission(
  command: string,
  kind: AgentKind,
): {
  label: string;
  risky: boolean;
} {
  if (kind === "codex") {
    if (/--dangerously-bypass-approvals-and-sandbox|--yolo\b/.test(command))
      return { label: "Bypass approvals and sandbox", risky: true };
    if (/--full-auto\b/.test(command))
      return { label: "Full auto", risky: true };
    return { label: "Codex default", risky: false };
  }
  if (kind === "claude") {
    if (/--dangerously-skip-permissions\b/.test(command))
      return { label: PERMISSION_LABELS.bypassPermissions, risky: true };
    const mode = /--permission-mode[ =](\S+)/.exec(command)?.[1];
    if (mode)
      return {
        label: PERMISSION_LABELS[mode] ?? mode,
        risky: mode === "bypassPermissions" || mode === "auto",
      };
    return { label: "Claude default (asks)", risky: false };
  }
  return { label: "The launcher's own", risky: false };
}

/** The permission a task runs with, for its row. */
export function taskPermission(
  task: Pick<ScheduledTask, "permission">,
  launcherCommand: string,
  kind: AgentKind,
): { label: string; risky: boolean } {
  if (
    kind === "claude" &&
    task.permission &&
    isPermissionMode(task.permission)
  ) {
    return {
      label: PERMISSION_LABELS[task.permission] ?? task.permission,
      risky:
        task.permission === "bypassPermissions" || task.permission === "auto",
    };
  }
  return launcherPermission(launcherCommand, kind);
}

const SAFE_VALUE = /^[\w.:\-[\]]+$/;

/**
 * The launcher's command with the task's model, effort and permission: what
 * the task sets replaces what the command says, the rest stays.
 */
export function taskCommand(
  base: string,
  kind: AgentKind,
  task: Pick<ScheduledTask, "model" | "effort" | "permission">,
): string {
  let command = base.trim();
  const model = task.model?.trim();
  const effort = task.effort?.trim();
  if (kind === "claude") {
    if (model && SAFE_VALUE.test(model)) {
      command = command.replace(/\s--model[ =]\S+/g, "");
      command += ` --model ${model}`;
    }
    if (effort && SAFE_VALUE.test(effort)) {
      command = command.replace(/\s--effort[ =]\S+/g, "");
      command += ` --effort ${effort}`;
    }
    if (task.permission && isPermissionMode(task.permission)) {
      command = command
        .replace(/\s--permission-mode[ =]\S+/g, "")
        .replace(/\s--dangerously-skip-permissions\b/g, "");
      command += ` --permission-mode ${task.permission}`;
    }
  } else if (kind === "codex") {
    if (model && SAFE_VALUE.test(model)) {
      command = command.replace(/\s(?:-m|--model)[ =]\S+/g, "");
      command += ` -m ${model}`;
    }
    if (effort && SAFE_VALUE.test(effort)) {
      command = command.replace(/\s-c[ =]model_reasoning_effort=\S+/g, "");
      command += ` -c model_reasoning_effort=${effort}`;
    }
  }
  return command;
}

/** The first line of a prompt, as a title. */
export function promptTitle(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
}

/** Why a task cannot be saved, or null. */
export function taskProblem(
  task: Pick<
    ScheduledTask,
    "prompt" | "schedule" | "spaceId" | "agent" | "gateScript" | "title"
  >,
  now: number,
): string | null {
  if (!task.prompt.trim()) return "Write the prompt each run sends.";
  if (task.prompt.length > MAX_PROMPT_CHARS)
    return `The prompt is longer than ${MAX_PROMPT_CHARS} characters.`;
  if (task.title.length > 80) return "The title is longer than 80 characters.";
  if (!task.spaceId) return "Pick a workspace.";
  if (!task.agent) return "Pick an agent.";
  if ((task.gateScript ?? "").length > MAX_GATE_CHARS)
    return `The gate script is longer than ${MAX_GATE_CHARS} characters.`;
  const schedule = task.schedule;
  if (schedule.type === "once") {
    if (!Number.isFinite(schedule.runAt)) return "Pick a date and time.";
    if (schedule.runAt <= now) return "That time has passed.";
  } else if (schedule.type === "daily") {
    if (!parseTime(schedule.time)) return "Pick a time of day.";
  } else if (
    !Number.isFinite(schedule.everyMinutes) ||
    schedule.everyMinutes < MIN_INTERVAL_MINUTES ||
    schedule.everyMinutes > MAX_INTERVAL_MINUTES
  ) {
    return "The interval runs from 1 minute to 30 days.";
  }
  return null;
}

/**
 * A schedule an agent gave through MCP: {type, at, time, weekdays,
 * everyMinutes}. `at` is a local date and time, or anything Date parses.
 */
export function scheduleFromInput(input: unknown): Schedule | string {
  if (!input || typeof input !== "object") return "schedule must be an object";
  const value = input as Record<string, unknown>;
  if (value.type === "once") {
    const at = typeof value.at === "string" ? Date.parse(value.at) : Number.NaN;
    if (!Number.isFinite(at))
      return "schedule.at must be a date and time, such as 2026-12-19T09:30";
    return { type: "once", runAt: at };
  }
  if (value.type === "daily") {
    const time = typeof value.time === "string" ? value.time.trim() : "";
    if (!parseTime(time)) return "schedule.time must be HH:MM";
    const weekdays = Array.isArray(value.weekdays)
      ? value.weekdays.filter(
          (day): day is number => Number.isInteger(day) && day >= 0 && day <= 6,
        )
      : [];
    return {
      type: "daily",
      time,
      weekdays: [...new Set(weekdays)].sort((x, y) => x - y),
    };
  }
  if (value.type === "interval") {
    const every = Number(value.everyMinutes);
    if (
      !Number.isInteger(every) ||
      every < MIN_INTERVAL_MINUTES ||
      every > MAX_INTERVAL_MINUTES
    )
      return "schedule.everyMinutes must be a whole number from 1 to 43200";
    return { type: "interval", everyMinutes: every };
  }
  return "schedule.type must be once, daily or interval";
}

/** The template cards of an empty list, as T3 offers. */
export const TASK_TEMPLATES: {
  title: string;
  badge: string;
  description: string;
  prompt: string;
  schedule: Schedule;
  checkout: Checkout;
}[] = [
  {
    title: "Nightly dependency check",
    badge: "Daily at 02:00",
    description: "Update outdated dependencies and open a PR if tests pass.",
    prompt:
      "Check this project for outdated dependencies. Update the ones that are safe to update, run the tests, and if they pass, commit the update on a new branch and open a pull request. If nothing is outdated, say so in one line.",
    schedule: { type: "daily", time: "02:00", weekdays: [] },
    checkout: "worktree",
  },
  {
    title: "Triage new issues",
    badge: "Weekdays at 09:30",
    description: "Label and summarize issues opened since yesterday.",
    prompt:
      "List the GitHub issues opened in this repository since yesterday. Label each one, and give me a short summary of what needs attention first.",
    schedule: { type: "daily", time: "09:30", weekdays: [1, 2, 3, 4, 5] },
    checkout: "workspace",
  },
  {
    title: "Watch flaky tests",
    badge: "Every 6 hours",
    description: "Rerun the flaky suite and report tests that failed twice.",
    prompt:
      "Run the test suite twice. Report every test that failed in either run, and which of them failed both times.",
    schedule: { type: "interval", everyMinutes: 360 },
    checkout: "worktree",
  },
];

/** What the sidebar's Scheduled tasks button shows (round 184). */
export type ScheduleBadge = {
  /** On, with a run still ahead. */
  scheduled: number;
  /** Running now, or queued behind the agent's turn. */
  running: number;
  /** Failed or waiting for the user since the list was last opened. */
  attention: number;
};

export function badgeOf(
  tasks: Pick<ScheduledTask, "enabled" | "nextRunAt" | "runs">[],
  seenAt: number,
): ScheduleBadge {
  let scheduled = 0;
  let running = 0;
  let attention = 0;
  for (const task of tasks) {
    if (task.enabled && task.nextRunAt !== null) scheduled += 1;
    const run = task.runs[task.runs.length - 1];
    if (!run) continue;
    if (run.status === "running" || run.status === "queued") running += 1;
    else if (
      (run.status === "failed" || run.status === "needs_input") &&
      (run.endedAt ?? run.at) > seenAt
    )
      attention += 1;
  }
  return { scheduled, running, attention };
}

/** The last run, if any. */
export function lastRun(
  task: Pick<ScheduledTask, "runs">,
): TaskRun | undefined {
  return task.runs[task.runs.length - 1];
}

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  running: "Running",
  queued: "Queued",
  succeeded: "Done",
  needs_input: "Waits for you",
  failed: "Failed",
  skipped: "Skipped",
};
