import { threadAgent } from "@/modules/terminal/lib/leafView";
import type { PaneNode } from "@/modules/terminal/lib/panes";
import {
  AGENT_LAUNCHERS,
  type AgentInstanceCount,
  type AgentLauncherId,
  accountDirVariable,
  validateAccountDir,
} from "./launcher";

export type ResumableAgentId =
  "claude" | "codex" | "antigravity" | "pi" | "opencode" | "kimi";

export type PersistedAgentResume = {
  agent: ResumableAgentId;
  command: string;
  sessionId?: string;
  sessionBinding?: "process-v1" | "explicit";
  relaunchOnRestore?: boolean;
  /** The launcher's account folder: its sessions are found and resumed there. */
  accountDir?: string;
  /**
   * The session this pane ran before its CLI quit (round 174): never resumed
   * on its own, but its thread stays readable and can be resumed by hand.
   */
  pastSessionId?: string;
  /**
   * The session this pane's thread was forked from (round 174). The CLI writes
   * the fork's own session at its first message; until then the thread reads
   * the conversation it came from.
   */
  forkedFrom?: string;
};

export type AgentResumeState = PersistedAgentResume & {
  armed?: boolean;
  discoveryStartedAt?: number;
  resumeOnStart?: boolean;
};

export type AgentResumeLeaf = {
  id: number;
  cwd?: string;
  resume: AgentResumeState;
};

const AGENT_EXIT_RESUME_GRACE_MS = 3_000;

export class AgentExitResumeGuard {
  private readonly pending = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(private readonly delayMs = AGENT_EXIT_RESUME_GRACE_MS) {}

