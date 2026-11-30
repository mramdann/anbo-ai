import type { ToolUIPart } from "ai";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A render to markup reads a zustand store's first state, so the two
// components read this one instead: what the store holds for the shown
// conversation (chatStore.sessions.test.ts keeps that part).
const state = vi.hoisted(() => ({
  activeSessionId: "a" as string | null,
  agentMeta: { autonomy: "ask" },
  patchAgentMeta: () => {},
  live: { getCwd: () => null },
}));
vi.mock("../store/chatStore", () => {
  const useChatStore = (selector: (s: typeof state) => unknown) =>
    selector(state);
  useChatStore.getState = () => state;
  return { useChatStore };
});

import { ASKS_OUTSIDE, AUTONOMY } from "../lib/autonomy";
import { AutonomyMenu, AutonomyStrip } from "./AiAutonomy";
import { AiToolApproval } from "./AiToolApproval";

describe("the mark of a conversation that runs things unasked", () => {
  beforeEach(() => {
    state.activeSessionId = "a";
    state.agentMeta = { autonomy: "ask" };
  });

  it("is not there while every change asks", () => {
    expect(renderToStaticMarkup(<AutonomyStrip />)).toBe("");
  });

  it("names the level and what runs by itself, with a way back", () => {
    for (const level of ["files", "yolo"] as const) {
      state.agentMeta = { autonomy: level };
      const markup = renderToStaticMarkup(<AutonomyStrip />);
      expect(markup).toContain(`data-ai-autonomy="${level}"`);
      expect(markup).toContain(AUTONOMY[level].label);
      expect(markup).toContain(AUTONOMY[level].hint);
      expect(markup).toContain("Ask again");
    }
    expect(renderToStaticMarkup(<AutonomyStrip />)).toContain("bg-destructive");
  });

  // It stands for as long as the level holds: hours. Nothing in it moves.
  it("stands still", () => {
    state.agentMeta = { autonomy: "yolo" };
    const markup = renderToStaticMarkup(<AutonomyStrip />);
    expect(markup).not.toMatch(/animate-|anbo-beat|anbo-turn/);
  });

  it("says the level on the menu's button, in the level's colour", () => {
    const asking = renderToStaticMarkup(<AutonomyMenu />);
    expect(asking).toContain(">Ask<");
    expect(asking).toContain(" text-muted-foreground");
    expect(asking).not.toContain('disabled=""');

    state.agentMeta = { autonomy: "yolo" };
    const markup = renderToStaticMarkup(<AutonomyMenu />);
    expect(markup).toContain(">Yolo<");
    expect(markup).toContain(" text-destructive");
    expect(markup).toContain(`title="Approvals: ${AUTONOMY.yolo.hint}"`);
  });

  it("cannot be set before there is a conversation to set it for", () => {
    state.activeSessionId = null;
    expect(renderToStaticMarkup(<AutonomyMenu />)).toContain('disabled=""');
  });
});

describe("a card that asks at a level where its kind runs by itself", () => {
  const part = (requestReason?: string) =>
    ({
      type: "tool-write_file",
      toolCallId: "call-1",
      state: "approval-requested",
      input: { path: "/elsewhere/a.txt", content: "x" },
      approval: { id: "ask-1", ...(requestReason ? { requestReason } : {}) },
    }) as unknown as Extract<ToolUIPart, { state: "approval-requested" }>;

  it("says why", () => {
    const markup = renderToStaticMarkup(
      <AiToolApproval
        part={part(ASKS_OUTSIDE)}
        toolName="write_file"
        onRespond={() => {}}
      />,
    );
    expect(markup).toContain(`Asks: ${ASKS_OUTSIDE}`);
  });

  it("says nothing more where every change asks", () => {
    const markup = renderToStaticMarkup(
      <AiToolApproval
        part={part()}
        toolName="write_file"
        onRespond={() => {}}
      />,
    );
    expect(markup).not.toContain("Asks:");
  });
});
