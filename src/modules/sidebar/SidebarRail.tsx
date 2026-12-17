import { cn } from "@/lib/utils";
import {
  AiBrowserIcon,
  FolderGitTwoIcon,
  FolderTreeIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ReactNode } from "react";
import type { SidebarViewId } from "./types";

type RailItem = {
  id: SidebarViewId;
  label: string;
  icon: Parameters<typeof HugeiconsIcon>[0]["icon"];
  badge?: ReactNode;
};

type Props = {
  activeView: SidebarViewId;
  /** The panel is folded away: no button shows as pressed. */
  collapsed: boolean;
  /** Pressing the view on show folds the panel; any other view opens it. */
  onSelectView: (view: SidebarViewId) => void;
  changedCount: number;
  /** Drawn on the Agents button, e.g. how many agents wait for the user. */
  agentsBadge?: ReactNode;
};

function CountBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border border-border/60 bg-card px-0.5 text-[9px] font-semibold leading-none tabular-nums text-muted-foreground">
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * The thin column of view buttons at the window's left edge (round 167):
 * Agents, Files and Source Control. It stays when the panel beside it is
 * folded, so every view is one press away without the panel taking room.
 */
export function SidebarRail({
  activeView,
  collapsed,
  onSelectView,
  changedCount,
  agentsBadge,
}: Props) {
  const items: RailItem[] = [
    { id: "agents", label: "Agents", icon: AiBrowserIcon, badge: agentsBadge },
    { id: "explorer", label: "Files", icon: FolderTreeIcon },
    {
      id: "source-control",
      label: "Source Control",
      icon: FolderGitTwoIcon,
      badge: <CountBadge count={changedCount} />,
    },
  ];

  return (
    <nav
      aria-label="Sidebar views"
      className="flex w-10 shrink-0 flex-col items-center gap-1 border-r border-border/60 bg-background pt-2"
    >
      {items.map((item) => {
        const pressed = !collapsed && item.id === activeView;
        return (
          <button
            key={item.id}
            type="button"
            aria-label={item.label}
            aria-pressed={pressed}
            title={item.label}
            onClick={() => onSelectView(item.id)}
            className={cn(
              "relative flex size-7 cursor-pointer items-center justify-center rounded-md outline-none transition-colors duration-[var(--dur-fast)]",
              "focus-visible:ring-2 focus-visible:ring-primary/40",
              pressed
                ? "bg-foreground/[0.08] text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            <HugeiconsIcon
              icon={item.icon}
              size={16}
              strokeWidth={pressed ? 2 : 1.75}
              className="shrink-0"
            />
            {item.badge}
          </button>
        );
      })}
    </nav>
  );
}
