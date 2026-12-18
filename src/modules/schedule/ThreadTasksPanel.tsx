import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { PlayIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { openScheduledTasks } from "./scheduleBridge";
import {
  describeSchedule,
  lastRun,
  promptTitle,
  RUN_STATUS_LABELS,
  relativeTime,
} from "./scheduleModel";
import { isRunning, runTask, startScheduler } from "./scheduler";
import { useScheduledTasks } from "./scheduleStore";

/**
 * A thread's scheduled tasks, in its side panel (round 179, as T3's
 * ThreadAutomationsPanel): the tasks that continue this thread or ran in it.
 */
export function ThreadTasksPanel({
  leafId,
  spaceId,
  agent,
  sessionId,
  accountDir,
  name,
}: {
  leafId: number;
  spaceId: string;
  agent: string;
  sessionId: string | null;
  accountDir: string | null;
  name: string;
}) {
  const hydrated = useScheduledTasks((state) => state.hydrated);
  const all = useScheduledTasks((state) => state.tasks);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    void useScheduledTasks.getState().hydrate();
    startScheduler();
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const tasks = all.filter(
    (task) =>
      (sessionId !== null && task.thread?.sessionId === sessionId) ||
      task.runs.some((run) => run.leafId === leafId),
  );
  const newTask = () =>
    openScheduledTasks({
      newFor: { spaceId, agent, sessionId, accountDir, leafId, name },
    });
  if (!hydrated) return null;
  return (
    <div className="panel-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
      {tasks.length === 0 ? (
        <p className="px-1 py-4 text-center text-chrome text-muted-foreground">
          No scheduled task runs in this thread. A task can send {name} a prompt
          at a time, on chosen days or every so often.
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {tasks.map((task) => {
            const run = lastRun(task);
            const running = isRunning(task.id);
            return (
              <li
                key={task.id}
                className="flex items-start gap-2 rounded-md px-1.5 py-1.5 hover:bg-accent/40"
              >
                <Switch
                  size="sm"
                  className="mt-0.5"
                  aria-label={`${task.title}: on`}
                  checked={task.enabled}
                  onCheckedChange={(value) =>
                    useScheduledTasks.getState().setEnabled(task.id, value)
                  }
                />
                <button
                  type="button"
                  onClick={() => openScheduledTasks({ taskId: task.id })}
                  className="flex min-w-0 flex-1 flex-col text-left"
                  title="Edit"
                >
                  <span className="truncate text-chrome font-medium">
                    {task.title || promptTitle(task.prompt)}
                  </span>
                  <span className="text-note text-muted-foreground">
                    {describeSchedule(task.schedule)}
                    {task.enabled && task.nextRunAt !== null
                      ? ` · next ${relativeTime(task.nextRunAt, now)}`
                      : ""}
                  </span>
                  {running ? (
                    <span className="text-note text-primary">Running now</span>
                  ) : run ? (
                    <span
                      className={cn(
                        "text-note text-muted-foreground",
                        run.status === "failed" && "text-destructive",
                      )}
                    >
                      {RUN_STATUS_LABELS[run.status]}{" "}
                      {relativeTime(run.at, now)}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  aria-label={`Run “${task.title}” now`}
                  title="Run now"
                  disabled={running}
                  onClick={() => void runTask(task.id, { manual: true })}
                  className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                >
                  <HugeiconsIcon icon={PlayIcon} size={12} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap gap-1.5 px-1">
        <Button size="sm" variant="outline" onClick={newTask}>
          New task for this thread
        </Button>
        <Button size="sm" variant="ghost" onClick={() => openScheduledTasks()}>
          Manage scheduled tasks
        </Button>
      </div>
    </div>
  );
}
