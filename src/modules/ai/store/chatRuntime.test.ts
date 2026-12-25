import type { UIMessage, UIMessageChunk } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { sendMessages } = vi.hoisted(() => ({ sendMessages: vi.fn() }));

vi.mock("../lib/transport", () => ({
  createContextAwareTransport: () => ({
    sendMessages,
    reconnectToStream: async () => null,
  }),
}));

import { getOrCreateChat, sendUserMessage } from "./chatRuntime";

/** A run whose tool call is at work until the run is stopped or breaks off. */
function atWork(signal: AbortSignal | undefined, breaksOff: boolean) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: "start" });
      controller.enqueue({ type: "start-step" });
      controller.enqueue({
        type: "tool-input-available",
        toolCallId: "call-1",
        toolName: "bash_run",
        input: { command: "pnpm test" },
      });
      if (breaksOff) {
        setTimeout(() => controller.error(new Error("cut off")), 20);
      }
      signal?.addEventListener("abort", () =>
        controller.error(new DOMException("stopped", "AbortError")),
      );
    },
  });
}

const states = (messages: UIMessage[]) =>
  messages.flatMap((message) =>
    (message.parts as { type: string; state?: string }[])
      .filter((part) => part.type.startsWith("tool-"))
      .map((part) => part.state),
  );

beforeEach(() => {
  sendMessages.mockReset();
});

describe("a run that ends with a tool call at work", () => {
  it.each([
    ["stopped by the user", false],
    ["broken off by an error", true],
  ])("closes the call when it is %s", async (name, breaksOff) => {
    const id = `cut-${name}`;
    sendMessages.mockImplementation(
      async ({ abortSignal }: { abortSignal?: AbortSignal }) =>
        atWork(abortSignal, breaksOff),
    );
    const sent = sendUserMessage(id, { text: "go" });
    const chat = getOrCreateChat(id);
    if (!breaksOff) {
      await vi.waitFor(() =>
        expect(states(chat.messages)).toEqual(["input-available"]),
      );
      await chat.stop();
    }
    await sent;
    expect(states(chat.messages)).toEqual(["output-error"]);
  });
});
