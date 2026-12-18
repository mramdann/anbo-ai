import { lazy, Suspense, useEffect, useState } from "react";
import {
  OPEN_SCHEDULED_TASKS_EVENT,
  type OpenScheduledTasks,
  takePendingOpen,
} from "./scheduleBridge";

const ScheduledTasksDialog = lazy(() =>
  import("./ScheduledTasksDialog").then((module) => ({
    default: module.ScheduledTasksDialog,
  })),
);

/** Starts the scheduler a little after Anbo opens, off the startup path. */
const SCHEDULER_START_MS = 6_000;

/**
 * Scheduled tasks in the app shell (round 179): the dialog loads on first
 * open, the scheduler a few seconds after start. Only this is in the
 * startup bundle.
 */
export function ScheduleHost() {
  const [request, setRequest] = useState<OpenScheduledTasks | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      takePendingOpen();
      setRequest({ ...(event as CustomEvent<OpenScheduledTasks>).detail });
    };
    window.addEventListener(OPEN_SCHEDULED_TASKS_EVENT, open);
    const asked = takePendingOpen();
    if (asked) setRequest(asked);
    // A paired device's page (round 185) runs no tasks: Anbo does.
    const start = __ANBO_REMOTE__
      ? undefined
      : setTimeout(() => {
          void import("./scheduler").then((module) => module.startScheduler());
        }, SCHEDULER_START_MS);
    return () => {
      window.removeEventListener(OPEN_SCHEDULED_TASKS_EVENT, open);
      clearTimeout(start);
    };
  }, []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <ScheduledTasksDialog
        request={request}
        onClose={() => setRequest(null)}
      />
    </Suspense>
  );
}
