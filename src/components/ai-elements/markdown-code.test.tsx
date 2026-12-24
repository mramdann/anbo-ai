import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { describe, expect, it } from "vitest";

import { MarkdownCode, MarkdownPre, markdownCodeText } from "./markdown-code";
import { MessageResponse } from "./message";

describe("markdownCodeText", () => {
  it("reads a line break as one", () => {
    expect(markdownCodeText(["a", <br key="b" />, "b"])).toBe("a\nb");
  });

  it("preserves text nested inside React children for HTML-wrapped code blocks", async () => {
    const React = await import("react");

    const text = markdownCodeText([
      "\n",
      React.createElement("span", { key: "a" }, 'const client = createClient("");'),
      "\n",
      React.createElement("span", { key: "b" }, 'await client.send({ id: "example" });'),
      "\n",
    ]);

    expect(text).toBe(
      '\nconst client = createClient("");\nawait client.send({ id: "example" });\n',
    );
  });
});

describe("MarkdownCode", () => {
  // A fence with no language has no language class: only Streamdown's
  // data-block says it is a block. It used to render as inline code, so a
  // git log ran its lines together.
  it("draws a fence without a language as a block", () => {
    const markup = renderToStaticMarkup(
      <MarkdownCode data-block="true" node={{ type: "element" }}>
        {"abc123 first\ndef456 second\n"}
      </MarkdownCode>,
    );
    expect(markup).toContain("<pre");
    expect(markup).toContain("abc123 first\ndef456 second");
    expect(markup).not.toContain("[object Object]");
  });

  it("keeps inline code a pill and leaves the syntax node off the DOM", () => {
    const markup = renderToStaticMarkup(
      <MarkdownCode node={{ type: "element" }}>npm test</MarkdownCode>,
    );
    expect(markup).toMatch(/^<code class="rounded[^"]*">npm test<\/code>$/);
  });
});

describe("MarkdownPre", () => {
  const FENCE = "```\nabc123 first\n```";
  const direct = /^<div class="[^"]*"><div class="not-prose /;

  // Streamdown 2.8.3 puts a div of its own around a fence: the first-child
  // and last-child margins of a message then reach that div, not the block.
  it("keeps a fence the direct child of its message", () => {
    expect(
      renderToStaticMarkup(<MessageResponse>{FENCE}</MessageResponse>),
    ).toMatch(direct);
    expect(
      renderToStaticMarkup(
        <Streamdown components={{ code: MarkdownCode, pre: MarkdownPre }}>
          {FENCE}
        </Streamdown>,
      ),
    ).toMatch(direct);
  });

  it("keeps the links and lines of a <pre> written as HTML", () => {
    const markup = renderToStaticMarkup(
      <MessageResponse>
        {'<pre>\n<a href="https://x.dev/a">A</a> | <a href="https://x.dev/b">B</a>\nlast\n</pre>'}
      </MessageResponse>,
    );
    expect(markup).toMatch(/<pre class="[^"]*whitespace-pre-wrap/);
    // Streamdown draws a link as a button that asks first.
    expect(markup.match(/<(?:a|button)[^>]*data-streamdown="link"/g)).toHaveLength(2);
    expect(markup).toContain("\nlast");
  });

  it("still tells a fence without a language from inline code", () => {
    const markup = renderToStaticMarkup(
      <MessageResponse>{`${FENCE}\n\ndan \`npm test\``}</MessageResponse>,
    );
    expect(markup).toContain("<pre");
    expect(markup).toMatch(/<code class="rounded[^"]*">npm test<\/code>/);
  });
});
