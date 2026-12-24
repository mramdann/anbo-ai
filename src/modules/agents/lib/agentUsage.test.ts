import type { Tab } from "@/modules/tabs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as { name: string; args: Record<string, unknown> }[],
  channels: [] as { onmessage: (v: unknown) => void }[],
  pty: 4 as number | null,
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage = (_v: unknown) => {};
    constructor() {
      state.channels.push(this);
    }
  },
  invoke: (name: string, args: Record<string, unknown>) => {
    state.calls.push({ name, args });
    return Promise.resolve();
  },
}));
vi.mock("@/modules/terminal", () => ({ ptyIdForLeaf: () => state.pty }));

import {
  type AgentUsage,
  formatTokens,
  limitLabel,
  limitWindowLabel,
  limitResetsIn,
  limitTimeLeft,
  limitTitle,
  planUsageByAgent,
  usageCost,
  usageSummary,
  useAgentUsageStore,
} from "./agentUsage";
import { AgentUsageWatch } from "./agentUsageWatch";

function usage(
  model: string,
  tokens: Partial<AgentUsage["models"][0]["tokens"]>,
): AgentUsage {
  return {
    models: [
      {
        model,
        requests: 1,
        tokens: {
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWriteLong: 0,
          output: 0,
          ...tokens,
        },
      },
    ],
    model,
    contextTokens: 0,
    contextWindow: null,
    limits: [],
    plan: null,
    limitsAt: null,
  };
}

const tab = (agent: string, sessionId?: string) =>
  [
    {
      kind: "terminal",
      cwd: "D:/qa",
      paneTree: {
        kind: "leaf",
        id: 11,
        agentResume: { agent, sessionId, command: agent },
      },
    },
  ] as unknown as Tab[];

beforeEach(() => {
  state.calls.length = 0;
  state.channels.length = 0;
  state.pty = 4;
  useAgentUsageStore.setState({ byLeaf: {} });
});

describe("agent usage cost", () => {
  it("prices cache writes by how long they are kept", () => {
    const cost = usageCost(
      usage("claude-opus-5-5", {
        input: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 2_000_000,
        cacheWriteLong: 1_000_000,
        output: 1_000_000,
      }),
    );
    // 4 input + 0.2 cached + 4 × 1.25 + 4 × 2 + 20 output
    expect(cost.usd).toBeCloseTo(37.2);
    expect(cost.complete).toBe(true);
  });

  it("gives no price for a model it does not know", () => {
    const cost = usageCost(usage("gpt-unknown", { input: 5 }));
    expect(cost).toEqual({ usd: 0, complete: false });
  });

  it("labels counts and windows briefly", () => {
    expect(formatTokens(182_400)).toBe("182K");
    expect(formatTokens(1_250_000)).toBe("1.3M");
    expect(limitWindowLabel(300)).toBe("5h");
    expect(limitWindowLabel(10080)).toBe("7d");
  });

  it("takes the cost a CLI reckons itself, even for a model it does not know", () => {
    const own = {
      ...usage("deepseek-v4.1-flash-free", { input: 900 }),
      costUsd: 0.0123,
    };
    expect(usageCost(own)).toEqual({ usd: 0.0123, complete: true });
    expect(usageCost({ ...own, costUsd: 0 })).toEqual({
      usd: 0,
      complete: true,
    });
  });

  it("names a quota by what it is of, a window by its length", () => {
    const pool = {
      windowMinutes: 0,
      usedPercent: 25,
      resetsAt: null,
      label: "Gemini",
    };
    expect(limitLabel(pool)).toBe("Gemini");
    expect(limitLabel({ ...pool, label: undefined })).toBe("limit");
    expect(limitLabel({ ...pool, windowMinutes: 300, label: undefined })).toBe(
      "5h",
    );
    expect(
      usageSummary({
        ...usage("x", { output: 1 }),
        limits: [pool, { ...pool, label: "Claude", usedPercent: 5 }],
      }),
    ).toContain("Gemini 75% left");
  });
});

