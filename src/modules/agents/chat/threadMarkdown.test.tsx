import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
  invoke: vi.fn(() => new Promise(() => {})),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import {
  ThreadCwd,
  threadComponents,
  threadRehypePlugins,
} from "./threadMarkdown";

function html(markdown: string): string {
  return renderToStaticMarkup(
    <ThreadCwd.Provider value={"D:\\work\\app"}>
      <Streamdown
        mode="static"
        components={threadComponents}
        rehypePlugins={threadRehypePlugins}
      >
        {markdown}
      </Streamdown>
    </ThreadCwd.Provider>,
  );
}

describe("thread markdown", () => {
  const breaks = (markdown: string) =>
    (html(markdown).match(/<br\/>/g) ?? []).length;

  it("keeps each line an agent ended on its own row", () => {
    expect(html("1\n2\n3")).toMatch(/1<br\/>2<br\/>3/);
    expect(breaks("**one**\n**two**\nthree `x`\nfour")).toBe(3);
    expect(breaks("- first\n  more\n- **a**\n  **b**")).toBe(2);
    expect(breaks("> quoted\n> again")).toBe(1);
  });

  it("adds no row where the line break is only layout", () => {
    // A written hard break stays one break.
    expect(breaks("one  \ntwo")).toBe(1);
    expect(breaks("one\n\ntwo\n")).toBe(0);
    expect(breaks("- a\n- b\n  - c\n\n- d\n\n  e\n")).toBe(0);
    expect(breaks("```\na\nb\n```")).toBe(0);
    expect(breaks("| a | b |\n| - | - |\n| 1 | 2 |")).toBe(0);
    expect(
      breaks("text\n\n<details>\n<summary>s</summary>\nx\n</details>"),
    ).toBe(0);
  });

  it("opens local file links instead of blocking them", () => {
    const out = html(
      "[readme](README.md) [abs](D:\\work\\notes.md) [line](src/a.ts:42) [web](https://example.com)",
    );
    expect(out).not.toContain("blocked");
    expect(out).toContain('title="Open D:\\work\\app\\README.md"');
    expect(out).toContain('title="Open D:\\work\\notes.md"');
    expect(out).toContain('title="Open D:\\work\\app\\src\\a.ts, line 42"');
    expect(out).toContain('data-streamdown="link"');
  });

  it("shows local images and video in place, and a file named as an image as a link", () => {
    const out = html(
      "![shot](out/shot.png) ![demo](C:/x/demo.mp4) ![doc](docs/a.md)",
    );
    expect(out).not.toContain("blocked");
    expect(out).toContain("animate-pulse");
    expect(out).toContain('title="Open D:\\work\\app\\docs\\a.md"');
  });

  it("makes file paths written as code open the file", () => {
    const out = html("See `src/modules/a.ts:12` and `console.log`.");
    expect(out).toContain(
      'title="Open D:\\work\\app\\src\\modules\\a.ts, line 12"',
    );
    expect(out).toContain("console.log</code>");
  });
});
