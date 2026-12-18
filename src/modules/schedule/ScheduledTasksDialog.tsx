import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { getOfferedAgentLaunchers } from "@/modules/agents/lib/launcher";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import {
  Alert02Icon,
  ArrowLeft01Icon,
  Calendar03Icon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { type OpenScheduledTasks, scheduleActions } from "./scheduleBridge";
import {
  type AgentKind,
  type Checkout,
  dayAndTime,
  describeSchedule,
  lastRun,
  launcherPermission,
  PERMISSION_LABELS,
  promptTitle,
  RUN_STATUS_LABELS,
  type RunStatus,
  relativeTime,
  type Schedule,
  type ScheduledTask,
  type SendMode,
  TASK_TEMPLATES,
  type ThreadMode,
  taskPermission,
  taskProblem,
} from "./scheduleModel";
import { isRunning, runTask, startScheduler } from "./scheduler";
import { newTaskId, useScheduledTasks } from "./scheduleStore";

const FIELD =
  "h-7 min-w-0 rounded-md border border-border/60 bg-background px-2 text-chrome outline-none focus-visible:border-ring";
const LABEL = "text-note font-medium text-muted-foreground";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_MODELS = ["opus", "sonnet", "haiku", "fable"];
const PERMISSIONS = [
  "manual",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
];

const STATUS_TONE: Record<RunStatus, string> = {
  running: "text-primary",
  queued: "text-muted-foreground",
  succeeded: "text-emerald-600 dark:text-emerald-400",
  needs_input: "text-amber-600 dark:text-amber-400",
  failed: "text-destructive",
  skipped: "text-muted-foreground",
};

function launcherOf(agent: string) {
  return scheduleActions()?.launcher(agent) ?? null;
}

function kindOf(agent: string): AgentKind {
  return launcherOf(agent)?.kind ?? "other";
}

/** "YYYY-MM-DDTHH:MM" in local time, for a datetime-local input. */
function localInput(ms: number): string {
  const date = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 16);
}

