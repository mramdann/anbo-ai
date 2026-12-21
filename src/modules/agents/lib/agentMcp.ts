import { invoke } from "@tauri-apps/api/core";
import { quoteShellArg } from "@/lib/shellQuote";
import { claudeStatuslineSettings } from "./claudeStatusline";
import {
  type AgentLauncherId,
  accountDirVariable,
  type CustomCliAgent,
  isBuiltInAgentLauncherId,
} from "./launcher";

const MCP_AGENT_IDS = [
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "kimi",
] as const;

export type McpAgentId = (typeof MCP_AGENT_IDS)[number];
export type AgentMcpEnabled = Record<McpAgentId, boolean>;

export const DEFAULT_AGENT_MCP_ENABLED: AgentMcpEnabled = {
  claude: true,
  codex: true,
  antigravity: true,
  opencode: true,
  kimi: true,
};

export function isMcpAgentId(agent: string): agent is McpAgentId {
  return (MCP_AGENT_IDS as readonly string[]).includes(agent);
}

export function normalizeAgentMcpEnabled(value: unknown): AgentMcpEnabled {
  const stored =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    MCP_AGENT_IDS.map((agent) => [
      agent,
      typeof stored[agent] === "boolean"
        ? stored[agent]
        : DEFAULT_AGENT_MCP_ENABLED[agent],
    ]),
  ) as AgentMcpEnabled;
}

/**
 * Which CLI's MCP wiring a launch should use, if any.
 *
 * A built-in answers for itself, subject to its own toggle. A custom launcher
 * answers with the flavour it was configured with, so a wrapper around Claude
 * gets Claude's wiring without Anbo having to parse its command line.
 */
/**
 * The MCP wiring an icon implies, if any.
 *
 * A custom launcher picks the icon of the CLI it actually runs, so that choice
 * already answers which wiring it needs. Asking again in a second control would
 * only let the two disagree.
 */
export function mcpFlavourForIcon(icon: string): McpAgentId | null {
  return isMcpAgentId(icon) ? icon : null;
}

export function agentMcpFlavour(
  agent: AgentLauncherId,
  enabled: AgentMcpEnabled,
  customAgents: readonly CustomCliAgent[],
): McpAgentId | null {
  if (isMcpAgentId(agent)) return enabled[agent] ? agent : null;
  const custom = customAgents.find((candidate) => candidate.id === agent);
  if (!custom?.mcp) return null;
  return mcpFlavourForIcon(custom.icon);
}

/**
 * The MCP wiring a resumed agent gets. The launcher that started its tab
 * decides, as it did at launch: a custom launcher by its own switch, a
 * built-in launcher or a CLI started by hand by that CLI's switch.
 */
export function resumeMcpFlavour(
  launcherId: AgentLauncherId | undefined,
  resumeAgent: string,
  enabled: AgentMcpEnabled,
  customAgents: readonly CustomCliAgent[],
): { agent: McpAgentId; enabled: boolean } | null {
  if (launcherId !== undefined && !isBuiltInAgentLauncherId(launcherId)) {
    const flavour = agentMcpFlavour(launcherId, enabled, customAgents);
    return flavour !== null && flavour === resumeAgent
      ? { agent: flavour, enabled: true }
      : null;
  }
  return isMcpAgentId(resumeAgent)
    ? { agent: resumeAgent, enabled: enabled[resumeAgent] }
    : null;
}

function workspaceFile(root: string, ...parts: string[]): string {
  const separator = root.includes("\\") ? "\\" : "/";
  return [root.replace(/[\\/]+$/, ""), ...parts].join(separator);
}

/** What a local launch asks this machine before it is wired. */
export type AgentMcpExtras = {
  /** Claude only: the settings file whose statusline also reports the plan
   *  limits to Anbo (`anbo_claude_statusline`). */
  claudeSettings?: string | null;
  /** OpenCode only: its sessions share one server in the background (2.x). */
  sharedServer?: boolean;
};

export async function agentMcpExtras(
  agent: AgentLauncherId,
  command: string,
  workspaceRoot: string,
  accountDir: string | undefined,
): Promise<AgentMcpExtras> {
  if (agent === "claude")
    return {
      claudeSettings: await claudeStatuslineSettings(workspaceRoot, accountDir),
    };
  if (agent === "opencode")
    return {
      sharedServer: await invoke<boolean>("opencode_shares_a_server", {
        command,
      }).catch(() => false),
    };
  return {};
}

/**
 * Add only the runtime wiring required by agents whose project-local MCP file
 * is loaded through a CLI option/environment variable. The persisted start
 * command remains untouched so resume metadata never accumulates injections.
 */
/**
 * Starts the CLI with its account folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`).
 * Runs after withAgentMcpRuntime, which leaves a compound command alone.
 */
export function withAgentAccount(
  agent: string,
  command: string,
  accountDir: string | undefined,
  localWindows: boolean,
): string {
  const variable = accountDirVariable(agent);
  if (!variable || !accountDir) return command;
  const quoted = quoteShellArg(accountDir, localWindows);
  return localWindows
    ? `$env:${variable}=${quoted}; ${command}`
    : `${variable}=${quoted} ${command}`;
}

export function withAgentMcpRuntime(
  agent: AgentLauncherId,
  command: string,
  workspaceRoot: string,
  localWindows: boolean,
  { claudeSettings, sharedServer }: AgentMcpExtras = {},
): string {
  // A compound custom command may hand control to a wrapper or a second
  // executable. Appending CLI options would change its meaning.
  if (/&&|\|\||[;&|><`]/.test(command)) return command;
  if (agent === "claude") {
    let wired = /(?:^|\s)--mcp-config(?:\s|=|$)/i.test(command)
      ? command
      : `${command} --mcp-config .claude/anbo-mcp.json`;
    // A launcher that brings its own settings keeps them as they are.
    if (claudeSettings && !/(?:^|\s)--settings(?:\s|=|$)/i.test(command))
      wired += ` --settings ${quoteShellArg(claudeSettings, localWindows)}`;
    return wired;
  }
  if (agent === "opencode") {
    if (/(?:^|\s)(?:\$env:|export\s+)?OPENCODE_CONFIG\s*=/i.test(command)) {
      return command;
    }
    const config = workspaceFile(workspaceRoot, ".opencode", "anbo-mcp.json");
    const quoted = quoteShellArg(config, localWindows);
    // The server in the background read its configuration long ago: a tab with
    // Anbo's MCP file needs a server of its own, which ends with it.
    const wired =
      sharedServer && !/\s--(?:standalone|server)(?:\s|=|$)/.test(command)
        ? `${command} --standalone`
        : command;
    return localWindows
      ? `$env:OPENCODE_CONFIG=${quoted}; ${wired}`
      : `OPENCODE_CONFIG=${quoted} ${wired}`;
  }
  return command;
}