describe("agent usage watch", () => {
  it("watches a Claude or Codex leaf once and clears it when it goes", async () => {
    const watch = new AgentUsageWatch();
    watch.sync(tab("claude", "s1"));
    watch.sync([...tab("claude", "s1")]);
    const starts = state.calls.filter(
      (c) => c.name === "anbo_watch_agent_usage",
    );
    expect(starts).toHaveLength(1);
    expect(starts[0].args).toMatchObject({ agent: "claude", sessionId: "s1" });
    state.channels[0].onmessage(usage("claude-opus-5-5", { output: 3 }));
    // The CLI goes with it, for the plan windows in the usage dialog.
    expect(useAgentUsageStore.getState().byLeaf[11]?.agent).toBe("claude");
    watch.sync([]);
    expect(useAgentUsageStore.getState().byLeaf[11]).toBeUndefined();
    expect(state.calls.some((c) => c.name === "anbo_unwatch_agent_usage")).toBe(
      true,
    );
  });

  it("watches OpenCode and Antigravity sessions too", () => {
    const watch = new AgentUsageWatch();
    watch.sync(tab("opencode", "ses_a"));
    watch.sync(tab("antigravity", "c1"));
    const agents = state.calls
      .filter((c) => c.name === "anbo_watch_agent_usage")
      .map((c) => (c.args as { agent: string }).agent);
    expect(agents).toEqual(["opencode", "antigravity"]);
    watch.dispose();
  });

  it("watches a leaf whose process starts minutes after its tab came back", () => {
    // A workspace's saved tabs wait for the user to resume them.
    vi.useFakeTimers();
    try {
      state.pty = null;
      const watch = new AgentUsageWatch();
      watch.sync(tab("claude", "s1"));
      vi.advanceTimersByTime(5 * 60_000);
      expect(state.calls).toHaveLength(0);
      state.pty = 4;
      vi.advanceTimersByTime(10_000);
      expect(
        state.calls.filter((c) => c.name === "anbo_watch_agent_usage"),
      ).toHaveLength(1);
      watch.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a session id and skips CLIs it cannot read", () => {
    const watch = new AgentUsageWatch();
    watch.sync(tab("claude"));
    watch.sync(tab("kimi", "k1"));
    expect(state.calls).toHaveLength(0);
  });

  it("ignores a late message from a watch it replaced", () => {
    const watch = new AgentUsageWatch();
    watch.sync(tab("codex", "a"));
    watch.sync(tab("codex", "b"));
    state.channels[0].onmessage(usage("gpt-6.2-sol", { output: 3 }));
    expect(useAgentUsageStore.getState().byLeaf[11]).toBeUndefined();
    watch.dispose();
  });
});

describe("plan usage by agent", () => {
  const now = 1_800_000_000_000;
  const at = (
    agent: string,
    limitsAt: number,
    used: number,
    resetsIn = 3600,
  ) => ({
    ...usage("m", { output: 1 }),
    agent,
    plan: agent === "claude" ? "Ultra" : null,
    limitsAt,
    limits: [
      {
        windowMinutes: 10080,
        usedPercent: used / 2,
        resetsAt: now / 1000 + 6 * 86_400,
      },
      {
        windowMinutes: 300,
        usedPercent: used,
        resetsAt: now / 1000 + resetsIn,
      },
    ],
  });

  it("takes each CLI's newest read, the shortest window first", () => {
    const plans = planUsageByAgent(
      [
        at("codex", 5, 10),
        at("claude", 1, 30),
        at("claude", 9, 60),
        usage("m", {}),
      ],
      now,
    );
    expect(plans.map((p) => [p.agent, p.plan])).toEqual([
      ["claude", "Ultra"],
      ["codex", null],
    ]);
    expect(
      plans[0].limits.map((l) => [l.windowMinutes, l.usedPercent]),
    ).toEqual([
      [300, 60],
      [10080, 30],
    ]);
  });

  it("says when the limits were read, how long is left, and names them", () => {
    const [plan] = planUsageByAgent([at("claude", 9, 60)], now);
    expect(plan.at).toBe(9);
    const limit = (windowMinutes: number, inMinutes: number | null) => ({
      windowMinutes,
      usedPercent: 10,
      resetsAt: inMinutes === null ? null : now / 1000 + inMinutes * 60,
    });
    expect(limitTitle(limit(300, null))).toBe("5-hour");
    expect(limitTitle(limit(10080, null))).toBe("Weekly");
    expect(limitTitle(limit(43200, null))).toBe("Monthly");
    expect(limitTitle({ ...limit(0, null), label: "Gemini" })).toBe("Gemini");
    expect(limitResetsIn(limit(300, 125), now)).toBe("resets in 2h 5m");
    expect(limitResetsIn(limit(300, null), now)).toBeNull();
    expect(limitTimeLeft(limit(300, 75), now)).toBeCloseTo(25);
    expect(limitTimeLeft(limit(300, 900), now)).toBe(100);
    expect(limitTimeLeft(limit(0, 75), now)).toBeNull();
  });

  it("keeps two accounts of one CLI apart", () => {
    const plans = planUsageByAgent(
      [
        at("claude", 5, 10),
        { ...at("claude", 9, 60), accountDir: "C:/u/.claude-work" },
        { ...at("claude", 7, 40), accountDir: "C:/u/.claude-work" },
      ],
      now,
    );
    expect(
      plans.map((p) => [p.accountDir, p.at, p.limits[0].usedPercent]),
    ).toEqual([
      [null, 5, 10],
      ["C:/u/.claude-work", 9, 60],
    ]);
  });

  it("leaves a window that has reset out of the header's tightest limit", () => {
    const read = at("claude", 1, 90, -60);
    expect(usageSummary(read, now).slice(-1)[0]).toBe("7d 55% left");
    expect(usageSummary(read, now - 120_000).slice(-1)[0]).toBe("5h 10% left");
  });

  it("counts a window that has reset since as unused", () => {
    const [plan] = planUsageByAgent([at("claude", 1, 80, -60)], now);
    expect(plan.limits[0]).toEqual({
      windowMinutes: 300,
      usedPercent: 0,
      resetsAt: null,
    });
    expect(plan.limits[1].usedPercent).toBe(40);
  });
});
