import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => path,
  invoke: vi.fn(),
}));

import { linkTarget } from "./link-dialog";
import { askBeforeOpening } from "./markdown-links";
import { MessageResponse } from "./message";

describe("what a Markdown link leads to", () => {
  it("takes the addresses a tab or the system can open", () => {
    for (const url of [
      "https://example.com/docs",
      "HTTP://127.0.0.1:5173/",
      "mailto:someone@example.com",
      "tel:+62211234567",
    ]) {
      expect(linkTarget(url, "D:\\work")).toEqual({ kind: "address", url });
    }
  });

  it("reads a relative path from the folder of the text", () => {
    expect(linkTarget("src/App.tsx:12", "D:\\work\\app")).toEqual({
      kind: "file",
      file: { path: "D:\\work\\app\\src\\App.tsx", line: 12 },
    });
    expect(linkTarget("./docs/a%20b.md", "/home/me/app")).toEqual({
      kind: "file",
      file: { path: "/home/me/app/docs/a b.md", line: null },
    });
  });

  it("opens nothing it cannot place or does not know", () => {
    expect(linkTarget("src/App.tsx", null)).toBeNull();
    expect(linkTarget("#usage", "D:\\work")).toBeNull();
    expect(linkTarget("//example.com/x", "D:\\work")).toBeNull();
    expect(linkTarget("vscode://file/x", "D:\\work")).toBeNull();
    expect(linkTarget("javascript:alert(1)", "D:\\work")).toBeNull();
  });
});

describe("the question before a link opens", () => {
  const props = {
    url: "docs/a.md",
    onClose: () => {},
    onConfirm: () => {},
  };

  it("is asked with the folder of the moment the link is pressed", () => {
    let folder = "D:\\one";
    const ask = askBeforeOpening(() => folder);
    expect(ask.enabled).toBe(true);
    expect(ask.renderModal?.({ ...props, isOpen: false })).toBeNull();
    folder = "D:\\two";
    const shown = ask.renderModal?.({
      ...props,
      isOpen: true,
    }) as ReactElement<{ children: ReactElement<{ folder: string }> }>;
    expect(shown.props.children.props.folder).toBe("D:\\two");
  });

  // Streamdown's own dialog calls window.open, which opens nothing in the app.
  it("is Anbo's own for every message", () => {
    const element = (
      MessageResponse as unknown as {
        type: (props: object) => ReactElement<{
          children: ReactElement<{
            linkSafety?: { renderModal?: unknown };
          }>;
        }>;
      }
    ).type({ children: "[docs](https://example.com)" });
    expect(element.props.children.props.linkSafety?.renderModal).toBeTypeOf(
      "function",
    );
  });
});
