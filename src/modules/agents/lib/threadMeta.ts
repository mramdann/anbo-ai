import { LocalLazyStore } from "@/lib/localStore";
import { create } from "zustand";

/**
 * What the user said about each thread (round 174): its name, whether it is
 * pinned, snoozed or archived. Keyed by the CLI and its session id, so it
 * stays with the conversation when its tab closes and comes back with it.
 * An agent Anbo cannot read a session of is keyed by its terminal instead.
 */
export type ThreadMeta = {
  /** The name the user gave it; empty means none. */
  title?: string;
  /** When it was pinned: pinned threads list in that order. */
  pinnedAt?: number;
  /** Until when it stays out of the way, unless it needs the user. */
  snoozedUntil?: number;
  /** When it was archived: its tab was closed and it lists with the past. */
  archivedAt?: number;
  /** Side chats asked beside it (round 175), oldest first. */
  sideChats?: SideChatRef[];
};

/** A side chat: a fork of the thread's session that answers beside it. */
export type SideChatRef = {
  id: string;
  /** Known once Claude Code started its fork. */
  sessionId?: string;
  /** Its first question. */
  title: string;
  createdAt: number;
};

/** The most side chats one thread keeps; the oldest go first. */
const MAX_SIDE_CHATS = 30;

function tidySideChats(list: unknown): SideChatRef[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const kept = list
    .filter(
      (entry): entry is SideChatRef =>
        !!entry &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        entry.id.length <= 64 &&
        typeof entry.title === "string" &&
        typeof entry.createdAt === "number" &&
        (entry.sessionId === undefined ||
          (typeof entry.sessionId === "string" &&
            /^[0-9a-f-]{36}$/i.test(entry.sessionId))),
    )
    .map((entry) => ({
      id: entry.id,
      ...(entry.sessionId && { sessionId: entry.sessionId }),
      title: entry.title.trim().slice(0, 200) || "Side chat",
      createdAt: entry.createdAt,
    }))
    .slice(-MAX_SIDE_CHATS);
  return kept.length > 0 ? kept : undefined;
}

export type ThreadKey = string;

export function threadKey(
  agent: string,
  sessionId: string | null | undefined,
  leafId: number,
): ThreadKey {
  return sessionId ? `${agent}:${sessionId}` : `leaf:${leafId}`;
}

const STORE_PATH = "anbo-threads.json";
const MAX_ENTRIES = 2_000;
const store = new LocalLazyStore(STORE_PATH, { defaults: {}, autoSave: 300 });

type ThreadMetaState = {
  hydrated: boolean;
  meta: Record<ThreadKey, ThreadMeta>;
  /** Titles the CLIs gave their sessions, as Anbo read them: memory only. */
  autoTitles: Record<ThreadKey, string>;
  hydrate: () => Promise<void>;
  rename: (key: ThreadKey, title: string) => void;
  setPinned: (key: ThreadKey, pinned: boolean) => void;
  snooze: (key: ThreadKey, until: number | null) => void;
  setArchived: (key: ThreadKey, archived: boolean) => void;
  noteAutoTitle: (key: ThreadKey, title: string | null | undefined) => void;
  addSideChat: (key: ThreadKey, chat: SideChatRef) => void;
  setSideChatSession: (key: ThreadKey, id: string, sessionId: string) => void;
  removeSideChat: (key: ThreadKey, id: string) => void;
};

function tidy(entry: ThreadMeta): ThreadMeta | null {
  const next: ThreadMeta = {};
  if (entry.title?.trim()) next.title = entry.title.trim().slice(0, 120);
  if (entry.pinnedAt) next.pinnedAt = entry.pinnedAt;
  if (entry.snoozedUntil && entry.snoozedUntil > Date.now())
    next.snoozedUntil = entry.snoozedUntil;
  if (entry.archivedAt) next.archivedAt = entry.archivedAt;
  const sideChats = tidySideChats(entry.sideChats);
  if (sideChats) next.sideChats = sideChats;
  return Object.keys(next).length > 0 ? next : null;
}

function persist(meta: Record<ThreadKey, ThreadMeta>): void {
  const entries = Object.entries(meta);
  // The oldest archived entries go first once there are too many.
  const kept =
    entries.length > MAX_ENTRIES
      ? entries
          .sort(
            ([, a], [, b]) =>
              (b.pinnedAt ?? b.archivedAt ?? 0) -
              (a.pinnedAt ?? a.archivedAt ?? 0),
          )
          .slice(0, MAX_ENTRIES)
      : entries;
  void store.set("meta", Object.fromEntries(kept)).catch(() => {});
}

