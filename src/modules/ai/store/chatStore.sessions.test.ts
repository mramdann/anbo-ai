import type { Chat, UIMessage } from "@ai-sdk/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => ({
  messages: vi.fn(async (_id: string, _messages: unknown) => {}),
}));

vi.mock("../lib/sessions", () => ({
  deleteSessionData: vi.fn(async () => {}),
  deriveTitle: () => "New chat",
  loadAll: vi.fn(async () => ({ sessions: [], activeId: null })),
  loadMessages: vi.fn(async () => null),
  newSessionId: () => `s-${Math.random().toString(36).slice(2)}`,
  saveActiveId: vi.fn(async () => {}),
  saveMessages: saved.messages,
  saveSessionsList: vi.fn(async () => {}),
}));
vi.mock("../lib/shellSessions", () => ({
  releaseShellSessionsForChat: vi.fn(),
}));
vi.mock("../lib/todos", () => ({
  deleteTodos: vi.fn(async () => {}),
  loadTodos: vi.fn(async () => []),
  saveTodos: vi.fn(async () => {}),
}));

import {
  chats,
  flushPersist,
  sessionMetaOf,
  touchChat,
  useChatStore,
} from "./chatStore";

type FakeChat = Chat<UIMessage> & {
  stop: ReturnType<typeof vi.fn>;
  addToolApprovalResponse: ReturnType<typeof vi.fn>;
};

const ask = (approvalId: string): UIMessage =>
  ({
    id: `m-${approvalId}`,
    role: "assistant",
    parts: [
      {
        type: "tool-write_file",
        toolCallId: `call-${approvalId}`,
        state: "approval-requested",
        input: { path: "a.txt", content: "x" },
        approval: { id: approvalId },
      },
    ],
  }) as UIMessage;

function fakeChat(status = "ready", messages: UIMessage[] = []): FakeChat {
  return {
    status,
    messages,
    stop: vi.fn(async () => {}),
    addToolApprovalResponse: vi.fn(async () => {}),
  } as unknown as FakeChat;
}

const meta = (id: string) => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
});

describe("several conversations at work", () => {
  beforeEach(() => {
    chats.clear();
    saved.messages.mockClear();
    for (const id of ["a", "b"]) useChatStore.getState().deleteSession(id);
    chats.set("a", fakeChat());
    chats.set("b", fakeChat());
    useChatStore.setState({
      sessions: [meta("a"), meta("b")],
      activeSessionId: "a",
      sessionStatus: {},
    });
    useChatStore.getState().patchSessionMeta("a", { status: "idle" });
  });

  it("keeps each conversation's status, step, tokens and error apart", () => {
    const store = useChatStore.getState();
    store.patchSessionMeta("a", { status: "streaming", step: "write_file" });
    // What happens in a conversation that is not shown stays its own: its
    // failure and its tokens once stood in the panel of the one shown.
    store.patchSessionMeta("b", {
      status: "error",
      error: "the provider refused",
      tokens: { inputTokens: 900, outputTokens: 9, cachedInputTokens: 0 },
    });

    const state = useChatStore.getState();
    expect(state.agentMeta).toMatchObject({
      status: "streaming",
      step: "write_file",
      error: null,
    });
    expect(state.agentMeta.tokens.inputTokens).toBe(0);
    expect(state.sessionStatus).toEqual({ a: "streaming", b: "error" });
    expect(sessionMetaOf("b").error).toBe("the provider refused");
  });

  it("shows a conversation's own state when it is shown again", () => {
    const store = useChatStore.getState();
    store.patchSessionMeta("a", { status: "streaming" });
    store.patchSessionMeta("b", { status: "awaiting-approval", approvalsPending: 1 });

    // Both at work: showing the other one once said idle, with no Stop.
    store.switchSession("b");
    expect(useChatStore.getState().agentMeta).toMatchObject({
      status: "awaiting-approval",
      approvalsPending: 1,
    });
    store.switchSession("a");
    expect(useChatStore.getState().agentMeta.status).toBe("streaming");
    expect(useChatStore.getState().sessionStatus).toEqual({
      a: "streaming",
      b: "awaiting-approval",
    });
  });

  it("keeps autonomy with its own conversation, and a new one asks", () => {
    const store = useChatStore.getState();
    store.patchAgentMeta({ autonomy: "yolo" });
    expect(sessionMetaOf("a").autonomy).toBe("yolo");
    // What one conversation may do unasked never reaches the others.
    expect(sessionMetaOf("b").autonomy).toBe("ask");

    store.switchSession("b");
    expect(useChatStore.getState().agentMeta.autonomy).toBe("ask");
    store.patchSessionMeta("a", { status: "streaming", step: "bash_run" });
    store.switchSession("a");
    expect(useChatStore.getState().agentMeta.autonomy).toBe("yolo");

    const fresh = store.newSession();
    expect(useChatStore.getState().agentMeta.autonomy).toBe("ask");
    expect(sessionMetaOf(fresh).autonomy).toBe("ask");

    store.deleteSession("a");
    expect(sessionMetaOf("a").autonomy).toBe("ask");
    store.deleteSession(fresh);
  });

  it("drops a conversation's status when it is idle again or deleted", () => {
    const store = useChatStore.getState();
    store.patchSessionMeta("a", { status: "thinking" });
    store.patchSessionMeta("b", { status: "thinking" });
    store.patchSessionMeta("a", { status: "idle" });
    expect(useChatStore.getState().sessionStatus).toEqual({ b: "thinking" });

    store.deleteSession("b");
    expect(useChatStore.getState().sessionStatus).toEqual({});
    expect(sessionMetaOf("b").status).toBe("idle");
  });

  it("answers an ask in the conversation that holds it, shown or not", () => {
    const holder = fakeChat("ready", [ask("x")]);
    chats.set("b", holder);

    // The diff tab's Accept once went to the conversation shown and was lost.
    useChatStore.getState().respondToApproval("x", true);

    expect(holder.addToolApprovalResponse).toHaveBeenCalledWith({
      id: "x",
      approved: true,
    });
    expect(
      (chats.get("a") as FakeChat).addToolApprovalResponse,
    ).not.toHaveBeenCalled();
  });

  it("never drops a conversation at work or waiting for a newer one", () => {
    chats.clear();
    const running = fakeChat("streaming");
    const waiting = fakeChat("ready", [ask("w")]);
    const idle = fakeChat();
    touchChat("running", running);
    touchChat("waiting", waiting);
    touchChat("idle", idle);
    for (let i = 0; i < 6; i += 1) touchChat(`more-${i}`, fakeChat());

    // The ninth: the oldest idle one goes, the two at work stay.
    expect(chats.has("running")).toBe(true);
    expect(chats.has("waiting")).toBe(true);
    expect(chats.has("idle")).toBe(false);
    expect(idle.stop).toHaveBeenCalled();
    expect(running.stop).not.toHaveBeenCalled();
    expect(waiting.stop).not.toHaveBeenCalled();
    expect(chats.size).toBe(8);
  });

  it("does not write a deleted conversation back", () => {
    const store = useChatStore.getState();
    store.persistMessages("a", [ask("kept")]);
    store.persistMessages("gone", [ask("lost")]);
    flushPersist();

    expect(saved.messages.mock.calls.map((call) => call[0])).toEqual(["a"]);
  });
});
