import { describe, expect, it } from "vitest";
import { dayLabel, workSummary, type ChatItem } from "./chatItems";
import {
  agyModelId,
  currentChoice,
  FALLBACK_MODELS,
  filterChoices,
  type ModelChoice,
} from "./modelChoices";

const models: ModelChoice[] = [
  {
    value: "default",
    model: "claude-opus-5-5",
    label: "Default (recommended)",
    description: "Opus 5.5",
    more: false,
    efforts: ["low", "high"],
  },
  ...FALLBACK_MODELS,
  {
    value: "claude-opus-4-8",
    model: "claude-opus-4-8",
    label: "Opus 4.8",
    description: "Older Opus",
    more: true,
    efforts: ["low", "medium", "high", "max"],
  },
];

describe("currentChoice", () => {
  it("finds the model the agent runs, never the Default entry", () => {
    expect(currentChoice(models, "claude-opus-5-5")?.value).toBe("opus");
    expect(currentChoice(models, "claude-opus-5-5[1m]")?.value).toBe("opus");
    expect(currentChoice(models, "Sonnet 5.5")?.value).toBe("sonnet");
    expect(currentChoice(models, "claude-opus-4-8")?.label).toBe("Opus 4.8");
    expect(currentChoice(models, undefined)).toBeNull();
  });
});

describe("filterChoices", () => {
  it("keeps the models that hold every word", () => {
    expect(filterChoices(models, "opus older").map((m) => m.label)).toEqual([
      "Opus 4.8",
    ]);
    expect(filterChoices(models, "")).toHaveLength(models.length);
  });
});

const tool = (id: string, name: string, status: ChatItem["status"] = "done") =>
  ({ id, kind: "tool", text: id, tool: name, status }) as ChatItem;

describe("workSummary", () => {
  it("says what a turn did, by kind, in the order it did it", () => {
    const work = [
      {
        kind: "group" as const,
        id: "g1",
        tool: "read" as const,
        items: [tool("a", "Read"), tool("b", "Read")],
      },
      {
        kind: "group" as const,
        id: "g2",
        tool: "command" as const,
        items: [tool("c", "Bash")],
      },
      {
        kind: "group" as const,
        id: "g3",
        tool: "read" as const,
        items: [tool("d", "Read")],
      },
    ];
    expect(workSummary(work)).toBe("Read 3 files, ran 1 command");
    expect(workSummary([])).toBe("");
  });
});

describe("dayLabel", () => {
  it("names today, yesterday and older days", () => {
    const now = new Date(2026, 11, 17, 15, 0).getTime();
    expect(dayLabel(new Date(2026, 11, 17, 9, 0).getTime(), now)).toBe("Today");
    expect(dayLabel(new Date(2026, 11, 16, 23, 0).getTime(), now)).toBe(
      "Yesterday",
    );
    expect(dayLabel(new Date(2025, 0, 2).getTime(), now)).toMatch(/2025/);
  });
});

describe("buildTurns with a plan", () => {
  it("keeps one plan card per turn, the later one", async () => {
    const { buildTurns } = await import("./chatItems");
    const plan = (id: string, text: string) =>
      ({
        id,
        kind: "tool",
        text: id,
        tool: id.startsWith("w") ? "Write" : "ExitPlanMode",
        status: "done",
        meta: { kind: "plan", plan: text },
      }) as ChatItem;
    const turns = buildTurns([
      { id: "u1", kind: "user", text: "plan it" } as ChatItem,
      plan("w1", "# Plan"),
      plan("x1", "# Plan v2"),
    ]);
    const turn = turns[0];
    if (turn.kind !== "turn") throw new Error("no turn");
    const plans = turn.work.filter((entry) => entry.kind === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0].kind === "plan" && plans[0].item.id).toBe("x1");
  });
});

describe("OpenCode and Antigravity choices", () => {
  const pickle: ModelChoice = {
    value: "opencode/big-pickle",
    model: "big-pickle",
    label: "Big Pickle",
    description: "OpenCode Zen",
    more: false,
    efforts: [],
  };
  const big: ModelChoice = { ...pickle, value: "x/big", label: "Big" };
  const neon: ModelChoice = {
    value: "gemini-4-neon-low",
    model: "gemini-4-neon-low",
    label: "Gemini Neon",
    description: "",
    more: false,
    efforts: ["low", "medium", "high"],
    ids: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high"],
  };

  it("matches OpenCode's footer by the longest label it starts with", () => {
    expect(currentChoice([big, pickle], "Big Pickle OpenCode")).toBe(pickle);
  });

  it("matches Antigravity's footer by its label", () => {
    expect(currentChoice([neon], "Gemini Neon")).toBe(neon);
  });

  it("keeps the effort when Antigravity switches model", () => {
    expect(agyModelId(neon, "medium")).toBe("gemini-4-neon-medium");
    expect(agyModelId(neon, "xhigh")).toBe("gemini-4-neon-high");
    expect(agyModelId(neon)).toBe("gemini-4-neon-high");
    expect(agyModelId(pickle)).toBe("opencode/big-pickle");
  });
});
