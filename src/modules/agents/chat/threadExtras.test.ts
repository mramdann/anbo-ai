import { describe, expect, it } from "vitest";
import type { ChatItem } from "./chatItems";
import {
  cliProblemOf,
  commandProgram,
  exitCodeOf,
  isSignInError,
  liveTailOf,
  numberedLines,
  resetTime,
  searchGroups,
  usageLimitOf,
} from "./threadExtras";

describe("commandProgram", () => {
  it("names the program past set-up, wrappers and shells", () => {
    expect(commandProgram("cd app && npm test")).toBe("npm");
    expect(commandProgram("FOO=1 sudo timeout 30 node x.js")).toBe("node");
    expect(commandProgram('powershell -Command "git status"')).toBe("git");
    expect(commandProgram("bash -lc 'cargo build -j 3'")).toBe("cargo");
    expect(commandProgram("C:\\tools\\rg.exe -n foo")).toBe("rg");
    expect(commandProgram("ls | head")).toBe("ls");
  });
});

describe("exitCodeOf", () => {
  it("reads Claude Code's exit code line", () => {
    expect(exitCodeOf("Exit code 2\nboom")).toBe(2);
    expect(exitCodeOf("Error: Exit code 1")).toBe(1);
    expect(exitCodeOf("all good")).toBeNull();
  });
});

describe("numberedLines", () => {
  it("reads a file excerpt with its line numbers", () => {
    expect(numberedLines("    1\tone\n    2\ttwo")).toEqual([
      { n: 1, text: "one" },
      { n: 2, text: "two" },
    ]);
    expect(numberedLines("plain text\nmore")).toBeNull();
  });
});

describe("searchGroups", () => {
  it("groups matches by file", () => {
    expect(
      searchGroups("src/a.ts:3:foo\nsrc/a.ts:9:bar\nsrc/b.ts:1:baz"),
    ).toEqual([
      {
        file: "src/a.ts",
        lines: [
          { n: 3, text: "foo" },
          { n: 9, text: "bar" },
        ],
      },
      { file: "src/b.ts", lines: [{ n: 1, text: "baz" }] },
    ]);
  });
  it("lists files when the search named only files", () => {
    expect(searchGroups("src/a.ts\nsrc/b.ts")).toEqual([
      { file: "src/a.ts", lines: [] },
      { file: "src/b.ts", lines: [] },
    ]);
    expect(searchGroups("No matches found")).toBeNull();
  });
});

describe("usage limits", () => {
  const at = new Date(2026, 11, 17, 15, 0).getTime();
  const note = (text: string, error = "rate_limit"): ChatItem => ({
    id: "e",
    kind: "note",
    text,
    meta: { kind: "error", error },
  });
  it("reads the next reset in local time", () => {
    expect(resetTime("5pm (Asia/Jakarta)", at)).toBe(
      new Date(2026, 11, 17, 17, 0).getTime(),
    );
    expect(resetTime("9:30am", at)).toBe(
      new Date(2026, 11, 18, 9, 30).getTime(),
    );
    expect(resetTime("Dec 20, 9am", at)).toBe(
      new Date(2026, 11, 20, 9, 0).getTime(),
    );
    expect(resetTime("soon", at)).toBeNull();
  });
  it("finds the limit and its reset in an error note", () => {
    expect(
      usageLimitOf(note("You've hit your session limit · resets 5pm"), at),
    ).toEqual({
      resets: "5pm",
      resetsAt: new Date(2026, 11, 17, 17, 0).getTime(),
    });
    expect(
      usageLimitOf(note("API Error: 529 Overloaded", "server_error"), at),
    ).toBeNull();
  });
  it("tells a sign-in error", () => {
    expect(
      isSignInError(
        note(
          "Login reached its time limit · Please run /login",
          "authentication_failed",
        ),
      ),
    ).toBe(true);
    expect(isSignInError(note("API Error: 529", "server_error"))).toBe(false);
  });
});

describe("terminal reads", () => {
  it("tells a missing CLI and a sign-in screen", () => {
    expect(
      cliProblemOf(
        "PS D:\\x> claude\nclaude : The term 'claude' is not recognized as the name of a cmdlet",
        "claude",
      ),
    ).toBe("missing");
    expect(cliProblemOf("Invalid API key · Please run /login", "claude")).toBe(
      "signin",
    );
    expect(cliProblemOf("> hello", "claude")).toBeNull();
  });
  it("keeps the live lines and the spinner, not the box", () => {
    const screen = [
      "● Reading the tests",
      "  ⎿ src/a.test.ts",
      "",
      "✻ Pondering… (12s · ↓ 1.2k tokens · esc to interrupt)",
      "",
      "╭────────────────────╮",
      "│ >                  │",
      "╰────────────────────╯",
      "  ⏵⏵ bypass permissions on",
    ].join("\n");
    expect(liveTailOf(screen)).toEqual({
      status: "Pondering…",
      lines: ["● Reading the tests", "  ⎿ src/a.test.ts"],
    });
  });
  it("stops above Claude Code's ruled prompt", () => {
    const screen = [
      "● Bash(ping -n 30 127.0.0.1)",
      "  ⎿ Reply from 127.0.0.1: bytes=32 time<1ms TTL=128",
      "",
      "✻ Running… (9s · esc to interrupt)",
      "",
      "────────────────────────────────",
      "❯ Read-only: run it again",
      "────────────────────────────────",
      "  Opus 5.5 Xhigh | ctx 8%",
      "  ⏵⏵ bypass permissions on",
    ].join("\n");
    expect(liveTailOf(screen)).toEqual({
      status: "Running…",
      lines: [
        "● Bash(ping -n 30 127.0.0.1)",
        "  ⎿ Reply from 127.0.0.1: bytes=32 time<1ms TTL=128",
      ],
    });
    expect(liveTailOf("────────\n❯\n────────").lines).toEqual([]);
  });
});
