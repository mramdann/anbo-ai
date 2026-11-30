import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeMock = vi.hoisted(() => ({
  writeFile: vi.fn(async (..._args: unknown[]) => undefined),
  createDir: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock("../lib/native", () => ({ native: nativeMock }));

import { queuedFile, usePlanStore, type QueuedEdit } from "./planStore";

const FILE = "/workspace/a.txt";

const change = (over: Partial<QueuedEdit> = {}): QueuedEdit => ({
  id: `q-${Math.random().toString(36).slice(2)}`,
  kind: "edit",
  path: FILE,
  originalContent: "one\ntwo\n",
  proposedContent: "ONE\ntwo\n",
  isNewFile: false,
  expectedVersion: "disk-version",
  ...over,
});

const queue = () => usePlanStore.getState().queue;

describe("the plan's queue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeMock.writeFile.mockResolvedValue(undefined);
    nativeMock.createDir.mockResolvedValue(undefined);
    usePlanStore.setState({ active: true, queue: [] });
  });

  // A second entry for a file was computed from the disk and refused at
  // apply for its stale version: of two edits only the first reached it.
  it("holds one change a file: a later one folds into the first", () => {
    const first = change();
    usePlanStore.getState().enqueue(first);
    usePlanStore.getState().enqueue(
      change({
        kind: "multi_edit",
        originalContent: "ONE\ntwo\n",
        proposedContent: "ONE\nTWO\n",
        expectedVersion: undefined,
      }),
    );

    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      id: first.id,
      kind: "edit",
      originalContent: "one\ntwo\n",
      proposedContent: "ONE\nTWO\n",
      expectedVersion: "disk-version",
    });
  });

  it("keeps a new file new through the changes that follow", () => {
    usePlanStore.getState().enqueue(
      change({
        kind: "write_file",
        originalContent: "",
        proposedContent: "alfa\n",
        isNewFile: true,
        expectedVersion: "missing",
      }),
    );
    usePlanStore.getState().enqueue(change({ proposedContent: "ALFA\n" }));

    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      kind: "write_file",
      isNewFile: true,
      originalContent: "",
      proposedContent: "ALFA\n",
      expectedVersion: "missing",
    });
  });

  it("keeps other files, and the same path of another environment, apart", () => {
    usePlanStore.getState().enqueue(change());
    usePlanStore.getState().enqueue(change({ path: "/workspace/b.txt" }));
    usePlanStore
      .getState()
      .enqueue(change({ workspace: { kind: "wsl", distro: "Ubuntu" } }));

    expect(queue()).toHaveLength(3);
  });

  it("drops a change that puts the file back as the disk has it", () => {
    usePlanStore.getState().enqueue(change());
    usePlanStore.getState().enqueue(change({ proposedContent: "one\ntwo\n" }));

    expect(queue()).toHaveLength(0);
  });

  it("holds a folder once", () => {
    const folder = change({ kind: "create_directory", path: "/workspace/d" });
    usePlanStore.getState().enqueue(folder);
    usePlanStore.getState().enqueue({ ...folder, id: "again" });

    expect(queue()).toHaveLength(1);
  });

  // Exit and /plan emptied the queue without a word. That could not be
  // reached while the review covered the panel; in the middle of a run it can.
  it("keeps what is queued when plan mode is left", () => {
    usePlanStore.getState().enqueue(change());
    usePlanStore.getState().disable();
    expect(usePlanStore.getState().active).toBe(false);
    expect(queue()).toHaveLength(1);

    usePlanStore.getState().toggle();
    usePlanStore.getState().toggle();
    expect(usePlanStore.getState().active).toBe(false);
    expect(queue()).toHaveLength(1);

    usePlanStore.getState().clear();
    expect(queue()).toHaveLength(0);
  });

  // The user went back to the chat: the review stays away until there is
  // something new to look at, or they ask for it.
  it("keeps a review the user left hidden until a change is queued", () => {
    const folder = change({ kind: "create_directory", path: "/workspace/d" });
    usePlanStore.getState().enqueue(change());
    usePlanStore.getState().enqueue(folder);
    usePlanStore.getState().hideReview();
    expect(usePlanStore.getState().reviewHidden).toBe(true);

    // The same folder again changes nothing, so nothing comes back.
    usePlanStore.getState().enqueue({ ...folder, id: "again" });
    expect(usePlanStore.getState().reviewHidden).toBe(true);

    usePlanStore.getState().enqueue(change({ proposedContent: "ONE\nTWO\n" }));
    expect(usePlanStore.getState().reviewHidden).toBe(false);

    usePlanStore.getState().hideReview();
    usePlanStore.getState().enqueue(change({ path: "/workspace/new.txt" }));
    expect(usePlanStore.getState().reviewHidden).toBe(false);

    usePlanStore.getState().hideReview();
    usePlanStore.getState().showReview();
    expect(usePlanStore.getState().reviewHidden).toBe(false);

    usePlanStore.getState().hideReview();
    usePlanStore.getState().clear();
    expect(usePlanStore.getState().reviewHidden).toBe(false);
    expect(queue()).toHaveLength(0);
  });

  it("gives a file's queued change to whoever reads the file", () => {
    usePlanStore.getState().enqueue(change());
    usePlanStore
      .getState()
      .enqueue(change({ kind: "create_directory", path: "/workspace/d" }));

    expect(queuedFile(FILE)?.proposedContent).toBe("ONE\ntwo\n");
    expect(queuedFile(FILE, { kind: "local" })).toBeDefined();
    expect(queuedFile(FILE, { kind: "wsl", distro: "Ubuntu" })).toBeUndefined();
    expect(queuedFile("/workspace/d")).toBeUndefined();
    expect(queuedFile("/workspace/other.txt")).toBeUndefined();
  });
});

