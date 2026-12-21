import { collectAgentResumeLeaves } from "@/modules/agents/lib/resume";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import { threadAgent } from "@/modules/terminal/lib/leafView";
import type { RemoteSpace, RemoteThread } from "./appHooks";

/**
 * The computer's workspaces and agent threads as a paired device sees them
 * (round 180), worked out by the host from App's tabs. Apart from App, so
 * its bundle carries none of it.
 */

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
        if (!threadAgent(leaf.resume)) return [];
        const agent = leaf.resume.agent;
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