  cancel(leafId: number): void {
    const timer = this.pending.get(leafId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.pending.delete(leafId);
  }

  /** Whether this leaf's agent exited and its grace period has not ended. */
  isPending(leafId: number): boolean {
    return this.pending.has(leafId);
  }

  schedule(
    leafId: number,
    hasReplacement: () => boolean,
    deactivate: () => void,
  ): void {
    this.cancel(leafId);
    const timer = setTimeout(() => {
      this.pending.delete(leafId);
      if (!hasReplacement()) deactivate();
    }, this.delayMs);
    this.pending.set(leafId, timer);
  }

  dispose(): void {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }
}

const EXACT_SESSION_AGENTS = new Set<ResumableAgentId>([
  "claude",
  "codex",
  "antigravity",
  "pi",
]);
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/;
// Kimi mints `session_<uuid>`, and takes that whole string back on --session.
const KIMI_SESSION_ID =
  /^session_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LONG_SESSION_SELECTOR =
  /(?:^|\s)(?:--continue|--conversation|--resume|--session|--session-file|--session-id)(?:\s|=|$)/i;
const SHELL_OPERATOR = /&&|\|\||[;&|><`]/;

function isResumableAgentId(value: unknown): value is ResumableAgentId {
  return (
    typeof value === "string" &&
    (EXACT_SESSION_AGENTS.has(value as ResumableAgentId) ||
      value === "opencode" ||
      value === "kimi")
  );
}

function canAttachSession(agent: ResumableAgentId, command: string): boolean {
  if (LONG_SESSION_SELECTOR.test(command) || SHELL_OPERATOR.test(command)) {
    return false;
  }
  if (agent === "codex" && /(?:^|\s)(?:resume|exec|e)(?:\s|$)/i.test(command)) {
    return false;
  }
  const shortSelector =
    agent === "kimi"
      ? // -S selects a session, -c continues the last one.
        /(?:^|\s)-(?:[cS]|-session)(?:\s|=|$)/
      : agent === "opencode"
        ? /(?:^|\s)-[cs](?:\s|$)/i
        : agent === "antigravity"
          ? /(?:^|\s)-c(?:\s|$)/i
          : agent === "pi"
            ? /(?:^|\s)-[crs](?:\s|$)/i
            : /(?:^|\s)-[cr](?:\s|$)/i;
  if (shortSelector.test(command)) return false;
  const nonInteractive =
    agent === "kimi"
      ? /(?:^|\s)(?:-p|--prompt|acp|web|server|rc|remote|export|fork|provider|session|login|doctor|vis|migrate|upgrade|update)(?:\s|=|$)/i
      : agent === "claude"
        ? /(?:^|\s)(?:-p|--print|--no-session-persistence|--from-pr|--bg|--background)(?:\s|=|$)/i
        : agent === "antigravity"
          ? /(?:^|\s)(?:-p|--print|--prompt)(?:\s|=|$)/i
          : agent === "pi"
            ? /(?:^|\s)(?:-p|--print|--no-session|--fork)(?:\s|=|$)/i
            : /(?:^|\s)(?:run|attach|serve|web)(?:\s|$)/i;
  return !nonInteractive.test(command);
}

export function createAgentResumeStates(
  agent: AgentLauncherId,
  command: string,
  instances: AgentInstanceCount,
  accountDir?: string,
): Array<AgentResumeState | undefined> {
  if (!isResumableAgentId(agent) || !canAttachSession(agent, command)) {
    return Array.from({ length: instances }, () => undefined);
  }
  const account = accountDirVariable(agent) ? accountDir : undefined;
  return Array.from({ length: instances }, () => ({
    agent,
    armed: false,
    command,
    discoveryStartedAt: Date.now(),
    relaunchOnRestore: true,
    ...(account && { accountDir: account }),
  }));
}

export function shouldPinAgentSession(
  agent: string,
): agent is ResumableAgentId {
  return isResumableAgentId(agent);
}

/**
 * Which CLIs a plain terminal may be adopted into the resume lifecycle as.
 *
 * Written as an exhaustive record rather than a switch on purpose: a newly
 * supported agent stops the build here until someone answers for it, instead
 * of being silently left out while the terminal still recognises the CLI and
 * the tab quietly loses its resume. Pi stays out deliberately, as ANBO.md
 * records -- it has exact resume from the launcher, not from adoption.
 */
const MANUAL_ADOPTION: Record<ResumableAgentId, boolean> = {
  claude: true,
  codex: true,
  antigravity: true,
  opencode: true,
  kimi: true,
  pi: false,
};

/**
 * Resume for a CLI the user started by hand rather than from the launcher.
 *
 * Only the program is taken from the registry, never the launcher's flags: a
 * hand-started agent should come back the way its owner ran it, not with an
 * opinion it never asked for, such as Kimi's `--auto` approval mode. The
 * built-in commands are plain enough for the first word to be that program.
 */
export function createManualAgentResumeState(
  agent: string,
  discoveryStartedAt: number,
): AgentResumeState | undefined {
  if (!isResumableAgentId(agent) || !MANUAL_ADOPTION[agent]) return undefined;
  const command = AGENT_LAUNCHERS.find(
    (launcher) => launcher.id === agent,
  )?.defaultCommand.split(/\s+/)[0];
  if (!command || !canAttachSession(agent, command)) return undefined;
  return {
    agent,
    command,
    armed: false,
    discoveryStartedAt,
    relaunchOnRestore: true,
  };
}

export function createAgentRestoreFallback(
  agent: AgentLauncherId,
): AgentResumeState | undefined {
  if (!isResumableAgentId(agent)) return undefined;
  const command = AGENT_LAUNCHERS.find(
    (launcher) => launcher.id === agent,
  )?.defaultCommand;
  if (!command || !canAttachSession(agent, command)) return undefined;
  return {
    agent,
    command,
    armed: true,
    relaunchOnRestore: true,
    resumeOnStart: true,
  };
}

export function normalizePersistedAgentResume(
  value: unknown,
): PersistedAgentResume | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!isResumableAgentId(candidate.agent)) return undefined;
  if (
    typeof candidate.command !== "string" ||
    !candidate.command.trim() ||
    candidate.command.length > 256 ||
    CONTROL_CHARACTERS.test(candidate.command)
  ) {
    return undefined;
  }
  const command = candidate.command.trim();
  if (!canAttachSession(candidate.agent, command)) return undefined;
  const idPattern =
    candidate.agent === "opencode"
      ? OPENCODE_SESSION_ID
      : candidate.agent === "kimi"
        ? KIMI_SESSION_ID
        : UUID;
  let sessionId: string | undefined;
  if (candidate.sessionId !== undefined) {
    if (
      typeof candidate.sessionId !== "string" ||
      !idPattern.test(candidate.sessionId)
    ) {
      return undefined;
    }
    sessionId = candidate.sessionId;
  }
  const relaunchOnRestore = candidate.relaunchOnRestore === true;
  const sessionBinding =
    candidate.agent === "antigravity" &&
    sessionId &&
    (candidate.sessionBinding === "process-v1" ||
      candidate.sessionBinding === "explicit")
      ? candidate.sessionBinding
      : undefined;
  const account = validateAccountDir(candidate.accountDir);
  const accountDir =
    account.ok && accountDirVariable(candidate.agent) ? account.dir : undefined;
  const pastSessionId =
    !sessionId &&
    threadAgent({ agent: candidate.agent, command }) &&
    typeof candidate.pastSessionId === "string" &&
    idPattern.test(candidate.pastSessionId)
      ? candidate.pastSessionId
      : undefined;
  const forkedFrom =
    !sessionId &&
    !pastSessionId &&
    (candidate.agent === "claude" || candidate.agent === "codex") &&
    typeof candidate.forkedFrom === "string" &&
    UUID.test(candidate.forkedFrom)
      ? candidate.forkedFrom
      : undefined;
  return {
    agent: candidate.agent,
    command,
    ...(sessionId && { sessionId }),
    ...(pastSessionId && { pastSessionId }),
    ...(forkedFrom && { forkedFrom }),
    ...(sessionBinding && { sessionBinding }),
    ...(relaunchOnRestore && { relaunchOnRestore: true }),
    ...(accountDir && { accountDir }),
  };
}

export function buildAgentLaunchCommand(
  _resume: PersistedAgentResume | undefined,
  fallbackCommand: string,
): string {
  return fallbackCommand;
}

export function buildAgentResumeCommand(
  resume: PersistedAgentResume,
): string | null {
  if (isUnverifiedAgentResume(resume)) return null;
  switch (resume.agent) {
    case "claude":
      return resume.sessionId
        ? `${resume.command} --resume ${resume.sessionId}`
        : null;
    case "codex":
      return resume.sessionId
        ? `${resume.command} resume ${resume.sessionId}`
        : null;
    case "antigravity":
      return resume.sessionId
        ? `${resume.command} --conversation ${resume.sessionId}`
        : null;
    case "pi":
      return resume.sessionId
        ? `${resume.command} --session ${resume.sessionId}`
        : null;
    case "opencode":
      return resume.sessionId
        ? `${resume.command} --session ${resume.sessionId}`
        : null;
    case "kimi":
      return resume.sessionId
        ? `${resume.command} --session ${resume.sessionId}`
        : null;
  }
}

/**
 * The CLI's own fork of `sessionId` (round 174): a new session that starts
 * with that one's conversation. Claude Code and Codex only.
 */
export function buildAgentForkCommand(
  agent: ResumableAgentId,
  command: string,
  sessionId: string,
): string | null {
  if (!UUID.test(sessionId)) return null;
  if (agent === "claude")
    return `${command} --resume ${sessionId} --fork-session`;
  if (agent === "codex") return `${command} fork ${sessionId}`;
  return null;
}

export function buildAgentRestoreCommand(
  resume: PersistedAgentResume,
): string | null {
  if (isUnverifiedAgentResume(resume)) return null;
  return (
    buildAgentResumeCommand(resume) ??
    // A fork whose own session was never found starts as that fork again,
    // not as a new conversation that could take another pane's session.
    (resume.forkedFrom && !resume.sessionId
      ? buildAgentForkCommand(resume.agent, resume.command, resume.forkedFrom)
      : null) ??
    (resume.relaunchOnRestore ? resume.command : null)
  );
}

/** How sure Anbo is that a session it found is the pane's: Antigravity's is
 *  read from the pane's own process. */
export function sessionBindingOf(
  agent: ResumableAgentId,
): PersistedAgentResume["sessionBinding"] {
  return agent === "antigravity" ? "process-v1" : undefined;
}

export function isUnverifiedAgentResume(resume: PersistedAgentResume): boolean {
  return (
    resume.agent === "antigravity" &&
    !!resume.sessionId &&
    resume.sessionBinding !== "process-v1" &&
    resume.sessionBinding !== "explicit"
  );
}

/** CLIs whose usage Anbo reads: from the transcript (Claude, Codex) or from
 *  the session's database (OpenCode, Antigravity). */
export const USAGE_AGENTS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "opencode",
  "antigravity",
]);

export function collectAgentResumeLeaves(tree: PaneNode): AgentResumeLeaf[] {
  if (tree.kind === "leaf") {
    return tree.agentResume
      ? [{ id: tree.id, cwd: tree.cwd, resume: tree.agentResume }]
      : [];
  }
  return tree.children.flatMap(collectAgentResumeLeaves);
}

/**
 * Lazy resume-on-reopen rule. On reopen every restored terminal tab comes back
 * cold; only the tab in the workspace the user is currently viewing should be
 * warmed (warming is what brings its agents back). Background workspaces stay
 * cold until the user opens them, so a full restore no longer floods the Windows
 * resource guard — the behaviour that used to leave some workspaces, especially
 * the one active on reopen, as a bare shell. True only for a cold agent terminal
 * tab whose workspace is the active one.
 */
export function shouldWarmAgentTabOnReopen(
  tab: {
    kind: string;
    cold?: boolean;
    spaceId?: string | null;
    paneTree: PaneNode;
  },
  activeSpaceId: string | null | undefined,
): boolean {
  if (tab.kind !== "terminal" || !tab.cold) return false;
  if (!activeSpaceId || tab.spaceId !== activeSpaceId) return false;
  return collectAgentResumeLeaves(tab.paneTree).some(
    ({ resume }) => resume.resumeOnStart,
  );
}
