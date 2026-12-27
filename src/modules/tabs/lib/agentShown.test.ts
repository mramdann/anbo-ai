import type { AgentResumeState } from "@/modules/agents/lib/resume";
import {
  hydrateTabs,
  reopenedTerminalTab,
} from "@/modules/spaces/lib/serialize";
import { describe, expect, it } from "vitest";
import { showsAgent } from "./agentShown";
import { agentLabelFor, labelFor } from "./tabLabel";
import { type TerminalTab, withAgentEnded } from "./useTabs";

const identity = {
  launcherId: "claude",
  icon: "claude",
  label: "Claude",
  name: "Proclus",
} as NonNullable<TerminalTab["agent"]>;

const past: AgentResumeState = {
  agent: "claude",
  command: "claude",
  armed: false,
  pastSessionId: "01a02fbc-ed2d-42b3-9111-0e1395a678bb",
};

function agentTab(over: Partial<TerminalTab> = {}): TerminalTab {
  return {
    id: 1,
    kind: "terminal",
    spaceId: "a",
    title: "Proclus",
    cwd: "D:/work/shop",
    agent: identity,
    paneTree: { kind: "leaf", id: 2 },
    activeLeafId: 2,
    ...over,
  };
}

const split: TerminalTab["paneTree"] = {
  kind: "split",
  id: 9,
  dir: "row",
  children: [
    { kind: "leaf", id: 2 },
    { kind: "leaf", id: 3 },
  ],
};

function ended(tab: TerminalTab, leafId = 2, live?: (id: number) => boolean) {
  return withAgentEnded([tab], leafId, true, live)[0] as TerminalTab;
}

describe("a tab whose agent has ended", () => {
  it("is a terminal again, by its logo and its name", () => {
    const tab = agentTab();
    expect(showsAgent(tab, "code")).toBe(true);
    expect(labelFor(tab)).toBe("Proclus");
    const after = ended(tab);
    expect(showsAgent(after, "code")).toBe(false);
    expect(labelFor(after)).toBe("shop");
  });

  it("gives the agent its callsign back when it starts there again", () => {
    const after = ended(agentTab());
    expect(agentLabelFor(after)).toBe("Proclus");
    const back = withAgentEnded([after], 2, false)[0];
    expect(showsAgent(back, "code")).toBe(true);
    expect(labelFor(back)).toBe("Proclus");
  });

  it("stands for the agent while Threads shows its conversation", () => {
    const after = ended(
      agentTab({ paneTree: { kind: "leaf", id: 2, agentResume: past } }),
    );
    expect(showsAgent(after, "threads")).toBe(true);
    // Taken back to its terminal, where /exit is typed.
    expect(showsAgent(after, "threads", { 2: true })).toBe(false);
    expect(showsAgent(after, "code")).toBe(false);
    const unread = ended(agentTab());
    expect(showsAgent(unread, "threads")).toBe(false);
  });

  it("stays the agent's while another pane still runs one", () => {
    const tab = agentTab({ paneTree: split });
    expect(ended(tab, 2, (id) => id === 3)).toBe(tab);
    expect(ended(tab, 2, (id) => id === 2).agentEnded).toBe(true);
  });

  it("leaves sleeping and plain tabs alone", () => {
    const cold = agentTab({ cold: true });
    expect(ended(cold)).toBe(cold);
    const plain = agentTab({ agent: undefined });
    expect(ended(plain)).toBe(plain);
  });
});

describe("an agent tab brought back", () => {
  let id = 100;
  const restore = (
    agentResume: AgentResumeState | undefined,
    launcherId = "claude",
  ) =>
    hydrateTabs(
      [
        {
          kind: "terminal",
          tree: {
            kind: "leaf",
            cwd: "D:/work/shop",
            active: true,
            agentResume,
          },
          agent: { ...identity, launcherId, icon: launcherId },
        },
      ] as Parameters<typeof hydrateTabs>[0],
      "a",
      () => id++,
    )[0] as TerminalTab;

  it("keeps its logo while its agent will resume", () => {
    const { pastSessionId: sessionId } = past;
    const tab = restore({ agent: "claude", command: "claude", sessionId });
    expect(tab.agentEnded).toBeUndefined();
    expect(showsAgent(tab, "code")).toBe(true);
  });

  it("is a terminal when its agent had ended", () => {
    expect(restore({ agent: "claude", command: "claude" }).agentEnded).toBe(
      true,
    );
  });

  it("is a terminal when its CLI cannot be resumed", () => {
    expect(restore(undefined, "grok").agentEnded).toBe(true);
  });

  it("is decided anew when a paused workspace sleeps", () => {
    const paneTree = {
      kind: "leaf" as const,
      id: 2,
      agentResume: { ...past, pastSessionId: undefined },
    };
    const gone = ended(agentTab({ paneTree }));
    expect(reopenedTerminalTab(gone).agentEnded).toBe(true);
    const running = agentTab({
      agentEnded: true,
      paneTree: {
        kind: "leaf",
        id: 2,
        agentResume: {
          agent: "claude",
          command: "claude",
          armed: true,
          sessionId: past.pastSessionId,
        },
      },
    });
    expect(reopenedTerminalTab(running).agentEnded).toBeUndefined();
  });
});
