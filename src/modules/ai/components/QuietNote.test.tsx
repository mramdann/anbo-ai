import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A render to markup reads a zustand store's first state, so the note reads
// this instead.
const chat = vi.hoisted(() => ({
  agentMeta: { quietMinutes: null as number | null },
}));
vi.mock("../store/chatStore", () => ({
  useChatStore: (selector: (s: typeof chat) => unknown) => selector(chat),
}));

import { QuietNote } from "./QuietNote";

const note = () => renderToStaticMarkup(<QuietNote />);

describe("the note of a silent provider", () => {
  beforeEach(() => {
    chat.agentMeta = { quietMinutes: null };
  });

  it("is not there while the provider is heard, or under a minute", () => {
    expect(note()).toBe("");
  });

  // "Thinking…" was all the panel said, for as long as the silence took.
  it("says for how long nothing came, and that the wait is the user's to end", () => {
    chat.agentMeta = { quietMinutes: 1 };
    const first = note();
    expect(first).toContain("data-ai-quiet");
    expect(first).toContain('role="status"');
    expect(first).toMatch(/No data from the model for (<!-- -->)?1(<!-- -->)? min\./);
    expect(first).toContain("It may still answer; Stop");

    chat.agentMeta = { quietMinutes: 12 };
    expect(note()).toMatch(/for (<!-- -->)?12(<!-- -->)? min\./);
  });

  it("stands still", () => {
    chat.agentMeta = { quietMinutes: 3 };
    expect(note()).not.toMatch(/animate-|anbo-beat|anbo-turn|transition/);
  });
});
