import { showsAgentNow } from "./agentShown";
import type { Tab } from "./useTabs";

/**
 * The label shown on a tab. Non-terminal tabs use their stored title; terminal
 * tabs prefer a user-set custom name, then their agent's callsign while they
 * stand for it (`showsAgent`), then the last segment of the cwd. What stays on
 * screen passes `useShowsAgent`, or it would keep the name it first drew.
 */
export function labelFor(t: Tab, asAgent = showsAgentNow(t)): string {
  if (t.kind === "editor") return t.title;
  if (t.kind === "browser") return t.title;
  if (t.kind === "markdown") return t.title;
  if (t.kind === "ai-diff") return t.title;
  if (t.kind === "git-diff") return t.title;
  if (t.kind === "git-history") return t.title;
  if (t.kind === "git-commit-file") return t.title;
  if (t.customTitle) return t.customTitle;
  if (asAgent && t.agent) return t.agent.name;
  if (!t.cwd) return t.title;
  const parts = t.cwd.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "/";
}

/**
 * The name an agent in this tab goes by. It keeps its callsign after it has
 * ended, so one started there again has the name and id it had.
 */
export function agentLabelFor(t: Tab): string {
  return labelFor(t, true);
}
