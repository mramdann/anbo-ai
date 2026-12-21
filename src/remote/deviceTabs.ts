/**
 * A paired device's page shows Anbo's tabs (round 186): they come with
 * Anbo's state, and what this page opens, closes or changes goes to Anbo,
 * whose next tabs are what counts. Which tab and pane the page shows, and
 * which of its tabs woke here, stay the page's own.
 */
import {
  diffTabs,
  goneLeaves,
  mirrorHostTabs,
  type TabOp,
} from "@/modules/remote/tabSync";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  resumePendingFor,
  useResumeGate,
} from "@/modules/spaces/lib/resumeGateStore";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import { disposeSession } from "@/modules/terminal/lib/useTerminalSession";
import { toast } from "sonner";
import { call } from "./connection";

type Hooks = {
  setTabs: (tabs: Tab[]) => void;
  activeId: () => number;
  setActiveId: (id: number) => void;
};

/** Anbo's tabs as last taken: what a change here is measured against. */
let base: Tab[] | null = null;
/** Anbo's tabs that came while a change of this page was on its way. */
let waiting: Tab[] | null = null;
let local: readonly Tab[] = [];
let hooks: Hooks | null = null;
let sending = 0;
let sendTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * The tabs take() handed the page, until the page shows them. A tabs change
 * before then comes from a render older than Anbo's tabs (the page's own
 * start, an effect of an earlier render), never from the user, and Anbo's
 * tabs are put back over it. Round 187: a reloaded page reported its empty
 * start after Anbo's tabs had landed, and closed every tab on the computer.
 */
let settling: readonly Tab[] | null = null;
/** Times in a row Anbo's tabs were put back over such a render. */
let retakes = 0;
const MAX_RETAKES = 5;
const SEND_WAIT_MS = 30;

function take(host: Tab[]): void {
  if (!hooks) {
    waiting = host;
    return;
  }
  const activeId = hooks.activeId();
  const was = local.find((tab) => tab.id === activeId);
  const waits = resumePendingFor(
    useResumeGate.getState().pending,
    usePreferencesStore.getState().askBeforeResume,
  );
  const next = mirrorHostTabs(host, local, activeId, waits);
  const gone = goneLeaves(local, next);
  base = host;
  settling = next;
  local = next;
  hooks.setTabs(next);
  for (const leafId of gone) disposeSession(leafId);
  if (!next.some((tab) => tab.id === activeId)) {
    const fallback =
      next.find((tab) => was && tab.spaceId === was.spaceId) ?? next[0];
    hooks.setActiveId(fallback ? fallback.id : -1);
  }
}

/** Anbo's tabs, with its state. */
export function hostTabsArrived(host: unknown): void {
  if (!Array.isArray(host)) return;
  // A change of the user's on its way goes first, measured against the
  // tabs it was made on.
  if (sending > 0 || sendTimer !== undefined) {
    waiting = host as Tab[];
    return;
  }
  take(host as Tab[]);
}

/** Anbo's tabs that came meanwhile, once nothing of this page's is on its way. */
function takeWaiting(): boolean {
  if (sending > 0) return false;
  const next = waiting;
  waiting = null;
  if (next) take(next);
  return next !== null;
}

function send(): void {
  sendTimer = undefined;
  if (!base) return;
  const ops: TabOp[] = diffTabs(local, base);
  if (ops.length === 0) {
    takeWaiting();
    return;
  }
  // What is sent counts as Anbo's until Anbo answers with its own.
  base = [...local];
  sending++;
  void call<{ tabs: Tab[]; refused: string[] }>("tabs.apply", ops, 60_000)
    .then((answer) => {
      for (const why of answer.refused) toast.error(why);
      waiting = answer.tabs;
    })
    .catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      sending--;
      if (sending > 0) return;
      if (!takeWaiting()) {
        void call<{ tabs?: Tab[] }>("state.get")
          .then((state) => {
            if (state.tabs && sending === 0) take(state.tabs);
          })
          .catch(() => {});
      }
    });
}

/** Resolves once Anbo has what this page changed of its tabs, a change made
 *  just now included. */
export async function tabsSent(): Promise<void> {
  do {
    await new Promise((resolve) => setTimeout(resolve, SEND_WAIT_MS * 2));
  } while (sending > 0 || sendTimer !== undefined);
}

/** The page's tabs changed: a change of the user's goes to Anbo. */
export function tabsChanged(tabs: readonly Tab[]): void {
  local = tabs;
  if (settling) {
    if (tabs === settling) {
      settling = null;
      retakes = 0;
      return;
    }
    if (base && hooks && retakes < MAX_RETAKES) {
      retakes++;
      take(base);
      return;
    }
    // The page keeps rendering tabs of its own: send none of it; Anbo's
    // next tabs set the page right.
    settling = null;
    retakes = 0;
    base = [...tabs];
    return;
  }
  if (!base || !hooks) return;
  if (sendTimer === undefined) sendTimer = setTimeout(send, SEND_WAIT_MS);
}

/** useTabs hands the page's tabs over once they have booted. */
export function mirrorTabs(next: Hooks): () => void {
  hooks = next;
  if (waiting && sending === 0) {
    const host = waiting;
    waiting = null;
    take(host);
  }
  return () => {
    if (hooks === next) hooks = null;
  };
}
