import { hushAgentToast } from "@/modules/agents/lib/route";
import { threadActions } from "@/modules/agents/lib/threadActions";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { remoteForward } from "@/modules/remote/forward";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { openScheduledTasks, scheduleActions } from "./scheduleBridge";
import {
  type AgentKind,
  clockTime,
  MISSED_AFTER_MS,
  nextRunAt,
  type RunStatus,
  type TaskRun,
  taskCommand,
} from "./scheduleModel";
import { useScheduledTasks } from "./scheduleStore";

/**
 * The scheduler (round 179): one timer, set for the next task due and never
 * longer than a minute, so a clock change or a computer that slept is seen
 * soon after; nothing polls while nothing is due. It runs only while Anbo is
 * open. A run missed while Anbo was closed, or the computer asleep, runs once
 * when Anbo sees it, with a notice; the slots it passed are not run in a burst.
 */

type GateResult = {
  code: number | null;
  timedOut: boolean;
  output: string;
  ms: number;
};

type TurnEnd = "finished" | "attention" | "closed" | "timeout";

const LAUNCH_READY_MS = 120_000;
const QUEUE_LIMIT_MS = 3 * 60 * 60_000;
const TURN_LIMIT_MS = 12 * 60 * 60_000;
const GATE_TIMEOUT_MS = 300_000;
const TICK_CAP_MS = 60_000;

const activeRuns = new Set<string>();
/** Threads a run is typing into now: two tasks due at once take turns. */
const busyLeaves = new Set<number>();
/** How long a run waits for a thread's box to be free and no question open. */
const READY_LIMIT_MS = 10 * 60_000;
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tasksStore = () => useScheduledTasks.getState();

function lastLine(text: string): string {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim());
  const line = lines[lines.length - 1]?.trim() ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

function firstLines(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 180 ? `${flat.slice(0, 177)}…` : flat;
}

/** Whether a task's run is going now. */
export function isRunning(taskId: string): boolean {
  return activeRuns.has(taskId);
}

async function inputIsEmptyFor(kind: AgentKind) {
  if (kind !== "claude") return () => true;
  const { inputIsEmpty } = await import("@/modules/agents/chat/claudeRewind");
  return inputIsEmpty;
}

async function terminalPromptFor() {
  const { terminalPromptOf } = await import(
    "@/modules/agents/chat/threadInput"
  );
  return terminalPromptOf;
}

/**
 * Until the agent in this pane is up and idle with nothing typed in its
 * box and no question or permission menu on its screen: Claude's own
 * "Try ..." placeholder counts as empty. With `working`, a turn that is
 * going counts as ready too (a steer joins it).
 */
async function waitForIdle(
  leafId: number,
  kind: AgentKind,
  limitMs: number,
  working = false,
): Promise<boolean> {
  const [empty, promptOf] = await Promise.all([
    inputIsEmptyFor(kind),
    terminalPromptFor(),
  ]);
  const until = Date.now() + limitMs;
  for (;;) {
    const session = useAgentStore.getState().sessions[leafId];
    if (
      session &&
      (working || session.status !== "working") &&
      empty(leafId) !== false &&
      promptOf(leafId) === null
    )
      return true;
    if (Date.now() >= until) return false;
    await delay(500);
  }
}

/**
 * Until the turn the prompt started ends: the agent goes working, then stops
 * (finished, or waiting for an answer), or its CLI ends. A steer joins a turn
 * that is already working, so that one counts as started.
 */
