import { LocalLazyStore } from "@/lib/localStore";
import type { UIMessage } from "@ai-sdk/react";

export type SessionMeta = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
};

const STORE_PATH = "anbo-ai-sessions.json";
const KEY_SESSIONS = "sessions";
const KEY_ACTIVE = "activeId";
const messagesKey = (id: string) => `messages:${id}`;

const store = new LocalLazyStore(STORE_PATH, { defaults: {}, autoSave: 200 });

export type LoadedSessions = {
  sessions: SessionMeta[];
  activeId: string | null;
};

export async function loadAll(): Promise<LoadedSessions> {
  // One IPC roundtrip via entries() rather than two parallel get()s. Per-
  // session messages are loaded lazily via `loadMessages` only when a
  // session is opened, so cold boot stays at a single store call.
  const entries = await store.entries();
  let sessions: SessionMeta[] | undefined;
  let activeId: string | null | undefined;
  for (const [k, v] of entries) {
    if (k === KEY_SESSIONS) sessions = v as SessionMeta[];
    else if (k === KEY_ACTIVE) activeId = v as string | null;
  }
  return { sessions: sessions ?? [], activeId: activeId ?? null };
}

// Writes to one key go one at a time, in the order they were asked for. Each
// is an IPC of its own and nobody waits for the one before: of seven saves of
// the list made in one tick an older one landed last in a third of the tries,
// and a conversation deleted then was back after a restart.
const tails = new Map<string, Promise<unknown>>();

function inOrder<T>(key: string, write: () => Promise<T>): Promise<T> {
  const next = (tails.get(key) ?? Promise.resolve()).then(write);
  // A write that fails must not hold up the ones after it.
  const tail: Promise<unknown> = next
    .catch(() => undefined)
    .finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  tails.set(key, tail);
  return next;
}

export async function loadMessages(id: string): Promise<UIMessage[] | null> {
  const key = messagesKey(id);
  // What is on its way to the store is what a read has to see.
  await tails.get(key);
  return (await store.get<UIMessage[]>(key)) ?? null;
}

export function saveSessionsList(sessions: SessionMeta[]): Promise<void> {
  return inOrder(KEY_SESSIONS, () => store.set(KEY_SESSIONS, sessions));
}

export function saveActiveId(id: string | null): Promise<void> {
  return inOrder(KEY_ACTIVE, () => store.set(KEY_ACTIVE, id));
}

export function saveMessages(id: string, messages: UIMessage[]): Promise<void> {
  const key = messagesKey(id);
  return inOrder(key, () => store.set(key, messages));
}

export function deleteSessionData(id: string): Promise<void> {
  const key = messagesKey(id);
  return inOrder(key, async () => {
    await store.delete(key);
  });
}

export function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function deriveTitle(messages: UIMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    for (const p of m.parts) {
      if (p.type !== "text") continue;
      const text = (p as { text: string }).text
        .replace(/<terminal-context[\s\S]*?<\/terminal-context>\s*/g, "")
        .replace(/<selection[\s\S]*?<\/selection>\s*/g, "")
        .replace(/<file[\s\S]*?<\/file>\s*/g, "")
        .trim();
      if (!text) continue;
      const first = text.split("\n")[0].trim();
      return first.length > 40 ? `${first.slice(0, 40)}…` : first;
    }
  }
  return "New chat";
}
