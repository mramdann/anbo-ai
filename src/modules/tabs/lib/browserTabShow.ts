/** Why a browser tab did not come to the front of its panel: it shares the
 * panel with the terminal or editor the user is working in (`in-use`), or the
 * shown layout lacks it. */
export type BrowserTabShowOutcome = "shown" | "in-use" | "missing";
type Show = (tabId: number) => BrowserTabShowOutcome;

/** How a tab an agent chose to show the user comes forward in its panel
 * (`browser_show`). This is the only way an agent changes the tab in front:
 * what a panel shows is the user's, whoever drives the tab, so agents open,
 * click and capture behind it. With three agents in one workspace their
 * clicks and new tabs took the panel 20 times in 11 s from a user who was
 * watching one of them (round 201).
 *
 * A panel the user is not in reveals the tab without taking the keyboard; the
 * one in use changes only from one page to another, so a terminal or editor
 * the user is typing in stays. */
export function planBrowserTabShow(panel: {
  found: boolean;
  front: boolean;
  groupInUse: boolean;
  pageInFront: boolean;
}): { outcome: BrowserTabShowOutcome; step: "none" | "reveal" | "select" } {
  if (!panel.found) return { outcome: "missing", step: "none" };
  if (panel.front) return { outcome: "shown", step: "none" };
  if (!panel.groupInUse) return { outcome: "shown", step: "reveal" };
  return panel.pageInFront
    ? { outcome: "shown", step: "select" }
    : { outcome: "in-use", step: "none" };
}

const inPageListeners = new Set<(tabId: number) => void>();

/** The keyboard went into a tab's web page: a page of the embedded browser,
 * as WebView2 says when the user goes into one, or the page a docked Chrome
 * or Edge shows, as the dock's foreground watch says. An agent's click or
 * fill says neither, and nothing of the page's keys or presses reaches the
 * shell's document. */
export function noteUserInPage(tabId: number): void {
  for (const listener of inPageListeners) listener(tabId);
}

export function subscribeUserInPage(
  listener: (tabId: number) => void,
): () => void {
  inPageListeners.add(listener);
  return () => {
    inPageListeners.delete(listener);
  };
}

const leftPageListeners = new Set<(tabId: number) => void>();

/** The tab's page is none the user can be in any more: it went out of view,
 * or they went on from a docked page into another program. */
export function noteUserLeftPage(tabId: number): void {
  for (const listener of leftPageListeners) listener(tabId);
}

export function subscribeUserLeftPage(
  listener: (tabId: number) => void,
): () => void {
  leftPageListeners.add(listener);
  return () => {
    leftPageListeners.delete(listener);
  };
}

const pageKeyboards = new Map<number, () => void>();

/** The pane that shows a tab's page says how the keyboard gets back into it,
 * for as long as it shows the page. */
export function registerPageKeyboard(
  tabId: number,
  give: () => void,
): () => void {
  pageKeyboards.set(tabId, give);
  return () => {
    if (pageKeyboards.get(tabId) === give) pageKeyboards.delete(tabId);
  };
}

/** Gives the keyboard back to the page the user was in. False when no pane
 * shows that page any more: the keyboard stays where it is. */
export function returnKeyboardToPage(tabId: number): boolean {
  const give = pageKeyboards.get(tabId);
  if (!give) return false;
  give();
  return true;
}

let shower: { spaceId: string; show: Show } | null = null;
const shownListeners = new Set<(tabId: number) => void>();

/** The shown workspace's dock brings its tabs to the front on request. */
export function registerBrowserTabShow(
  spaceId: string,
  show: Show,
): () => void {
  const entry = { spaceId, show };
  shower = entry;
  return () => {
    if (shower === entry) shower = null;
  };
}

/** Shows the user a tab an agent chose to show. A Chrome or Edge page then
 * takes the dock, as it does after a click on the panel. */
export function bringBrowserTabForward(
  spaceId: string,
  tabId: number,
): BrowserTabShowOutcome {
  const outcome = shower?.spaceId === spaceId ? shower.show(tabId) : "missing";
  if (outcome === "shown") {
    for (const listener of shownListeners) listener(tabId);
  }
  return outcome;
}

export function subscribeBrowserTabShown(
  listener: (tabId: number) => void,
): () => void {
  shownListeners.add(listener);
  return () => {
    shownListeners.delete(listener);
  };
}
