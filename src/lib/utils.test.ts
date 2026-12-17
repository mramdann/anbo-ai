import { describe, expect, it } from "vitest";
import { cn, isMarkdownPath } from "./utils";

describe("isMarkdownPath", () => {
  it("matches markdown extensions case-insensitively", () => {
    expect(isMarkdownPath("README.md")).toBe(true);
    expect(isMarkdownPath("notes.markdown")).toBe(true);
    expect(isMarkdownPath("doc.mdx")).toBe(true);
    expect(isMarkdownPath("a/b/c.Md")).toBe(true);
  });

  it("only matches the extension at the end of the path", () => {
    expect(isMarkdownPath("file.md.txt")).toBe(false);
    expect(isMarkdownPath("x.mdxx")).toBe(false);
  });

  it("rejects non-markdown or extensionless paths", () => {
    expect(isMarkdownPath("file.txt")).toBe(false);
    expect(isMarkdownPath("mdfile")).toBe(false);
    expect(isMarkdownPath("md")).toBe(false);
  });
});

describe("cn", () => {
  it("keeps a type-scale size next to a text colour", () => {
    expect(cn("truncate text-note", "text-muted-foreground")).toBe(
      "truncate text-note text-muted-foreground",
    );
  });

  it("lets a later size replace an earlier one", () => {
    expect(cn("text-note", "text-body")).toBe("text-body");
    expect(cn("text-[12px]", "text-chrome")).toBe("text-chrome");
  });

  it("still lets a later colour replace an earlier one", () => {
    expect(cn("text-foreground", "text-muted-foreground")).toBe(
      "text-muted-foreground",
    );
  });
});
