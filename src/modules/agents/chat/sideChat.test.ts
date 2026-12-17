import { describe, expect, it } from "vitest";
import { plainActivity } from "./ThreadSidePanel";
import { partialShown, sideChatQuote, sideQuestion } from "./sideChat";

describe("side chats", () => {
  it("reads /btw and /side with their question", () => {
    expect(sideQuestion("/btw what does useNow do?")).toBe(
      "what does useNow do?",
    );
    expect(sideQuestion("  /side  ")).toBe("");
    expect(sideQuestion("/btw\nline one\nline two")).toBe("line one\nline two");
    expect(sideQuestion("/BTW ok")).toBe("ok");
    expect(sideQuestion("/btwx no")).toBeNull();
    expect(sideQuestion("by the way /btw")).toBeNull();
    expect(sideQuestion("/model")).toBeNull();
  });

  it("hides the text being written once the transcript holds it", () => {
    expect(partialShown("", [])).toBe(true);
    expect(partialShown("The hook   ticks once a second", [])).toBe(false);
    expect(
      partialShown("The hook ticks once a second", [
        "Earlier answer.",
        "The hook ticks\nonce a second while on.",
      ]),
    ).toBe(true);
  });

  it("quotes a question and its answer for the thread", () => {
    expect(sideChatQuote("what  is\nthis?", "  It is a hook.\n")).toBe(
      "Side chat: what is this?\n\nIt is a hook.",
    );
  });

  it("reads a subagent's last words without Markdown marks", () => {
    expect(
      plainActivity("There are **5** `.html` files in [app](app/index.html)."),
    ).toBe("There are 5 .html files in app.");
    expect(plainActivity("## Findings")).toBe("Findings");
    // File names keep their underscores.
    expect(plainActivity("Read · pkg/__init__.py")).toBe(
      "Read · pkg/__init__.py",
    );
  });
});
