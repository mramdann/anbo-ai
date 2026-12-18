import { beforeEach, describe, expect, it, vi } from "vitest";

// A plugin-store whose writes take longer the earlier they were made, as when
// Tauri runs its async commands at the same time: without an order of its
// own, the first write would land last.
const landed: Array<[string, unknown]> = [];
let pending = 0;

vi.mock("@tauri-apps/api/path", () => ({
  appLocalDataDir: async () => "C:/data",
  join: async (...parts: string[]) => parts.join("/"),
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    values = new Map<string, unknown>();
    async set(key: string, value: unknown) {
      const wait = 40 - pending * 10;
      pending += 1;
      await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 0)));
      pending -= 1;
      this.values.set(key, value);
      landed.push([key, value]);
    }
    async get(key: string) {
      return this.values.get(key);
    }
    async delete(key: string) {
      return this.values.delete(key);
    }
    async entries() {
      return [...this.values.entries()];
    }
    async save() {}
  },
}));

const { LocalLazyStore } = await import("./localStore");

describe("LocalLazyStore", () => {
  beforeEach(() => {
    landed.length = 0;
    pending = 0;
  });

  it("lands quick writes of one key in the order they were made", async () => {
    const store = new LocalLazyStore("tasks.json");
    const writes = [3, 2, 1, 0].map((left) => store.set("tasks", left));
    await Promise.all(writes);
    expect(landed.map(([, value]) => value)).toEqual([3, 2, 1, 0]);
    expect(await store.get("tasks")).toBe(0);
  });

  it("reads what was written before the read was asked", async () => {
    const store = new LocalLazyStore("prefs.json");
    void store.set("theme", "dark");
    expect(await store.get("theme")).toBe("dark");
    void store.delete("theme");
    expect(await store.entries()).toEqual([]);
  });

  it("goes on after a call fails", async () => {
    const store = new LocalLazyStore("broken.json");
    const failing = (
      store as unknown as {
        inOrder: (call: () => Promise<never>) => Promise<never>;
      }
    ).inOrder(() => Promise.reject(new Error("disk full")));
    await expect(failing).rejects.toThrow("disk full");
    await store.set("after", 1);
    expect(await store.get("after")).toBe(1);
  });

  it("goes on when a call never answers", async () => {
    vi.useFakeTimers();
    try {
      const store = new LocalLazyStore("stuck.json");
      void (
        store as unknown as {
          inOrder: (call: () => Promise<never>) => Promise<never>;
        }
      ).inOrder(() => new Promise<never>(() => {}));
      const after = store.set("after", 1);
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(100);
      await after;
      expect(landed.map(([key]) => key)).toContain("after");
    } finally {
      vi.useRealTimers();
    }
  });
});
