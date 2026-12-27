import type { Tab } from "@/modules/tabs/lib/useTabs";
import { isLeaf, leafIds, type PaneNode } from "@/modules/terminal/lib/panes";

function keptTree(
  node: PaneNode,
  outlived: (leafId: number) => boolean,
): PaneNode {
  if (!isLeaf(node)) {
    return {
      ...node,
      children: node.children.map((child) => keptTree(child, outlived)),
    };
  }
  if (!node.agentResume?.resumeOnStart || !outlived(node.id)) return node;
  // Its agent never stopped: starting it again would type into it.
  const { resumeOnStart: _asked, ...agentResume } = node.agentResume;
  return { ...node, agentResume };
}

/**
 * Restored tabs after the page died while its terminals ran on: one that holds
 * such a terminal is awake and takes it over, the others come back as after a
 * start of Anbo.
 */
export function wakeOutlivedTabs(
  tabs: readonly Tab[],
  outlived: (leafId: number) => boolean,
): Tab[] {
  return tabs.map((tab) => {
    if (tab.kind !== "terminal" || !leafIds(tab.paneTree).some(outlived)) {
      return tab;
    }
    const { cold: _asleep, ...awake } = tab;
    return { ...awake, paneTree: keptTree(tab.paneTree, outlived) };
  });
}
