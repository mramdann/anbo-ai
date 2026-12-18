import { resolveAgentWorkspace } from "@/modules/agents/lib/agentAutomation";
import {
  type AgentAutomationRequest,
  type AgentAutomationResponse,
  automationError,
} from "@/modules/agents/lib/agentAutomationProtocol";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { ptyIdForLeaf } from "@/modules/terminal/lib/useTerminalSession";
import { toast } from "sonner";
import { openScheduledTasks, scheduleActions } from "./scheduleBridge";
import {
  describeSchedule,
  lastRun,
  MAX_TASKS,
  promptTitle,
  type ScheduledTask,
  type SendMode,
  scheduleFromInput,
  taskProblem,
} from "./scheduleModel";
import { isRunning, runTask, startScheduler } from "./scheduler";
import { newTaskId, useScheduledTasks } from "./scheduleStore";

/**
 * The schedule_* MCP tools and the CLI's `task` commands (round 179): an
 * agent schedules work for its own thread, as T3's scheduleTask does. A task
 * it makes runs with what its launcher allows, never more, and says who
 * made it; the person sees a notice with a Review action each time.
 */

type Caller = { brand?: string; label?: string; ptyId?: number };

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

function describeTask(task: ScheduledTask) {
  const run = lastRun(task);
  return {
    taskId: task.id,
    title: task.title,
    enabled: task.enabled,
    when: describeSchedule(task.schedule),
    nextRunAt: iso(task.nextRunAt),
    agent: task.agent,
    thread:
      task.threadMode === "new_thread"
        ? "a new thread each run"
        : task.threadMode === "fresh_session"
          ? "its thread, a fresh session each run"
          : "its thread",
    sendMode: task.sendMode,
    createdBy: task.createdBy,
    running: isRunning(task.id),
    lastRun: run
      ? { status: run.status, at: iso(run.at), note: run.note ?? null }
      : null,
  };
}