function useTick(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

type Draft = ScheduledTask;

function blankTask(spaceId: string, root: string): Draft {
  const now = Date.now();
  return {
    id: newTaskId(),
    title: "",
    prompt: "",
    enabled: true,
    schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
    spaceId,
    root,
    agent: "claude",
    threadMode: "new_thread",
    sendMode: "queue",
    checkout: "workspace",
    createdBy: "you",
    createdAt: now,
    updatedAt: now,
    nextRunAt: null,
    runs: [],
    runCount: 0,
  };
}

export function ScheduledTasksDialog({
  request,
  onClose,
}: {
  request: OpenScheduledTasks;
  onClose: () => void;
}) {
  const hydrated = useScheduledTasks((state) => state.hydrated);
  const tasks = useScheduledTasks((state) => state.tasks);
  const spaces = useSpaces((state) => state.spaces);
  const activeSpaceId = useSpaces((state) => state.activeId);
  const [editing, setEditing] = useState<Draft | null>(null);

  useEffect(() => {
    void useScheduledTasks.getState().hydrate();
    startScheduler();
  }, []);

  // An open list has been seen, and so has a run that failed while it was
  // open: the sidebar button's red count clears on open and on close.
  useEffect(() => {
    const seen = () => useScheduledTasks.getState().markSeen();
    seen();
    return seen;
  }, []);

  const rooted = spaces.filter((space) => space.root);
  const fallbackSpace =
    rooted.find((space) => space.id === activeSpaceId) ?? rooted[0] ?? null;

  // What the request asked for, once the tasks are read.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per request
  useEffect(() => {
    if (!hydrated) return;
    if (request.taskId) {
      const task = useScheduledTasks
        .getState()
        .tasks.find((candidate) => candidate.id === request.taskId);
      if (task) setEditing({ ...task });
      return;
    }
    const seed = request.newFor;
    if (seed) {
      const space = spaces.find((candidate) => candidate.id === seed.spaceId);
      const session = scheduleActions()?.leafSession(seed.leafId);
      const draft = blankTask(seed.spaceId, space?.root ?? "");
      setEditing({
        ...draft,
        agent: session?.launcher ?? session?.agent ?? seed.agent,
        threadMode: "continue",
        ...((session?.sessionId ?? seed.sessionId) && {
          thread: {
            agent: session?.agent ?? seed.agent,
            sessionId: (session?.sessionId ?? seed.sessionId) as string,
            accountDir: session?.accountDir ?? seed.accountDir ?? null,
          },
        }),
      });
    }
  }, [hydrated, request]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[88vh] flex-col gap-3 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.75">
            {editing ? (
              <button
                type="button"
                aria-label="Back to the list"
                onClick={() => setEditing(null)}
                className="-ml-1 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <HugeiconsIcon
                  icon={ArrowLeft01Icon}
                  size={16}
                  strokeWidth={1.75}
                />
              </button>
            ) : (
              <HugeiconsIcon
                icon={Calendar03Icon}
                size={16}
                strokeWidth={1.75}
              />
            )}
            {editing
              ? tasks.some((task) => task.id === editing.id)
                ? "Edit scheduled task"
                : "New scheduled task"
              : "Scheduled tasks"}
          </DialogTitle>
          <DialogDescription>
            A prompt sent to an agent at a time, on chosen days or every so
            often. Tasks run only while Anbo is open; one missed while it was
            closed runs once when Anbo opens.
          </DialogDescription>
        </DialogHeader>
        {!hydrated ? (
          <p className="py-10 text-center text-chrome text-muted-foreground">
            Reading tasks…
          </p>
        ) : editing ? (
          <TaskEditor
            draft={editing}
            existing={tasks.some((task) => task.id === editing.id)}
            onDone={() => setEditing(null)}
          />
        ) : (
          <TaskList
            tasks={tasks}
            onEdit={(task) => setEditing({ ...task })}
            onNew={(template) => {
              if (!fallbackSpace?.root) return;
              const draft = blankTask(fallbackSpace.id, fallbackSpace.root);
              setEditing(
                template
                  ? {
                      ...draft,
                      title: template.title,
                      prompt: template.prompt,
                      schedule: template.schedule,
                      checkout: template.checkout,
                    }
                  : draft,
              );
            }}
            canCreate={fallbackSpace !== null}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function TaskList({
  tasks,
  onEdit,
  onNew,
  canCreate,
}: {
  tasks: ScheduledTask[];
  onEdit: (task: ScheduledTask) => void;
  onNew: (template?: (typeof TASK_TEMPLATES)[number]) => void;
  canCreate: boolean;
}) {
  const paused = useScheduledTasks((state) => state.paused);
  const spaces = useSpaces((state) => state.spaces);
  const [filter, setFilter] = useState<"all" | "on" | "off">("all");
  const now = useTick(15_000);
  const shown = tasks.filter(
    (task) => filter === "all" || (filter === "on") === task.enabled,
  );
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <fieldset className="m-0 flex items-center gap-1 border-0 p-0">
          <legend className="sr-only">Show</legend>
          {(["all", "on", "off"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
              className={cn(
                "h-7 rounded-md px-2.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground",
                filter === value && "bg-accent text-foreground",
              )}
            >
              {value === "all" ? "All" : value === "on" ? "On" : "Off"}
            </button>
          ))}
        </fieldset>
        <div className="ml-auto flex items-center gap-2 text-chrome">
          <Switch
            id="anbo-tasks-pause-all"
            size="sm"
            checked={paused}
            onCheckedChange={(value) =>
              useScheduledTasks.getState().setPaused(value)
            }
          />
          <label htmlFor="anbo-tasks-pause-all">Pause all</label>
        </div>
        <Button size="sm" onClick={() => onNew()} disabled={!canCreate}>
          New task
        </Button>
      </div>
      {paused ? (
        <p className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-chrome text-amber-700 dark:text-amber-300">
          All tasks are paused. Nothing runs until you switch Pause all off;
          runs due meanwhile are skipped.
        </p>
      ) : null}
      {!canCreate ? (
        <p className="text-chrome text-muted-foreground">
          Open a folder as a workspace first: a task runs in a workspace.
        </p>
      ) : null}
      {tasks.length === 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-chrome text-muted-foreground">
            No scheduled tasks yet. Start from one of these, or make your own.
          </p>
          <div className="grid gap-2 sm:grid-cols-3">
            {TASK_TEMPLATES.map((template) => (
              <button
                key={template.title}
                type="button"
                disabled={!canCreate}
                onClick={() => onNew(template)}
                className="flex flex-col gap-1 rounded-lg border border-border/60 p-3 text-left hover:bg-accent/50 disabled:opacity-50"
              >
                <span className="text-body font-medium">{template.title}</span>
                <span className="text-note text-muted-foreground">
                  {template.badge}
                </span>
                <span className="text-chrome text-muted-foreground">
                  {template.description}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <ul className="flex min-h-0 flex-col divide-y divide-border/50 overflow-y-auto panel-scrollbar">
          {shown.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              now={now}
              spaceName={
                spaces.find((space) => space.id === task.spaceId)?.name
              }
              onEdit={() => onEdit(task)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function TaskRow({
  task,
  now,
  spaceName,
  onEdit,
}: {
  task: ScheduledTask;
  now: number;
  spaceName?: string;
  onEdit: () => void;
}) {
  const run = lastRun(task);
  const running = isRunning(task.id);
  const launcher = launcherOf(task.agent);
  const permission = taskPermission(
    task,
    launcher?.command ?? "",
    launcher?.kind ?? "other",
  );
  const [confirming, setConfirming] = useState(false);
  return (
    <li className="flex items-start gap-3 py-2.5">
      <Switch
        size="sm"
        className="mt-1"
        aria-label={`${task.title}: on`}
        checked={task.enabled}
        onCheckedChange={(value) =>
          useScheduledTasks.getState().setEnabled(task.id, value)
        }
      />
      <button
        type="button"
        onClick={onEdit}
        className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
      >
        <span className="truncate text-body font-medium">
          {task.title || promptTitle(task.prompt)}
        </span>
        <span className="text-chrome text-muted-foreground">
          {describeSchedule(task.schedule)}
          {task.enabled && task.nextRunAt !== null
            ? ` · next ${relativeTime(task.nextRunAt, now)}`
            : ""}
          {` · ${launcher?.label ?? task.agent}`}
          {spaceName ? ` · ${spaceName}` : ""}
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-note text-muted-foreground">
          <span
            className={cn(
              permission.risky && "text-amber-600 dark:text-amber-400",
            )}
          >
            {permission.risky ? (
              <HugeiconsIcon
                icon={Alert02Icon}
                size={11}
                className="mr-0.5 inline"
              />
            ) : null}
            {permission.label}
          </span>
          {task.createdBy !== "you" ? (
            <span>Made by {task.createdBy}</span>
          ) : null}
          {running ? (
            <span className="text-primary">Running now</span>
          ) : run ? (
            <span className={STATUS_TONE[run.status]}>
              {RUN_STATUS_LABELS[run.status]} {relativeTime(run.at, now)}
              {run.note && run.status !== "succeeded" ? `: ${run.note}` : ""}
            </span>
          ) : null}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={running}
          onClick={() => void runTask(task.id, { manual: true })}
        >
          <HugeiconsIcon icon={PlayIcon} size={13} />
          Run now
        </Button>
        {confirming ? (
          <Button
            size="sm"
            variant="destructive"
            onClick={() => useScheduledTasks.getState().remove(task.id)}
            onBlur={() => setConfirming(false)}
          >
            Delete it
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
            Delete
          </Button>
        )}
      </div>
    </li>
  );
}

function ScheduleFields({
  schedule,
  onChange,
}: {
  schedule: Schedule;
  onChange: (schedule: Schedule) => void;
}) {
  const [unit, setUnit] = useState<1 | 60 | 1440>(() =>
    schedule.type === "interval" && schedule.everyMinutes % 1440 === 0
      ? 1440
      : schedule.type === "interval" && schedule.everyMinutes % 60 === 0
        ? 60
        : 1,
  );
  return (
    <div className="flex flex-col gap-2">
      <fieldset className="m-0 flex items-center gap-1 border-0 p-0">
        <legend className={LABEL}>When</legend>
        {(
          [
            ["daily", "On days"],
            ["interval", "Every"],
            ["once", "Once"],
          ] as const
        ).map(([type, label]) => (
          <button
            key={type}
            type="button"
            aria-pressed={schedule.type === type}
            onClick={() =>
              onChange(
                type === "once"
                  ? { type, runAt: Date.now() + 60 * 60_000 }
                  : type === "daily"
                    ? { type, time: "09:00", weekdays: [1, 2, 3, 4, 5] }
                    : { type, everyMinutes: 60 },
              )
            }
            className={cn(
              "h-7 rounded-md px-2.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground",
              schedule.type === type && "bg-accent text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </fieldset>
      {schedule.type === "daily" ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {DAYS.map((day, index) => {
            const on =
              schedule.weekdays.length === 0 ||
              schedule.weekdays.includes(index);
            return (
              <button
                key={day}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  const current =
                    schedule.weekdays.length === 0
                      ? [0, 1, 2, 3, 4, 5, 6]
                      : schedule.weekdays;
                  const next = on
                    ? current.filter((value) => value !== index)
                    : [...current, index].sort((a, b) => a - b);
                  if (next.length) onChange({ ...schedule, weekdays: next });
                }}
                className={cn(
                  "h-7 w-10 rounded-md border border-border/60 text-chrome",
                  on
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground",
                )}
              >
                {day}
              </button>
            );
          })}
          <span className="ml-1 text-chrome text-muted-foreground">at</span>
          <input
            type="time"
            aria-label="Time"
            value={schedule.time}
            onChange={(event) =>
              onChange({ ...schedule, time: event.target.value })
            }
            className={FIELD}
          />
        </div>
      ) : schedule.type === "interval" ? (
        <div className="flex items-center gap-1.5">
          <input
            type="number"
            min={1}
            aria-label="Every"
            value={Math.max(1, Math.round(schedule.everyMinutes / unit))}
            onChange={(event) =>
              onChange({
                type: "interval",
                everyMinutes:
                  Math.max(1, Math.round(Number(event.target.value) || 1)) *
                  unit,
              })
            }
            className={cn(FIELD, "w-20")}
          />
          <select
            aria-label="Unit"
            value={unit}
            onChange={(event) => {
              const next = Number(event.target.value) as 1 | 60 | 1440;
              const count = Math.max(
                1,
                Math.round(schedule.everyMinutes / unit),
              );
              setUnit(next);
              onChange({ type: "interval", everyMinutes: count * next });
            }}
            className={FIELD}
          >
            <option value={1}>minutes</option>
            <option value={60}>hours</option>
            <option value={1440}>days</option>
          </select>
        </div>
      ) : (
        <input
          type="datetime-local"
          aria-label="Date and time"
          value={localInput(schedule.runAt)}
          onChange={(event) => {
            const at = new Date(event.target.value).getTime();
            if (Number.isFinite(at)) onChange({ type: "once", runAt: at });
          }}
          className={cn(FIELD, "w-56")}
        />
      )}
      <span className="text-note text-muted-foreground">
        {describeSchedule(schedule)}
      </span>
    </div>
  );
}

function TaskEditor({
  draft: initial,
  existing,
  onDone,
}: {
  draft: Draft;
  existing: boolean;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(initial);
  const spaces = useSpaces((state) => state.spaces);
  const customAgents = usePreferencesStore((state) => state.customCliAgents);
  const launchers = useMemo(
    () => getOfferedAgentLaunchers(customAgents),
    [customAgents],
  );
  const saved = useScheduledTasks((state) =>
    state.tasks.find((task) => task.id === initial.id),
  );
  const sessions = useAgentStore((state) => state.sessions);
  const [gate, setGate] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const now = useTick(30_000);
  const set = (patch: Partial<Draft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const kind = kindOf(draft.agent);
  const launcher = launcherOf(draft.agent);
  const own = launcherPermission(launcher?.command ?? "", kind);
  const problem = taskProblem(draft, Date.now());
  const runs = saved?.runs ?? [];
  const space = spaces.find((candidate) => candidate.id === draft.spaceId);

  const save = (andRun = false) => {
    setAttempted(true);
    if (problem) return;
    const title = draft.title.trim() || promptTitle(draft.prompt);
    useScheduledTasks.getState().save({
      ...draft,
      title,
      prompt: draft.prompt.trim(),
      gateScript: draft.gateScript?.trim() || undefined,
      model: draft.model?.trim() || undefined,
      // A thread is kept only while the task continues one.
      thread: draft.threadMode === "new_thread" ? undefined : draft.thread,
    });
    if (andRun) void runTask(draft.id, { manual: true });
    onDone();
  };

  const testGate = async () => {
    if (!draft.gateScript?.trim() || !space?.root) return;
    setGate("Running…");
    try {
      const result = await invoke<{
        code: number | null;
        timedOut: boolean;
        output: string;
        ms: number;
      }>("anbo_run_gate_script", {
        cwd: space.root,
        script: draft.gateScript,
        timeoutMs: 60_000,
      });
      setGate(
        `${result.timedOut ? "Ran out of time" : `Exit ${result.code ?? "?"}`} in ${(result.ms / 1000).toFixed(1)} s: ${result.code === 0 ? "the run would start." : "the run would be skipped."}${result.output.trim() ? `\n${result.output.trim().slice(-600)}` : ""}`,
      );
    } catch (error) {
      setGate(`Could not run: ${String(error)}`);
    }
  };

  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 panel-scrollbar">
      <label className="flex flex-col gap-1">
        <span className={LABEL}>Title</span>
        <input
          value={draft.title}
          maxLength={80}
          placeholder={
            promptTitle(draft.prompt) || "Named after the prompt's first line"
          }
          onChange={(event) => set({ title: event.target.value })}
          className={FIELD}
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className={LABEL}>Prompt</span>
        <textarea
          value={draft.prompt}
          rows={5}
          placeholder="What the agent does each run"
          onChange={(event) => set({ prompt: event.target.value })}
          className="min-h-24 rounded-md border border-border/60 bg-background px-2 py-1.5 text-body outline-none focus-visible:border-ring"
        />
      </label>
      <ScheduleFields
        schedule={draft.schedule}
        onChange={(schedule) => set({ schedule })}
      />

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className={LABEL}>Workspace</span>
          <select
            value={draft.spaceId}
            disabled={Boolean(draft.thread)}
            onChange={(event) => {
              const next = spaces.find(
                (candidate) => candidate.id === event.target.value,
              );
              if (next?.root) set({ spaceId: next.id, root: next.root });
            }}
            className={FIELD}
          >
            {spaces
              .filter((candidate) => candidate.root)
              .map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={LABEL}>Agent</span>
          <select
            value={draft.agent}
            disabled={Boolean(draft.thread)}
            onChange={(event) =>
              set({
                agent: event.target.value,
                model: undefined,
                effort: undefined,
                permission: undefined,
              })
            }
            className={FIELD}
          >
            {launchers.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.label}
              </option>
            ))}
            {!launchers.some((candidate) => candidate.id === draft.agent) ? (
              <option value={draft.agent}>{draft.agent}</option>
            ) : null}
          </select>
        </label>
        {kind !== "other" ? (
          <>
            <label className="flex flex-col gap-1">
              <span className={LABEL}>Model</span>
              <input
                value={draft.model ?? ""}
                list={kind === "claude" ? "anbo-task-models" : undefined}
                placeholder="The launcher's own"
                onChange={(event) => set({ model: event.target.value })}
                className={FIELD}
              />
              <datalist id="anbo-task-models">
                {CLAUDE_MODELS.map((model) => (
                  <option key={model} value={model} />
                ))}
              </datalist>
            </label>
            <label className="flex flex-col gap-1">
              <span className={LABEL}>Effort</span>
              <select
                value={draft.effort ?? ""}
                onChange={(event) =>
                  set({ effort: event.target.value || undefined })
                }
                className={FIELD}
              >
                <option value="">The launcher's own</option>
                {EFFORTS.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort === "xhigh"
                      ? "Extra high"
                      : effort[0].toUpperCase() + effort.slice(1)}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}
        <div className="flex flex-col gap-1">
          <span className={LABEL}>Permissions</span>
          {kind === "claude" ? (
            <select
              aria-label="Permissions"
              value={draft.permission ?? ""}
              onChange={(event) =>
                set({ permission: event.target.value || undefined })
              }
              className={FIELD}
            >
              <option value="">The launcher's own: {own.label}</option>
              {PERMISSIONS.map((mode) => (
                <option key={mode} value={mode}>
                  {PERMISSION_LABELS[mode]}
                </option>
              ))}
            </select>
          ) : (
            <span
              className={cn(
                "text-chrome",
                own.risky && "text-amber-600 dark:text-amber-400",
              )}
            >
              {own.label} (set in the launcher's command)
            </span>
          )}
        </div>
        <label className="flex flex-col gap-1">
          <span className={LABEL}>Thread</span>
          <select
            value={draft.threadMode}
            onChange={(event) =>
              set({ threadMode: event.target.value as ThreadMode })
            }
            className={FIELD}
          >
            <option value="new_thread">A new thread each run</option>
            <option value="continue">One thread, kept</option>
            <option value="fresh_session">
              One thread, a fresh session each run
            </option>
          </select>
        </label>
        {draft.threadMode !== "new_thread" ? (
          <label className="flex flex-col gap-1">
            <span className={LABEL}>If its agent is busy</span>
            <select
              value={draft.sendMode}
              onChange={(event) =>
                set({ sendMode: event.target.value as SendMode })
              }
              className={FIELD}
            >
              <option value="queue">Wait until its turn ends</option>
              <option value="auto">Join the turn going on</option>
            </select>
          </label>
        ) : null}
        {draft.threadMode === "new_thread" || !draft.thread ? (
          <label className="flex flex-col gap-1">
            <span className={LABEL}>Works in</span>
            <select
              value={draft.checkout}
              onChange={(event) =>
                set({ checkout: event.target.value as Checkout })
              }
              className={FIELD}
            >
              <option value="workspace">The workspace folder</option>
              <option value="worktree">
                A new worktree
                {draft.threadMode === "new_thread" ? " each run" : ""}
              </option>
            </select>
          </label>
        ) : null}
      </div>
      {draft.thread && draft.threadMode !== "new_thread" ? (
        <p className="text-note text-muted-foreground">
          Runs in its thread: session {draft.thread.sessionId.slice(0, 8)}. If
          that thread is closed, Anbo opens it again in the background.
        </p>
      ) : null}

      <label className="flex flex-col gap-1">
        <span className={LABEL}>Gate script (optional)</span>
        <textarea
          value={draft.gateScript ?? ""}
          rows={2}
          placeholder="PowerShell, run in the workspace before each scheduled run; the run starts only if it exits 0. Example: if (-not (git status --porcelain)) { exit 1 }"
          onChange={(event) => set({ gateScript: event.target.value })}
          className="rounded-md border border-border/60 bg-background px-2 py-1.5 font-mono text-chrome outline-none focus-visible:border-ring"
        />
        {draft.gateScript?.trim() ? (
          <div className="flex items-start gap-2">
            <Button size="sm" variant="outline" onClick={() => void testGate()}>
              Test it now
            </Button>
            {gate ? (
              <pre className="min-w-0 flex-1 whitespace-pre-wrap text-note text-muted-foreground">
                {gate}
              </pre>
            ) : null}
          </div>
        ) : null}
      </label>

      {runs.length ? (
        <div className="flex flex-col gap-1">
          <span className={LABEL}>Runs</span>
          <ul className="flex flex-col gap-1">
            {[...runs]
              .reverse()
              .slice(0, 8)
              .map((run) => (
                <li
                  key={run.at}
                  className="flex flex-col rounded-md bg-muted/40 px-2 py-1"
                >
                  <span className="flex items-center gap-2 text-chrome">
                    <span className={STATUS_TONE[run.status]}>
                      {RUN_STATUS_LABELS[run.status]}
                    </span>
                    <span className="text-muted-foreground">
                      {dayAndTime(run.at)}
                      {run.manual
                        ? " · Run now"
                        : run.missed
                          ? " · late, missed"
                          : ""}
                    </span>
                    {run.leafId !== undefined && sessions[run.leafId] ? (
                      <button
                        type="button"
                        onClick={() =>
                          run.leafId !== undefined &&
                          scheduleActions()?.focus(run.leafId)
                        }
                        className="ml-auto text-primary hover:underline"
                      >
                        Open
                      </button>
                    ) : null}
                  </span>
                  {run.note ? (
                    <span className="text-note text-muted-foreground">
                      {run.note}
                    </span>
                  ) : null}
                  {run.reply ? (
                    <span className="line-clamp-3 whitespace-pre-wrap text-note">
                      {run.reply}
                    </span>
                  ) : null}
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      <div className="flex items-center gap-2 pt-1">
        <div className="flex items-center gap-2 text-chrome">
          <Switch
            id="anbo-task-enabled"
            size="sm"
            checked={draft.enabled}
            onCheckedChange={(enabled) => set({ enabled })}
          />
          <label htmlFor="anbo-task-enabled">On</label>
        </div>
        {draft.createdBy !== "you" ? (
          <span className="text-note text-muted-foreground">
            Made by {draft.createdBy}
          </span>
        ) : null}
        {attempted && problem ? (
          <span className="text-chrome text-destructive">{problem}</span>
        ) : null}
        {saved?.nextRunAt && saved.enabled && existing ? (
          <span className="text-note text-muted-foreground">
            Next {relativeTime(saved.nextRunAt, now)}
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
          <Button size="sm" variant="outline" onClick={() => save(true)}>
            Save and run now
          </Button>
          <Button size="sm" onClick={() => save()}>
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}
