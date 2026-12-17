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
  it("debug", () => {
    console.log(
      html(
        "[abs](D:\\work\\notes.md) [line](src/a.ts:42) ![demo](C:/x/demo.mp4) ![doc](docs/a.md)",
      ).replace(/ class="[^"]*"/g, ""),
    );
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