function callerLeaf(caller: Caller | undefined): number | null {
  if (typeof caller?.ptyId !== "number") return null;
  for (const key of Object.keys(useAgentStore.getState().sessions)) {
    const leafId = Number(key);
    if (ptyIdForLeaf(leafId) === caller.ptyId) return leafId;
  }
  return null;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function sendMode(value: unknown): SendMode | undefined {
  return value === "queue" || value === "auto" ? value : undefined;
}

export async function handleScheduleRequest(
  request: AgentAutomationRequest,
): Promise<AgentAutomationResponse> {
  const params = request.params;
  const resolved = resolveAgentWorkspace(
    useSpaces.getState().spaces,
    params.workspace,
  );
  if (!resolved.ok)
    return automationError("workspace_not_found", resolved.error);
  const space = resolved.space;
  const store = useScheduledTasks.getState();
  await store.hydrate();
  startScheduler();
  const tasks = () => useScheduledTasks.getState().tasks;
  const caller = params.caller as Caller | undefined;
  const callerName =
    caller?.label?.trim() || caller?.brand?.trim() || "an agent";

  if (request.method === "schedule_list") {
    return {
      result: {
        paused: useScheduledTasks.getState().paused,
        tasks: tasks()
          .filter((task) => task.spaceId === space.id)
          .map(describeTask),
      },
    };
  }

  if (request.method === "schedule_create") {
    if (tasks().length >= MAX_TASKS) {
      return automationError(
        "limit",
        `Anbo keeps at most ${MAX_TASKS} scheduled tasks.`,
      );
    }
    const schedule = scheduleFromInput(params.schedule);
    if (typeof schedule === "string")
      return automationError("invalid_request", schedule);
    const prompt = (text(params.prompt) ?? "").trim();
    const actions = scheduleActions();
    const leaf = callerLeaf(caller);
    const bound =
      bool(params.bindToCurrentThread) ?? text(params.agent) === undefined;
    const own = bound && leaf !== null ? actions?.leafSession(leaf) : null;
    if (bound && !own?.sessionId) {
      return automationError(
        "invalid_request",
        "Anbo cannot tell which thread is yours yet: send bindToCurrentThread:false with an agent to run it in a new thread.",
      );
    }
    const agent = own
      ? (own.launcher ?? own.agent)
      : (text(params.agent) ?? "claude");
    if (!actions?.launcher(agent)) {
      return automationError(
        "invalid_request",
        `Anbo has no “${agent}” launcher.`,
      );
    }
    const now = Date.now();
    const task: ScheduledTask = {
      id: newTaskId(),
      title: (text(params.title) ?? "").trim() || promptTitle(prompt),
      prompt,
      enabled: bool(params.enabled) ?? true,
      schedule,
      spaceId: space.id,
      root: space.root,
      agent,
      threadMode: own
        ? bool(params.freshSession)
          ? "fresh_session"
          : "continue"
        : "new_thread",
      sendMode: sendMode(params.sendMode) ?? "queue",
      checkout: !own && bool(params.worktree) ? "worktree" : "workspace",
      ...(own?.sessionId && {
        thread: {
          agent: own.agent,
          sessionId: own.sessionId,
          accountDir: own.accountDir,
        },
      }),
      createdBy: callerName,
      createdAt: now,
      updatedAt: now,
      nextRunAt: null,
      runs: [],
      runCount: 0,
    };
    const problem = taskProblem(task, now);
    if (problem) return automationError("invalid_request", problem);
    useScheduledTasks.getState().save(task);
    const saved = tasks().find((candidate) => candidate.id === task.id) ?? task;
    toast(`${callerName} scheduled “${saved.title}”`, {
      description: `${describeSchedule(saved.schedule)} · ${
        own ? `in ${own.name}'s thread` : "a new thread each run"
      }`,
      action: {
        label: "Review",
        onClick: () => openScheduledTasks({ taskId: saved.id }),
      },
      duration: 12_000,
    });
    return {
      result: {
        ...describeTask(saved),
        message: `Scheduled. ${describeSchedule(saved.schedule)}; it runs only while Anbo is open.`,
      },
    };
  }

  const taskId = text(params.taskId) ?? "";
  const task = tasks().find(
    (candidate) => candidate.id === taskId && candidate.spaceId === space.id,
  );
  if (!task) {
    return automationError(
      "task_not_found",
      `No scheduled task ${taskId} in this workspace; call schedule_list.`,
    );
  }

  if (request.method === "schedule_delete") {
    useScheduledTasks.getState().remove(task.id);
    toast(`${callerName} deleted the scheduled task “${task.title}”`);
    return { result: { taskId: task.id, message: `Deleted “${task.title}”.` } };
  }

  if (request.method === "schedule_run") {
    if (isRunning(task.id)) {
      return automationError("busy", `“${task.title}” is running now.`);
    }
    void runTask(task.id, { manual: true });
    return { result: { taskId: task.id, message: `Started “${task.title}”.` } };
  }

  if (request.method === "schedule_update") {
    const next: ScheduledTask = { ...task };
    if (params.schedule !== undefined) {
      const schedule = scheduleFromInput(params.schedule);
      if (typeof schedule === "string")
        return automationError("invalid_request", schedule);
      next.schedule = schedule;
    }
    const prompt = text(params.prompt);
    if (prompt !== undefined) next.prompt = prompt.trim();
    const title = text(params.title);
    if (title !== undefined)
      next.title = title.trim() || promptTitle(next.prompt);
    const enabled = bool(params.enabled);
    if (enabled !== undefined) next.enabled = enabled;
    const fresh = bool(params.freshSession);
    if (fresh !== undefined && next.threadMode !== "new_thread") {
      next.threadMode = fresh ? "fresh_session" : "continue";
    }
    const mode = sendMode(params.sendMode);
    if (mode) next.sendMode = mode;
    const problem = taskProblem(next, Date.now());
    if (problem && !(problem.includes("passed") && !next.enabled)) {
      return automationError("invalid_request", problem);
    }
    useScheduledTasks.getState().save(next);
    const saved = tasks().find((candidate) => candidate.id === task.id) ?? next;
    return {
      result: {
        ...describeTask(saved),
        message: saved.enabled
          ? `Updated “${saved.title}”: ${describeSchedule(saved.schedule)}.`
          : `“${saved.title}” is off.`,
      },
    };
  }

  return automationError("invalid_request", `Unknown method ${request.method}`);
}
