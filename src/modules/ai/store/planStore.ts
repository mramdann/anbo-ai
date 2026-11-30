import { create } from "zustand";
import { workspaceScopeKey, type WorkspaceEnv } from "@/modules/workspace";
import { native } from "../lib/native";

export type QueuedEdit = {
  id: string;
  /** Tool that produced the queued mutation. */
  kind: "write_file" | "edit" | "multi_edit" | "create_directory";
  path: string;
  /** Original file content (empty for new files / create_directory). */
  originalContent: string;
  /** Proposed full content after edit (empty for create_directory). */
  proposedContent: string;
  /** True if the file did not exist when the edit was queued. */
  isNewFile: boolean;
  /** Disk version captured when the proposal was produced. */
  expectedVersion?: string;
  /** Human-readable description, used for create_directory. */
  description?: string;
  /** Where the path lives: the run's environment, whichever is in view at apply. */
  workspace?: WorkspaceEnv;
  /** Why the last apply left this change in the queue. */
  error?: string;
};

type PlanState = {
  active: boolean;
  queue: QueuedEdit[];
  toggle: () => void;
  enable: () => void;
  disable: () => void;
  /** Queue a change. One of a path already queued folds into that entry. */
  enqueue: (q: QueuedEdit) => void;
  /**
   * The user went back to the conversation with changes still queued: the
   * review waits behind the strip's button, until a new change is queued.
   */
  reviewHidden: boolean;
  hideReview: () => void;
  showReview: () => void;
  removeOne: (id: string) => void;
  clear: () => void;
  /** Apply queued edits in order. Returns per-edit results. */
  applyAll: () => Promise<{ id: string; ok: boolean; error?: string }[]>;
};

let nextId = 1;
export function newQueuedEditId(): string {
  return `q-${Date.now().toString(36)}-${(nextId++).toString(36)}`;
}

const scope = (env?: WorkspaceEnv) => (env ? workspaceScopeKey(env) : "local");

const samePlace = (q: QueuedEdit, path: string, env?: WorkspaceEnv) =>
  q.path === path && scope(q.workspace) === scope(env);

export const usePlanStore = create<PlanState>((set, get) => ({
  active: false,
  queue: [],
  // Leaving plan mode keeps what is queued: only Apply, Discard and a row's
  // Reject take a change out. The review once covered the panel whenever
  // something was queued, so there was no way to leave with a queue; now the
  // strip's Exit can be pressed in the middle of a run.
  toggle: () => set((s) => ({ active: !s.active })),
  enable: () => set({ active: true }),
  disable: () => set({ active: false }),
  // One change a path. A second entry for a file was computed from the disk,
  // not from the first, and apply then refused it for its stale version: of
  // two edits only the first reached the file. The first entry keeps the
  // disk's side, which the review compares with and apply checks against.
  enqueue: (q) =>
    set((s) => {
      const at = s.queue.findIndex((e) => samePlace(e, q.path, q.workspace));
      // Something new to look at: a review the user had left comes back.
      if (at < 0) return { queue: [...s.queue, q], reviewHidden: false };
      const first = s.queue[at];
      if (first.kind === "create_directory" || q.kind === "create_directory")
        return s;
      const queue = s.queue.slice();
      if (!first.isNewFile && q.proposedContent === first.originalContent)
        queue.splice(at, 1);
      else
        queue[at] = {
          ...first,
          proposedContent: q.proposedContent,
          error: undefined,
        };
      return { queue, reviewHidden: false };
    }),
  reviewHidden: false,
  hideReview: () => set({ reviewHidden: true }),
  showReview: () => set({ reviewHidden: false }),
  removeOne: (id) =>
    set((s) => ({ queue: s.queue.filter((q) => q.id !== id) })),
  clear: () => set({ queue: [], reviewHidden: false }),
  async applyAll() {
    const items = get().queue;
    const results: { id: string; ok: boolean; error?: string }[] = [];
    const left: QueuedEdit[] = [];
    for (const q of items) {
      try {
        if (q.kind === "create_directory") {
          await native.createDir(q.path, q.workspace);
        } else {
          await native.writeFile(
            q.path,
            q.proposedContent,
            q.workspace,
            q.expectedVersion,
          );
        }
        results.push({ id: q.id, ok: true });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        results.push({ id: q.id, ok: false, error });
        left.push({ ...q, error });
      }
    }
    // What could not be applied stays, with why: it went without a word. So
    // does what was queued while this ran.
    set((s) => ({
      queue: [...left, ...s.queue.filter((q) => !items.includes(q))],
    }));
    return results;
  },
}));

/**
 * The queued change of a file. While it waits, a read and a further edit of
 * the file see its content: nothing of it is on disk yet.
 */
export function queuedFile(
  path: string,
  workspace?: WorkspaceEnv,
): QueuedEdit | undefined {
  return usePlanStore
    .getState()
    .queue.find(
      (q) => q.kind !== "create_directory" && samePlace(q, path, workspace),
    );
}
