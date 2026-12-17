import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MarkdownCode, markdownCodeText } from "./markdown-code";

describe("markdownCodeText", () => {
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
