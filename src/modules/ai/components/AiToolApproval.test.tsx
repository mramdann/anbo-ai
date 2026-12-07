import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

  // The watch on the user's input leaves a press in this row out: it does
  // not move the focus, so it does not say where the user types. The link
  // above it is not in the row: a press on it is the user going to the diff.
  it("marks the row of its answers, and only that", () => {
    const html = card("write_file", { path: "a.txt", content: "one" });
    const row = html.slice(html.indexOf("data-ai-answer"));
    expect(html.match(/data-ai-answer/g)).toHaveLength(1);
    expect(row).toContain("Deny");
    expect(row).toContain("Approve");
    expect(row).not.toContain("review in the diff tab");
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const KEEPS = "onMouseDown={(e) => e.preventDefault()}";

// A press that took the focus dropped the keys of one who typed in a terminal
// (the button went with its card, the focus with it) and sent the next ones to
// the AI panel's box. Markup shows no handler, so the sources are read.
describe("the answers to an ask", () => {
  // The opening tag of the button whose label stands alone on a line.
  const button = (file: string, label: string) => {
    const source = readFileSync(path.join(here, file), "utf8");
    const at = source.search(new RegExp(`^\\s+${label}\\r?$`, "m"));
    return at < 0 ? "" : source.slice(source.lastIndexOf("<Button", at), at);
  };

  it("leave the focus where it is, on the card", () => {
    for (const label of ["Deny", "Approve"]) {
      const tag = button("AiToolApproval.tsx", label);
      expect(tag, label).toContain(KEEPS);
      expect(tag, label).toContain("onRespond(");
    }
  });

  // One who writes to the agent, looks at the diff by the link and accepts
  // it there goes on writing: the link took the focus out of the box.
  it("leave it there on the way to the diff tab too", () => {
    const source = readFileSync(path.join(here, "AiToolApproval.tsx"), "utf8");
    const link = source.slice(
      source.indexOf("function DiffTabLink"),
      source.indexOf("review in the diff tab\n"),
    );
    expect(link).toContain(KEEPS);
    expect(link).toContain("showAiDiffTab(approvalId)");
  });

  it("leave the focus where it is, in the diff tab", () => {
    for (const [label, call] of [
      ["Accept", "onClick={onAccept}"],
      ["Reject", "onClick={onReject}"],
    ]) {
      const tag = button("../../editor/AiDiffPane.tsx", label);
      expect(tag, label).toContain(KEEPS);
      expect(tag, label).toContain(call);
    }
  });

  // Pressed from a web page beside the diff, they give the page its keyboard
  // back as the card's do (diffTabPlan): the row of the two is marked, and
  // only that, or a press into the diff's text would count as an answer.
  it("are marked as answers in the diff tab, and only they", () => {
    const source = readFileSync(
      path.join(here, "../../editor/AiDiffPane.tsx"),
      "utf8",
    );
    expect(source.match(/^\s+data-ai-diff-answer\r?$/gm)).toHaveLength(1);
    const row = source.slice(source.search(/^\s+data-ai-diff-answer\r?$/m));
    const end = row.indexOf("</div>");
    expect(row.slice(0, end)).toContain("onClick={onAccept}");
    expect(row.slice(0, end)).toContain("onClick={onReject}");
    expect(row.slice(0, end)).not.toContain("<CodeMirror");
  });
});
