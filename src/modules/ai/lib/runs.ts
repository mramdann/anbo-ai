import { BoundedMap } from "@/lib/boundedMap";
import { workspaceScopeKey } from "@/modules/workspace";
import type { LiveSnapshot } from "./runContext";

// Kept apart from runContext.ts: the notices' bridge is in the startup bundle
// and needs no more of a run than this.
const runs = new BoundedMap<string, LiveSnapshot>(32);

/** The run a session sent last: where its tools work, whatever is in view. */
export function noteRun(sessionId: string, snapshot: LiveSnapshot): void {
  runs.set(sessionId, snapshot);
}

export function runSnapshot(sessionId: string | null): LiveSnapshot | null {
  return (sessionId ? runs.get(sessionId) : undefined) ?? null;
}

type ShellHome = Pick<LiveSnapshot, "workspaceEnv" | "workspaceRoot" | "cwd">;

/** A session's persistent shell: one for each workspace it has worked in. */
export function shellKey(sessionId: string, home: ShellHome): string {
  const root = home.workspaceRoot ?? home.cwd ?? "";
  return `${sessionId}:${workspaceScopeKey(home.workspaceEnv)}:${root}`;
}

const shellFolders = new BoundedMap<string, string>(64);

/** Where a command left its shell: that shell's next command runs there. */
export function noteShellFolder(key: string, folder: string): void {
  shellFolders.set(key, folder);
}

export function forgetShellFolders(sessionId: string): void {
  for (const key of [...shellFolders.keys()]) {
    if (key.startsWith(`${sessionId}:`)) shellFolders.delete(key);
  }
}

/**
 * The folder the session's next shell command runs in. An approval names it:
 * with several conversations at work, the same command waited in three
 * workspaces and nothing on its card said in which (round 144).
 */
export function shellFolder(sessionId: string | null): string | null {
  const run = runSnapshot(sessionId);
  if (!sessionId || !run) return null;
  return shellFolders.get(shellKey(sessionId, run)) ?? run.cwd;
}
