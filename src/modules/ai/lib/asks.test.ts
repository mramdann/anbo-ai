import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { countPendingAsks, holdsAsk } from "./asks";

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
});
