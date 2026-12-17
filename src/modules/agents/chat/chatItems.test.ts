import { describe, expect, it } from "vitest";
import {
  applyBatch,
  buildTurns,
  CHAT_KEEP,
  type ChatItem,
  type ChatList,
  formatDuration,
  groupRows,
  groupTitle,
  latestTodos,
  modelLabel,
  pendingQuestion,
  relativeSummary,
  toolKind,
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

describe("turns", () => {
  const user = (id: string, at: number): ChatItem => ({
    id,
    kind: "user",
    text: "do it",
    at,
  });
  const tool = (
    id: string,
    name: string,
    at: number,
    extra: Partial<ChatItem> = {},
  ): ChatItem => ({
    id,
    kind: "tool",
    text: id,
    tool: name,
    status: "done",
    at,
    ...extra,
  });
  const said = (id: string, at: number): ChatItem => ({
    id,
    kind: "assistant",
    text: id,
    at,
  });

  it("folds the work before the last tool call and keeps the answer after it", () => {
    const turns = buildTurns([
      user("u1", 1_000),
      said("plan", 2_000),
      tool("r1", "Read", 3_000),
      tool("r2", "Read", 4_000),
      tool("b1", "Bash", 5_000, { status: "error" }),
      said("done", 9_000),
      { id: "n", kind: "note", text: "Conversation compacted" },
      user("u2", 20_000),
    ]);
    expect(turns.map((turn) => turn.kind)).toEqual(["turn", "note", "turn"]);
    const first = turns[0];
    if (first.kind !== "turn") throw new Error("not a turn");
    expect(first.work.map((entry) => entry.kind)).toEqual([
      "text",
      "group",
      "group",
    ]);
    expect(first.answer.map((item) => item.id)).toEqual(["done"]);
    expect((first.endedAt ?? 0) - (first.startedAt ?? 0)).toBe(8_000);
    expect(first.tools).toBe(3);
    expect(first.failed).toBe(1);
  });

  it("names groups by what they did", () => {
    const edits = [
      tool("e1", "Edit", 1, {
        meta: {
          kind: "edit",
          file: "a",
          added: 1,
          removed: 0,
          lines: [],
          more: 0,
        },
      }),
      tool("e2", "Edit", 2, {
        meta: {
          kind: "edit",
          file: "a",
          added: 1,
          removed: 0,
          lines: [],
          more: 0,
        },
      }),
    ];
    expect(groupTitle("edit", edits)).toBe("Edited 1 file");
    expect(groupTitle("command", [tool("b", "Bash", 1)])).toBe("Ran 1 command");
    expect(toolKind(tool("x", "mcp__anbo__browser_open", 1))).toBe("browser");
    expect(toolKind(tool("y", "exec", 1))).toBe("command");
  });

  it("finds the open question and the latest task list", () => {
    const question = tool("q", "AskUserQuestion", 1, {
      status: "running",
      meta: {
        kind: "question",
        questions: [
          { question: "Tea?", header: "", multiSelect: false, options: [] },
        ],
      },
    });
    expect(pendingQuestion([user("u", 0), question])?.item.id).toBe("q");
    expect(pendingQuestion([question, user("u", 2)])).toBeNull();
    const todos = tool("t", "TodoWrite", 1, {
      meta: { kind: "todos", todos: [{ text: "a", status: "completed" }] },
    });
    expect(latestTodos([todos, said("x", 2)])?.todos).toHaveLength(1);
  });

  it("writes durations and model names for people", () => {
    expect(formatDuration(8_400)).toBe("8s");
    expect(formatDuration(133_000)).toBe("2m 13s");
    expect(formatDuration(3_840_000)).toBe("1h 4m");
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("claude-sonnet-5")).toBe("Sonnet 5");
    expect(modelLabel("gpt-6-luna")).toBe("gpt-6-luna");
  });
});

describe("stopped turns", () => {
  it("marks the turn the user stopped instead of showing a row", () => {
    const turns = buildTurns([
      { id: "u1", kind: "user", text: "read all", at: 1_000 },
      {
        id: "t1",
        kind: "tool",
        text: "a.html",
        tool: "Read",
        status: "error",
        at: 2_000,
      },
      {
        id: "stop-1",
        kind: "note",
        text: "Stopped",
        at: 3_000,
        meta: { kind: "stopped" },
      },
      { id: "u2", kind: "user", text: "again", at: 4_000 },
    ]);
    expect(turns.map((turn) => turn.kind)).toEqual(["turn", "turn"]);
    const [first, second] = turns;
    expect(first.kind === "turn" && first.stopped).toBe(true);
    expect(second.kind === "turn" && second.stopped).toBe(false);
  });
});

describe("after a stop", () => {
  it("starts a new turn for what the agent says next", () => {
    const turns = buildTurns([
      { id: "u1", kind: "user", text: "read all", at: 1_000 },
      {
        id: "t1",
        kind: "tool",
        text: "a.html",
        tool: "Read",
        status: "done",
        at: 2_000,
      },
      {
        id: "stop-1",
        kind: "note",
        text: "Stopped",
        at: 3_000,
        meta: { kind: "stopped" },
      },
      {
        id: "a1",
        kind: "assistant",
        text: "No response requested.",
        at: 900_000,
      },
    ]);
    expect(turns).toHaveLength(2);
    const [first, second] = turns;
    expect(first.kind === "turn" && first.stopped).toBe(true);
    expect(first.kind === "turn" && first.endedAt).toBe(2_000);
    expect(second.kind === "turn" && second.user).toBe(null);
  });
});
