import { describe, expect, it } from "vitest";
import {
  cancelKey,
  claudeScreenMode,
  declineOption,
  isModelPrompt,
  parseTerminalPrompt,
  samePrompt,
} from "./terminalPrompt";

const claudePermission = [
  "⏺ I'll run the tests.",
  "",
  "╭──────────────────────────────────────────────────────────╮",
  "│ Bash command                                             │",
  "│                                                          │",
  "│   npm test                                               │",
  "│   Run the unit tests                                     │",
  "│                                                          │",
  "│ Do you want to proceed?                                  │",
  "│ ❯ 1. Yes                                                 │",
  "│   2. Yes, and don't ask again for npm test commands in D:\\app │",
  "│   3. No, and tell Claude what to do differently (esc)   │",
  "╰──────────────────────────────────────────────────────────╯",
].join("\n");

const codexUpdate = [
  "  Update available · 0.177.1 → 0.178.0",
  "  Release notes: https://github.com/openai/codex/releases/latest",
  "",
  "› 1. Update now (runs `npm install -g @openai/codex`)",
  "  2. Skip",
  "  3. Skip until next version",
  "",
  "  enter continue · esc skip",
].join("\n");

const codexModel = [
  "• Model changed to gpt-6-luna medium",
  "› yoo",
  "■ You’ve hit your usage limit. Upgrade to Plus to continue using Codex",
  "(https://chatgpt.com/explore/plus), or try again at Jan 8th, 2027 10:12 PM.",
  "  Select Model and Effort",
  "› 1. GPT-6-Luna (current)  Fast and affordable model for easier tasks.",
  "  2. GPT-5.6-Luna          Legacy fast model for simpler tasks.",
  "  enter select · esc back",
].join("\n");

describe("parseTerminalPrompt", () => {
  it("reads Codex's model menu, its Esc, and not the error above it", () => {
    const prompt = parseTerminalPrompt(codexModel);
    expect(prompt?.title).toBe("Select Model and Effort");
    expect(prompt?.context).toEqual([]);
    expect(prompt?.escape).toBe("back");
    expect(prompt && isModelPrompt(prompt)).toBe(true);
    expect(parseTerminalPrompt(codexUpdate)?.escape).toBe("skip");
    const permission = parseTerminalPrompt(claudePermission);
    expect(permission?.escape).toBeNull();
    expect(permission && isModelPrompt(permission)).toBe(false);
  });

  it("takes Esc to close a menu only outside a field with text", () => {
    const esc = (target: Partial<HTMLElement> | null, init = {}) =>
      cancelKey({
        key: "Escape",
        defaultPrevented: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        target,
        ...init,
      } as unknown as KeyboardEvent);
    const composer = (value: string) => ({
      closest: (selector: string) =>
        selector === "[data-thread-composer]" ? ({} as Element) : null,
      value,
      tagName: "TEXTAREA",
    });
    expect(esc(composer(""))).toBe(true);
    expect(esc(composer("half a message"))).toBe(false);
    expect(esc({ closest: () => null, tagName: "INPUT" })).toBe(false);
    expect(esc({ closest: () => null, tagName: "DIV" })).toBe(true);
    expect(esc(null, { shiftKey: true })).toBe(false);
  });

  it("reads Claude's permission menu inside its box", () => {
    const prompt = parseTerminalPrompt(claudePermission);
    expect(prompt?.title).toBe("Do you want to proceed?");
    expect(prompt?.options.map((option) => option.label)).toEqual([
      "Yes",
      "Yes, and don't ask again for npm test commands in D:\\app",
      "No, and tell Claude what to do differently (esc)",
    ]);
    expect(prompt?.selected).toBe(0);
    expect(prompt?.context).toEqual([
      "Bash command",
      "npm test",
      "Run the unit tests",
    ]);
  });

  it("reads Codex's update offer and leaves its footer out", () => {
    const prompt = parseTerminalPrompt(codexUpdate);
    expect(prompt?.title).toBe(
      "Release notes: https://github.com/openai/codex/releases/latest",
    );
    expect(prompt?.options).toHaveLength(3);
    expect(prompt?.options[2]?.label).toBe("Skip until next version");
  });

  it("knows where the marker is and keeps option details apart", () => {
    const prompt = parseTerminalPrompt(
      [
        "Select model",
        "  1. gpt-6-luna",
        "       Fast and capable",
        "› 2. gpt-6.1-sol",
        "       Deepest reasoning",
      ].join("\n"),
    );
    expect(prompt?.selected).toBe(1);
    expect(prompt?.options[0]).toEqual({
      index: 0,
      label: "gpt-6-luna",
      detail: "Fast and capable",
    });
  });

  it("ignores a numbered list in an answer, with no marker", () => {
    expect(
      parseTerminalPrompt("Steps:\n1. Read the file\n2. Fix the bug\n> "),
    ).toBeNull();
    expect(parseTerminalPrompt("❯ 1. Only one")).toBeNull();
  });

  it("leaves a marked list the agent has gone on from", () => {
    const history = [
      "› 1. Read the file",
      "  2. Fix the bug",
      "",
      "• Read app.ts",
      "• Fixed the bug in app.ts",
      "  The test passes now.",
      "• Ran pnpm test",
      "  12 passed",
      "",
      "› Ask Codex to do anything",
      "",
      "  ? for shortcuts",
    ].join("\n");
    expect(parseTerminalPrompt(history)).toBeNull();
  });

  it("tells the same menu from another one", () => {
    const one = parseTerminalPrompt(claudePermission);
    const two = parseTerminalPrompt(codexUpdate);
    expect(one && samePrompt(one, one)).toBe(true);
    expect(one && two && samePrompt(one, two)).toBe(false);
  });
});

describe("claudeScreenMode", () => {
  it("reads the mode from Claude's footer", () => {
    const box = "────────\n❯ \n────────\n";
    expect(
      claudeScreenMode(`${box}  ⏵⏵ accept edits on (shift+tab to cycle)`),
    ).toBe("acceptEdits");
    expect(
      claudeScreenMode(`${box}  ⏸ plan mode on (shift+tab to cycle)`),
    ).toBe("plan");
    expect(
      claudeScreenMode(`${box}  ⏵⏵ bypass permissions on (shift+tab to cycle)`),
    ).toBe("bypassPermissions");
    expect(claudeScreenMode(`${box}  ? for shortcuts`)).toBe("default");
    // Claude Code 2.1.351, with a status line above and a background agent.
    expect(
      claudeScreenMode(
        `${box}  Opus 5.5 Xhigh | ctx: 6%\n  ⏸ manual mode on · ← 1 agent`,
      ),
    ).toBe("default");
    expect(claudeScreenMode("⏺ Working on it")).toBeNull();
  });
});

describe("declineOption", () => {
  it("finds the way to say no in Claude's plan approval", () => {
    const prompt = parseTerminalPrompt(
      [
        " Would you like to proceed?",
        "",
        " ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session",
        "   2. Yes, manually approve edits",
        "   3. Tell Claude what to change",
        "      shift+tab to approve with this feedback",
        "",
      ].join("\n"),
    );
    expect(prompt).not.toBeNull();
    expect(prompt && declineOption(prompt)?.label).toBe(
      "Tell Claude what to change",
    );
  });
});
