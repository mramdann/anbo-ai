import type { WorkspaceEnv } from "@/modules/workspace";

export type ToolContext = {
  /** Active terminal tab cwd, used to resolve relative paths. Null = home. */
  getCwd: () => string | null;
  /** Workspace root (explorer root). Used by tools that operate over the project. */
  getWorkspaceRoot: () => string | null;
  getWorkspaceEnv: () => WorkspaceEnv;
  /** Last N lines of the active terminal buffer (or null if not a terminal tab). */
  getTerminalContext: () => string | null;
  isActiveTerminalPrivate: () => boolean;
  /**
   * Type a string into the active terminal at the prompt — without executing.
   * Returns false if there is no active terminal tab to inject into.
   */
  injectIntoActivePty: (text: string) => boolean;
  sharedTerminalRequest?: (
    method: import("@/modules/agents/lib/agentAutomationProtocol").TerminalAutomationMethod,
    params: Record<string, unknown>,
  ) => Promise<
    import("@/modules/agents/lib/agentAutomationProtocol").AgentAutomationResponse
  >;
  /** Open a new native browser tab at the given URL. */
  openBrowser: (url: string) => boolean;
  /** Navigate the active browser tab, opening one when another surface is active. */
  navigateBrowser: (url: string) => boolean;
  /** Active native browser tab, or null when another surface is active. */
  getActiveBrowserTabId: () => number | null;
  /** Switch the active browser tab to the given id. False if not a browser tab. */
  switchBrowserTab: (tabId: number) => boolean;
  /** Close the browser tab with the given id. False if no such tab. */
  closeBrowserTab: (tabId: number) => boolean;
  /** Spawn a Claude Code agent in a new terminal tab, bound to this session. */
  spawnAgent: (prompt: string) => { tabId: number; leafId: number } | null;
  /** Read the terminal scrollback tail of a managed agent's leaf. */
  readAgentOutput: (leafId: number) => string | null;
  readCache: Map<string, { size: number; hash: number }>;
  /** Active chat session id — used by tools that persist per-session state (todos). */
  getSessionId: () => string | null;
  getAbortSignal?: () => AbortSignal | undefined;
  /** The conversation's autonomy, read at each call: "ask" when absent. */
  getAutonomy?: () => import("../lib/autonomy").Autonomy;
  getHome?: () => string | null;
};

/** Fingerprint of a file's content, as `readCache` records it. */
export function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h >>> 0;
}

export function resolvePath(rawPath: string, cwd: string | null): string {
  if (rawPath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(rawPath))
    return rawPath;
  if (!cwd)
    throw new Error(
      `cannot resolve relative path "${rawPath}": no active terminal cwd. Pass an absolute path.`,
    );
  const sep = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  return cwd.endsWith(sep) ? `${cwd}${rawPath}` : `${cwd}${sep}${rawPath}`;
}
