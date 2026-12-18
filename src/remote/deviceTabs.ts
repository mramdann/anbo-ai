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
/** What this page set last: its echo is no change of the user's. */
let echo: readonly Tab[] | null = null;
const SEND_WAIT_MS = 30;

function take(host: Tab[]): void {
  if (!hooks) {
    waiting = host;
    return;
  }
  const activeId = hooks.activeId();
  const was = local.find((tab) => tab.id === activeId);
  const next = mirrorHostTabs(host, local, activeId);
  const gone = goneLeaves(local, next);
  base = host;
  echo = next;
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
  if (sending > 0) {
    waiting = host as Tab[];
    return;
  }
  take(host as Tab[]);
}

function send(): void {
  sendTimer = undefined;
  if (!base) return;
  const ops: TabOp[] = diffTabs(local, base);
  if (ops.length === 0) return;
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
      const next = waiting;
      waiting = null;
      if (next) take(next);
      else {
        void call<{ tabs?: Tab[] }>("state.get")
          .then((state) => {
            if (state.tabs && sending === 0) take(state.tabs);
          })
          .catch(() => {});
      }
    });
}

/** The page's tabs changed: a change of the user's goes to Anbo. */
export function tabsChanged(tabs: readonly Tab[]): void {
  local = tabs;
  if (tabs === echo) return;
  echo = null;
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
