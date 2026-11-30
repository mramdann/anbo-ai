import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedEdit } from "../store/planStore";

// A render to markup reads a zustand store's first state, so the strip reads
// these instead (planStore.test.ts keeps the store's own part).
const plan = vi.hoisted(() => ({
  active: true,
  queue: [] as unknown[],
  reviewHidden: false,
  disable: () => {},
  showReview: () => {},
  hideReview: () => {},
  removeOne: () => {},
  clear: () => {},
  applyAll: async () => [],
}));
const chat = vi.hoisted(() => ({ agentMeta: { status: "idle" } }));
vi.mock("../store/planStore", () => ({
  usePlanStore: (selector: (s: typeof plan) => unknown) => selector(plan),
}));
vi.mock("../store/chatStore", () => ({
  useChatStore: (selector: (s: typeof chat) => unknown) => selector(chat),
}));

import {
  changedLines,
  PlanModeStrip,
  PlanReviewPanel,
} from "./PlanDiffReview";

const change = (over: Partial<QueuedEdit> = {}): QueuedEdit => ({
  id: "q-1",
  kind: "edit",
  path: "/workspace/notes.txt",
  originalContent: "one\n",
  proposedContent: "ONE\n",
  isNewFile: false,
  ...over,
});

const strip = () => renderToStaticMarkup(<PlanModeStrip />);

describe("the plan review", () => {
  // The answer and the composer are under it: with changes queued there was
  // no way to them but to apply or to discard.
  it("has a way back to the chat that keeps what is queued", () => {
    const markup = renderToStaticMarkup(
      <PlanReviewPanel
        queue={[change(), change({ id: "q-2", path: "/workspace/b.txt" })]}
        busy={false}
        onBack={() => {}}
        onDiscard={() => {}}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    expect(markup).toContain('aria-label="Back to chat"');
    expect(markup).toContain("the changes stay queued");
    expect(markup).toContain("2 pending changes");
    expect(markup).toContain("Discard all");
    expect(markup).toMatch(/Apply\s*(<!-- -->)?2/);
  });

  it("says on its row why a change was not applied", () => {
    const markup = renderToStaticMarkup(
      <PlanReviewPanel
        queue={[change({ error: "file changed after it was read" })]}
        busy={false}
        onBack={() => {}}
        onDiscard={() => {}}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    expect(markup).toContain("Not applied");
    expect(markup).toContain("file changed after it was read");
  });
});

describe("what a queued change takes out and puts in", () => {
  // A real model writes one-line files with no final line break. Such a new
  // file read "+1 −1", with a blank line shown as removed.
  it("takes nothing out of a new file, with or without a final line break", () => {
    expect(changedLines("", "a")).toEqual({ removed: [], added: ["a"] });
    expect(changedLines("", "a\n")).toEqual({ removed: [], added: ["a"] });
    expect(changedLines("", "")).toEqual({ removed: [], added: [] });
  });

  it("names the lines an edit changes, and no line for a final line break alone", () => {
    expect(changedLines("one\ntwo\nthree\n", "ONE\ntwo\nthree\n")).toEqual({
      removed: ["one"],
      added: ["ONE"],
    });
    expect(changedLines("one\n\ntwo\n", "one\ntwo\n")).toEqual({
      removed: [""],
      added: [],
    });
    expect(changedLines("one", "one\n")).toEqual({ removed: [], added: [] });
  });

  it("says so on the row of a new file", () => {
    const markup = renderToStaticMarkup(
      <PlanReviewPanel
        queue={[
          change({
            kind: "write_file",
            isNewFile: true,
            originalContent: "",
            proposedContent: "a",
          }),
        ]}
        busy={false}
        onBack={() => {}}
        onDiscard={() => {}}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    expect(markup).toMatch(/\+(?:<!-- -->)?1</);
    expect(markup).toMatch(/−(?:<!-- -->)?0</);
  });
});

describe("the plan strip", () => {
  beforeEach(() => {
    plan.active = true;
    plan.queue = [];
    chat.agentMeta = { status: "idle" };
  });

  it("is plan mode's mark while nothing is queued", () => {
    const markup = strip();
    expect(markup).toContain(">Plan mode<");
    expect(markup).toContain("no edits queued");
    expect(markup).toContain(">Exit<");
    expect(markup).not.toContain(">Review<");
  });

  it("opens the review again once the user went back to the chat", () => {
    plan.queue = [change(), change({ id: "q-2" })];
    const markup = strip();
    expect(markup).toContain("2 queued");
    expect(markup).toContain(">Review<");
    expect(markup).toContain(">Exit<");
  });

  // The review never lies over a run or a waiting card: its button is not
  // offered then either.
  it("does not offer the review over a run or a waiting card", () => {
    plan.queue = [change()];
    for (const status of ["thinking", "streaming", "awaiting-approval"]) {
      chat.agentMeta = { status };
      const markup = strip();
      expect(markup, status).toContain("1 queued");
      expect(markup, status).not.toContain(">Review<");
    }
    chat.agentMeta = { status: "error" };
    expect(strip()).toContain(">Review<");
  });

  // Plan mode left with changes queued: without the strip nothing led to them.
  it("stays for what is queued after plan mode is left", () => {
    plan.active = false;
    plan.queue = [change()];
    const markup = strip();
    expect(markup).toContain(">Plan mode off<");
    expect(markup).toContain("1 queued");
    expect(markup).toContain(">Review<");
    expect(markup).not.toContain(">Exit<");

    plan.queue = [];
    expect(strip()).toBe("");
  });

  it("stands still", () => {
    plan.queue = [change()];
    expect(strip()).not.toMatch(/animate-|anbo-beat|anbo-turn/);
  });
});
