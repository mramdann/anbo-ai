import { beforeEach, describe, expect, it, vi } from "vitest";

/** A disk of text files, each with a version that moves when it is written. */
const disk = vi.hoisted(() => {
  const files = new Map<string, { content: string; version: number }>();
  const read = async (path: string) => {
    const file = files.get(path);
    if (!file) throw new Error("path not accessible: not found (os error 2)");
    return {
      kind: "text" as const,
      content: file.content,
      size: file.content.length,
      mtime: 1,
      version: `v${file.version}`,
    };
  };
  const write = async (
    path: string,
    content: string,
    _workspace?: unknown,
    expected?: string,
  ) => {
    const file = files.get(path);
    const current = file ? `v${file.version}` : "missing";
    if (expected !== undefined && expected !== current)
      throw new Error("file changed after it was read");
    files.set(path, { content, version: (file?.version ?? 0) + 1 });
    return undefined;
  };
  return { files, read, write };
});

const nativeMock = vi.hoisted(() => ({
  canonicalize: vi.fn(async (path: string) => path),
  readFile: vi.fn(disk.read),
  writeFile: vi.fn(disk.write),
  createDir: vi.fn(async () => undefined),
}));

vi.mock("../lib/native", () => ({
  EXPECTED_MISSING_VERSION: "missing",
  native: nativeMock,
}));

import { usePlanStore } from "../store/planStore";
import { buildTools, type ToolContext } from "./tools";
import { makeToolContext, toolOptions } from "./tools.fixtures";

const FILE = "/workspace/notes.txt";

type Answer = Record<string, unknown>;

/** One conversation's tools: `run("edit", {...})` answers what the tool answers. */
function conversation(context: Partial<ToolContext> = {}) {
  const { tools } = buildTools(
    makeToolContext({ readCache: new Map(), ...context }),
  );
  const all = tools as unknown as Record<
    string,
    { execute?: (input: never, options: typeof toolOptions) => unknown }
  >;
  return async (name: string, input: Answer) => {
    const execute = all[name]?.execute;
    if (!execute) throw new Error(`${name} has no execute`);
    return (await execute(input as never, toolOptions)) as Answer;
  };
}

const queue = () => usePlanStore.getState().queue;

