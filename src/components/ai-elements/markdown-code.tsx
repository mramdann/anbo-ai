"use client";

import {
  Children,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";

import { ChatCodeBlock } from "./chat-code";

export function markdownCodeText(children?: ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map((child) => markdownCodeText(child)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(children)) {
    if (children.type === "br") return "\n";
    return markdownCodeText(children.props.children);
  }
  return "";
}

/**
 * Streamdown `components.code` override. Handles both inline (`code`) and
 * fenced blocks. Streamdown marks every fenced block with `data-block`, a
 * fence without a language too; only some carry a "language-X" class.
 * Fenced blocks delegate to the Lezer-based renderer; inline stays a pill.
 */
export function MarkdownCode({
  className,
  children,
  node: _node,
  ...rest
}: {
  className?: string;
  children?: ReactNode;
  /** The syntax tree node Streamdown passes along; not for the DOM. */
  node?: unknown;
  "data-block"?: unknown;
}) {
  const match = className?.match(/language-(\w+)/);
  if (!match && !("data-block" in rest)) {
    return (
      <code
        className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
        {...rest}
      >
        {children}
      </code>
    );
  }

  const code = markdownCodeText(children).replace(/\n$/, "");
  return <ChatCodeBlock code={code} lang={match?.[1] ?? null} />;
}

/**
 * Streamdown `components.pre` override: marks the fence for MarkdownCode, as
 * Streamdown's own does, without the div that one puts around it since 2.8.3.
 * The block's margins count against its neighbours', which needs it to be the
 * message's direct child.
 */
export function MarkdownPre({
  children,
}: {
  children?: ReactNode;
  node?: unknown;
}) {
  if (isValidElement(children)) {
    return cloneElement(
      children as ReactElement<{ "data-block"?: string }>,
      { "data-block": "true" },
    );
  }
  // A <pre> written as HTML, with no <code> in it. Links, pictures and other
  // tags in it stay what they are.
  const all = Children.toArray(children);
  if (all.some((child) => isValidElement(child) && child.type !== "br")) {
    return (
      <pre className="my-2 overflow-x-auto whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed">
        {children}
      </pre>
    );
  }
  const code = markdownCodeText(children).replace(/^\n|\n$/g, "");
  return code ? <ChatCodeBlock code={code} lang={null} /> : null;
}
