import type { UIMessage } from "@ai-sdk/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The store behind an IPC bridge: each call is a round trip of its own, and
// `waits` says how long the next ones take (the first asked can land last).
const bridge = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  landed: [] as string[],
  waits: [] as number[],
  failNext: false,
}));

vi.mock("@/lib/localStore", () => ({
  LocalLazyStore: class {
    private async trip(label: string) {
      const wait = bridge.waits.shift() ?? 0;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (bridge.failNext) {
        bridge.failNext = false;
        throw new Error("the store did not answer");
      }
      bridge.landed.push(label);
    }
    async set(key: string, value: unknown) {
      await this.trip(`set ${key}`);
      bridge.data.set(key, value);
    }
    async delete(key: string) {
      await this.trip(`delete ${key}`);
      return bridge.data.delete(key);
    }
    async get(key: string) {
      return bridge.data.get(key);
    }
    async entries() {
      return [...bridge.data.entries()];
    }
  },
}));

import {
  deleteSessionData,
  loadAll,
  loadMessages,
  saveActiveId,
  saveMessages,
  saveSessionsList,
  type SessionMeta,
} from "./sessions";

const session = (id: string): SessionMeta => ({
  id,
  title: "New chat",
  createdAt: 1,
  updatedAt: 1,
});
const said = (text: string) =>
  [{ id: text, role: "user", parts: [{ type: "text", text }] }] as UIMessage[];

describe("what the conversations store holds", () => {
  beforeEach(() => {
    bridge.data.clear();
    bridge.landed.length = 0;
    bridge.waits.length = 0;
    bridge.failNext = false;
  });

  // Seven conversations deleted in one tick saved the list seven times, and
  // an older list landed last: the deleted one was back after a restart.
  it("is the list as it last was, however long each save takes", async () => {
    bridge.waits.push(30, 20, 10, 0);
    const all = ["a", "b", "c", "d"].map(session);
    await Promise.all([
      saveSessionsList(all),
      saveSessionsList(all.slice(1)),
      saveSessionsList(all.slice(2)),
      saveSessionsList(all.slice(3)),
    ]);

    expect((await loadAll()).sessions.map((s) => s.id)).toEqual(["d"]);
    expect(bridge.landed).toHaveLength(4);
  });

  it("is the conversation in use as it was last chosen", async () => {
    bridge.waits.push(20, 0);
    await Promise.all([saveActiveId("old"), saveActiveId("new")]);

    expect((await loadAll()).activeId).toBe("new");
  });

  // A save still on its way when the conversation was deleted landed after
  // the delete: its messages stayed in the store with no conversation.
  it("has no messages of a conversation that was deleted after them", async () => {
    bridge.waits.push(30, 0);
    await Promise.all([saveMessages("gone", said("hello")), deleteSessionData("gone")]);

    expect(await loadMessages("gone")).toBeNull();
    expect(bridge.landed).toEqual(["set messages:gone", "delete messages:gone"]);
  });

  it("gives a read what is on its way to the store", async () => {
    bridge.waits.push(20);
    const saving = saveMessages("s-1", said("just typed"));

    expect(await loadMessages("s-1")).toEqual(said("just typed"));
    await saving;
  });

  it("does not make one conversation wait for another", async () => {
    bridge.waits.push(40, 0);
    await Promise.all([saveMessages("slow", said("long")), saveSessionsList([session("a")])]);

    expect(bridge.landed).toEqual(["set sessions", "set messages:slow"]);
  });

  it("goes on after a write that failed", async () => {
    bridge.failNext = true;
    await expect(saveSessionsList([session("a")])).rejects.toThrow(
      "the store did not answer",
    );
    await saveSessionsList([session("b")]);

    expect((await loadAll()).sessions.map((s) => s.id)).toEqual(["b"]);
  });
});
