import type { TerminalTab } from "@/modules/tabs/lib/useTabs";
import { describe, expect, it } from "vitest";
import { wakeOutlivedTabs } from "./liveTabs";
import { spacesToAsk } from "./resumeGate";

const agentResume = {
  agent: "claude" as const,
  command: "claude",
  sessionId: "s1",
  armed: true,
  resumeOnStart: true,
};

function term(id: number, spaceId: string, leaves: number[]): TerminalTab {
  const nodes = leaves.map((leaf) => ({
    kind: "leaf" as const,
    id: leaf,
    agentResume,
  }));
  return {
    id,
    kind: "terminal",
    spaceId,
    cold: true,
    title: "Claude",
    activeLeafId: leaves[0],
    paneTree:
      nodes.length === 1
        ? nodes[0]
        : { kind: "split", id: id + 100, dir: "row", children: nodes },
  };
}

describe("tabs after a page that died", () => {
  it("wakes the ones whose terminal ran on, without a second agent", () => {
    const [split, asleep] = wakeOutlivedTabs(
      [term(1, "work", [11, 12]), term(2, "work", [21])],
      (leaf) => leaf === 11,
    );
    if (split.kind !== "terminal" || split.paneTree.kind !== "split") {
      throw new Error("not a split");
    }
    expect(split.cold).toBeUndefined();
    const [kept, ended] = split.paneTree.children.map((node) =>
      node.kind === "leaf" ? node.agentResume : undefined,
    );
    expect(kept).toEqual({
      agent: "claude",
      command: "claude",
      sessionId: "s1",
      armed: true,
    });
    expect(ended?.resumeOnStart).toBe(true);
    expect(asleep.cold).toBe(true);
  });

  it("changes nothing when no terminal ran on", () => {
    const tabs = [term(1, "work", [11])];
    expect(wakeOutlivedTabs(tabs, () => false)).toEqual(tabs);
  });

  it("asks only about workspaces with something to start", () => {
    const tabs = wakeOutlivedTabs(
      [
        term(1, "at work", [11]),
        term(2, "partly", [21]),
        term(3, "partly", [31]),
        term(4, "asleep", [41]),
      ],
      (leaf) => leaf === 11 || leaf === 21,
    );
    expect(spacesToAsk(tabs)).toEqual(["partly", "asleep"]);
  });
});
