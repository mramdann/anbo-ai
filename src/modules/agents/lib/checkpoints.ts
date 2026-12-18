import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

/**
 * Git checkpoints around agent turns (round 177), as T3 keeps them: one as a
 * turn starts and one as it ends, so a thread shows what each turn changed and
 * can put the files back. They live in the repository under refs/anbo.
 */

export type CheckpointKind = "start" | "end" | "before-revert";

export type Checkpoint = {
  id: string;
  commit: string;
  tree: string;
  head: string | null;
  /** When it was taken, ms since 1970. */
  at: number;
  kind: CheckpointKind;
  /** The agent process that took it. */
  instance: string;
  session: string | null;
  root: string;
  /** Big untracked files it left out. */
  skipped: string[];
};

export type CheckpointDiff = {
  patch: string;
  truncated: boolean;
  from: string;
  to: string;
  /** The checkout's folder: the paths are relative to it. */
  top: string;
};

export type DiffBase = { name: string; sha: string };

export type CommitLine = {
  sha: string;
  short: string;
  subject: string;
  author: string;
  at: number;
  root: boolean;
};

export type RevertPlan = {
  write: string[];
  remove: string[];
  headMoved: boolean;
};

export type RevertResult = {
  write: string[];
  remove: string[];
  undo: Checkpoint;
};

/** Bumped when a folder gets a checkpoint, so its open threads look again. */
export const useCheckpointVersions = create<{
  versions: Record<string, number>;
  bump: (cwd: string) => void;
}>((set) => ({
  versions: {},
  bump: (cwd) =>
    set((s) => ({
      versions: { ...s.versions, [cwd]: (s.versions[cwd] ?? 0) + 1 },
    })),
}));

// Each agent process gets its own name for its checkpoints: a new session's
// id comes after its first turn has started.
const instances = new Map<number, { pty: number; instance: string }>();
const seenInstances = new Map<number, Set<string>>();

export function instanceFor(leafId: number, ptyId: number): string {
  const known = instances.get(leafId);
  if (known?.pty === ptyId) return known.instance;
  const instance = `${ptyId}-${Math.random().toString(36).slice(2, 8)}`;
  instances.set(leafId, { pty: ptyId, instance });
  const seen = seenInstances.get(leafId) ?? new Set<string>();
  seen.add(instance);
  seenInstances.set(leafId, seen);
  return instance;
}

/** The names this leaf's agent processes took checkpoints under. */
export function instancesOf(leafId: number): string[] {
  return [...(seenInstances.get(leafId) ?? [])];
}

export async function captureCheckpoint(
  cwd: string,
  kind: CheckpointKind,
  instance: string,
  session: string | null,
): Promise<Checkpoint | null> {
  const made = await invoke<Checkpoint | null>("git_checkpoint_capture", {
    cwd,
    kind,
    instance,
    session,
  });
  if (made) useCheckpointVersions.getState().bump(cwd);
  return made;
}

export function listCheckpoints(cwd: string): Promise<Checkpoint[]> {
  return invoke<Checkpoint[]>("git_checkpoint_list", { cwd });
}

/** `to` null: the files as they are now. */
export function checkpointDiff(
  cwd: string,
  from: string,
  to: string | null,
  options: { stat?: boolean; ignoreSpace?: boolean } = {},
): Promise<CheckpointDiff> {
  return invoke<CheckpointDiff>("git_checkpoint_diff", {
    cwd,
    from,
    to,
    stat: options.stat ?? false,
    ignoreSpace: options.ignoreSpace ?? false,
  });
}

export function diffBase(
  cwd: string,
  preferred: string | null,
): Promise<DiffBase | null> {
  return invoke<DiffBase | null>("git_checkpoint_base", { cwd, preferred });
}

export function recentCommits(cwd: string): Promise<CommitLine[]> {
  return invoke<CommitLine[]>("git_checkpoint_commits", { cwd });
}

export function revertPlan(cwd: string, commit: string): Promise<RevertPlan> {
  return invoke<RevertPlan>("git_checkpoint_revert_plan", { cwd, commit });
}

export async function revertTo(
  cwd: string,
  commit: string,
  instance: string,
  session: string | null,
): Promise<RevertResult> {
  const done = await invoke<RevertResult>("git_checkpoint_revert", {
    cwd,
    commit,
    instance,
    session,
  });
  useCheckpointVersions.getState().bump(cwd);
  return done;
}

/**
 * A thread's checkpoints among its folder's: its session's, and those the
 * same agent processes took before the session had an id.
 */
export function threadCheckpoints(
  all: Checkpoint[],
  sessionId: string | null,
  leafInstances: string[],
): Checkpoint[] {
  const mine = new Set(leafInstances);
  if (sessionId)
    for (const cp of all) if (cp.session === sessionId) mine.add(cp.instance);
  return all.filter(
    (cp) =>
      (sessionId !== null && cp.session === sessionId) || mine.has(cp.instance),
  );
}

export type TurnCheckpoints = { start?: Checkpoint; end?: Checkpoint };

/** A start counts for a prompt taken this long before it or after it. */
const START_BEFORE_MS = 10_000;
const START_AFTER_MS = 20_000;

/**
 * Each turn's checkpoints, by its prompt's time: the start taken as it began
 * (the agent read as working a moment after the prompt) and the last end
 * taken before the next turn began. A prompt sent while the agent was at work
 * started no turn of its own and gets none.
 */
export function turnCheckpoints(
  turns: { id: string; at: number | undefined }[],
  list: Checkpoint[],
): Map<string, TurnCheckpoints> {
  const sorted = [...list].sort((a, b) => a.at - b.at);
  const starts = sorted.filter((cp) => cp.kind === "start");
  const ends = sorted.filter((cp) => cp.kind === "end");
  const found = new Map<string, TurnCheckpoints>();
  const picked: { id: string; start: Checkpoint }[] = [];
  let after = -1;
  for (const turn of turns) {
    if (turn.at === undefined) continue;
    const at = turn.at;
    const start = starts.find(
      (cp) =>
        cp.at > after &&
        cp.at >= at - START_BEFORE_MS &&
        cp.at <= at + START_AFTER_MS,
    );
    if (!start) continue;
    after = start.at;
    picked.push({ id: turn.id, start });
  }
  picked.forEach(({ id, start }, index) => {
    const next = picked[index + 1]?.start.at ?? Number.POSITIVE_INFINITY;
    let end: Checkpoint | undefined;
    for (const cp of ends) if (cp.at > start.at && cp.at <= next) end = cp;
    found.set(id, { start, end });
  });
  return found;
}

/** A numstat's totals: files, lines added, lines removed. */
export function numstatTotals(text: string): {
  files: number;
  adds: number;
  dels: number;
} {
  let files = 0;
  let adds = 0;
  let dels = 0;
  for (const line of text.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    files += 1;
    adds += Number.parseInt(parts[0], 10) || 0;
    dels += Number.parseInt(parts[1], 10) || 0;
  }
  return { files, adds, dels };
}
