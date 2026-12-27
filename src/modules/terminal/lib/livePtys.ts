import { invoke } from "@tauri-apps/api/core";

// A leaf's runtime id restarts at 1 with every load of the page. Its name is
// the one it was saved under, or this load's for its id, so the terminal it
// had when a page died is found again by the page that comes next.
const LOAD_ID =
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const MAX_NAME_LENGTH = 128;

const names = new Map<number, string>();
const taken = new Set<string>();

export function paneName(leafId: number): string {
  return names.get(leafId) ?? `${LOAD_ID}:${leafId}`;
}

/** The name a leaf was saved under. One seen twice stays with the first. */
export function restorePaneName(leafId: number, name: unknown): void {
  if (typeof name !== "string" || !name || name.length > MAX_NAME_LENGTH)
    return;
  if (taken.has(name)) return;
  taken.add(name);
  names.set(leafId, name);
}

type PageStart = { recovered: boolean; live: { id: number; pane: string }[] };

let recovered = false;
/** Terminals of the page that died, by pane, until a leaf takes them. */
const left = new Map<string, number>();
/** Leaves whose agent ran on through the death of the page. */
const keptAgents = new Set<number>();

/** Before any tab: closes what an earlier page let go, or takes over what one
 *  that died left running. */
export async function startPage(): Promise<void> {
  const start = await invoke<PageStart>("pty_page_start");
  recovered = start.recovered;
  for (const { id, pane } of start.live) left.set(pane, id);
}

export function pageRecovered(): boolean {
  return recovered;
}

export function leafOutlivedPage(leafId: number): boolean {
  return left.has(paneName(leafId));
}

/** Closes the terminals no restored leaf holds: a private tab's, or one opened
 *  too shortly before the page died to be saved. */
export function closeUnclaimed(leafIds: readonly number[]): number {
  if (left.size === 0) return 0;
  const held = new Set(leafIds.map(paneName));
  const gone = [...left].filter(([pane]) => !held.has(pane));
  for (const [pane] of gone) left.delete(pane);
  if (gone.length > 0) {
    void invoke("pty_close_left", { left: gone.map(([, id]) => id) }).catch(
      (cause) => console.warn("[anbo] leftover terminals stay open", cause),
    );
  }
  return gone.length;
}

/** The leaf's terminal from before the page died, once. */
export function claimLivePty(leafId: number): number | null {
  const pane = paneName(leafId);
  const id = left.get(pane);
  if (id === undefined) return null;
  left.delete(pane);
  keptAgents.add(leafId);
  return id;
}

/** Once: the agent about to be announced in this leaf is the one that ran in
 *  it before the page died, not a new start. */
export function takeKeptAgent(leafId: number): boolean {
  return keptAgents.delete(leafId);
}
