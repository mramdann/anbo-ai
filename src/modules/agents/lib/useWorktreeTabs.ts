import type { Tab } from "@/modules/tabs/lib/useTabs";
import { findLeafCwd, leafIds } from "@/modules/terminal/lib/panes";
import type { WorkspaceEnv } from "@/modules/workspace";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import {
  type AgentWorktree,
  removalSummary,
  removeAgentWorktree,
  useAgentWorktrees,
} from "./agentWorktree";

type Held = { worktree: AgentWorktree; name: string; spaceId: string };

/**
 * Keeps the leaf -> worktree map in step with the tabs, and offers to remove
 * an agent's worktree once its last tab closes. Nothing is removed unasked:
 * the folder and its branch stay until the user says so, and git refuses
 * while uncommitted work is in it.
 */
export function useWorktreeTabs(
  tabs: readonly Tab[],
  workspaceForSpace: (spaceId: string) => WorkspaceEnv,
) {
  const held = useRef(new Map<string, Held>());
  const workspaceRef = useRef(workspaceForSpace);
  workspaceRef.current = workspaceForSpace;

  useEffect(() => {
    const byLeaf: Record<number, AgentWorktree> = {};
    const now = new Map<string, Held>();
    for (const tab of tabs) {
      if (tab.kind !== "terminal" || !tab.worktree) continue;
      for (const id of leafIds(tab.paneTree)) byLeaf[id] = tab.worktree;
      now.set(tab.worktree.path, {
        worktree: tab.worktree,
        name: tab.customTitle ?? tab.agent?.name ?? "Agent",
        spaceId: tab.spaceId,
      });
    }
    useAgentWorktrees.getState().sync(byLeaf);
    for (const [path, gone] of held.current) {
      if (now.has(path)) continue;
      // Another tab still works in it (a fork, a terminal opened there):
      // the offer waits until that one closes too.
      if (tabs.some((tab) => worksIn(tab, path))) now.set(path, gone);
      else offerRemoval(gone, workspaceRef.current(gone.spaceId));
    }
    held.current = now;
  }, [tabs]);
}

function inside(folder: string | undefined, path: string): boolean {
  if (!folder) return false;
  const norm = (value: string) =>
    value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const base = norm(path);
  const at = norm(folder);
  return at === base || at.startsWith(`${base}/`);
}

/** Whether one of the tab's terminals is in the folder `path`. */
function worksIn(tab: Tab, path: string): boolean {
  if (tab.kind !== "terminal") return false;
  if (inside(tab.cwd, path)) return true;
  return leafIds(tab.paneTree).some((id) =>
    inside(findLeafCwd(tab.paneTree, id), path),
  );
}

function offerRemoval(held: Held, workspace: WorkspaceEnv) {
  // A folder removed another way has nothing left to offer.
  void invoke("fs_stat", { path: held.worktree.path, workspace }).then(
    () => offerNow(held, workspace),
    (error) => {
      if (!String(error).startsWith("path not accessible"))
        offerNow(held, workspace);
    },
  );
}

function offerNow({ worktree, name }: Held, workspace: WorkspaceEnv) {
  toast(`${name}'s worktree is kept`, {
    description: `${worktree.branch} in ${worktree.path}`,
    duration: 15_000,
    action: {
      label: "Remove",
      onClick: () => {
        void removeAgentWorktree(worktree.path, workspace).then(
          (removal) =>
            toast.success(`Removed ${name}'s worktree`, {
              description: removalSummary(worktree, removal),
            }),
          (error) =>
            toast.error(`${name}'s worktree is kept`, {
              description: String(error),
              duration: 15_000,
            }),
        );
      },
    },
  });
}
