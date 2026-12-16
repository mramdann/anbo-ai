import { describe, expect, it } from "vitest";
import {
  AGENT_LAUNCHERS,
  accountDirVariable,
  canLaunchAgentRequest,
  configuredAgentLaunchCommand,
  configuredAgentLaunchRequest,
  DEFAULT_AGENT_LAUNCH_COMMANDS,
  findAgentLauncher,
  getAgentLaunchers,
  getOfferedAgentLaunchers,
  isBuiltInAgentLauncherId,
  launcherResumeAgent,
  normalizeAgentLaunchCommands,
  normalizeCustomCliAgents,
  spawnedAgentCommand,
  validateAccountDir,
  validateAgentLaunchCommand,
  validateCustomCliAgentName,
} from "./launcher";

describe("agent launch commands", () => {
  it("defines a non-empty default for every launcher", () => {
    for (const launcher of AGENT_LAUNCHERS) {
      expect(DEFAULT_AGENT_LAUNCH_COMMANDS[launcher.id]).toBe(
        launcher.defaultCommand,
      );
    }
  });

  it("accepts aliases and arguments while trimming whitespace", () => {
    expect(validateAgentLaunchCommand("  cc --model opus  ")).toEqual({
      ok: true,
      command: "cc --model opus",
    });
  });

  it("rejects blank, multiline, and oversized commands", () => {
    expect(validateAgentLaunchCommand(" ")).toMatchObject({ ok: false });
    expect(validateAgentLaunchCommand("codex\nwhoami")).toMatchObject({
      ok: false,
    });
    expect(validateAgentLaunchCommand("x".repeat(257))).toMatchObject({
      ok: false,
    });
  });

  it("falls back per agent when persisted preferences are malformed", () => {
    expect(
      normalizeAgentLaunchCommands({
        claude: "cc",
        codex: "",
        antigravity: 42,
        pi: "pi --provider local",
        unknown: "ignored",
      }),
    ).toEqual({
      claude: "cc",
      codex: "codex",
      antigravity: "agy",
      pi: "pi --provider local",
      opencode: "opencode",
      kimi: "kimi --auto",
      grok: "grok",
    });
  });
});

describe("parallel agent limits", () => {
  it("allows two OpenCode instances but blocks a third", () => {
    const request = {
      agent: "opencode" as const,
      command: "opencode",
      instances: 1 as const,
    };

    expect(canLaunchAgentRequest(request, ["opencode"])).toBe(true);
    expect(canLaunchAgentRequest(request, ["opencode", "opencode"])).toBe(
      false,
    );
  });

  it("does not limit other agent launchers", () => {
    expect(
      canLaunchAgentRequest(
        { agent: "claude", command: "claude", instances: 4 },
        ["opencode", "opencode"],
      ),
    ).toBe(true);
  });
});

