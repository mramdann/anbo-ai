export const AGENT_LAUNCHERS = [
  {
    id: "claude",
    icon: "claude",
    label: "Claude",
    defaultCommand: "claude",
    custom: false,
    hidden: false,
  },
  {
    id: "codex",
    icon: "codex",
    label: "Codex",
    defaultCommand: "codex",
    custom: false,
    hidden: false,
  },
  {
    id: "antigravity",
    icon: "antigravity",
    label: "Antigravity",
    defaultCommand: "agy",
    custom: false,
    hidden: false,
  },
  {
    id: "pi",
    icon: "pi",
    label: "Pi",
    defaultCommand: "pi",
    custom: false,
    hidden: false,
  },
  {
    id: "opencode",
    icon: "opencode",
    label: "OpenCode",
    defaultCommand: "opencode",
    custom: false,
    hidden: false,
  },
  {
    id: "kimi",
    icon: "kimi",
    label: "Kimi",
    defaultCommand: "kimi --auto",
    custom: false,
    hidden: false,
  },
  {
    id: "grok",
    icon: "grok",
    label: "Grok",
    defaultCommand: "grok",
    custom: false,
    hidden: false,
  },
] as const;

export type BuiltInAgentLauncherId = (typeof AGENT_LAUNCHERS)[number]["id"];
export const CUSTOM_CLI_AGENT_ICONS = [
  "robot",
  "claude",
  "codex",
  "antigravity",
  "pi",
  "opencode",
  "kimi",
  "grok",
] as const;
export type CustomCliAgentIcon = (typeof CUSTOM_CLI_AGENT_ICONS)[number];
export type CustomCliAgentId = `custom:${string}`;
export type AgentLauncherId = BuiltInAgentLauncherId | CustomCliAgentId;
export type AgentInstanceCount = 1 | 2 | 3 | 4;
export type AgentLaunchCommands = Record<BuiltInAgentLauncherId, string>;

export type CustomCliAgent = {
  id: CustomCliAgentId;
  icon: CustomCliAgentIcon;
  name: string;
  command: string;
  /**
   * Whether to install Anbo's MCP server when this agent launches.
   *
   * Which CLI's wiring to use is read from the icon, not asked for twice: a
   * custom launcher is nearly always one of the known CLIs behind a different
   * command, and picking its icon has already said which one.
   */
  mcp?: boolean;
  /**
   * Claude or Codex only: the folder this launcher's CLI keeps its sign-in and
   * sessions in (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), so a second account runs
   * beside the default one without signing it out. Local workspaces only.
   */
  accountDir?: string;
};

export type AgentLauncher = {
  id: AgentLauncherId;
  icon: CustomCliAgentIcon;
  label: string;
  defaultCommand: string;
  custom: boolean;
  /** Kept known, but not offered in the launcher picker. */
  hidden?: boolean;
};

export type AgentLaunchRequest = {
  agent: AgentLauncherId;
  command: string;
  instances: AgentInstanceCount;
  /** Opens this earlier session again with the CLI's own resume (round 174). */
  resumeSessionId?: string;
  /** Starts a new session that goes on from this one: the CLI's own fork. */
  forkSessionId?: string;
  /** Each agent in its own worktree on a branch `anbo/<name>` (round 176). */
  worktree?: boolean;
};

export const MAX_PARALLEL_OPENCODE_AGENTS = 2;

export function canLaunchAgentRequest(
  request: AgentLaunchRequest,
  runningAgents: readonly string[],
): boolean {
  if (request.agent !== "opencode") return true;
  const runningOpenCode = runningAgents.filter(
    (agent) => agent === "opencode",
  ).length;
  return runningOpenCode + request.instances <= MAX_PARALLEL_OPENCODE_AGENTS;
}

export const DEFAULT_AGENT_LAUNCH_COMMANDS: AgentLaunchCommands =
  Object.fromEntries(
    AGENT_LAUNCHERS.map((agent) => [agent.id, agent.defaultCommand]),
  ) as AgentLaunchCommands;

const MAX_AGENT_COMMAND_LENGTH = 256;
const MAX_CUSTOM_AGENT_NAME_LENGTH = 64;
const MAX_CUSTOM_CLI_AGENTS = 32;
const CUSTOM_AGENT_ID = /^custom:[a-z0-9][a-z0-9-]{0,63}$/;
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const MAX_ACCOUNT_DIR_LENGTH = 260;

/** The variable that points a CLI at another account's folder, if it has one. */
export function accountDirVariable(
  agent: string,
): "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | null {
  if (agent === "claude") return "CLAUDE_CONFIG_DIR";
  if (agent === "codex") return "CODEX_HOME";
  return null;
}

