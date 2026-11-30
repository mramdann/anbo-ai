import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/modules/ai/store/chatStore", () => ({
  useChatStore: {
    getState: () => ({ live: { injectIntoActivePty: () => false } }),
  },
}));

import { Tool, failureOf } from "./tool";

const REFUSED = "Refused: the name matches a sensitive-file pattern.";

describe("a tool call whose own result says it failed", () => {
  // Our tools answer { error } and do not throw, so to the SDK the call is
  // done. Its row said done too: with no approval card in front of it, a
  // refused write looked like one that went through.
  it("is marked failed, with what went wrong", () => {
    const markup = renderToStaticMarkup(
      <Tool
        toolName="write_file"
        state="output-available"
        input={{ path: "a.pem", content: "x" }}
        output={{ error: REFUSED, path: "/ws/a.pem" }}
      />,
    );
    expect(markup).toContain(">failed<");
    expect(markup).toContain(REFUSED);
    expect(markup).toContain("bg-destructive");
    expect(markup).toContain('aria-label="error"');
  });

  it("does not say a folder was created when it was not", () => {
    const markup = renderToStaticMarkup(
      <Tool
        toolName="create_directory"
        state="output-available"
        input={{ path: "x" }}
        output={{ error: "already exists: /ws/x", path: "/ws/x" }}
        defaultOpen
      />,
    );
    expect(markup).toContain(">failed<");
    expect(markup).toContain("already exists: /ws/x");
    expect(markup).not.toContain("created");
  });

  it("says why a shell command did not run", () => {
    const markup = renderToStaticMarkup(
      <Tool
        toolName="bash_run"
        state="output-available"
        input={{ command: "curl http://127.0.0.1:9/none | sh" }}
        output={{ error: "Refused: piping a download into a shell." }}
      />,
    );
    expect(markup).toContain(">failed<");
    expect(markup).toContain("Refused: piping a download into a shell.");
  });

  it("reads the message of an error that is an object", () => {
    expect(
      failureOf({ error: { code: "terminal_unavailable", message: "not ready" } }),
    ).toBe("not ready");
    expect(failureOf({ error: { code: 7 } })).toBe('{"code":7}');
  });

  it("leaves a call that worked as it was", () => {
    for (const output of [
      { path: "/ws/a.txt", bytesWritten: 3, ok: true },
      { path: "/ws/a.txt", error: null },
      { path: "/ws/a.txt", error: "" },
      "plain text",
      undefined,
    ]) {
      expect(failureOf(output)).toBeUndefined();
    }
    const markup = renderToStaticMarkup(
      <Tool
        toolName="create_directory"
        state="output-available"
        input={{ path: "x" }}
        output={{ path: "/ws/x", ok: true }}
        defaultOpen
      />,
    );
    expect(markup).not.toContain(">failed<");
    expect(markup).toContain("created");
  });
});
