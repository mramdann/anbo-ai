import { useScheduleBadge } from "@/modules/schedule/scheduleBridge";
import { useShortcutLabel } from "@/modules/shortcuts";
import {
  Activity01Icon,
  Calendar03Icon,
  DashboardSpeed01Icon,
  GitBranchIcon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

type Props = {
  /** The workspace's git branch, or null outside a repository. */
  branch: string | null;
  changedCount: number;
  onOpenChanges: () => void;
  onOpenScheduledTasks: () => void;
  /** What the agents used and what is left of their plans. */
  onOpenAgentUsage: () => void;
  /** The Task Manager: memory and CPU by workspace. */
  onOpenTaskManager: () => void;
  onOpenSettings: () => void;
};

// Round 194: a size up, the user's word ("gedein lagi").
const ICON =
  "relative flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

/**
 * Scheduled tasks with what they are doing: how many are scheduled (grey),
 * how many failed or wait for you since you last looked (red, instead), and
 * a green dot while one runs.
 */
function ScheduledTasksButton({ onOpen }: { onOpen: () => void }) {
  const { scheduled, running, attention, paused } = useScheduleBadge();
  const count = attention || scheduled;
  const parts = [
    scheduled ? `${scheduled} scheduled` : null,
    running ? `${running} running` : null,
    attention ? `${attention} need${attention === 1 ? "s" : ""} you` : null,
    paused ? "all paused" : null,
  ].filter(Boolean);
  const title = ["Scheduled tasks", ...parts].join(" · ");
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={title}
      title={title}
      className={ICON}
    >
      <HugeiconsIcon icon={Calendar03Icon} size={17} strokeWidth={1.75} />
      {count > 0 ? (
        <span
          className={
            attention
              ? "absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive px-0.5 text-[9px] font-semibold leading-none tabular-nums text-white"
              : "absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-foreground/[0.12] px-0.5 text-[9px] font-semibold leading-none tabular-nums text-foreground"
          }
        >
          {count > 9 ? "9+" : count}
        </span>
      ) : null}
      {running > 0 ? (
        <span className="absolute right-0 bottom-0 size-1.5 rounded-full bg-emerald-500 ring-2 ring-card" />
      ) : null}
    </button>
  );
}

/**
 * The sidebar's foot (round 183): the branch with its changed files, which
 * opens Changes, and the places the status bar used to hold. The agents'
 * usage is a button here and a dialog of its own, as T3 has it: bars of each
 * plan's limits stood above this row once (0.48.0) and the user found them
 * ugly.
 */
export function SidebarFooter({
  branch,
  changedCount,
  onOpenChanges,
  onOpenScheduledTasks,
  onOpenAgentUsage,
  onOpenTaskManager,
  onOpenSettings,
}: Props) {
  const kUsage = useShortcutLabel("usage.open");
  const kSettings = useShortcutLabel("settings.open");
  return (
    <div className="flex h-10 shrink-0 items-center gap-0.5 border-t border-border/60 px-1.5">
      {branch ? (
        <button
          type="button"
          onClick={onOpenChanges}
          title="Source Control"
          className="flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-chrome text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon
            icon={GitBranchIcon}
            size={15}
            strokeWidth={1.75}
            className="shrink-0"
          />
          <span className="truncate">{branch}</span>
          {changedCount > 0 ? (
            <span className="shrink-0 tabular-nums text-muted-foreground/80">
              · {changedCount}
            </span>
          ) : null}
        </button>
      ) : null}
      <span className="min-w-1 flex-1" />
      <ScheduledTasksButton onOpen={onOpenScheduledTasks} />
      <button
        type="button"
        onClick={onOpenAgentUsage}
        aria-label="Agent usage"
        title="Agent usage: cost, tokens and plan limits"
        className={ICON}
      >
        <HugeiconsIcon
          icon={DashboardSpeed01Icon}
          size={17}
          strokeWidth={1.75}
        />
      </button>
      <button
        type="button"
        onClick={onOpenTaskManager}
        aria-label="Task Manager"
        title={
          kUsage
            ? `Task Manager: memory and CPU by workspace · ${kUsage}`
            : "Task Manager: memory and CPU by workspace"
        }
        className={ICON}
      >
        <HugeiconsIcon icon={Activity01Icon} size={17} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label="Settings"
        title={kSettings ? `Settings · ${kSettings}` : "Settings"}
        className={ICON}
      >
        <HugeiconsIcon icon={Settings01Icon} size={17} strokeWidth={1.75} />
      </button>
    </div>
  );
}