export function validateAccountDir(
  value: unknown,
): { ok: true; dir: string | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null)
    return { ok: true, dir: undefined };
  if (typeof value !== "string")
    return { ok: false, error: "Account folder must be text" };
  const dir = value.trim();
  if (!dir) return { ok: true, dir: undefined };
  if (dir.length > MAX_ACCOUNT_DIR_LENGTH)
    return { ok: false, error: "Account folder path is too long" };
  if (CONTROL_CHARACTERS.test(dir))
    return {
      ok: false,
      error: "Account folder cannot contain control characters",
    };
  if (!ABSOLUTE_PATH.test(dir))
    return {
      ok: false,
      error:
        "Account folder must be a full path, like C:\\Users\\you\\.claude-work",
    };
  return { ok: true, dir };
}
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function normalizeCustomCliAgentIcon(
  value: unknown,
): CustomCliAgentIcon | undefined {
  if (value === "gemini") return "antigravity";
  return typeof value === "string" &&
    (CUSTOM_CLI_AGENT_ICONS as readonly string[]).includes(value)
    ? (value as CustomCliAgentIcon)
    : undefined;
}

export type AgentCommandValidation =
  | { ok: true; command: string }
  | { ok: false; error: string };

export function validateAgentLaunchCommand(
  value: unknown,
): AgentCommandValidation {
  if (typeof value !== "string") {
    return { ok: false, error: "Enter a start command." };
  }
  const command = value.trim();
  if (!command) return { ok: false, error: "Enter a start command." };
  if (command.length > MAX_AGENT_COMMAND_LENGTH) {
    return {
      ok: false,
      error: `Keep the command under ${MAX_AGENT_COMMAND_LENGTH} characters.`,
    };
  }
  if (CONTROL_CHARACTERS.test(command)) {
    return { ok: false, error: "Use a single-line command." };
  }
  return { ok: true, command };
}

export function normalizeAgentLaunchCommands(
  value: unknown,
): AgentLaunchCommands {
  const stored =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    AGENT_LAUNCHERS.map((agent) => {
      const result = validateAgentLaunchCommand(stored[agent.id]);
      return [
        agent.id,
        result.ok ? result.command : agent.defaultCommand,
      ] as const;
    }),
  ) as AgentLaunchCommands;
}

export type CustomAgentNameValidation =
  | { ok: true; name: string }
  | { ok: false; error: string };

export function validateCustomCliAgentName(
  value: unknown,
  existing: readonly CustomCliAgent[] = [],
  currentId?: string,
): CustomAgentNameValidation {
  if (typeof value !== "string") {
    return { ok: false, error: "Enter an agent name." };
  }
  const name = value.trim();
  if (!name) return { ok: false, error: "Enter an agent name." };
  if (name.length > MAX_CUSTOM_AGENT_NAME_LENGTH) {
    return {
      ok: false,
      error: `Keep the name under ${MAX_CUSTOM_AGENT_NAME_LENGTH} characters.`,
    };
  }
  if (CONTROL_CHARACTERS.test(name)) {
    return { ok: false, error: "Use a single-line name." };
  }
  const folded = name.toLocaleLowerCase();
  if (
    AGENT_LAUNCHERS.some(
      (agent) =>
        agent.id.toLocaleLowerCase() === folded ||
        agent.label.toLocaleLowerCase() === folded,
    )
  ) {
    return { ok: false, error: "That name belongs to a built-in agent." };
  }
  if (
    existing.some(
      (agent) =>
        agent.id !== currentId && agent.name.toLocaleLowerCase() === folded,
    )
  ) {
    return { ok: false, error: "An agent with that name already exists." };
  }
  return { ok: true, name };
}

