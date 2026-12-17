import { describe, expect, it } from "vitest";
import {
  applyBatch,
  CHAT_KEEP,
  type ChatItem,
  type ChatList,
  groupRows,
  relativeSummary,
} from "./chatItems";

const empty: ChatList = { items: [], truncated: false };

function item(id: string, kind: ChatItem["kind"] = "assistant"): ChatItem {
  return { id, kind, text: id };
}

describe("applyBatch", () => {
  it("replaces the list on a reset and updates items by id afterwards", () => {
    const first = applyBatch(empty, {
      reset: true,
      truncated: true,
      items: [item("a"), { ...item("t", "tool"), status: "running" }],
    });
    expect(first.truncated).toBe(true);
    const kept = first.items[0];

    const next = applyBatch(first, {
      reset: false,
      truncated: false,
      items: [{ ...item("t", "tool"), status: "done" }, item("b")],
    });
    expect(next.items.map((entry) => entry.id)).toEqual(["a", "t", "b"]);
    expect(next.items[1].status).toBe("done");
    // An unchanged item is the same object, so its row is not redrawn.
    expect(next.items[0]).toBe(kept);
  });

  it("keeps the newest items and says older ones exist", () => {
    let list = empty;
    for (let index = 0; index < CHAT_KEEP + 3; index += 1)
      list = applyBatch(list, {
        reset: false,
        truncated: false,
        items: [item(`m${index}`)],
      });
    expect(list.items).toHaveLength(CHAT_KEEP);
    expect(list.items[0].id).toBe("m3");
    expect(list.truncated).toBe(true);
  });
});

describe("relativeSummary", () => {
  const cwd = "D:/projects/sandbox/qc-2";
  it("takes the workspace folder off paths in either slash and any case", () => {
    expect(relativeSummary("D:\\projects\\sandbox\\qc-2\\app\\x.js", cwd)).toBe(
      "app\\x.js",
    );
    expect(relativeSummary("d:/PROJECTS/sandbox/qc-2/app/x.js", cwd)).toBe(
      "app/x.js",
    );
    expect(relativeSummary("D:\\projects\\sandbox\\qc-2", cwd)).toBe(".");
  });
  it("leaves other paths, longer folder names and plain text alone", () => {
    expect(relativeSummary("D:\\projects\\sandbox\\qc-22\\a", cwd)).toBe(
      "D:\\projects\\sandbox\\qc-22\\a",
    );
    expect(relativeSummary("git log --oneline -3", cwd)).toBe(
      "git log --oneline -3",
    );
    expect(relativeSummary("D:\\x\\a", null)).toBe("D:\\x\\a");
  });
  it("matches case on a POSIX path", () => {
    expect(relativeSummary("/home/u/Repo/a.ts", "/home/u/repo")).toBe(
      "/home/u/Repo/a.ts",
    );
    expect(relativeSummary("cat /home/u/repo/a.ts", "/home/u/repo/")).toBe(
      "cat a.ts",
    );
  });
});

describe("groupRows", () => {
  it("puts tool calls in a row together and leaves messages alone", () => {
    const rows = groupRows([
      item("u", "user"),
      item("t1", "tool"),
      item("t2", "tool"),
      item("a"),
      item("t3", "tool"),
    ]);
    expect(rows.map((row) => row.kind)).toEqual([
      "message",
      "tools",
      "message",
      "tools",
    ]);
    const tools = rows[1];
    expect(tools.kind === "tools" && tools.items.map((t) => t.id)).toEqual([
      "t1",
      "t2",
    ]);
  });
});
