import { useShortcutLabel } from "@/modules/shortcuts";
import {
  Activity01Icon,
  Calendar03Icon,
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
  /** The Task Manager: memory and CPU by workspace. */
  onOpenTaskManager: () => void;
  onOpenSettings: () => void;
};

const ICON =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

/**
 * The sidebar's foot (round 183): the branch with its changed files, which
 * opens Changes, and the places the status bar used to hold.
 */
export function SidebarFooter({
  branch,
  changedCount,
  onOpenChanges,
  onOpenScheduledTasks,
  onOpenTaskManager,
  onOpenSettings,
}: Props) {
  const kUsage = useShortcutLabel("usage.open");
  const kSettings = useShortcutLabel("settings.open");
  return (
    <div className="flex h-9 shrink-0 items-center gap-0.5 border-t border-border/60 px-1.5">
      {branch ? (
        <button
          type="button"
          onClick={onOpenChanges}
          title="Source Control"
          className="flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-chrome text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon
            icon={GitBranchIcon}
            size={13}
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
      <button
        type="button"
        onClick={onOpenScheduledTasks}
        aria-label="Scheduled tasks"
        title="Scheduled tasks"
        className={ICON}
      >
        <HugeiconsIcon icon={Calendar03Icon} size={14} strokeWidth={1.75} />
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
        <HugeiconsIcon icon={Activity01Icon} size={14} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label="Settings"
        title={kSettings ? `Settings · ${kSettings}` : "Settings"}
        className={ICON}
      >
        <HugeiconsIcon icon={Settings01Icon} size={14} strokeWidth={1.75} />
      </button>
    </div>
  );
}
