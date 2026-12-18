import { cn } from "@/lib/utils";
import {
  AiBrowserIcon,
  FolderGitTwoIcon,
  FolderTreeIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ReactNode } from "react";
import type { SidebarViewId } from "./types";

type Props = {
  activeView: SidebarViewId;
  onSelectView: (view: SidebarViewId) => void;
  changedCount: number;
  /** Beside Agents, e.g. how many agents wait for the user. */
  agentsBadge?: ReactNode;
};

/** A count beside a tab's name, quiet unless it asks for the user. */
function TabCount({ count, loud = false }: { count: number; loud?: boolean }) {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums",
        loud
          ? "bg-primary text-primary-foreground"
          : "bg-foreground/[0.07] text-muted-foreground",
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * The sidebar's views as named tabs across its top (round 183): Agents,
 * Files and Changes. The sidebar opens and folds from the title bar's
 * button, so these only switch what it shows. A narrow sidebar drops the
 * icons so the names still fit.
 */
export function SidebarTabs({
  activeView,
  onSelectView,
  changedCount,
  agentsBadge,
}: Props) {
  const items: {
    id: SidebarViewId;
    label: string;
    icon: Parameters<typeof HugeiconsIcon>[0]["icon"];
    badge?: ReactNode;
  }[] = [
    { id: "agents", label: "Agents", icon: AiBrowserIcon, badge: agentsBadge },
    { id: "explorer", label: "Files", icon: FolderTreeIcon },
    {
      id: "source-control",
      label: "Changes",
      icon: FolderGitTwoIcon,
      badge: <TabCount count={changedCount} />,
    },
  ];

  return (
    <nav
      aria-label="Sidebar views"
      className="@container/sidetabs flex shrink-0 items-center gap-0.5 px-2 pt-2 pb-1"
    >
      {items.map((item) => {
        const pressed = item.id === activeView;
        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={pressed}
            title={item.id === "source-control" ? "Source Control" : item.label}
            onClick={() => onSelectView(item.id)}
            className={cn(
              "flex h-7 min-w-0 flex-auto cursor-pointer items-center justify-center gap-1.5 rounded-md px-1.5 text-chrome outline-none transition-colors duration-[var(--dur-fast)]",
              "focus-visible:ring-2 focus-visible:ring-primary/40",
              pressed
                ? "bg-foreground/[0.08] font-medium text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            <HugeiconsIcon
              icon={item.icon}
              size={14}
              strokeWidth={pressed ? 2 : 1.75}
              className="shrink-0 @max-[17rem]/sidetabs:hidden"
            />
            <span className="truncate">{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </nav>
  );
}
