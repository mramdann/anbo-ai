import { describe, expect, it } from "vitest";
import { agentScreens } from "../lib/agentScreen.fixtures";
import {
  cancelKey,
  claudeScreenMode,
  cliFooterModel,
  declineOption,
  isModelPrompt,
  isPermissionPrompt,
  isStartupPrompt,
  parseTerminalPrompt,
  sameAsk,
  samePrompt,
  sameState,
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

describe("cliFooterModel", () => {
  it("reads Antigravity's model and effort, also under a menu", () => {
    const idle = [
      "> /effort",
      "  ⎿  Effort set to low",
      "─".repeat(40),
      ">",
      "─".repeat(40),
      `? for shortcuts${" ".repeat(70)}Gemini Carbon · medium`,
    ].join("\n");
    expect(cliFooterModel(idle, "antigravity")).toEqual({
      model: "Gemini Carbon",
      effort: "medium",
    });
    const menu = [
      "  ↑/↓ Navigate · enter Select · tab Complete",
      `esc to cancel${" ".repeat(70)}Gemini Neon · high`,
    ].join("\n");
    expect(cliFooterModel(menu, "antigravity")).toEqual({
      model: "Gemini Neon",
      effort: "high",
    });
  });

  it("reads Codex's model and effort as soon as they change", () => {
    // Round 190 (R190-44): the thread named the model from before /model until
    // the next message.
    const screen = (row: string) =>
      [
        "• Model changed to gpt-6-luna high",
        "─".repeat(40),
        "› Ask Codex to do anything",
        "─".repeat(40),
        row,
        "  ← for agents · ? for shortcuts",
      ].join("\n");
    const read = (row: string) => cliFooterModel(screen(row), "codex");
    expect(
      read("  GPT-6-Luna high · D:\\work\\demo · Context 8% used"),
    ).toEqual({
      model: "gpt-6-luna",
      effort: "high",
    });
    expect(read("  GPT-6.1-Sol xhigh fast · ~/demo")).toEqual({
      model: "gpt-6.1-sol",
      effort: "xhigh",
    });
    expect(read("  GPT-6-Astra default · /home/a/demo…")).toEqual({
      model: "gpt-6-astra",
    });
    // Its own list hides the footer: nothing is made up.
    expect(read("  enter select · esc back")).toBeNull();
  });

  it("reads OpenCode's model under its input, idle and working", () => {
    const idle = [
      '                       ┃  Ask anything… "Fix broken tests"',
      "                       ┃",
      "                       ┃  Build · Big Pickle OpenCode",
      "                       ╹▀▀▀▀▀▀▀▀▀▀",
      "                       D:\\work     shift+tab agents  ctrl+p commands",
      "",
      "  ⊙ 1 MCP /mcps                                       2.6.4",
    ].join("\n");
    expect(cliFooterModel(idle, "opencode")).toEqual({
      model: "Big Pickle OpenCode",
    });
    const working = [
      "  ┃  Build · Flint 1.1 Free OpenCode",
      "  ╹▀▀▀▀▀▀▀▀",
      "   ■■■■⬝⬝⬝⬝ esc interrupt      9.6K (4%) · 19% cache  ctrl+p commands",
    ].join("\n");
    expect(cliFooterModel(working, "opencode")).toEqual({
      model: "Flint 1.1 Free OpenCode",
    });
    const auto = "   ┃  Build auto · Flint 1.1 Free OpenCode\n   ╹▀▀▀▀";
    expect(cliFooterModel(auto, "opencode")).toEqual({
      model: "Flint 1.1 Free OpenCode",
    });
  });

  it("finds OpenCode's footer high on a resized screen", () => {
    const tall = [
      "  ┃  Ask anything…",
      "  ┃  Build auto · Flint 1.1 Free OpenCode",
      "  ╹▀▀▀▀",
      ...Array(20).fill(""),
      "  ⊙ 1 MCP /mcps          2.6.4",
      "",
    ].join("\n");
    expect(cliFooterModel(tall, "opencode")?.model).toBe(
      "Flint 1.1 Free OpenCode",
    );
  });

  it("finds nothing on a plain shell", () => {
    expect(cliFooterModel("PS D:\\work> ", "opencode")).toBeNull();
    expect(cliFooterModel("PS D:\\work> ", "antigravity")).toBeNull();
  });
});

/** The menu of a recorded screen, its options as one line each. */
function read(name: keyof typeof agentScreens) {
  const prompt = parseTerminalPrompt(agentScreens[name].join("\n"));
  if (!prompt) throw new Error(`${name} has no menu`);
  const options = prompt.options.map(
    (option) =>
      `${option.index === prompt.selected ? "❯" : ""}${option.checked === undefined ? "" : option.checked ? "[x]" : "[ ]"}${option.own ? "…" : ""}${option.label}`,
  );
  return { prompt, options };
}

describe("the questions of Claude Code 2.1.353, Antigravity 1.6 and OpenCode 2.6", () => {
  it("reads a trust question without numbers, which no message answers", () => {
    const claude = read("claudeTrustPlain");
    expect(claude.prompt.title).toBe("Trust this folder?");
    expect(claude.options).toEqual(["❯No, exit", "Yes, I trust this folder"]);
    expect(claude.prompt.context).toEqual([
      "D:\\work\\demo",
      "Files here can run code without asking. Learn more",
    ]);
    const agy = read("agyTrustPlain");
    expect(agy.prompt.title).toBe("Do you trust the contents of this project?");
    expect(agy.options).toEqual(["❯Yes, I trust this folder", "No, exit"]);
    const imports = read("claudeImports");
    expect(imports.options).toEqual([
      "❯No, disable external imports",
      "Yes, allow external imports",
    ]);
    // Its words are about permissions; a message must not answer "No, exit".
    for (const { prompt } of [claude, agy, imports]) {
      expect(isStartupPrompt(prompt)).toBe(true);
      expect(isPermissionPrompt(prompt)).toBe(false);
    }
  });

  it("reads a checklist, and the row that goes on", () => {
    const servers = read("claudeMcpServers");
    expect(servers.prompt.title).toBe(
      "2 new MCP servers found in this project",
    );
    expect(servers.options).toEqual([
      "❯[x]uji-satu",
      "[x]uji-dua",
      "Enable selected",
    ]);
    expect(servers.prompt.tick).toBe(" ");
    expect(isStartupPrompt(servers.prompt)).toBe(true);
    const enable = read("claudeMcpEnable");
    expect(enable.options[2]).toBe("❯Enable selected");
    expect(samePrompt(servers.prompt, enable.prompt)).toBe(true);
    expect(sameState(servers.prompt, enable.prompt)).toBe(false);
    const question = read("claudeQuestionMulti");
    expect(question.prompt.title).toBe("Buah apa yang ingin Anda pilih?");
    expect(question.options).toEqual([
      "❯[ ]Apel",
      "[ ]Jeruk",
      "[ ]…Type something else",
      "Submit",
    ]);
    expect(question.prompt.options[0]?.detail).toBe("Pilih apel");
  });

  it("reads OpenCode's buttons, its checklist and its last step", () => {
    const permission = read("opencodePermission26");
    expect(permission.prompt).toMatchObject({
      title: "Permission required",
      context: ["$ echo halo"],
      across: true,
    });
    expect(permission.options).toEqual([
      "❯Allow once",
      "Always allow",
      "Reject",
    ]);
    expect(isPermissionPrompt(permission.prompt)).toBe(true);
    expect(declineOption(permission.prompt)?.label).toBe("Reject");
    const question = read("opencodeQuestionMulti");
    expect(question.prompt).toMatchObject({
      title: "Buah apa saja yang kamu pilih?",
      context: [],
      tick: "\r",
      tabs: true,
    });
    expect(question.options).toEqual([
      "❯[ ]Apel",
      "[ ]Jeruk",
      "[ ]…Type your own answer",
    ]);
    const submit = read("opencodeQuestionSubmit");
    expect(submit.prompt.context).toEqual(["Buah: Apel", "Warna: Merah"]);
    expect(submit.options).toEqual(["❯Submit"]);
  });

  it("asks what Codex asks, over the command it wants to run", () => {
    const { prompt } = read("codexApproval");
    expect(prompt.title).toBe("Would you like to run the following command?");
    expect(prompt.context[prompt.context.length - 1]).toMatch(
      /^\$ Set-Content/,
    );
    expect(isPermissionPrompt(prompt)).toBe(true);
    expect(declineOption(prompt)?.index).toBe(2);
  });

  it("tells two permissions with the same question and options apart", () => {
    const ask = (command: string) =>
      parseTerminalPrompt(
        claudePermission.replace("npm test  ", `${command}  `),
      );
    const [test, remove] = [ask("npm test"), ask("rm -r out")];
    if (!test || !remove) throw new Error("no menu");
    expect(samePrompt(test, remove)).toBe(true);
    expect(sameAsk(test, remove)).toBe(false);
    expect(sameState(test, remove)).toBe(false);
  });

  it("joins a question that wrapped", () => {
    const rule = "─".repeat(60);
    const prompt = parseTerminalPrompt(
      [
        rule,
        "  Which of the two folders should the new exporter write its",
        "  files to?",
        "",
        "  ❯ 1. out",
        "    2. dist",
        "",
        "  enter to select · esc to cancel",
      ].join("\n"),
    );
    expect(prompt?.title).toBe(
      "Which of the two folders should the new exporter write its files to?",
    );
    expect(prompt?.context).toEqual([]);
  });

  it("offers the value in use too, a check before it", () => {
    const screen = agentScreens.claudeSettingValues.join("\n");
    const prompt = parseTerminalPrompt(screen);
    expect(prompt?.title).toBe("Auto-compact window");
    expect(prompt?.options).toHaveLength(11);
    expect(prompt?.options[0].label).toBe("✔ auto (400k tokens)");
    expect(prompt?.selected).toBe(10);
    // The marker on that very value, as the list opens.
    const opened = parseTerminalPrompt(
      agentScreens.claudeSettingInUse.join("\n"),
    );
    expect(opened?.title).toBe("Auto-compact window");
    expect(opened?.options).toHaveLength(11);
    expect(opened?.selected).toBe(0);
  });

  it("finds a menu at the top of a tall terminal, padded rows under it", () => {
    const padding = Array.from({ length: 40 }, () => "      ");
    for (const rows of [
      agentScreens.claudeSettingInUse,
      agentScreens.claudeTrust,
    ]) {
      const screen = rows.join("\n");
      const prompt = parseTerminalPrompt([screen, ...padding].join("\n"));
      expect(prompt).not.toBeNull();
      expect(prompt).toEqual(parseTerminalPrompt(screen));
    }
  });

  it("leaves composers, offers and lists being typed into alone", () => {
    for (const [name, rows] of Object.entries(agentScreens)) {
      const prompt = parseTerminalPrompt(rows.join("\n"));
      if (/Idle|Finished|Offer|Working|Generating|Autocomplete/.test(name))
        expect([name, prompt]).toEqual([name, null]);
    }
    const rule = "─".repeat(60);
    for (const draft of [
      ["❯ fix the header"],
      ["❯ 1. fix the header", "  2. run the tests"],
    ])
      expect(
        parseTerminalPrompt(
          [rule, ...draft, rule, "  enter to send"].join("\n"),
        ),
      ).toBeNull();
  });
});
