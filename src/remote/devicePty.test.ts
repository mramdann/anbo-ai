import { heldPtySize, ptySizeTaken } from "@/modules/terminal/lib/ptySize";
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.hoisted(() => vi.fn());
vi.mock("./connection", () => ({ call }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import { attachDevicePty, deliverPtySize, reattachAll } from "./devicePty";

const COMPUTER = { cols: 200, rows: 47 };
const PAGE = { cols: 164, rows: 40 };

function answers(ptyId: number, yours = false) {
  call.mockImplementation(async (op: string) =>
    op === "term.attach"
      ? { ptyId, ...COMPUTER, text: "", since: "", offset: 0, yours }
      : true,
  );
}

function attach(leafId: number, take = vi.fn()) {
  const handlers = { onData: vi.fn(), onExit: vi.fn() };
  return attachDevicePty(leafId, handlers, vi.fn(), take);
}

const said = (op: string) => call.mock.calls.filter(([name]) => name === op);
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => call.mockReset());

describe("a page's terminal and its size", () => {
  it("follows the computer until it is used, then says so once", async () => {
    answers(1);
    await attach(11);
    expect(heldPtySize(1)).toEqual(COMPUTER);
    ptySizeTaken(1, COMPUTER);
    ptySizeTaken(1, PAGE);
    expect(said("term.used")).toEqual([
      ["term.used", { ptyId: 1, ...COMPUTER }],
    ]);
  });

  it("says so again once another screen has been used", async () => {
    answers(2);
    await attach(12);
    ptySizeTaken(2, PAGE);
    deliverPtySize(2, COMPUTER);
    expect(heldPtySize(2)).toEqual(COMPUTER);
    ptySizeTaken(2, PAGE);
    expect(said("term.used")).toHaveLength(2);
  });

  it("keeps its say over a cut line only while it was used last", async () => {
    answers(3);
    const take = vi.fn();
    const session = await attach(13, take);
    reattachAll();
    await settled();
    expect(take).not.toHaveBeenCalled();
    answers(3, true);
    reattachAll();
    await settled();
    expect(take).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("leaves a terminal it does not show alone", () => {
    ptySizeTaken(99, PAGE);
    deliverPtySize(99, PAGE);
    expect(call).not.toHaveBeenCalled();
    expect(heldPtySize(99)).toBeNull();
  });
});
