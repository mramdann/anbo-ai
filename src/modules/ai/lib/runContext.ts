import type { Live } from "../store/chatStore";
import { resolvePath } from "../tools/context";
import type { ToolContext } from "../tools/tools";
import type { WorkspaceEnv } from "@/modules/workspace";
import { runSnapshot } from "./runs";

export type LiveSnapshot = {
  cwd: string | null;
  terminalPrivate: boolean;
  workspaceRoot: string | null;
  workspaceEnv: WorkspaceEnv;
  activeFile: string | null;
  spaceId: string;
};

type ReadCache = Map<string, { size: number; hash: number }>;

export function createRunToolContext(
  getLive: () => Live,
  snapshot: LiveSnapshot,
  readCache: ReadCache,
  sessionId: string,
  abortSignal?: AbortSignal,
): ToolContext {
  return {
    getCwd: () => snapshot.cwd,
    getWorkspaceRoot: () => snapshot.workspaceRoot,
    getWorkspaceEnv: () => snapshot.workspaceEnv,
    getTerminalContext: () => {
      const live = getLive();
      if (live.getActiveSpaceId() !== snapshot.spaceId) return null;
      return live.getTerminalContext();
    },
    isActiveTerminalPrivate: () => snapshot.terminalPrivate,
    injectIntoActivePty: (text) => {
      const live = getLive();
      if (live.getActiveSpaceId() !== snapshot.spaceId) return false;
      return live.injectIntoActivePty(text);
    },
    sharedTerminalRequest: (method, params) =>
      getLive().sharedTerminalRequest(method, {
        ...params,
        workspace: snapshot.workspaceRoot ?? snapshot.spaceId,
      }),
    openBrowser: (url) => getLive().openBrowser(url, snapshot.spaceId),
    navigateBrowser: (url) => getLive().navigateBrowser(url, snapshot.spaceId),
    getActiveBrowserTabId: () =>
      getLive().getActiveBrowserTabId(snapshot.spaceId),
    switchBrowserTab: (tabId) =>
      getLive().switchBrowserTab(tabId, snapshot.spaceId),
    closeBrowserTab: (tabId) =>
      getLive().closeBrowserTab(tabId, snapshot.spaceId),
    spawnAgent: (prompt) => {
      const live = getLive();
      if (live.getActiveSpaceId() !== snapshot.spaceId) return null;
      return live.spawnManagedAgent(prompt, sessionId);
    },
    readAgentOutput: (leafId) => getLive().readLeafBuffer(leafId),
    readCache,
    getSessionId: () => sessionId,
    getAbortSignal: () => abortSignal,
  };
}

export function selectRunSnapshot(
  current: LiveSnapshot | null,
  lastMessageRole: string | undefined,
  capture: () => LiveSnapshot,
): LiveSnapshot {
  if (current && lastMessageRole !== "user") return current;
  return capture();
}

/**
 * A file tool's path as the run's own tools resolve it: against the folder the
 * run was sent from. What an approval shows is this path: resolved against the
 * workspace in view, the diff tab showed a file of that workspace while the
 * write went to the run's (round 143).
 */
export function runPath(
  sessionId: string | null,
  path: string,
  liveCwd: () => string | null,
): string {
  const run = runSnapshot(sessionId);
  try {
    return resolvePath(path, run ? run.cwd : liveCwd());
  } catch {
    return path;
  }
}
