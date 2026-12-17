import type { Attachment } from "./threadInput";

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
  if (!draft.text && !draft.attachments.length) drafts.delete(leafId);
  else drafts.set(leafId, draft);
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
