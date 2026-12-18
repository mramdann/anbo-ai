import type { Tab } from "@/modules/tabs/lib/useTabs";

/**
 * What the remote host (round 180) needs from App: its tabs, the Launch of
 * the Agents list, and the removal of a workspace with its tabs. App
 * registers these; the host, loaded only while a device is paired and
 * connected, reads them and works out the rest (threads.ts). Kept apart
 * from the host so App's own bundle carries only this.
 */

export type RemoteThread = {
  leafId: number;
  tabId: number;
  agent: "claude" | "codex";
  name: string;
  sessionId: string | null;
  accountDir: string | null;
  forkedFrom: string | null;
  cwd: string | null;
};

export type RemoteSpace = {
  id: string;
  name: string;
  /** The folder, when it is on this computer (not WSL or remote). */
  root: string | null;
  tabIds: number[];
  threads: RemoteThread[];
};

export type RemoteLaunch = {
  agent: string;
  instances: number;
  worktree?: boolean;
  resumeSessionId?: string;
  forkSessionId?: string;
};

export type RemoteAppHooks = {
  tabs: () => readonly Tab[];
  /** Starts the workspace's agent with its configured command. */
  launch: (spaceId: string, launch: RemoteLaunch) => Promise<boolean>;
  /** Removes a workspace and its tabs, as its Delete does once agreed. */
  removeSpace: (id: string) => void;
};

let hooks: RemoteAppHooks | null = null;
const listeners = new Set<() => void>();

export function registerRemoteApp(next: RemoteAppHooks | null): void {
  hooks = next;
  remoteAppChanged();
}

export function remoteApp(): RemoteAppHooks | null {
  return hooks;
}

/** App's tabs or workspaces changed: a connected page gets them again. */
export function remoteAppChanged(): void {
  for (const listener of listeners) listener();
}

export function onRemoteAppChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
