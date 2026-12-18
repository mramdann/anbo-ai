import { describe, expect, it } from "vitest";
import {
  type BlockEdit,
  continueBlock,
  indentListItem,
  markdownMarks,
} from "./composerMarkdown";

function apply(value: string, edit: BlockEdit | null) {
  if (!edit) return null;
  const next = value.slice(0, edit.from) + edit.insert + value.slice(edit.to);
  return `${next.slice(0, edit.caret)}|${next.slice(edit.caret)}`;
}

describe("continueBlock", () => {
  it("goes on with a bullet, a number and a task", () => {
    expect(apply("- one", continueBlock("- one", 5, 5))).toBe("- one\n- |");
    expect(apply("9. nine", continueBlock("9. nine", 7, 7))).toBe(
      "9. nine\n10. |",
    );
    expect(apply("  - [x] done", continueBlock("  - [x] done", 12, 12))).toBe(
      "  - [x] done\n  - [ ] |",
    );
    expect(apply("> said", continueBlock("> said", 6, 6))).toBe("> said\n> |");
  });

  it("ends the list on an empty item", () => {
    const value = "- one\n- ";
    expect(apply(value, continueBlock(value, value.length, value.length))).toBe(
      "- one\n|",
    );
  });

  it("closes an opening fence, not a closing one", () => {
    expect(apply("```ts", continueBlock("```ts", 5, 5))).toBe("```ts\n|\n```");
    const closing = "```\ncode\n```";
    expect(continueBlock(closing, closing.length, closing.length)).toBeNull();
  });

  it("leaves plain text and selections alone", () => {
    expect(continueBlock("hello", 5, 5)).toBeNull();
    expect(continueBlock("- one", 2, 5)).toBeNull();
  });
});

describe("indentListItem", () => {
  it("moves a list item in and out", () => {
    expect(apply("- a", indentListItem("- a", 3, 3, false))).toBe("  - a|");
    expect(apply("  - a", indentListItem("  - a", 5, 5, true))).toBe("- a|");
    expect(indentListItem("plain", 2, 2, false)).toBeNull();
  });
});

describe("markdownMarks", () => {
  it("keeps the text exactly", () => {
    const text =
      "# Title\n- **bold** and `code` @src/a.ts #12\n> quote\n```ts\nconst x = 1;\n```\n[link](https://x.y) _em_";
    expect(
      markdownMarks(text)
        .map((segment) => segment.text)
        .join(""),
    ).toBe(text);
  });

  it("marks the parts", () => {
    const marks = markdownMarks("# Hi **there** `x` @a.ts")
      .filter((segment) => segment.mark !== "plain")
      .map((segment) => `${segment.mark}:${segment.text}`);
    expect(marks).toEqual([
      "marker:# ",
      "heading:Hi ",
      "marker:**",
      "strong:there",
      "marker:**",
      "heading: ",
      "marker:`",
      "code:x",
      "marker:`",
      "heading: ",
      "mention:@a.ts",
    ]);
  });

  it("colours a fenced block as code", () => {
    const marks = markdownMarks("```\na *b*\n```").map(
      (segment) => segment.mark,
    );
    expect(marks).toEqual(["marker", "plain", "code", "plain", "marker"]);
  });
});