describe("custom CLI agents", () => {
  it("normalizes valid agents and removes malformed or duplicate entries", () => {
    expect(
      normalizeCustomCliAgents([
        { id: "custom:aider", name: "  Aider  ", command: "  aider --fast  " },
        { id: "custom:duplicate-name", name: "aider", command: "other" },
        { id: "custom:bad-command", name: "Bad", command: "bad\ncommand" },
        { id: "invalid", name: "Invalid", command: "invalid" },
        null,
      ]),
    ).toEqual([
      {
        id: "custom:aider",
        icon: "robot",
        name: "Aider",
        command: "aider --fast",
      },
    ]);
  });

  it("rejects duplicate and built-in names", () => {
    const existing = [
      {
        id: "custom:aider" as const,
        icon: "robot" as const,
        name: "Aider",
        command: "aider",
      },
    ];

    expect(validateCustomCliAgentName("Claude", existing)).toMatchObject({
      ok: false,
    });
    expect(validateCustomCliAgentName("aider", existing)).toMatchObject({
      ok: false,
    });
    expect(
      validateCustomCliAgentName("Aider", existing, "custom:aider"),
    ).toEqual({ ok: true, name: "Aider" });
  });

  it("merges custom launchers without granting hooks", () => {
    const custom = [
      {
        id: "custom:aider" as const,
        icon: "antigravity" as const,
        name: "Aider",
        command: "aider",
      },
    ];
    const launchers = getAgentLaunchers(custom);

    expect(launchers[launchers.length - 1]).toEqual({
      id: "custom:aider",
      icon: "antigravity",
      label: "Aider",
      defaultCommand: "aider",
      custom: true,
    });
    expect(findAgentLauncher("custom:aider", custom)?.label).toBe("Aider");
    expect(findAgentLauncher("custom:missing", custom)).toBeUndefined();
  });

  it("resolves spawn commands only from stored built-in and custom settings", () => {
    const commands = { ...DEFAULT_AGENT_LAUNCH_COMMANDS, claude: "cc-safe" };
    const custom = [
      {
        id: "custom:sample" as const,
        icon: "robot" as const,
        name: "Sample",
        command: "sample --resume",
      },
    ];

    expect(configuredAgentLaunchRequest("claude", commands, custom)).toEqual({
      agent: "claude",
      command: "cc-safe",
      instances: 1,
    });
    expect(
      configuredAgentLaunchRequest("custom:sample", commands, custom),
    ).toEqual({
      agent: "custom:sample",
      command: "sample --resume",
      instances: 1,
    });
    expect(configuredAgentLaunchRequest("SAMPLE", commands, custom)).toEqual({
      agent: "custom:sample",
      command: "sample --resume",
      instances: 1,
    });
    expect(
      configuredAgentLaunchRequest("custom:missing", commands, custom),
    ).toBeNull();
  });

  it("resolves every built-in launcher from its stored command", () => {
    const commands = Object.fromEntries(
      AGENT_LAUNCHERS.map((launcher) => [
        launcher.id,
        `${launcher.id} --anbo-test`,
      ]),
    ) as typeof DEFAULT_AGENT_LAUNCH_COMMANDS;

    for (const launcher of AGENT_LAUNCHERS) {
      expect(
        configuredAgentLaunchRequest(launcher.label, commands, []),
      ).toEqual({
        agent: launcher.id,
        command: `${launcher.id} --anbo-test`,
        instances: 1,
      });
    }
  });

  it("migrates the retired Gemini icon on persisted custom agents", () => {
    expect(
      normalizeCustomCliAgents([
        {
          id: "custom:aider",
          icon: "gemini",
          name: "Aider",
          command: "aider",
        },
      ])[0]?.icon,
    ).toBe("antigravity");
  });
});

describe("custom agent MCP opt-in", () => {
  it("stores it as a plain switch, and only a real boolean turns it on", () => {
    // Which CLI's wiring to use is read from the icon, so this field only says
    // whether to wire it up at all. Anything but a real true is off, so a
    // half-written preferences file cannot silently enable it.
    const [on] = normalizeCustomCliAgents([
      { id: "custom:a", icon: "claude", name: "A", command: "a", mcp: true },
    ]);
    expect(on.mcp).toBe(true);

    for (const value of ["true", 1, {}, null, undefined]) {
      const [off] = normalizeCustomCliAgents([
        { id: "custom:b", icon: "claude", name: "B", command: "b", mcp: value },
      ]);
      // Off is stored by leaving the field out, so an untouched agent keeps
      // the same shape it had before the switch existed.
      expect(off.mcp ?? false).toBe(false);
    }
  });
});

describe("hidden launchers", () => {
  it("keeps a hidden one off the menu without unlearning it", () => {
    // Hiding a CLI is about what Anbo offers, not about what it understands. A
    // tab, a saved command or a running agent from a hidden launcher still has
    // to resolve its own name and icon, so only the picker is filtered. No
    // built-in is hidden today -- an uninstalled CLI is shown and labelled
    // instead -- so the rule is checked against the flag itself.
    const offered = getOfferedAgentLaunchers([]).map((agent) => agent.id);
    for (const agent of AGENT_LAUNCHERS) {
      expect(offered.includes(agent.id)).toBe(!agent.hidden);
      // Hidden or not, it stays resolvable by id.
      expect(findAgentLauncher(agent.id)?.label).toBeTruthy();
      expect(isBuiltInAgentLauncherId(agent.id)).toBe(true);
    }

    // A custom agent is never hidden by this.
    const custom = getOfferedAgentLaunchers([
      { id: "custom:mine", name: "Mine", command: "mine", icon: "robot" },
    ]).map((agent) => agent.id);
    expect(custom).toContain("custom:mine");
  });

  it("offers every CLI Anbo supports, installed or not", () => {
    // The bench is the list of CLIs Anbo can drive. Leaving one out because
    // this machine lacks it would hide the fact that it is supported at all.
    const offered = getOfferedAgentLaunchers([]).map((agent) => agent.id);
    for (const id of [
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "pi",
      "kimi",
      "grok",
    ]) {
      expect(offered).toContain(id);
    }
  });
});