export function newCustomCliAgentId(): CustomCliAgentId {
  return `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizeCustomCliAgents(value: unknown): CustomCliAgent[] {
  if (!Array.isArray(value)) return [];
  const result: CustomCliAgent[] = [];
  const ids = new Set<string>();
  for (const candidate of value) {
    if (result.length >= MAX_CUSTOM_CLI_AGENTS) break;
    if (typeof candidate !== "object" || candidate === null) continue;
    const stored = candidate as Record<string, unknown>;
    if (
      typeof stored.id !== "string" ||
      !CUSTOM_AGENT_ID.test(stored.id) ||
      ids.has(stored.id)
    ) {
      continue;
    }
    const name = validateCustomCliAgentName(stored.name, result);
    const command = validateAgentLaunchCommand(stored.command);
    if (!name.ok || !command.ok) continue;
    ids.add(stored.id);
    const icon = normalizeCustomCliAgentIcon(stored.icon);
    const mcp = stored.mcp === true;
    const account = validateAccountDir(stored.accountDir);
    const accountDir =
      account.ok && accountDirVariable(icon ?? "robot")
        ? account.dir
        : undefined;
    result.push({
      id: stored.id as CustomCliAgentId,
      icon: icon ?? "robot",
      name: name.name,
      command: command.command,
      ...(mcp ? { mcp } : {}),
      ...(accountDir ? { accountDir } : {}),
    });
  }
  return result;
}

export function isBuiltInAgentLauncherId(
  id: string,
): id is BuiltInAgentLauncherId {
  return AGENT_LAUNCHERS.some((agent) => agent.id === id);
}

/**
 * The CLI a launcher's sessions resume as: a built-in launcher's own, or the
 * one a custom launcher's icon names, so its own command and flags come back.
 */
export function launcherResumeAgent(
  launcher: Pick<AgentLauncher, "id" | "icon">,
): AgentLauncherId {
  if (isBuiltInAgentLauncherId(launcher.id)) return launcher.id;
  return isBuiltInAgentLauncherId(launcher.icon) ? launcher.icon : launcher.id;
}

export function getAgentLaunchers(
  customAgents: readonly CustomCliAgent[],
): AgentLauncher[] {
  return [
    ...AGENT_LAUNCHERS,
    ...normalizeCustomCliAgents(customAgents).map((agent) => ({
      id: agent.id,
      icon: agent.icon,
      label: agent.name,
      defaultCommand: agent.command,
      custom: true,
    })),
  ];
}

/**
 * The launchers the picker offers.
 *
 * Separate from getAgentLaunchers on purpose: hiding a CLI must not make it
 * unrecognisable. A tab, a saved command or a running agent from a hidden
 * launcher still has to resolve its name and icon, and a caller that names
 * itself one still has to get its own brand rather than the generic robot.
 * Hiding is about what is on the menu, not about what Anbo understands.
 */
export function getOfferedAgentLaunchers(
  customAgents: readonly CustomCliAgent[],
): AgentLauncher[] {
  return getAgentLaunchers(customAgents).filter((agent) => !agent.hidden);
}

export function findAgentLauncher(
  id: string,
  customAgents: readonly CustomCliAgent[] = [],
): AgentLauncher | undefined {
  return getAgentLaunchers(customAgents).find((agent) => agent.id === id);
}

/**
 * The command a launcher would run right now: a built-in follows the user's
 * saved edit, a custom launcher is its own command. This is what decides
 * whether the CLI behind it is installed, so it reads the persisted value
 * rather than whatever is half-typed in the command box.
 */
export function configuredAgentLaunchCommand(
  launcher: AgentLauncher,
  commands: AgentLaunchCommands,
): string {
  return isBuiltInAgentLauncherId(launcher.id)
    ? commands[launcher.id]
    : launcher.defaultCommand;
}

export function configuredAgentLaunchRequest(
  id: string,
  commands: AgentLaunchCommands,
  customAgents: readonly CustomCliAgent[],
): AgentLaunchRequest | null {
  const requested = id.trim();
  const launchers = getAgentLaunchers(customAgents);
  const launcher =
    launchers.find((candidate) => candidate.id === requested) ??
    launchers.find(
      (candidate) =>
        candidate.label.toLocaleLowerCase() === requested.toLocaleLowerCase(),
    );
  if (!launcher) return null;
  const configuredCommand = isBuiltInAgentLauncherId(launcher.id)
    ? commands[launcher.id]
    : launcher.defaultCommand;
  const command = validateAgentLaunchCommand(configuredCommand);
  return command.ok
    ? { agent: launcher.id, command: command.command, instances: 1 }
    : null;
}

/** Codex's own setting for its check for a newer version at start. */
const CODEX_UPDATE_CHECK_OFF = "-c check_for_update_on_startup=false";

/**
 * The command agent_spawn runs: Codex starts without its "Update available"
 * question, which waits for an answer the spawning agent must not give, and
 * which no Anbo tool can end the agent from (round 66, R66-1). Every other
 * command, a Codex command that sets the key itself, and one the setting
 * would take past the length a launch command may have, stays as it is.
 */
export function spawnedAgentCommand(command: string): string {
  const program = command.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  const codex = /^(?:.*[\\/])?codex(?:\.(?:exe|cmd|ps1))?$/.test(program);
  if (!codex || command.includes("check_for_update_on_startup")) {
    return command;
  }
  const quiet = `${command.trim()} ${CODEX_UPDATE_CHECK_OFF}`;
  return quiet.length > MAX_AGENT_COMMAND_LENGTH ? command : quiet;
}
