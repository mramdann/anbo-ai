import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { basename } from "@/lib/path";
import { findLeafCwd } from "@/modules/terminal/lib/panes";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { Tab } from "./useTabs";

const APP_NAME = "Anbo";

/** Label of the focused tab — for terminals, the active pane's folder. */
function tabLabel(tab: Tab | undefined): string {
  if (!tab) return "";
  if (tab.kind === "terminal") {
    const cwd = findLeafCwd(tab.paneTree, tab.activeLeafId) ?? tab.cwd;
    return cwd ? basename(cwd, "/") : tab.title;
  }
  return tab.title;
}

// Tauri runs every setTitle as its own async command, so two quick calls can
// land in either order and leave the older title on the window. One call at
// a time, always with the newest title.
let wantedTitle: string | null = null;
let applyingTitle = false;

export async function applyWindowTitle(title: string): Promise<void> {
  wantedTitle = title;
  if (applyingTitle) return;
  applyingTitle = true;
  try {
    while (wantedTitle !== null) {
      const next = wantedTitle;
      wantedTitle = null;
      await getCurrentWindow()
        .setTitle(next)
        .catch(() => {});
    }
  } finally {
    applyingTitle = false;
  }
}

/**
 * Drives the OS window title from the focused tab + project folder, the way
 * Spotify shows the current track instead of just the app name. Without this
 * the window keeps the build-time default ("Tauri App" on Linux).
 *
 * Format: `<project> — <tab>` (e.g. `anbo-ai — src`), collapsing to just the
 * project when the focused terminal sits at the project root. Falls back to the
 * app name when there's nothing to show.
 */
export function useWindowTitle(
  activeTab: Tab | undefined,
  explorerRoot: string | null,
): void {
  const project = explorerRoot ? basename(explorerRoot, "/") : "";
  const label = tabLabel(activeTab);
  // In Threads, the thread in front puts its agent's state first, as T3 does.
  const threads = usePreferencesStore((s) => s.agentView === "threads");
  const leafId = activeTab?.kind === "terminal" ? activeTab.activeLeafId : null;
  const agentState = useAgentStore((s) => {
    const session = leafId === null ? undefined : s.sessions[leafId];
    if (!session) return null;
    if (session.phase === "attention") return "Needs you";
    return session.status === "working" ? "Working" : null;
  });
  const state = threads ? agentState : null;

  useEffect(() => {
    let title: string;
    if (project && label && label !== project) title = `${project} — ${label}`;
    else title = project || label || APP_NAME;
    if (state) title = `${state} · ${title}`;

    document.title = title;
    void applyWindowTitle(title);
  }, [project, label, state]);
}
