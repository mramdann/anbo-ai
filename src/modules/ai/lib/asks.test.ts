import { convertToModelMessages, type UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  countPendingAsks,
  holdsAsk,
  withAsksDenied,
  withCutCallsClosed,
} from "./asks";

const user = (id: string): UIMessage =>
  ({ id, role: "user", parts: [{ type: "text", text: "do it" }] }) as UIMessage;

const assistant = (id: string, parts: unknown[]): UIMessage =>
  ({ id, role: "assistant", parts }) as UIMessage;

const write = (state: string, approvalId: string, approved?: boolean) => ({
  type: "tool-write_file",
  toolCallId: `call-${approvalId}`,
  state,
  input: { path: "a.txt", content: "x" },
  approval: { id: approvalId, ...(approved === undefined ? {} : { approved }) },
});

describe("a conversation's pending asks", () => {
  it("counts the tool calls that wait for an answer", () => {
    const messages = [
      user("u1"),
      assistant("a1", [
        { type: "step-start" },
        write("output-available", "done"),
        write("approval-requested", "one"),
        write("approval-requested", "two"),
      ]),
    ];

    expect(countPendingAsks(messages)).toBe(2);
    expect(holdsAsk(messages, "two")).toBe(true);
    // An answered ask is no longer one to answer.
    expect(holdsAsk(messages, "done")).toBe(false);
    expect(holdsAsk(messages, "elsewhere")).toBe(false);
  });

  it("denies every pending ask before a new message, in older messages too", () => {
    const messages = [
      user("u1"),
      assistant("a1", [write("approval-requested", "old")]),
      user("u2"),
      assistant("a2", [
        write("output-available", "kept"),
        write("approval-requested", "new"),
      ]),
    ];

    const denied = withAsksDenied(messages);

    expect(countPendingAsks(denied)).toBe(0);
    const states = denied.flatMap((message) =>
      (message.parts as { state?: string }[]).map((part) => part.state),
    );
    expect(states).toEqual([
      undefined,
      "output-denied",
      undefined,
      "output-available",
      "output-denied",
    ]);
    const old = denied[1].parts[0] as {
      approval: { id: string; approved: boolean; reason: string };
    };
    // The shape the SDK turns into a denied tool result for the model: a call
    // left approved with no result fails every later request.
    expect(old.approval).toEqual({
      id: "old",
      approved: false,
      reason: "The user sent a new message instead of answering.",
    });
    expect(messages[1].parts[0]).toMatchObject({ state: "approval-requested" });
  });

  it("leaves the model a result for every tool call, also one answered and cut short", async () => {
    // Approved, then stopped before the call ran: the SDK runs an approved
    // call only while its answer is the last message.
    const messages = [
      user("u1"),
      assistant("a1", [
        { type: "step-start" },
        write("approval-responded", "cut", true),
        { ...write("input-available", "unasked"), approval: undefined },
        write("approval-requested", "waits"),
      ]),
    ];
    const next = [...withAsksDenied(messages), user("u2")];

    const model = await convertToModelMessages(next);
    const calls: string[] = [];
    const results: string[] = [];
    for (const message of model) {
      if (typeof message.content === "string") continue;
      for (const part of message.content) {
        if (part.type === "tool-call") calls.push(part.toolCallId);
        if (part.type === "tool-result") results.push(part.toolCallId);
      }
    }
    expect(calls).toEqual(["call-cut", "call-unasked", "call-waits"]);
    expect(results).toEqual(calls);
    const cut = {
      state: "output-error",
      errorText:
        "Stopped before a result came back; it may have run in part or not at all.",
    };
    expect(next[1].parts[1]).toMatchObject(cut);
    expect(next[1].parts[2]).toMatchObject(cut);
  });

  it("closes what a stopped run left at work and keeps the open asks", () => {
    const messages = [
      user("u1"),
      assistant("a1", [
        write("output-available", "done"),
        { ...write("input-available", "unasked"), approval: undefined },
        write("approval-requested", "waits"),
      ]),
    ];

    const kept = withCutCallsClosed(messages);

    expect(
      (kept[1].parts as { state?: string }[]).map((part) => part.state),
    ).toEqual(["output-available", "output-error", "approval-requested"]);
    expect(countPendingAsks(kept)).toBe(1);
    expect(withCutCallsClosed(kept)).toBe(kept);
  });

  it("hands the same messages back when nothing waits", () => {
    const messages = [
      user("u1"),
      assistant("a1", [write("output-denied", "x")]),
    ];

    expect(withAsksDenied(messages)).toBe(messages);
  });
});
