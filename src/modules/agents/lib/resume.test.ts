import type { PaneNode } from "@/modules/terminal/lib/panes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_LAUNCHERS } from "./launcher";
import {
  AgentExitResumeGuard,
  buildAgentForkCommand,
  buildAgentLaunchCommand,
  buildAgentRestoreCommand,
  buildAgentResumeCommand,
  createAgentRestoreFallback,
  createAgentResumeStates,
  createManualAgentResumeState,
  isUnverifiedAgentResume,
  normalizePersistedAgentResume,
  shouldPinAgentSession,
  shouldWarmAgentTabOnReopen,
} from "./resume";

afterEach(() => {
  vi.useRealTimers();
});

describe("agent exit resume guard", () => {
  it.each([
    ["claude", "claude"],
    ["codex", "codex"],
    ["antigravity", "agy"],
    ["pi", "pi"],
    ["opencode", "opencode"],
  ] as const)(
    "preserves the pinned %s session when its replacement starts",
    (agent, command) => {
      vi.useFakeTimers();
      const deactivate = vi.fn();
      const guard = new AgentExitResumeGuard(1_000);
      const [resume] = createAgentResumeStates(agent, command, 1);

      expect(resume?.agent).toBe(agent);
      guard.schedule(6, () => false, deactivate);
      guard.cancel(6);
      vi.advanceTimersByTime(1_000);

      expect(deactivate).not.toHaveBeenCalled();
    },
  );

  it("deactivates resume after a genuine agent exit", () => {
    vi.useFakeTimers();
    const deactivate = vi.fn();
    const guard = new AgentExitResumeGuard(1_000);

    guard.schedule(6, () => false, deactivate);
    vi.advanceTimersByTime(999);
    expect(deactivate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(deactivate).toHaveBeenCalledOnce();
  });

  it("does not deactivate when the leaf already has a replacement session", () => {
    vi.useFakeTimers();
    const deactivate = vi.fn();
    const guard = new AgentExitResumeGuard(1_000);

    guard.schedule(6, () => true, deactivate);
    vi.advanceTimersByTime(1_000);

    expect(deactivate).not.toHaveBeenCalled();
  });

  it("holds an exited leaf as pending until its grace period ends", () => {
    vi.useFakeTimers();
    const guard = new AgentExitResumeGuard(1_000);

    expect(guard.isPending(6)).toBe(false);
    guard.schedule(6, () => false, vi.fn());
    expect(guard.isPending(6)).toBe(true);
    expect(guard.isPending(7)).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(guard.isPending(6)).toBe(false);

    guard.schedule(6, () => false, vi.fn());
    guard.cancel(6);
    expect(guard.isPending(6)).toBe(false);

    guard.schedule(6, () => false, vi.fn());
    guard.dispose();
    expect(guard.isPending(6)).toBe(false);
  });

  it("clears pending deactivation when the app lifecycle ends", () => {
    vi.useFakeTimers();
    const deactivate = vi.fn();
    const guard = new AgentExitResumeGuard(1_000);

    guard.schedule(6, () => false, deactivate);
    guard.dispose();
    vi.advanceTimersByTime(1_000);

    expect(deactivate).not.toHaveBeenCalled();
  });
});

describe("agent resume commands", () => {
  it("preserves but never automatically executes an unverified legacy Antigravity id", () => {
    const legacy = {
      agent: "antigravity" as const,
      command: "agy",
      sessionId: "00000000-0000-4000-8000-000000000001",
      relaunchOnRestore: true,
    };
    expect(normalizePersistedAgentResume(legacy)).toEqual(legacy);
    expect(isUnverifiedAgentResume(legacy)).toBe(true);
    expect(buildAgentResumeCommand(legacy)).toBeNull();
    expect(buildAgentRestoreCommand(legacy)).toBeNull();
  });

  it.each(["process-v1", "explicit"] as const)(
    "persists and restores %s Antigravity bindings",
    (sessionBinding) => {
      const saved = {
        agent: "antigravity" as const,
        command: "agy --effort high",
        sessionId: "00000000-0000-4000-8000-000000000001",
        sessionBinding,
      };
      expect(normalizePersistedAgentResume(saved)).toEqual(saved);
      expect(isUnverifiedAgentResume(saved)).toBe(false);
      expect(buildAgentRestoreCommand(saved)).toBe(
        `agy --effort high --conversation ${saved.sessionId}`,
      );
    },
  );

  it("does not trust unknown binding versions", () => {
    const restored = normalizePersistedAgentResume({
      agent: "antigravity",
      command: "agy",
      sessionId: "00000000-0000-4000-8000-000000000001",
      sessionBinding: "mtime",
    });
    expect(restored?.sessionBinding).toBeUndefined();
    if (!restored) throw Error("missing descriptor");
    expect(buildAgentRestoreCommand(restored)).toBeNull();
  });
  it.each(["claude", "codex", "antigravity", "pi", "opencode"])(
    "pins discovered %s session ids",
    (agent) => {
      expect(shouldPinAgentSession(agent)).toBe(true);
    },
  );

  it("does not pin unsupported agent session ids", () => {
    expect(shouldPinAgentSession("grok")).toBe(false);
    expect(shouldPinAgentSession("custom:aider")).toBe(false);
  });

  it.each([
    ["claude", "claude"],
    ["codex", "codex"],
    ["antigravity", "agy"],
    ["opencode", "opencode"],
    ["kimi", "kimi"],
  ] as const)("adopts manually launched %s sessions", (agent, command) => {
    expect(createManualAgentResumeState(agent, 1234)).toEqual({
      agent,
      command,
      armed: false,
      discoveryStartedAt: 1234,
      relaunchOnRestore: true,
    });
  });

  it("adopts a hand-started agent without the launcher's own flags", () => {
    // Kimi is registered as `kimi --auto`. Someone who typed plain `kimi`
    // should get their session back, not auto-approval they never chose.
    expect(createManualAgentResumeState("kimi", 1234)?.command).toBe("kimi");
  });

  it("does not adopt unrequested manual agent families", () => {
    // Pi is left out on purpose: it resumes from the launcher, not from a
    // plain terminal. Grok has no exact resume at all.
    expect(createManualAgentResumeState("pi", 1234)).toBeUndefined();
    expect(createManualAgentResumeState("grok", 1234)).toBeUndefined();
    expect(createManualAgentResumeState("custom:aider", 1234)).toBeUndefined();
  });

  it("has an answer for every agent that can be resumed at all", () => {
    // The checklist that used to live in someone's memory. A newly supported
    // CLI lands here as a failure until adoption is decided for it, rather
    // than being discovered months later as a tab that lost its resume.
    const decided = new Set([
      "claude",
      "codex",
      "antigravity",
      "opencode",
      "kimi",
      "pi",
    ]);
    const resumable = AGENT_LAUNCHERS.filter(({ id }) =>
      shouldPinAgentSession(id),
    );
    expect(resumable.length).toBeGreaterThan(0);
    for (const launcher of resumable) {
      expect(decided.has(launcher.id)).toBe(true);
      const state = createManualAgentResumeState(launcher.id, 1234);
      // Adopted or deliberately not, but an adopted one always relaunches the
      // bare program, disarmed until its own session id is discovered.
      if (state) {
        expect(state.command).toBe(launcher.defaultCommand.split(/\s+/)[0]);
        expect(state.armed).toBe(false);
        expect(state.relaunchOnRestore).toBe(true);
      }
    }
  });

  it.each([
    ["claude", "claude", "claude --resume"],
    ["codex", "codex", "codex resume"],
    ["antigravity", "agy", "agy --conversation"],
    ["pi", "pi", "pi --session"],
  ] as const)(
    "launches %s unchanged and resumes only after its real session id is known",
    (agent, command, resume) => {
      const [state] = createAgentResumeStates(agent, command, 1);
      expect(state?.sessionId).toBeUndefined();
      expect(state?.armed).toBe(false);
      expect(state?.relaunchOnRestore).toBe(true);
      expect(buildAgentLaunchCommand(state, command)).toBe(command);
      if (!state) throw new Error("missing resume descriptor");
      expect(
        buildAgentResumeCommand({
          ...state,
          sessionId: "00000000-0000-4000-8000-000000000001",
          ...(agent === "antigravity" && {
            sessionBinding: "process-v1" as const,
          }),
        }),
      ).toBe(`${resume} 00000000-0000-4000-8000-000000000001`);
    },
  );

  it("does not invent session ids for parallel panes", () => {
    const states = createAgentResumeStates("claude", "claude --model opus", 2);
    expect(states.map((state) => state?.sessionId)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("restores a sessionless live agent with its original launch command", () => {
    expect(
      buildAgentRestoreCommand({
        agent: "claude",
        command: "claude --model opus",
        relaunchOnRestore: true,
      }),
    ).toBe("claude --model opus");
    expect(
      buildAgentRestoreCommand({ agent: "claude", command: "claude" }),
    ).toBeNull();
  });

  it("migrates a legacy agent tab with the built-in fresh command", () => {
    expect(createAgentRestoreFallback("antigravity")).toEqual({
      agent: "antigravity",
      command: "agy",
      armed: true,
      relaunchOnRestore: true,
      resumeOnStart: true,
    });
    expect(createAgentRestoreFallback("grok")).toBeUndefined();
    expect(createAgentRestoreFallback("custom:aider")).toBeUndefined();
  });

  it("does not claim unsupported or custom agents are resumable", () => {
    expect(createAgentResumeStates("grok", "grok", 1)).toEqual([undefined]);
    expect(createAgentResumeStates("custom:aider", "aider", 1)).toEqual([
      undefined,
    ]);
  });

  it("captures OpenCode after launch and resumes by the discovered session id", () => {
    const [pending] = createAgentResumeStates(
      "opencode",
      "opencode --model x/y",
      1,
    );
    expect(pending).toEqual(
      expect.objectContaining({
        agent: "opencode",
        armed: false,
        command: "opencode --model x/y",
        discoveryStartedAt: expect.any(Number),
      }),
    );
    expect(buildAgentLaunchCommand(pending, "opencode --model x/y")).toBe(
      "opencode --model x/y",
    );
    expect(
      buildAgentResumeCommand({
        agent: "opencode",
        command: "opencode --model x/y",
        sessionId: "ses_02f317323ffevFt1WEh49hRc0b",
      }),
    ).toBe("opencode --model x/y --session ses_02f317323ffevFt1WEh49hRc0b");
  });

  it("timestamps only pending Codex discovery", () => {
    const [pending] = createAgentResumeStates("codex", "codex", 1);
    expect(pending).toEqual(
      expect.objectContaining({
        agent: "codex",
        armed: false,
        command: "codex",
        discoveryStartedAt: expect.any(Number),
      }),
    );
  });

  it("does not rewrite commands that already select a session or chain a shell command", () => {
    expect(createAgentResumeStates("claude", "claude --continue", 1)).toEqual([
      undefined,
    ]);
    expect(createAgentResumeStates("antigravity", "prepare && agy", 1)).toEqual(
      [undefined],
    );
    expect(createAgentResumeStates("pi", "pi | tee log.txt", 1)).toEqual([
      undefined,
    ]);
    expect(createAgentResumeStates("pi", "prepare & pi", 1)).toEqual([
      undefined,
    ]);
    expect(
      createAgentResumeStates("antigravity", "agy --conversation old-id", 1),
    ).toEqual([undefined]);
    expect(
      createAgentResumeStates("opencode", "opencode --continue", 1),
    ).toEqual([undefined]);
    expect(createAgentResumeStates("codex", "codex resume old-id", 1)).toEqual([
      undefined,
    ]);
  });

  it("keeps ordinary Antigravity options resumable", () => {
    const [state] = createAgentResumeStates(
      "antigravity",
      "agy --model gemini-3.1-pro",
      1,
    );
    expect(buildAgentLaunchCommand(state, "agy --model gemini-3.1-pro")).toBe(
      "agy --model gemini-3.1-pro",
    );
  });

  it("does not override Antigravity's own resume or headless modes", () => {
    expect(createAgentResumeStates("antigravity", "agy -c", 1)).toEqual([
      undefined,
    ]);
    expect(
      createAgentResumeStates("antigravity", "agy --print hello", 1),
    ).toEqual([undefined]);
  });

  it("rejects non-interactive commands during creation and hydration", () => {
    expect(createAgentResumeStates("claude", "claude --print hi", 1)).toEqual([
      undefined,
    ]);
    expect(
      normalizePersistedAgentResume({
        agent: "opencode",
        command: "opencode run fix this",
        sessionId: "ses_test123",
      }),
    ).toBeUndefined();
    expect(createAgentResumeStates("codex", "codex exec fix this", 1)).toEqual([
      undefined,
    ]);
  });

  it("hydrates current Codex UUID v7 sessions", () => {
    expect(
      normalizePersistedAgentResume({
        agent: "codex",
        command: "codex --model gpt-5.6-sol",
        sessionId: "01a0068e-3c06-75c3-bfdd-89323e589767",
      }),
    ).toEqual({
      agent: "codex",
      command: "codex --model gpt-5.6-sol",
      sessionId: "01a0068e-3c06-75c3-bfdd-89323e589767",
    });
  });

  it("rejects corrupted persisted descriptors", () => {
    expect(
      normalizePersistedAgentResume({
        agent: "claude",
        command: "claude",
        sessionId: "not-a-uuid",
      }),
    ).toBeUndefined();
    expect(
      normalizePersistedAgentResume({ agent: "codex", command: "codex\nrm" }),
    ).toBeUndefined();
    expect(
      normalizePersistedAgentResume({
        agent: "opencode",
        command: "opencode",
        sessionId: "invalid",
      }),
    ).toBeUndefined();
  });
});

describe("kimi resume", () => {
  const sessionId = "session_01a02fbc-ed2d-72b3-9111-0e1395a678bb";

  it("hands the whole prefixed id back on --session", () => {
    // Kimi's ids are `session_<uuid>`, and the CLI takes that entire string --
    // trimming the prefix to look like the other agents' uuids would resume
    // nothing.
    expect(
      buildAgentResumeCommand({
        agent: "kimi",
        command: "kimi --auto",
        sessionId,
      }),
    ).toBe(`kimi --auto --session ${sessionId}`);
    expect(
      buildAgentRestoreCommand({
        agent: "kimi",
        command: "kimi --auto",
        relaunchOnRestore: true,
      }),
    ).toBe("kimi --auto");
  });

  it("only trusts an id in Kimi's own shape", () => {
    const persisted = (candidate: string) =>
      normalizePersistedAgentResume({
        agent: "kimi",
        command: "kimi --auto",
        sessionId: candidate,
      });
    expect(persisted(sessionId)?.sessionId).toBe(sessionId);
    // A bare uuid is what every other agent stores; for Kimi it is incomplete.
    expect(persisted("01a02fbc-ed2d-72b3-9111-0e1395a678bb")).toBeUndefined();
    expect(persisted("ses_fd03c6167ffeYZs4Zyi98zkY9T")).toBeUndefined();
  });

  it("leaves a command that already picks its own session alone", () => {
    // -S and -c both select a session, and the subcommands never open a TUI to
    // resume into, so none of them may be given a session of Anbo's choosing.
    for (const command of [
      `kimi --session ${sessionId}`,
      "kimi -S",
      "kimi -c",
      "kimi --continue",
      "kimi -p 'one shot'",
      "kimi acp",
      "kimi web",
    ]) {
      expect(createAgentResumeStates("kimi", command, 1)).toEqual([undefined]);
    }
    // The plain launch command still arms discovery.
    expect(createAgentResumeStates("kimi", "kimi --auto", 1)[0]?.agent).toBe(
      "kimi",
    );
    expect(shouldPinAgentSession("kimi")).toBe(true);
  });
});

describe("shouldWarmAgentTabOnReopen (lazy resume on reopen)", () => {
  const agentPane = (id: number, resumeOnStart = true): PaneNode => ({
    kind: "leaf",
    id,
    agentResume: { agent: "claude", command: "claude", resumeOnStart },
  });
  const reopenedTab = (
    over: Partial<{
      kind: string;
      cold: boolean;
      spaceId: string | null;
      paneTree: PaneNode;
    }> = {},
  ) => ({
    kind: "terminal",
    cold: true,
    spaceId: "space-A",
    paneTree: agentPane(1),
    ...over,
  });

  it("warms a cold agent tab that belongs to the active workspace", () => {
    expect(shouldWarmAgentTabOnReopen(reopenedTab(), "space-A")).toBe(true);
  });

  it("keeps a cold agent tab in a background workspace cold", () => {
    expect(
      shouldWarmAgentTabOnReopen(
        reopenedTab({ spaceId: "space-B" }),
        "space-A",
      ),
    ).toBe(false);
  });

  it("warms nothing until a workspace is active", () => {
    expect(shouldWarmAgentTabOnReopen(reopenedTab(), null)).toBe(false);
    expect(shouldWarmAgentTabOnReopen(reopenedTab(), undefined)).toBe(false);
  });

  it("never re-warms an already-warm tab", () => {
    expect(
      shouldWarmAgentTabOnReopen(reopenedTab({ cold: false }), "space-A"),
    ).toBe(false);
  });

  it("ignores non-terminal tabs sharing the active workspace", () => {
    expect(
      shouldWarmAgentTabOnReopen(reopenedTab({ kind: "editor" }), "space-A"),
    ).toBe(false);
  });

  it("ignores a terminal whose agent is not resume-on-start", () => {
    expect(
      shouldWarmAgentTabOnReopen(
        reopenedTab({ paneTree: agentPane(1, false) }),
        "space-A",
      ),
    ).toBe(false);
  });

  it("ignores a plain terminal with no agent to resume", () => {
    expect(
      shouldWarmAgentTabOnReopen(
        reopenedTab({ paneTree: { kind: "leaf", id: 1 } }),
        "space-A",
      ),
    ).toBe(false);
  });

  it("warms a split tab when any pane hosts a resume-on-start agent", () => {
    const split: PaneNode = {
      kind: "split",
      id: 0,
      dir: "row",
      children: [{ kind: "leaf", id: 1 }, agentPane(2)],
    };
    expect(
      shouldWarmAgentTabOnReopen(reopenedTab({ paneTree: split }), "space-A"),
    ).toBe(true);
  });
});

describe("agent account folder", () => {
  it("is kept by the resume record for Claude and Codex", () => {
    const [state] = createAgentResumeStates(
      "codex",
      "codex",
      1,
      "C:\\Users\\a\\.codex-2",
    );
    expect(state?.accountDir).toBe("C:\\Users\\a\\.codex-2");
    expect(
      normalizePersistedAgentResume({
        agent: "claude",
        command: "claude",
        sessionId: "11111111-1111-4111-8111-111111111111",
        accountDir: "C:\\Users\\a\\.claude-work",
      })?.accountDir,
    ).toBe("C:\\Users\\a\\.claude-work");
    expect(
      normalizePersistedAgentResume({
        agent: "claude",
        command: "claude",
        accountDir: "relative",
      })?.accountDir,
    ).toBeUndefined();
  });
});

describe("thread sessions (round 174)", () => {
  const id = "0e8022c3-0dc5-494c-b0dc-94df768e26d7";

  it("forks with each CLI's own command", () => {
    expect(buildAgentForkCommand("claude", "claude --model x", id)).toBe(
      `claude --model x --resume ${id} --fork-session`,
    );
    expect(buildAgentForkCommand("codex", "codex", id)).toBe(
      `codex fork ${id}`,
    );
    expect(buildAgentForkCommand("pi", "pi", id)).toBeNull();
    expect(buildAgentForkCommand("claude", "claude", "not-an-id")).toBeNull();
  });

  it("restores a fork with no session of its own as that fork", () => {
    expect(
      buildAgentRestoreCommand({
        agent: "claude",
        command: "claude",
        forkedFrom: id,
        relaunchOnRestore: true,
      }),
    ).toBe(`claude --resume ${id} --fork-session`);
    const own = "11111111-1111-4111-8111-111111111111";
    expect(
      buildAgentRestoreCommand({
        agent: "claude",
        command: "claude",
        sessionId: own,
        forkedFrom: id,
      }),
    ).toBe(`claude --resume ${own}`);
    expect(
      normalizePersistedAgentResume({
        agent: "codex",
        command: "codex",
        forkedFrom: id,
        relaunchOnRestore: true,
      }),
    ).toEqual({
      agent: "codex",
      command: "codex",
      forkedFrom: id,
      relaunchOnRestore: true,
    });
  });

  it("keeps a past session across a restart, never as one to resume", () => {
    expect(
      normalizePersistedAgentResume({
        agent: "claude",
        command: "claude",
        pastSessionId: id,
      }),
    ).toEqual({ agent: "claude", command: "claude", pastSessionId: id });
    // A session to resume wins over a past one.
    expect(
      normalizePersistedAgentResume({
        agent: "codex",
        command: "codex",
        sessionId: id,
        pastSessionId: id,
      }),
    ).toEqual({ agent: "codex", command: "codex", sessionId: id });
    expect(
      normalizePersistedAgentResume({
        agent: "claude",
        command: "claude",
        pastSessionId: "../../etc",
      }),
    ).toEqual({ agent: "claude", command: "claude" });
  });

  it("keeps the past session of every CLI with a thread, by its own id form", () => {
    const past = (agent: string, pastSessionId: string) =>
      normalizePersistedAgentResume({ agent, command: agent, pastSessionId })
        ?.pastSessionId;
    expect(past("opencode", "ses_abc123")).toBe("ses_abc123");
    expect(past("antigravity", id)).toBe(id);
    expect(past("opencode", id)).toBeUndefined();
    expect(past("antigravity", "ses_abc123")).toBeUndefined();
    expect(past("kimi", `session_${id}`)).toBeUndefined();
  });
});
