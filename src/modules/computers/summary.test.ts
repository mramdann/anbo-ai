import type { AgentSession } from "@/modules/agents/lib/types";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import { describe, expect, it } from "vitest";
import { type Computer, readSummary, summarize, waitingAt } from "./summary";

const space = (id: string) => ({ id, name: `W ${id}` }) as SpaceMeta;
const terminal = (id: number, spaceId: string, leaf: object, more = {}) =>
  ({
    id,
    spaceId,
    kind: "terminal",
    paneTree: { kind: "leaf", id: id * 10, ...leaf },
    ...more,
  }) as unknown as Tab;
const session = (leafId: number, tabId: number, more: Partial<AgentSession>) =>
  ({
    leafId,
    tabId,
    agent: "claude",
    name: "Arlo",
    status: "waiting",
    phase: "finished",
    ...more,
  }) as AgentSession;

describe("summarize", () => {
  it("names each workspace's agents and their state, never a private tab's", () => {
    const resume = { agent: "claude", sessionId: "s1" };
    const tabs = [
      terminal(1, "a", { agentResume: resume }, { customTitle: "Rafe" }),
      terminal(2, "a", {}),
      terminal(3, "b", {}, { private: true }),
      terminal(4, "b", {}),
    ];
    const { spaces } = summarize(
      tabs,
      [space("a"), space("b")],
      {
        20: session(20, 2, { status: "working", phase: "working" }),
        30: session(30, 3, { phase: "attention" }),
        40: session(40, 4, { phase: "attention" }),
      },
      {},
      {},
    );
    expect(spaces.map((s) => [s.name, s.agents.map((a) => a.leafId)])).toEqual([
      ["W a", [10, 20]],
      ["W b", [40]],
    ]);
    expect(spaces[0].agents.map((a) => [a.name, a.state])).toEqual([
      ["Rafe", "stopped"],
      ["Arlo", "working"],
    ]);
    const computer = {
      online: true,
      summary: { spaces },
    } as unknown as Computer;
    expect(waitingAt(computer)).toBe(1);
    expect(waitingAt({ ...computer, online: false })).toBe(0);
  });
});

describe("readSummary", () => {
  it("keeps what it can read of another version's summary", () => {
    const agent = { tabId: 1, leafId: 2, agent: "codex", name: "Rafa" };
    expect(
      readSummary({
        spaces: [
          null,
          { name: "no id" },
          {
            id: "s1",
            agents: [
              { ...agent, state: "dreaming" },
              { id: "a1", cli: "codex" },
              "x",
            ],
          },
          { id: "s2", name: "Two", agents: "none" },
        ],
      }),
    ).toEqual({
      spaces: [
        {
          id: "s1",
          name: "Workspace",
          agents: [{ ...agent, title: null, state: "ready" }],
        },
        { id: "s2", name: "Two", agents: [] },
      ],
    });
  });

  it("is nothing for what is no summary", () => {
    expect(readSummary(null)).toBeNull();
    expect(readSummary("spaces")).toBeNull();
    expect(readSummary({})).toEqual({ spaces: [] });
  });
});