describe("plan mode: a queued file is the file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    disk.files.clear();
    usePlanStore.setState({ active: true, queue: [] });
  });

  // The second edit was computed from the disk, not from the first, and
  // apply refused it for its stale version: only the first reached the file.
  it("makes two edits of a file one change, and apply writes both", async () => {
    disk.files.set(FILE, { content: "one\ntwo\nthree\n", version: 1 });
    const run = conversation();

    await run("read_file", { path: FILE });
    const first = await run("edit", {
      path: FILE,
      old_string: "one",
      new_string: "ONE",
    });
    const second = await run("edit", {
      path: FILE,
      old_string: "two",
      new_string: "TWO",
    });

    expect(first).toMatchObject({ ok: true, queued_for_plan_review: true });
    expect(second).toMatchObject({ ok: true, queued_for_plan_review: true });
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      originalContent: "one\ntwo\nthree\n",
      proposedContent: "ONE\nTWO\nthree\n",
      expectedVersion: "v1",
    });
    expect(disk.files.get(FILE)?.content).toBe("one\ntwo\nthree\n");

    const results = await usePlanStore.getState().applyAll();

    expect(results.every((r) => r.ok)).toBe(true);
    expect(disk.files.get(FILE)?.content).toBe("ONE\nTWO\nthree\n");
    expect(queue()).toHaveLength(0);
  });

  // The read answered "not accessible" and the edit "read the file first".
  it("reads a new file back as queued and edits it in the same change", async () => {
    const run = conversation();

    const written = await run("write_file", { path: FILE, content: "alfa\nbeta\n" });
    const page = await run("read_file", { path: FILE, offset: 0, limit: 10 });
    const whole = await run("read_file", { path: FILE });
    const edited = await run("edit", {
      path: FILE,
      old_string: "alfa",
      new_string: "ALFA",
    });

    expect(written).toMatchObject({ ok: true, queued_for_plan_review: true });
    expect(page).toMatchObject({
      content: "alfa\nbeta\n",
      queued_for_plan_review: true,
    });
    // As after a write to disk: the model has that content already.
    expect(whole).toMatchObject({ unchanged: true, queued_for_plan_review: true });
    expect(edited).toMatchObject({ ok: true, queued_for_plan_review: true });
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      kind: "write_file",
      isNewFile: true,
      originalContent: "",
      proposedContent: "ALFA\nbeta\n",
      expectedVersion: "missing",
    });
    expect(disk.files.has(FILE)).toBe(false);

    await usePlanStore.getState().applyAll();
    expect(disk.files.get(FILE)?.content).toBe("ALFA\nbeta\n");
  });

  // The read gave the old content: the model saw its own write undone.
  it("reads a replaced file as replaced, and edits the replacement", async () => {
    disk.files.set(FILE, { content: "old\n", version: 4 });
    const run = conversation();

    await run("write_file", { path: FILE, content: "new first\nnew second\n" });
    const page = await run("read_file", { path: FILE, offset: 0, limit: 5 });
    await run("multi_edit", {
      path: FILE,
      edits: [{ old_string: "second", new_string: "2" }],
    });

    expect(page).toMatchObject({ content: "new first\nnew second\n" });
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      isNewFile: false,
      originalContent: "old\n",
      proposedContent: "new first\nnew 2\n",
      expectedVersion: "v4",
    });
  });

  it("shows the queued content to another conversation that reads the file", async () => {
    disk.files.set(FILE, { content: "old\n", version: 1 });
    await conversation()("write_file", { path: FILE, content: "queued\n" });

    const other = await conversation()("read_file", { path: FILE });

    expect(other).toMatchObject({
      content: "queued\n",
      queued_for_plan_review: true,
    });
  });

  it("leaves reads of files the plan does not touch as they were", async () => {
    disk.files.set(FILE, { content: "plain\n", version: 1 });
    const got = await conversation()("read_file", { path: FILE });

    expect(got).toMatchObject({ content: "plain\n" });
    expect(got).not.toHaveProperty("queued_for_plan_review");
  });

  // Written to disk, the file would have left its queued change stale.
  it("keeps a queued file the queue's after plan mode is left", async () => {
    disk.files.set(FILE, { content: "old\n", version: 1 });
    const other = "/workspace/other.txt";
    const run = conversation();
    await run("write_file", { path: FILE, content: "first\n" });

    usePlanStore.getState().disable();
    const again = await run("write_file", { path: FILE, content: "second\n" });
    const edited = await run("edit", {
      path: FILE,
      old_string: "second",
      new_string: "2nd",
    });
    const fresh = await run("write_file", { path: other, content: "straight\n" });

    expect(again).toMatchObject({ queued_for_plan_review: true });
    expect(edited).toMatchObject({ queued_for_plan_review: true });
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      originalContent: "old\n",
      proposedContent: "2nd\n",
    });
    expect(disk.files.get(FILE)?.content).toBe("old\n");
    // A file the plan never touched is written as plan mode off says.
    expect(fresh).not.toHaveProperty("queued_for_plan_review");
    expect(disk.files.get(other)?.content).toBe("straight\n");
  });

  it("does not let a file changed behind the plan be overwritten", async () => {
    disk.files.set(FILE, { content: "one\n", version: 1 });
    const run = conversation();
    await run("read_file", { path: FILE });
    await run("edit", { path: FILE, old_string: "one", new_string: "ONE" });
    disk.files.set(FILE, { content: "changed outside\n", version: 2 });

    const results = await usePlanStore.getState().applyAll();

    expect(results[0]).toMatchObject({ ok: false });
    expect(disk.files.get(FILE)?.content).toBe("changed outside\n");
    expect(queue()[0].error).toContain("file changed after it was read");
  });
});
