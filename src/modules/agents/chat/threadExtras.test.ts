import { describe, expect, it } from "vitest";
import { agentScreens } from "../lib/agentScreen.fixtures";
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

  const tail = (name: keyof typeof agentScreens, agent: string) =>
    liveTailOf(agentScreens[name].join("\n"), agent);

  it("leaves Claude Code's tip under the spinner out", () => {
    expect(tail("claudeToolRunning", "claude")).toEqual({
      status: "Orbiting…",
      lines: ["● Running 1 shell command…"],
    });
    // Nothing written yet: the message just sent is not shown again.
    expect(tail("claudeStreaming", "claude")).toEqual({
      status: "Beaming…",
      lines: [],
    });
  });

  it("leaves a wrapped tip and the turn before out, as Claude Code drew them live", () => {
    const rule = "─".repeat(78);
    const box = [
      "",
      rule,
      "❯",
      rule,
      "  Haiku 5.5 Medium | ctx: [50K/256] 5% | 5h: ·········· --%",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 1 agent",
    ];
    const working = [
      "✶ Recombobulating…",
      "  ⎿  Tip: Use /config to change your default permission mode (including Plan",
      "     Mode)",
      ...box,
    ];
    expect(liveTailOf(working.join("\n"), "claude")).toEqual({
      status: "Recombobulating…",
      lines: [],
    });
    const done = [
      "● The page is saved.",
      "",
      "✻ Baked for 6s · done 10:36 AM",
      ...box,
    ];
    expect(liveTailOf(done.join("\n"), "claude")).toEqual({
      status: null,
      lines: [],
    });
  });

  it("stops above Codex's box, which has no rule", () => {
    expect(tail("codexWorking", "codex")).toEqual({ status: null, lines: [] });
    expect(tail("codexCommentary", "codex")).toEqual({
      status: null,
      lines: ["• Saya akan menjalankan per"],
    });
  });

  it("reads agy's spinner and stops above its box", () => {
    expect(tail("agyGenerating", "antigravity")).toEqual({
      status: "Generating...",
      lines: [],
    });
    expect(tail("agyCommandGap", "antigravity")).toEqual({
      status: null,
      lines: [
        "Perintah sedang dijalankan, saya akan memberitahu Anda segera setelah selesai.",
      ],
    });
  });

  it("leaves OpenCode's box, footer and side panel out", () => {
    expect(tail("opencodeWorking", "opencode")).toEqual({
      status: null,
      lines: [],
    });
    // A wide terminal, as a user saw it: the side panel beside the box read
    // "Connect provider /connect" in the thread.
    const panel = 157;
    const row = (left: string, right?: string) =>
      right ? left.padEnd(panel) + right : left;
    const screen = [
      row("  ┃  Ambil screenshot hackerone", "Screenshot HackerOne"),
      row("  ┃", "MCP"),
      row("", "• anbomcp                  Connected"),
      "",
      row("     → browser_open https://hackerone.com/directory/programs"),
      row("     → browser_screenshot", "⬖ Getting started                ✕"),
      "",
      row("", "  OpenCode includes free models so"),
      row("  ┃", "  Connect provider        /connect"),
      row("  ┃  Build · DeepSeek V4.1 Flash 1214 Free OpenCode"),
      `  ╹${"▀".repeat(150)}`,
      row(
        "   ■■■■⬝⬝⬝  esc interrupt                  tab agents  ctrl+p commands",
        "D:\\Bounties",
      ),
    ].join("\n");
    expect(liveTailOf(screen, "opencode")).toEqual({
      status: null,
      lines: [
        "→ browser_open https://hackerone.com/directory/programs",
        "→ browser_screenshot",
      ],
    });
    // A message's last line, as OpenCode 2.6 draws it: the work above is done.
    const ended = screen.replace(
      "     → browser_screenshot",
      "     → browser_screenshot\n\n     Build · DeepSeek V4.1 Flash 1214 Free · 22.6s · 259.4 tok/s",
    );
    expect(liveTailOf(ended, "opencode")).toEqual({ status: null, lines: [] });
  });
});