describe("applying the plan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeMock.writeFile.mockResolvedValue(undefined);
    nativeMock.createDir.mockResolvedValue(undefined);
    usePlanStore.setState({ active: true, queue: [] });
  });

  it("writes each file once, where it lives, against the version it was read at", async () => {
    const wsl = { kind: "wsl" as const, distro: "Ubuntu" };
    usePlanStore.getState().enqueue(change());
    usePlanStore.getState().enqueue(change({ proposedContent: "ONE\nTWO\n" }));
    usePlanStore
      .getState()
      .enqueue(change({ kind: "create_directory", path: "/home/me/d", workspace: wsl }));

    const results = await usePlanStore.getState().applyAll();

    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(nativeMock.writeFile).toHaveBeenCalledTimes(1);
    expect(nativeMock.writeFile).toHaveBeenCalledWith(
      FILE,
      "ONE\nTWO\n",
      undefined,
      "disk-version",
    );
    expect(nativeMock.createDir).toHaveBeenCalledWith("/home/me/d", wsl);
    expect(queue()).toHaveLength(0);
  });

  // It went without a word: the queue was emptied whatever apply answered.
  it("keeps what could not be applied, with why", async () => {
    const stale = change();
    const fine = change({ path: "/workspace/b.txt" });
    usePlanStore.getState().enqueue(stale);
    usePlanStore.getState().enqueue(fine);
    nativeMock.writeFile.mockImplementation(async (path: unknown) => {
      if (path === FILE) throw new Error("file changed after it was read");
      return undefined;
    });

    const results = await usePlanStore.getState().applyAll();

    expect(results.map((r) => r.ok)).toEqual([false, true]);
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      id: stale.id,
      error: "file changed after it was read",
    });

    // A change of the file made after that takes the error away again.
    usePlanStore.getState().enqueue(change({ proposedContent: "third\n" }));
    expect(queue()[0].error).toBeUndefined();
  });

  it("keeps what was queued while it ran", async () => {
    usePlanStore.getState().enqueue(change());
    nativeMock.writeFile.mockImplementation(async () => {
      usePlanStore.getState().enqueue(change({ path: "/workspace/late.txt" }));
      return undefined;
    });

    await usePlanStore.getState().applyAll();

    expect(queue().map((q) => q.path)).toEqual(["/workspace/late.txt"]);
  });
});
