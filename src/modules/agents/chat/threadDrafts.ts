import { create } from "zustand";
import type { Attachment } from "./threadInput";

/**
 * Which threads hold a draft, for the Agents list's "Unsent draft" line, and
 * drafts thrown away from there, for a thread on show to clear its box.
 */
export const useUnsentDrafts = create<{
  previews: Record<number, string>;
  discarded: Record<number, number>;
}>(() => ({ previews: {}, discarded: {} }));

function preview(draft: Draft): string {
  const line = draft.text.trim().split("\n")[0] ?? "";
  if (line) return line.slice(0, 120);
  const files = draft.attachments.length;
  return `${files} file${files === 1 ? "" : "s"}`;
}

/** What the user wrote in a thread and has not sent yet. */
export type Draft = { text: string; attachments: Attachment[] };

/** A message waiting for the agent to finish its turn. */
export type QueuedMessage = { id: number; message: string };

/**
 * Drafts, queues and stashes per thread, kept while the app runs: a thread
 * that goes out of view and comes back finds them as it left them. Nothing is
 * written to disk.
 */
const drafts = new Map<number, Draft>();
const queues = new Map<number, QueuedMessage[]>();
const stashes = new Map<number, Draft[]>();
let nextId = 1;

export function draftOf(leafId: number): Draft {
  return drafts.get(leafId) ?? { text: "", attachments: [] };
}

export function keepDraft(leafId: number, draft: Draft) {
  const empty = !draft.text.trim() && !draft.attachments.length;
  if (empty) drafts.delete(leafId);
  else drafts.set(leafId, draft);
  const shown = useUnsentDrafts.getState().previews[leafId];
  const next = empty ? undefined : preview(draft);
  if (shown === next) return;
  useUnsentDrafts.setState((state) => {
    const previews = { ...state.previews };
    if (next === undefined) delete previews[leafId];
    else previews[leafId] = next;
    return { previews };
  });
}

/** Throws a thread's draft away, from outside the thread. */
export function discardDraft(leafId: number) {
  drafts.delete(leafId);
  useUnsentDrafts.setState((state) => {
    const previews = { ...state.previews };
    delete previews[leafId];
    return {
      previews,
      discarded: { ...state.discarded, [leafId]: Date.now() },
    };
  });
}

export function queueOf(leafId: number): QueuedMessage[] {
  return queues.get(leafId) ?? [];
}

export function keepQueue(leafId: number, queue: QueuedMessage[]) {
  if (queue.length) queues.set(leafId, queue);
  else queues.delete(leafId);
}

export function queued(message: string): QueuedMessage {
  nextId += 1;
  return { id: nextId, message };
}

/** At most this many stashed drafts per thread; the oldest go first. */
const STASH_KEEP = 10;

export function stashOf(leafId: number): Draft[] {
  return stashes.get(leafId) ?? [];
}

export function keepStash(leafId: number, stash: Draft[]) {
  if (stash.length) stashes.set(leafId, stash.slice(-STASH_KEEP));
  else stashes.delete(leafId);
}
