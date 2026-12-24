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
    expect(html("1\n2\n3")).toMatch(/1<br\/>\n2<br\/>\n3/);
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

  it("parts the words beside raw HTML or a placeholder at a line's end", () => {
    const text = (markdown: string) =>
      html(markdown)
        .replace(/<br\/>/g, "|")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim();
    expect(text("Press <kbd>Ctrl+C</kbd>\nto stop.")).toBe(
      "Press Ctrl+C| to stop.",
    );
    expect(text("Press\n<kbd>Ctrl+C</kbd> to stop.")).toBe(
      "Press| Ctrl+C to stop.",
    );
    expect(text("a Promise<string>\nwhen it ends")).toBe(
      "a Promise| when it ends",
    );
    expect(text("a <b>bold</b>\n<a href='https://x.dev'>link</a>")).toBe(
      "a bold| link",
    );
    expect(text("one <!-- note -->\ntwo")).toBe("one | two");
    // The HTML parser takes no <br> there.
    expect(text("Use a <select> element\nfor the list.")).toMatch(
      /element \|? ?for the list/,
    );
    // A break the agent wrote itself is the row's end, not one more row.
    for (const broken of ["one<br>\ntwo", "one\n<br>two", "one<br/>\ntwo"])
      expect(breaks(broken)).toBe(1);
    expect(text("one\n<br>two")).toBe("one |two");
    // Beside a raw block there is no row to end, but still two words.
    expect(text("one <div>x</div>\ntwo")).toMatch(/x ?two/);
  });

  it("keeps the lines of raw code as they are", () => {
    const code = "see <pre><code>\na\nb\n</code></pre> it\nends";
    expect(breaks(code)).toBe(1);
    expect(html(code)).toMatch(/a\s*(<[^>]*>|\s)*b/);
    expect(breaks("run <code>a\nb</code> now\nthen")).toBe(1);
    expect(html("Output: <pre>a\nb</pre>")).toContain("a\nb");
    // Not a tag of code, only named like one.
    expect(breaks("app@<pre-release>\nthen\nend")).toBe(2);
    expect(breaks("one <!-- <code> -->\ntwo\nthree")).toBe(2);
  });

  it("leaves no empty row where a comment stood", () => {
    expect(breaks("- <!-- note -->\n  text")).toBe(0);
    expect(breaks("- one\n  <!-- note -->\n  two")).toBe(1);
  });

  it("leaves no empty row after a player or a picture that loads", () => {
    const out = html("![clip](C:/x/demo.mp4)\ntext");
    expect(out).toContain("inline-block");
    expect(out).not.toMatch(/my-1 (block|flex) /);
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