function watchTurn(leafId: number, joined: boolean): Promise<TurnEnd> {
  return new Promise((resolve) => {
    let begun = joined;
    const startBy = Date.now() + 60_000;
    let done = false;
    let unsubscribe = () => {};
    let poll: ReturnType<typeof setInterval> | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const finish = (end: TurnEnd) => {
      if (done) return;
      done = true;
      unsubscribe();
      clearInterval(poll);
      clearTimeout(limit);
      resolve(end);
    };
    const check = () => {
      const session = useAgentStore.getState().sessions[leafId];
      if (!session) return finish("closed");
      if (session.status === "working") {
        begun = true;
        return;
      }
      // A turn so short it was over before it was seen still ends here.
      if (!begun && Date.now() < startBy) return;
      finish(session.phase === "attention" ? "attention" : "finished");
    };
    unsubscribe = useAgentStore.subscribe(check);
    poll = setInterval(check, 5_000);
    limit = setTimeout(() => finish("timeout"), TURN_LIMIT_MS);
    check();
  });
}

function announce(
  title: string,
  end: TurnEnd,
  reply: string | undefined,
  leafId: number,
): void {
  const open = {
    label: "Open",
    onClick: () => scheduleActions()?.focus(leafId),
  };
  if (end === "attention") {
    toast.warning(`“${title}” waits for you`, {
      description: reply
        ? firstLines(reply)
        : "Its agent asks something in its thread.",
      action: open,
      duration: 20_000,
    });
  } else if (end === "finished") {
    // A run that found nothing to say ends quietly, as in T3.
    if (reply) {
      toast(`“${title}” finished`, {
        description: firstLines(reply),
        action: open,
        duration: 12_000,
      });
    }
  } else {
    toast.error(`“${title}” did not finish`, {
      description:
        end === "closed"
          ? "Its agent ended before the turn did."
          : "Its agent was still working after 12 hours.",
      action: open,
    });
  }
}

/**
 * Runs a task once: its gate script, then its agent (new, or its thread
 * again), the prompt, and the turn to its end. Every step is in the task's
 * run log. `manual` is Run now; `missed` a run that was due while Anbo was
 * closed or the computer asleep.
 */
