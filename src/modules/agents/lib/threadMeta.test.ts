import { beforeEach, describe, expect, it, vi } from "vitest";

// The file as plugin-store holds it; a read waits until the test lets it go.
const file = new Map<string, unknown>();
let releaseRead: (() => void) | null = null;

vi.mock("@/lib/localStore", () => ({
  LocalLazyStore: class {
    async get(key: string) {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return file.get(key);
    }
    async set(key: string, value: unknown) {
      file.set(key, value);
    }
  },
}));

const { useThreadMeta } = await import("./threadMeta");

describe("thread names and marks", () => {
  beforeEach(() => {
    file.clear();
  });

  it("keeps every other thread's when one changes before the file is read", async () => {
    file.set("meta", {
      "claude:aaaaaaaa-1": { title: "Kept", pinnedAt: 5 },
      "claude:bbbbbbbb-2": {
        title: "Mine",
        sideChats: [{ id: "s1", title: "first", createdAt: 1 }],
      },
    });
    const store = useThreadMeta.getState();
    store.setArchived("claude:cccccccc-3", true);
    store.setPinned("claude:bbbbbbbb-2", true);
    store.addSideChat("claude:bbbbbbbb-2", {
      id: "s2",
      title: "second",
      createdAt: 2,
    });
    // Nothing is written over before the file is read.
    expect(
      (file.get("meta") as Record<string, unknown>)["claude:aaaaaaaa-1"],
    ).toBeDefined();
    releaseRead?.();
    await useThreadMeta.getState().hydrate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const saved = file.get("meta") as Record<
      string,
      {
        title?: string;
        pinnedAt?: number;
        archivedAt?: number;
        sideChats?: { id: string }[];
      }
    >;
    expect(saved["claude:aaaaaaaa-1"]).toEqual({ title: "Kept", pinnedAt: 5 });
    expect(saved["claude:bbbbbbbb-2"]?.title).toBe("Mine");
    expect(saved["claude:bbbbbbbb-2"]?.pinnedAt).toBeGreaterThan(0);
    expect(saved["claude:bbbbbbbb-2"]?.sideChats?.map((c) => c.id)).toEqual([
      "s1",
      "s2",
    ]);
    expect(saved["claude:cccccccc-3"]?.archivedAt).toBeGreaterThan(0);
    expect(useThreadMeta.getState().meta).toEqual(saved);
  });
});
