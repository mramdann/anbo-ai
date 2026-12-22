import type {
  DockviewApi,
  DockviewGroupPanel,
  IDockviewPanel,
} from "dockview-react";

/** The tab each panel of the dock shows. */
type PanelFronts = Map<DockviewGroupPanel, IDockviewPanel>;

export function panelFronts(api: Pick<DockviewApi, "groups">): PanelFronts {
  const fronts: PanelFronts = new Map();
  for (const group of api.groups) {
    if (group.activePanel) fronts.set(group, group.activePanel);
  }
  return fronts;
}

/** Puts every panel back on the tab it showed. Dockview brings a tab it moves
 * to the front, so sorting a strip after an agent opened or closed a tab
 * changed what a panel showed under the user, also one they were not in. A tab
 * that is gone, or now in another panel, gives way. */
export function restorePanelFronts(
  api: Pick<DockviewApi, "groups">,
  fronts: PanelFronts,
): void {
  for (const [group, front] of fronts) {
    if (
      group.activePanel !== front &&
      api.groups.includes(group) &&
      group.panels.includes(front)
    ) {
      group.model.openPanel(front, { skipSetGroupActive: true });
    }
  }
}

/** The tabs of a panel in the order they should come into view once `closing`
 * goes: the one the user saw last, then the nearest in the strip. Dockview's
 * own order starts with the tab added last, seen or not. */
export function panelsAfterClose<T>(
  strip: readonly T[],
  closing: T,
  seenAt: (panel: T) => number,
): T[] {
  const at = strip.indexOf(closing);
  const distance = (panel: T) => {
    const from = strip.indexOf(panel) - at;
    return from < 0 ? -from - 0.5 : from;
  };
  return strip
    .filter((panel) => panel !== closing)
    .sort((a, b) => seenAt(b) - seenAt(a) || distance(a) - distance(b));
}

type Next = (tabId: number) => readonly number[];
let dock: { spaceId: string; next: Next } | null = null;

/** The shown workspace's dock says which tabs may take a closing tab's place:
 * those of its own panel first, then what the other panels show already. */
export function registerPanelNext(spaceId: string, next: Next): () => void {
  const entry = { spaceId, next };
  dock = entry;
  return () => {
    if (dock === entry) dock = null;
  };
}

/** The tab in use after `closingId` goes, by the shown dock. The next tab of
 * the whole list, which knows no panels, was often one of another panel:
 * closing a page then changed the terminal or editor beside it. Null for a
 * workspace that is not shown. */
export function nextInPanel(
  tabs: readonly { id: number; spaceId: string }[],
  closingId: number,
): number | null {
  const closing = tabs.find((tab) => tab.id === closingId);
  if (!closing || dock?.spaceId !== closing.spaceId) return null;
  return (
    dock
      .next(closingId)
      .find(
        (id) =>
          id !== closingId &&
          tabs.some((tab) => tab.id === id && tab.spaceId === closing.spaceId),
      ) ?? null
  );
}
