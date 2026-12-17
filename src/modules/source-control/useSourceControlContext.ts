import { native } from "@/modules/ai/lib/native";
import type { SidebarViewId } from "@/modules/sidebar";
import { useCallback } from "react";
import { useSourceControl } from "./useSourceControl";

type Params = {
  explorerRoot: string | null;
  /** The worktree of the agent tab in front, if it works in one. */
  agentWorktree?: string | null;
  cycleSidebarView: (view: SidebarViewId) => void;
  openCommitHistoryTab: (args: {
    repoRoot: string;
    branch: string | null;
  }) => void;
};

export function workspaceSourceControlPath(
  explorerRoot: string | null,
  agentWorktree?: string | null,
): string | null {
  return agentWorktree || explorerRoot;
}

/**
 * Keeps source control scoped to the configured workspace root. Terminal `cd`
 * and editor selection must not move the repository context away from it; an
 * agent working in its own worktree does, while its tab is in front, since
 * its changes and branch live there and nowhere else.
 */
export function useSourceControlContext({
  explorerRoot,
  agentWorktree,
  cycleSidebarView,
  openCommitHistoryTab,
}: Params) {
  const sourceControlContextPath = workspaceSourceControlPath(
    explorerRoot,
    agentWorktree,
  );
  const sourceControl = useSourceControl(sourceControlContextPath, true);

  const toggleSourceControl = useCallback(() => {
    cycleSidebarView("source-control");
  }, [cycleSidebarView]);

  const openGitGraphFromContext = useCallback(async () => {
    const known = sourceControl.hasRepo ? sourceControl.repo : null;
    if (known) {
      openCommitHistoryTab({
        repoRoot: known.repoRoot,
        branch: sourceControl.status?.branch ?? null,
      });
      return;
    }
    if (!sourceControlContextPath) return;
    try {
      const repo = await native.gitResolveRepo(sourceControlContextPath);
      if (!repo) return;
      openCommitHistoryTab({ repoRoot: repo.repoRoot, branch: repo.branch });
    } catch {
      /* noop */
    }
  }, [
    openCommitHistoryTab,
    sourceControl.hasRepo,
    sourceControl.repo,
    sourceControl.status?.branch,
    sourceControlContextPath,
  ]);

  return { sourceControl, toggleSourceControl, openGitGraphFromContext };
}
