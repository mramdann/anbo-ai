import type { WorkspaceEnv } from "@/modules/workspace";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

/**
 * A worktree per agent (round 176): an agent launched with "New worktree"
 * works on its own branch `anbo/<name>` in its own folder beside the
 * repository, `<repo>-worktrees/<name>`, so several agents can change one
 * repository at once. The tab keeps it; closing the tab keeps the folder and
 * offers to remove it, which git refuses while it holds uncommitted work.
 */
export type AgentWorktree = {
  path: string;
  branch: string;
  /** The main checkout it belongs to. */
  repoRoot: string;
  /** The commit it started from, and the branch checked out there then. */
  base: string;
  baseBranch?: string | null;
};

type CreatedWorktree = AgentWorktree & { copied: number };

export type WorktreeRemoval = {
  branch: string | null;
  /** False when git kept the branch: its commits are not merged yet. */
  branchDeleted: boolean;
};

const text = (value: unknown, max = 4096): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

/** A saved worktree, or nothing when the saved shape is not one. */
export function normalizeAgentWorktree(
  value: unknown,
): AgentWorktree | undefined {
  if (!value || typeof value !== "object") return undefined;
  const w = value as Record<string, unknown>;
  if (!text(w.path) || !text(w.branch, 200) || !text(w.repoRoot)) {
    return undefined;
  }
  return {
    path: w.path,
    branch: w.branch,
    repoRoot: w.repoRoot,
    base: text(w.base, 64) ? w.base : "",
    ...(text(w.baseBranch, 200) && { baseBranch: w.baseBranch }),
  };
}

export async function createAgentWorktree(
  cwd: string,
  name: string,
  workspace: WorkspaceEnv,
): Promise<CreatedWorktree> {
  return invoke<CreatedWorktree>("git_worktree_create", {
    cwd,
    name,
    workspace,
  });
}

export async function removeAgentWorktree(
  path: string,
  workspace: WorkspaceEnv,
): Promise<WorktreeRemoval> {
  return invoke<WorktreeRemoval>("git_worktree_remove", { path, workspace });
}

/** The worktree of each agent terminal, by leaf: kept in step with the tabs. */
export const useAgentWorktrees = create<{
  byLeaf: Record<number, AgentWorktree>;
  sync: (next: Record<number, AgentWorktree>) => void;
}>((set, get) => ({
  byLeaf: {},
  sync: (next) => {
    const current = get().byLeaf;
    const keys = Object.keys(next);
    if (
      keys.length === Object.keys(current).length &&
      keys.every((key) => current[Number(key)] === next[Number(key)])
    ) {
      return;
    }
    set({ byLeaf: next });
  },
}));

export function useLeafWorktree(
  leafId: number | null | undefined,
): AgentWorktree | null {
  return useAgentWorktrees((state) =>
    leafId == null ? null : (state.byLeaf[leafId] ?? null),
  );
}

/** What the outcome of a removal says, in one line. */
export function removalSummary(
  worktree: Pick<AgentWorktree, "branch">,
  removal: WorktreeRemoval,
): string {
  const branch = removal.branch ?? worktree.branch;
  return removal.branchDeleted
    ? `Its branch ${branch} went with it: it had no commits of its own.`
    : `Its branch ${branch} stays: it has commits that are not merged.`;
}
