import type { Tab } from "@/modules/tabs/lib/useTabs";
import type { PaneNode } from "@/modules/terminal/lib/panes";

/**
 * One set of tabs on every screen (round 186): Anbo's window holds them,
 * a paired device's page shows them and sends what it changes. Each screen
 * keeps its own of what is about it alone (which tab and pane it shows,
 * whether a tab woke there, an editor's unsaved text), and Anbo's window
 * alone says what a terminal's output tells (its title, its folders).
 */

/** A change a device made, which Anbo's window carries out. */
export type TabOp =
  | { op: "add"; tab: Tab }
  | { op: "remove"; id: number }
  | { op: "patch"; tab: Tab };

/** Each screen's own: never sent, never taken. */
const SCREEN_FIELDS = [
  "cold",
  "asleep",
  "activeLeafId",
  "dirty",
  "layoutKey",
] as const;

/** What a terminal's output tells the window that runs it. */
const OUTPUT_FIELDS = ["title", "cwd", "agentEnded"] as const;

type Leaf = Extract<PaneNode, { kind: "leaf" }>;

/** A pane tree's shape: its splits and leaves, not what each leaf learned
 *  from its output (its folder, its agent's session). */
export function paneShape(node: PaneNode): unknown {
  return node.kind === "leaf"
    ? [node.id, node.slotId ?? null]
    : [node.id, node.dir, node.children.map(paneShape)];
}