export async function runTask(
  taskId: string,
  how: { missed?: boolean; manual?: boolean } = {},
): Promise<void> {
  // Run now on the remote page: Anbo runs it, as its own Run now does.
  const remote = remoteForward();
  if (remote) {
    await remote("schedule.run", [taskId]);
    return;
  }
  const task = tasksStore().tasks.find((candidate) => candidate.id === taskId);
  if (!task) return;
  const at = Date.now();
  const flags = {
    ...(how.missed && { missed: true }),
    ...(how.manual && { manual: true }),
  };
  if (activeRuns.has(task.id)) {
    tasksStore().addRun(task.id, {
      at,
      endedAt: at,
      status: "skipped",
      note: "The run before it was still going.",
      ...flags,
    });
    return;
  }
  activeRuns.add(task.id);
  tasksStore().addRun(task.id, {
    at,
    status: "running",
    note: "Starting",
    ...flags,
  });
  const update = (patch: Partial<TaskRun>) =>
    tasksStore().updateRun(task.id, at, patch);
  const end = (status: RunStatus, patch: Partial<TaskRun> = {}) =>
    update({ status, endedAt: Date.now(), ...patch });
  let releaseToast: (() => void) | undefined;
  let heldLeaf: number | null = null;
  try {
    const actions = scheduleActions();
    if (!actions) {
      end("failed", { note: "Anbo was not ready to start agents yet." });
      return;
    }
    const space = actions.space(task.spaceId, task.root);
    if (!space) {
      end("failed", {
        note: `The workspace ${task.root} is not open in Anbo.`,
      });
      return;
    }
    const launcher = actions.launcher(task.agent);
    if (!launcher) {
      end("failed", { note: `Anbo has no “${task.agent}” launcher now.` });
      return;
    }

    if (task.gateScript?.trim()) {
      update({ note: "Running its gate script" });
      let gate: GateResult;
      try {
        gate = await invoke<GateResult>("anbo_run_gate_script", {
          cwd: space.root,
          script: task.gateScript,
          timeoutMs: GATE_TIMEOUT_MS,
        });
      } catch (error) {
        end("failed", {
          note: `The gate script could not run: ${String(error)}`,
        });
        return;
      }
      if (gate.code !== 0) {
        const said = lastLine(gate.output);
        end("skipped", {
          note: gate.timedOut
            ? "The gate script ran out of time."
            : `The gate script exited ${gate.code ?? "without a code"}${said ? `: ${said}` : ""}.`,
        });
        return;
      }
    }

    const command = taskCommand(launcher.command, launcher.kind, task);
    let leafId: number | null = null;
    let launched = false;
    if (task.threadMode !== "new_thread" && task.thread) {
      leafId = actions.findLeaf(task.thread.agent, task.thread.sessionId);
      if (leafId === null) {
        update({ note: "Opening its thread again" });
        const run = await actions.launch(task, {
          command,
          resumeSessionId: task.thread.sessionId,
        });
        leafId = run?.leafId ?? null;
        launched = true;
      }
    } else {
      update({ note: "Starting its agent" });
      const run = await actions.launch(task, { command });
      leafId = run?.leafId ?? null;
      launched = true;
    }
    if (leafId === null) {
      end("failed", { note: "Its agent could not be started." });
      return;
    }
    const leaf = leafId;
    update({ leafId: leaf });
    const session = () => useAgentStore.getState().sessions[leaf];
    if (busyLeaves.has(leaf)) {
      update({ note: "Waits for another task's run in this thread" });
      const until = Date.now() + QUEUE_LIMIT_MS;
      while (busyLeaves.has(leaf) && Date.now() < until) await delay(500);
      if (busyLeaves.has(leaf)) {
        end("failed", { note: "Another task kept this thread for 3 hours." });
        return;
      }
    }
    busyLeaves.add(leaf);
    heldLeaf = leaf;

    if (launched) {
      update({ note: "Waiting for its agent to start" });
      if (!(await waitForIdle(leaf, launcher.kind, LAUNCH_READY_MS))) {
        end("failed", { note: "Its agent was not ready after 2 minutes." });
        return;
      }
    } else if (session()?.status === "working" && task.sendMode === "queue") {
      update({
        status: "queued",
        note: "Waits for the agent to finish its turn",
      });
      if (!(await waitForIdle(leaf, launcher.kind, QUEUE_LIMIT_MS))) {
        end("failed", { note: "The agent stayed busy for 3 hours." });
        return;
      }
      update({ status: "running" });
    }
    if (!session()) {
      end("failed", { note: "Its agent ended." });
      return;
    }
    let steer = task.sendMode === "auto" && session()?.status === "working";
    // Never into a draft the user is typing, nor as the answer to a
    // permission menu: the run waits until the box is free.
    if (!launched && !(await waitForIdle(leaf, launcher.kind, 2_000, steer))) {
      update({ note: "Waits until its box is empty and nothing is asked" });
      if (!(await waitForIdle(leaf, launcher.kind, READY_LIMIT_MS, steer))) {
        end("failed", {
          note: "Its agent had a draft in its box, or asked something, for 10 minutes.",
        });
        return;
      }
      // The turn may have ended meanwhile: a steer only joins one going.
      steer = task.sendMode === "auto" && session()?.status === "working";
    }
    const { sendThreadMessage } = await import(
      "@/modules/agents/chat/threadInput"
    );
    if (
      task.threadMode === "fresh_session" &&
      task.thread &&
      !launched &&
      !steer
    ) {
      update({ note: "Starting a fresh session" });
      const since = Date.now();
      await sendThreadMessage(
        space.id,
        leaf,
        // Codex's /new asks where to run in a Git folder; its /clear does not.
        "/clear",
        { here: false },
      );
      threadActions()?.followFreshSession(leaf, since);
      await delay(1_500);
      await waitForIdle(leaf, launcher.kind, 30_000);
    }
    update({ note: undefined });
    // This run's own toast names the task and its reply.
    releaseToast = hushAgentToast(leaf);
    await sendThreadMessage(space.id, leaf, task.prompt, {
      steer,
      here: false,
    });
    const turn = await watchTurn(leaf, steer);

    const ran = actions.leafSession(leaf);
    const threadKey = ran?.sessionId
      ? `${ran.agent}:${ran.sessionId}`
      : undefined;
    if (ran?.sessionId && task.threadMode !== "new_thread") {
      tasksStore().patch(task.id, {
        thread: {
          agent: ran.agent,
          sessionId: ran.sessionId,
          accountDir: ran.accountDir,
        },
      });
    }
    let reply: string | undefined;
    if (
      ran?.sessionId &&
      ran.cwd &&
      (ran.agent === "claude" || ran.agent === "codex")
    ) {
      // The transcript takes a moment to get the last line.
      await delay(800);
      reply =
        (await invoke<string | null>("anbo_agent_last_reply", {
          cwd: ran.cwd,
          agent: ran.agent,
          sessionId: ran.sessionId,
          accountDir: ran.accountDir,
        }).catch(() => null)) ?? undefined;
    }
    const current = tasksStore().tasks.find(
      (candidate) => candidate.id === task.id,
    );
    if (turn === "closed") {
      end("failed", {
        note: "Its agent ended before the turn did.",
        threadKey,
        reply,
      });
    } else if (turn === "timeout") {
      end("failed", {
        note: "No end of the turn was seen in 12 hours.",
        threadKey,
      });
    } else if (turn === "attention") {
      end("needs_input", {
        note: "Its agent waits for you.",
        threadKey,
        reply,
      });
    } else {
      end("succeeded", { threadKey, reply });
    }
    announce(current?.title ?? task.title, turn, reply, leaf);
  } catch (error) {
    end("failed", {
      note: error instanceof Error ? error.message : String(error),
    });
  } finally {
    releaseToast?.();
    if (heldLeaf !== null) busyLeaves.delete(heldLeaf);
    activeRuns.delete(task.id);
  }
}

