import {
  returnKeyboardToPage,
  subscribeUserInPage,
  subscribeUserLeftPage,
} from "@/modules/tabs/lib/browserTabShow";
import { TYPING } from "@/modules/terminal/lib/focusGuard";

type Ask = { approvalId: string; state: string };

/**
 * Which diff tabs a run's file asks need: one for each ask still waiting, none
 * for any other. An opened tab goes when its ask is in another state (a denial
 * ends in `output-denied`, round 143) and when its ask is no longer among the
 * run's at all: a new user message leaves it behind (round 144).
 */
export function planDiffTabs<T extends Ask>(
  asks: readonly T[],
  opened: ReadonlySet<string>,
): { open: T[]; close: string[] } {
  const waiting = new Set<string>();
  const open: T[] = [];
  for (const ask of asks) {
    if (ask.state !== "approval-requested") continue;
    waiting.add(ask.approvalId);
    if (!opened.has(ask.approvalId)) open.push(ask);
  }
  return { open, close: [...opened].filter((id) => !waiting.has(id)) };
}

// The agent's own places: its panel and the diff tab of an ask.
const AGENTS = "[data-ai-panel], [data-ai-diff]";

// An ask's answers: the two of its card, and the diff tab's own two.
const ANSWERS = "[data-ai-answer], [data-ai-diff-answer]";

// Whether the user's last key or press of their own went into a typing place
// that is not the agent's.
let elsewhere = false;

// The web page the user went into and has not come back from, by its tab. A
// page is a document of its own, or another program's window: none of its
// keys or presses shows here, and the focus of this document stays where it
// was.
let inPage: number | null = null;

// The page an answer was pressed from, until that press ends.
let answeredFrom: number | null = null;

/**
 * One key or press of the user's own, by where it landed. A place that is
 * neither the agent's nor one to type in (a tab's head, the sidebar) says
 * nothing and changes nothing. Nor does a card's answer: its press leaves the
 * focus where the user types, so an Approve in passing from a terminal is
 * not the user going over to the agent.
 *
 * Any of them says the keyboard is in this document, not in a web page. All
 * but one: a press on an answer (`pressed`) from one who types in a page.
 * Windows moved the keyboard here for that press, and the page gets it back
 * as the press ends (`noteOwnPressEnded`), so they are in the page still. A
 * key on an answer is no such press: the keys that led to the button were
 * typed here.
 */
export function noteOwnInput(target: EventTarget | null, pressed = false): void {
  const place = target as { closest?: (selector: string) => unknown } | null;
  const within = (selector: string) =>
    typeof place?.closest === "function" && Boolean(place.closest(selector));
  answeredFrom = pressed && within(ANSWERS) ? inPage : null;
  if (answeredFrom === null) inPage = null;
  if (within("[data-ai-answer]")) return;
  if (within(AGENTS)) elsewhere = false;
  else if (within(TYPING)) elsewhere = true;
}

/**
 * The user's press ended. One that answered an ask from a web page took the
 * keyboard into this document on its way: the page has it again, and their
 * next keys go where they were typing. A page no pane shows any more takes
 * nothing, and the user is in this document then.
 */
export function noteOwnPressEnded(): void {
  const tabId = answeredFrom;
  answeredFrom = null;
  if (tabId !== null && !returnKeyboardToPage(tabId)) inPage = null;
}

/** The user went into a tab's web page (`noteUserInPage`). */
export function noteWentIntoPage(tabId: number): void {
  inPage = tabId;
}

/** A page is none the user can be in any more (`noteUserLeftPage`). */
export function noteLeftPage(tabId: number): void {
  if (inPage === tabId) inPage = null;
  if (answeredFrom === tabId) answeredFrom = null;
}

/** Notes the user's keys and presses for as long as the app runs. */
export function watchOwnInput(): () => void {
  const key = (event: Event) => noteOwnInput(event.target);
  const press = (event: Event) => noteOwnInput(event.target, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("pointerdown", press, true);
  window.addEventListener("pointerup", noteOwnPressEnded, true);
  window.addEventListener("pointercancel", noteOwnPressEnded, true);
  const stopPage = subscribeUserInPage(noteWentIntoPage);
  const stopLeft = subscribeUserLeftPage(noteLeftPage);
  return () => {
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("pointerdown", press, true);
    window.removeEventListener("pointerup", noteOwnPressEnded, true);
    window.removeEventListener("pointercancel", noteOwnPressEnded, true);
    stopPage();
    stopLeft();
  };
}

/**
 * Whether an ask's diff tab may take the place of the tab in view. It may
 * while the user is with the agent or nowhere: they wait for it, and the diff
 * is what they look for. Not while they type in a terminal, an editor or a
 * field: the tab that took its place took their keys with it, and a Blocks
 * command line left the screen with its tab. The diff tab opens behind then,
 * and its card's "review in the diff tab" brings it forward.
 *
 * The focus alone does not tell: a terminal takes it by itself as its tab
 * comes into view, after an answered ask's diff tab closes too when the focus
 * is nowhere by then. With the focus read alone, the second ask of a run
 * opened behind for a user who had never left the AI panel. So the focus in a
 * typing place counts only when their last key or press went into such a
 * place too.
 *
 * A web page the user went into counts as such a place while it shares its
 * panel with the other tabs, a page of the embedded browser and the page a
 * docked Chrome or Edge shows alike: the diff tab took the page's place and
 * the keys went on into a page out of sight. With `pagesApart` (the
 * workspace's layout keeps pages in a panel of their own) the diff tab opens
 * beside the page, which keeps the keyboard, so nothing is held back for it.
 */
export function diffTabMayComeForward(pagesApart = false): boolean {
  if (inPage !== null && !pagesApart) return false;
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  if (active.closest(AGENTS)) return true;
  if (active.closest(TYPING) === null) return true;
  return !elsewhere;
}
