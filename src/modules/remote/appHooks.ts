import { collectAgentResumeLeaves } from "@/modules/agents/lib/resume";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import type { Tab } from "@/modules/tabs/lib/useTabs";

/**
 * What the remote host (round 180) needs from App: the workspaces and their
 * agent threads, as the Agents list and the Threads view see them, and the
 * Launch of the list. App registers these; the host, loaded only while a
 * device is paired and connected, reads them. Kept apart from the host so
 * App's own bundle carries only this.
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
  spaces: () => RemoteSpace[];
  accountDirs: () => string[];
  /** The sessions of private tabs' agents, which no device may open. */
  privateSessions: () => ReadonlySet<string>;
  /** Starts the workspace's agent with its configured command. */
  launch: (spaceId: string, launch: RemoteLaunch) => Promise<boolean>;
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

/** The sessions the agents of private tabs run or ran. */
export function privateSessionIds(tabs: readonly Tab[]): Set<string> {
  const ids = new Set<string>();
  for (const tab of tabs) {
    if (tab.kind !== "terminal" || !tab.private) continue;
    for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
      for (const id of [
        leaf.resume.sessionId,
        leaf.resume.pastSessionId,
        leaf.resume.forkedFrom,
      ]) {
        if (id) ids.add(id);
      }
    }
  }
  return ids;
}

/** Every workspace's agent threads, private tabs left out. */
export function remoteSpaces(
  tabs: readonly Tab[],
  spaces: readonly SpaceMeta[],
): RemoteSpace[] {
  return spaces.flatMap((space) => {
    const own = tabs.filter((tab) => tab.spaceId === space.id);
    const threads: RemoteThread[] = own.flatMap((tab) => {
      if (tab.kind !== "terminal" || tab.private) return [];
      return collectAgentResumeLeaves(tab.paneTree).flatMap((leaf) => {
        const agent = leaf.resume.agent;
        if (agent !== "claude" && agent !== "codex") return [];
        return [
          {
            leafId: leaf.id,
            tabId: tab.id,
            agent,
            name: tab.customTitle ?? tab.agent?.name ?? agent,
            sessionId:
              leaf.resume.sessionId ?? leaf.resume.pastSessionId ?? null,
            accountDir: leaf.resume.accountDir ?? null,
            forkedFrom: leaf.resume.forkedFrom ?? null,
            cwd: leaf.cwd ?? tab.cwd ?? space.root ?? null,
          },
        ];
      });
    });
    return [
      {
        id: space.id,
        name: space.name,
        root: space.env.kind === "local" ? space.root : null,
        // A private tab stays on the computer: its agents are not listed.
        tabIds: own
          .filter((tab) => !(tab.kind === "terminal" && tab.private))
          .map((tab) => tab.id),
        threads,
      },
    ];
  });
}