describe("the command a launcher would run", () => {
  it("follows the saved edit for a built-in and the agent itself for a custom", () => {
    // This is what decides whether the CLI behind a launcher is installed, so
    // it has to be the command that will actually be sent to the shell.
    const commands = {
      ...DEFAULT_AGENT_LAUNCH_COMMANDS,
      claude: "claude --resume",
    };
    const [claude] = AGENT_LAUNCHERS.filter((agent) => agent.id === "claude");
    expect(configuredAgentLaunchCommand(claude, commands)).toBe(
      "claude --resume",
    );

    const [custom] = getAgentLaunchers([
      { id: "custom:z", icon: "claude", name: "ClaudeZ", command: "myclaude" },
    ]).filter((agent) => agent.custom);
    expect(configuredAgentLaunchCommand(custom, commands)).toBe("myclaude");
  });
});

describe("the command agent_spawn runs", () => {
  it("starts Codex without its update question and leaves the rest alone", () => {
    // Round 66 (R66-1): every spawned Codex sat at "Update available", which
    // the spawner must not answer and could not end through Anbo.
    expect(spawnedAgentCommand("codex")).toBe(
      "codex -c check_for_update_on_startup=false",
    );
    expect(spawnedAgentCommand("codex --yolo")).toBe(
      "codex --yolo -c check_for_update_on_startup=false",
    );
    expect(spawnedAgentCommand("C:\\Tools\\codex.exe --yolo")).toBe(
      "C:\\Tools\\codex.exe --yolo -c check_for_update_on_startup=false",
    );
    expect(
      spawnedAgentCommand("codex -c check_for_update_on_startup=true"),
    ).toBe("codex -c check_for_update_on_startup=true");
    expect(spawnedAgentCommand("claude")).toBe("claude");
    expect(spawnedAgentCommand("codexify --x")).toBe("codexify --x");
    expect(spawnedAgentCommand("kimi --auto")).toBe("kimi --auto");
    // Past the launch command limit the spawn would fail outright.
    const long = `codex ${"-c x=1 ".repeat(32)}`.trim();
    expect(validateAgentLaunchCommand(long).ok).toBe(true);
    expect(spawnedAgentCommand(long)).toBe(long);
  });
});

describe("launcher resume", () => {
  it("resumes a custom launcher as the CLI its icon names", () => {
    expect(launcherResumeAgent({ id: "claude", icon: "claude" })).toBe(
      "claude",
    );
    expect(launcherResumeAgent({ id: "custom:claudez", icon: "claude" })).toBe(
      "claude",
    );
    expect(launcherResumeAgent({ id: "custom:tool", icon: "robot" })).toBe(
      "custom:tool",
    );
  });
});

describe("custom agent account folder", () => {
  it("keeps a full path for Claude and Codex only", () => {
    const [claude, codex, robot] = normalizeCustomCliAgents([
      {
        id: "custom:work",
        icon: "claude",
        name: "Claude Work",
        command: "claude",
        accountDir: "  C:\\Users\\a\\.claude-work ",
      },
      {
        id: "custom:codex2",
        icon: "codex",
        name: "Codex 2",
        command: "codex",
        accountDir: "/home/a/.codex-2",
      },
      {
        id: "custom:other",
        icon: "robot",
        name: "Other",
        command: "other",
        accountDir: "C:\\x",
      },
    ]);
    expect(claude.accountDir).toBe("C:\\Users\\a\\.claude-work");
    expect(codex.accountDir).toBe("/home/a/.codex-2");
    expect(robot.accountDir).toBeUndefined();
  });

  it("drops a relative, oversized or control-character path", () => {
    expect(accountDirVariable("claude")).toBe("CLAUDE_CONFIG_DIR");
    expect(accountDirVariable("codex")).toBe("CODEX_HOME");
    expect(accountDirVariable("kimi")).toBeNull();
    expect(validateAccountDir("relative\\dir").ok).toBe(false);
    expect(validateAccountDir(`C:\\${"a".repeat(300)}`).ok).toBe(false);
    expect(validateAccountDir("C:\\a\nb").ok).toBe(false);
    expect(validateAccountDir("")).toEqual({ ok: true, dir: undefined });
    expect(validateAccountDir("\\\\server\\share\\a").ok).toBe(true);
  });
});