let hydrating: Promise<void> | null = null;

type Change = (current: ThreadMeta) => Partial<ThreadMeta>;

function applied(
  meta: Record<ThreadKey, ThreadMeta>,
  key: ThreadKey,
  change: Change,
): Record<ThreadKey, ThreadMeta> {
  const current = meta[key] ?? {};
  const next = tidy({ ...current, ...change(current) });
  const out = { ...meta };
  if (next) out[key] = next;
  else delete out[key];
  return out;
}

/** Changes made before the file was read: done again on what it holds, so
 *  the save that follows keeps every other thread's names and marks. */
const early: Array<[ThreadKey, Change]> = [];

export const useThreadMeta = create<ThreadMetaState>((set, get) => {
  const update = (key: ThreadKey, change: Change) => {
    const meta = applied(get().meta, key, change);
    set({ meta });
    if (get().hydrated) {
      persist(meta);
    } else {
      early.push([key, change]);
      void get().hydrate();
    }
  };
  return {
    hydrated: false,
    meta: {},
    autoTitles: {},
    hydrate: () => {
      hydrating ??= store
        .get<Record<ThreadKey, ThreadMeta>>("meta")
        .then((saved) => {
          let meta: Record<ThreadKey, ThreadMeta> = {};
          for (const [key, entry] of Object.entries(saved ?? {})) {
            const clean =
              entry && typeof entry === "object" ? tidy(entry) : null;
            if (clean) meta[key] = clean;
          }
          const changes = early.splice(0);
          for (const [key, change] of changes) {
            meta = applied(meta, key, change);
          }
          set({ meta, hydrated: true });
          if (changes.length > 0) persist(meta);
        })
        .catch(() => {
          // Unread, the file is not written over: early changes stay in
          // memory for this session only.
          early.length = 0;
          set({ hydrated: true });
        });
      return hydrating;
    },
    rename: (key, title) =>
      update(key, () => ({ title: title.trim() || undefined })),
    setPinned: (key, pinned) => {
      const at = Date.now();
      update(key, () => ({
        pinnedAt: pinned ? at : undefined,
        ...(pinned && { archivedAt: undefined }),
      }));
    },
    snooze: (key, until) =>
      update(key, () => ({ snoozedUntil: until ?? undefined })),
    setArchived: (key, archived) => {
      const at = Date.now();
      update(key, () => ({
        archivedAt: archived ? at : undefined,
        ...(archived && { pinnedAt: undefined, snoozedUntil: undefined }),
      }));
    },
    addSideChat: (key, chat) =>
      update(key, (current) => ({
        sideChats: [
          ...(current.sideChats ?? []).filter((c) => c.id !== chat.id),
          chat,
        ],
      })),
    setSideChatSession: (key, id, sessionId) =>
      update(key, (current) => ({
        sideChats: (current.sideChats ?? []).map((chat) =>
          chat.id === id ? { ...chat, sessionId } : chat,
        ),
      })),
    removeSideChat: (key, id) =>
      update(key, (current) => ({
        sideChats: (current.sideChats ?? []).filter((chat) => chat.id !== id),
      })),
    noteAutoTitle: (key, title) => {
      const clean = title?.trim();
      if (!clean || get().autoTitles[key] === clean) return;
      set({ autoTitles: { ...get().autoTitles, [key]: clean } });
    },
  };
});

/** The name a thread shows: the user's, else the one its CLI gave it. */
export function threadTitle(
  meta: ThreadMeta | undefined,
  autoTitle: string | undefined,
): string | null {
  return meta?.title || autoTitle || null;
}

/** Whether a snooze still holds at `now`. */
export function isSnoozed(meta: ThreadMeta | undefined, now: number): boolean {
  return !!meta?.snoozedUntil && meta.snoozedUntil > now;
}

/** The snooze choices, as T3 offers them, ending at a local time. */
export function snoozeChoices(
  now: Date,
): Array<{ label: string; until: number }> {
  const hours = (count: number) => now.getTime() + count * 3_600_000;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const monday = new Date(now);
  monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7));
  monday.setHours(9, 0, 0, 0);
  return [
    { label: "1 hour", until: hours(1) },
    { label: "3 hours", until: hours(3) },
    { label: "Tomorrow 9:00", until: tomorrow.getTime() },
    { label: "Next Monday 9:00", until: monday.getTime() },
  ];
}