function shared(tab: Tab): string {
  const copy: Record<string, unknown> = { ...tab };
  for (const field of SCREEN_FIELDS) delete copy[field];
  if (tab.kind === "terminal") {
    for (const field of OUTPUT_FIELDS) delete copy[field];
    copy.paneTree = paneShape(tab.paneTree);
  }
  if (tab.kind === "browser") delete copy.loading;
  return JSON.stringify(
    Object.entries(copy).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** What a device changed of the tabs it was last given. */
export function diffTabs(local: readonly Tab[], base: readonly Tab[]): TabOp[] {
  const before = new Map(base.map((tab) => [tab.id, tab]));
  const now = new Set(local.map((tab) => tab.id));
  const ops: TabOp[] = [];
  for (const tab of base) {
    if (!now.has(tab.id)) ops.push({ op: "remove", id: tab.id });
  }
  for (const tab of local) {
    const was = before.get(tab.id);
    if (!was) ops.push({ op: "add", tab });
    else if (was !== tab && shared(was) !== shared(tab)) {
      ops.push({ op: "patch", tab });
    }
  }
  return ops;
}

function leavesOf(node: PaneNode, into = new Map<number, Leaf>()) {
  if (node.kind === "leaf") into.set(node.id, node);
  else for (const child of node.children) leavesOf(child, into);
  return into;
}

/** The device's tree, with what Anbo's window knows of the leaves it has. */
function mergePanes(device: PaneNode, host: Map<number, Leaf>): PaneNode {
  if (device.kind === "leaf") return host.get(device.id) ?? device;
  return {
    ...device,
    children: device.children.map((child) => mergePanes(child, host)),
  };
}

function withoutScreen(tab: Tab): Tab {
  const copy = { ...tab } as Record<string, unknown>;
  delete copy.layoutKey;
  delete copy.cold;
  delete copy.asleep;
  if (tab.kind === "editor") copy.dirty = false;
  return copy as Tab;
}

export type AppliedTabOps = {
  tabs: Tab[];
  /** Tabs to close as their Close does: their terminals end. */
  close: number[];
  /** Panes a device closed: their terminals end. */
  endLeaves: number[];
  /** Why a change stayed undone. */
  refused: string[];
};

/** Anbo's window carries out a device's changes to its tabs. */
export function applyTabOps(
  tabs: readonly Tab[],
  ops: readonly TabOp[],
): AppliedTabOps {
  let next = [...tabs];
  const close: number[] = [];
  const endLeaves: number[] = [];
  const refused: string[] = [];
  for (const change of ops) {
    if (change.op === "remove") {
      const tab = next.find((candidate) => candidate.id === change.id);
      if (!tab) continue;
      if (tab.kind === "editor" && tab.dirty) {
        refused.push(`${tab.title} has unsaved changes on the computer.`);
        continue;
      }
      close.push(tab.id);
      continue;
    }
    const index = next.findIndex((candidate) => candidate.id === change.tab.id);
    if (index < 0) {
      // New here: it wakes at once, so its terminal starts for the device.
      next.push(withoutScreen(change.tab));
      continue;
    }
    const mine = next[index];
    const theirs = change.tab;
    let merged = { ...theirs } as Tab;
    for (const field of SCREEN_FIELDS) {
      const record = merged as Record<string, unknown>;
      const own = (mine as Record<string, unknown>)[field];
      if (own === undefined) delete record[field];
      else record[field] = own;
    }
    if (mine.kind === "terminal" && merged.kind === "terminal") {
      for (const field of OUTPUT_FIELDS) {
        (merged as Record<string, unknown>)[field] = mine[field];
      }
      const kept = leavesOf(mine.paneTree);
      const paneTree = mergePanes(merged.paneTree, kept);
      const now = leavesOf(paneTree);
      for (const id of kept.keys()) if (!now.has(id)) endLeaves.push(id);
      merged = {
        ...merged,
        paneTree,
        activeLeafId: now.has(mine.activeLeafId)
          ? mine.activeLeafId
          : (now.keys().next().value ?? mine.activeLeafId),
      };
    }
    if (mine.kind === "browser" && merged.kind === "browser") {
      merged = { ...merged, loading: mine.loading };
    }
    next = next.map((tab, at) => (at === index ? merged : tab));
  }
  return { tabs: next, close, endLeaves, refused };
}

/**
 * Anbo's tabs as a device shows them: what is each screen's own stays the
 * device's. A tab the device has not opened yet sleeps here until it does,
 * but the one in view. In a workspace that waits for the user's word before
 * its tabs come back (`waits`), a tab sleeps here exactly while it sleeps in
 * Anbo: opening the page starts nothing on the computer (round 190). One that
 * goes to sleep in Anbo (a pause) does so here too, unless it is in view.
 * `asleep` says which tabs sleep in Anbo, for what tells a running workspace
 * from a paused one.
 */
export function mirrorHostTabs(
  host: readonly Tab[],
  local: readonly Tab[],
  activeId: number,
  waits: ReadonlySet<string> = new Set(),
): Tab[] {
  const mine = new Map(local.map((tab) => [tab.id, tab]));
  return host.map((tab) => {
    const own = mine.get(tab.id);
    const next = { ...tab } as Record<string, unknown>;
    next.cold = waits.has(tab.spaceId)
      ? tab.cold === true
      : tab.id === activeId
        ? false
        : (tab.cold === true && own?.asleep === false) || (own?.cold ?? true);
    next.asleep = tab.cold === true;
    if (own?.layoutKey !== undefined) next.layoutKey = own.layoutKey;
    else delete next.layoutKey;
    if (tab.kind === "editor") {
      next.dirty = own?.kind === "editor" ? own.dirty : false;
    }
    if (tab.kind === "terminal" && own?.kind === "terminal") {
      if (leavesOf(tab.paneTree).has(own.activeLeafId)) {
        next.activeLeafId = own.activeLeafId;
      }
    }
    return next as Tab;
  });
}

/** Leaves a screen had that the next tabs no longer hold. */
export function goneLeaves(before: readonly Tab[], after: readonly Tab[]) {
  const kept = new Set<number>();
  for (const tab of after) {
    if (tab.kind === "terminal") {
      for (const id of leavesOf(tab.paneTree).keys()) kept.add(id);
    }
  }
  const gone: number[] = [];
  for (const tab of before) {
    if (tab.kind !== "terminal") continue;
    for (const id of leavesOf(tab.paneTree).keys()) {
      if (!kept.has(id)) gone.push(id);
    }
  }
  return gone;
}
