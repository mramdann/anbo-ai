import type { AgentLaunchRequest } from "@/modules/agents/lib/launcher";
import type { SpacePauseWork } from "@/modules/spaces/lib/pauseSpace";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import type { ThreadAgentId } from "@/modules/terminal/lib/leafView";
import type { WorkspaceEnv } from "@/modules/workspace";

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
  agent: ThreadAgentId;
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

/** What a workspace has open that its Delete would end. */
export type SpaceOpenWork = {
  /** Terminals with a program running. */
  busy: number;
  unsaved: number;
  /** Its tabs changed while this was looked up. */
  changed: boolean;
};

export type RemoteAppHooks = {
  tabs: () => readonly Tab[];
  /** A device shows a tab of Anbo's that sleeps here: it wakes. */
  warmTab: (id: number) => void;
  /** Sets the tabs a device changed (round 186). */
  setTabs: (tabs: Tab[]) => void;
  /** Closes a tab as its Close does, unasked. */
  closeTab: (id: number) => void;
  /** Launch's own start of agents: the host hands it Anbo's command. */
  launchGroup: (
    request: AgentLaunchRequest,
    target: {
      spaceId: string;
      root: string | null;
      cwd: string | undefined;
      workspace: WorkspaceEnv;
      activate: boolean | "if-empty";
    },
  ) => Promise<unknown>;
  /** Ends a workspace's processes as its Pause does, unasked. */
  pauseSpace: (id: string) => void;
  /** Wakes every terminal of a workspace, as its Resume does. */
  resumeSpace: (id: string) => void;
  /** What a pause would stop, for the question before it. */
  pauseWork: (id: string) => Promise<SpacePauseWork>;
  /** What a Delete would end, for the question before it. */
  openWork: (id: string) => Promise<SpaceOpenWork>;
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
