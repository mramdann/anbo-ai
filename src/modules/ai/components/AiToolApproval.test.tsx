import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The card reads the conversation shown for the folder a path lands in; a
// render to markup has no store, so it reads this instead.
vi.mock("../store/chatStore", () => ({
  useChatStore: {
    getState: () => ({
      activeSessionId: "s-1",
      live: { getCwd: () => "/work", showAiDiffTab: () => true },
    }),
  },
}));
vi.mock("../lib/runs", () => ({
  runSnapshot: () => null,
  shellFolder: () => null,
}));

import { AiToolApproval } from "./AiToolApproval";

type Part = ComponentProps<typeof AiToolApproval>["part"];

function card(toolName: string, input: Record<string, unknown>) {
  const part = {
    type: `tool-${toolName}`,
    toolCallId: "call-1",
    state: "approval-requested",
    input,
    approval: { id: "ap-1" },
  } as unknown as Part;
  return renderToStaticMarkup(
    <AiToolApproval part={part} toolName={toolName} onRespond={() => {}} />,
  );
}

const LINK = /<button type="button"[^>]*>review in the diff tab<\/button>/;

describe("an ask's card", () => {
  // The diff tab stays behind a terminal or an editor the user types in, so
  // the card's words about it have to lead there: they were plain text.
  it("leads to the diff tab from each file change", () => {
    expect(card("write_file", { path: "a.txt", content: "one\ntwo" })).toMatch(
      LINK,
    );
    expect(
      card("edit", { path: "a.txt", old_string: "one", new_string: "two" }),
    ).toMatch(LINK);
    expect(
      card("multi_edit", {
        path: "a.txt",
        edits: [{ old_string: "one", new_string: "two" }],
      }),
    ).toMatch(LINK);
  });

  it("names no diff tab where there is none", () => {
    for (const html of [
      card("create_directory", { path: "new" }),
      card("bash_run", { command: "ls" }),
      card("terminal_open", { title: "build" }),
    ]) {
      expect(html).not.toContain("diff tab");
    }
  });

  it("keeps the two answers", () => {
    const html = card("write_file", { path: "a.txt", content: "one" });
    expect(html).toContain("Deny");
    expect(html).toContain("Approve");
    expect(html).toContain("needs approval");
  });
});
