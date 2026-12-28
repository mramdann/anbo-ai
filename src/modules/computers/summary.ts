import { collectAgentResumeLeaves } from "@/modules/agents/lib/resume";
import {
  type ThreadKey,
  type ThreadMeta,
  threadKey,
  threadTitle,
} from "@/modules/agents/lib/threadMeta";
import type { AgentSession } from "@/modules/agents/lib/types";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import type { Tab } from "@/modules/tabs/lib/useTabs";

/**
 * What a computer tells the Anbo that watches it (round 217): its workspaces
 * and their agents by name and state, nothing of what they say. Short enough
 * to send whole at every change.
 */
export type AgentState = "working" | "attention" | "ready" | "stopped";

export type SummaryAgent = {
  tabId: number;
  leafId: number;
  agent: string;
  name: string;
  title: string | null;
  state: AgentState;
};

type SummarySpace = {
  id: string;
  name: string;
  agents: SummaryAgent[];
};

export type ComputerSummary = { spaces: SummarySpace[] };

/** A computer as this one's own Rust side keeps it. */
export type Computer = {
  id: string;
  name: string;
  host: string;
  online: boolean;
  error: string | null;
  lastSeenMs: number;
  version: string | null;
  summary: ComputerSummary | null;
};

const TITLE_MAX = 120;

const STATES: readonly unknown[] = ["working", "attention", "ready", "stopped"];
const MOST_SPACES = 200;
const MOST_AGENTS = 200;

const text = (value: unknown): string =>
  typeof value === "string" ? value.slice(0, TITLE_MAX) : "";

const items = (value: unknown, most: number): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.slice(0, most).filter((x) => typeof x === "object" && x !== null)
    : [];

/**
 * A summary as another computer sent it. Its Anbo may be older, newer or not
 * well: what cannot be read is left out, and never breaks this one's sidebar.
 */
export function readSummary(value: unknown): ComputerSummary | null {
  if (typeof value !== "object" || value === null) return null;
  return {
    spaces: items((value as { spaces?: unknown }).spaces, MOST_SPACES)
      .filter((space) => typeof space.id === "string")
      .map((space) => ({
        id: space.id as string,
        name: text(space.name) || "Workspace",
        agents: items(space.agents, MOST_AGENTS)
          .filter(
            (agent) =>
              Number.isInteger(agent.tabId) && Number.isInteger(agent.leafId),
          )
          .map((agent) => ({
            tabId: agent.tabId as number,
            leafId: agent.leafId as number,
            agent: text(agent.agent),
            name: text(agent.name),
            title: text(agent.title) || null,
            state: STATES.includes(agent.state)
              ? (agent.state as AgentState)
              : "ready",
          })),
      })),
  };
}

function stateOf(session: AgentSession | undefined): AgentState {
  if (!session) return "stopped";
  if (session.phase === "attention") return "attention";
  return session.status === "working" ? "working" : "ready";
}

/** The computer's own view; private tabs stay on it. */
export function summarize(
  tabs: readonly Tab[],
  spaces: readonly SpaceMeta[],
  sessions: Record<number, AgentSession>,
  meta: Record<ThreadKey, ThreadMeta>,
  autoTitles: Record<ThreadKey, string>,
): ComputerSummary {
  return {
    spaces: spaces.map((space) => {
      const agents = new Map<number, SummaryAgent>();
      for (const tab of tabs) {
        if (tab.kind !== "terminal" || tab.private || tab.spaceId !== space.id)
          continue;
        for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
          const { agent, sessionId, pastSessionId } = leaf.resume;
          const key = threadKey(agent, sessionId ?? pastSessionId, leaf.id);
          const title = threadTitle(meta[key], autoTitles[key]);
          agents.set(leaf.id, {
            tabId: tab.id,
            leafId: leaf.id,
            agent,
            name: tab.customTitle ?? tab.agent?.name ?? agent,
            title: title ? title.slice(0, TITLE_MAX) : null,
            state: stateOf(sessions[leaf.id]),
          });
        }
        // One whose session is not known yet still runs.
        for (const session of Object.values(sessions)) {
          if (session.tabId !== tab.id || agents.has(session.leafId)) continue;
          agents.set(session.leafId, {
            tabId: tab.id,
            leafId: session.leafId,
            agent: session.agent,
            name: session.name || session.agent,
            title: null,
            state: stateOf(session),
          });
        }
      }
      return { id: space.id, name: space.name, agents: [...agents.values()] };
    }),
  };
}

/** How many agents of a computer wait for the user. */
export function waitingAt(computer: Computer): number {
  if (!computer.online) return 0;
  return (computer.summary?.spaces ?? []).reduce(
    (sum, space) =>
      sum + space.agents.filter((agent) => agent.state === "attention").length,
    0,
  );
}