function arm(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const { tasks, paused, hydrated } = tasksStore();
  if (!hydrated || paused) return;
  let soonest = Number.POSITIVE_INFINITY;
  for (const task of tasks) {
    if (task.enabled && task.nextRunAt !== null)
      soonest = Math.min(soonest, task.nextRunAt);
  }
  if (!Number.isFinite(soonest)) return;
  timer = setTimeout(
    tick,
    Math.max(0, Math.min(soonest - Date.now(), TICK_CAP_MS)),
  );
}

function tick(): void {
  timer = null;
  const now = Date.now();
  const { tasks, paused } = tasksStore();
  if (!paused) {
    const missed: string[] = [];
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt === null || task.nextRunAt > now)
        continue;
      const late = now - task.nextRunAt > MISSED_AFTER_MS;
      if (late) missed.push(`${task.title} (due ${clockTime(task.nextRunAt)})`);
      tasksStore().patch(task.id, {
        nextRunAt: nextRunAt(task.schedule, now, task.nextRunAt),
      });
      void runTask(task.id, { missed: late });
    }
    if (missed.length) {
      toast("Ran missed scheduled tasks", {
        description: `${missed.join(", ")}: due while Anbo was closed or the computer slept. Each runs once.`,
        action: { label: "Review", onClick: () => openScheduledTasks() },
        duration: 12_000,
      });
    }
  }
  arm();
}

/** Starts the scheduler once; it stops with the window. */
export function startScheduler(): void {
  if (started) return;
  started = true;
  void tasksStore()
    .hydrate()
    .then(() => tick());
  useScheduledTasks.subscribe((state, previous) => {
    if (state.tasks !== previous.tasks || state.paused !== previous.paused)
      arm();
  });
  // A wake from sleep or a return to the window looks again at once.
  window.addEventListener("focus", arm);
  document.addEventListener("visibilitychange", arm);
}
