import { collectAgentResumeLeaves } from "@/modules/agents/lib/resume";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { AgentViewMode } from "@/modules/settings/store";
import { showsThread, useLeafView } from "@/modules/terminal/lib/leafView";
import type { Tab } from "./useTabs";

/**
 * Whether a tab stands for its agent: its logo and callsign. Once the agent
 * has ended the tab is a terminal again and looks like one, except while a
 * pane of it shows that agent's thread instead of the terminal.
 */
export function showsAgent(
  tab: Tab,
  mode: AgentViewMode,
  terminalLeaves: Readonly<Record<number, true>> = {},
): boolean {
  if (tab.kind !== "terminal" || !tab.agent) return false;
  if (!tab.agentEnded) return true;
  return collectAgentResumeLeaves(tab.paneTree).some(({ id, resume }) =>
    showsThread(mode, resume, !!tab.private, !!terminalLeaves[id]),
  );
}

/** `showsAgent` by what this window shows now. */
export function showsAgentNow(tab: Tab): boolean {
  return showsAgent(
    tab,
    usePreferencesStore.getState().agentView,
    useLeafView.getState().terminalLeaves,
  );
}

export function useShowsAgent(tab: Tab | undefined): boolean {
  const mode = usePreferencesStore((state) => state.agentView);
  return useLeafView((state) =>
    tab ? showsAgent(tab, mode, state.terminalLeaves) : false,
  );
}
