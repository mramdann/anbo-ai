import type { SpaceMeta } from "@/modules/spaces/lib/store";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import { describe, expect, it } from "vitest";
import { remoteSpaces } from "./threads";

const space = (id: string, kind: "local" | "wsl" = "local") =>
  ({
    id,
    name: `Space ${id}`,
    root: `D:/work/${id}`,
    env:
      kind === "local" ? { kind: "local" } : { kind: "wsl", distro: "Ubuntu" },
  }) as unknown as SpaceMeta;

const agentLeaf = (id: number, agent: string, sessionId: string | null) => ({
  kind: "leaf",
  id,
  cwd: `D:/work/a/${id}`,
  agentResume: { agent, sessionId },
});

const tab = (fields: Record<string, unknown>) => fields as unknown as Tab;

describe("remoteSpaces", () => {
  it("lists the panes with a thread in terminal tabs that are not private", () => {
    const tabs = [
      tab({
        id: 1,
        spaceId: "a",
        kind: "terminal",
        customTitle: "Fix the parser",
        paneTree: {
          kind: "split",
          children: [
            agentLeaf(10, "claude", "s-1"),
            agentLeaf(11, "codex", null),
          ],
        },
      }),
      tab({
        id: 2,
        spaceId: "a",
        kind: "terminal",
        paneTree: {
          kind: "split",
          children: [
            agentLeaf(20, "kimi", "g"),
            agentLeaf(21, "opencode", "ses_1"),
            agentLeaf(22, "antigravity", "s-2"),
          ],
        },
      }),
      tab({
        id: 3,
        spaceId: "a",
        kind: "terminal",
        private: true,
        paneTree: agentLeaf(30, "claude", "secret"),
      }),
      tab({
        id: 4,
        spaceId: "a",
        kind: "editor",
        paneTree: agentLeaf(40, "claude", "e"),
      }),
      tab({
        id: 5,
        spaceId: "b",
        kind: "terminal",
        paneTree: agentLeaf(50, "claude", "b"),
      }),
    ];
    const [a, b] = remoteSpaces(tabs, [space("a"), space("b", "wsl")]);
    expect(
      a.threads.map((t) => [t.leafId, t.agent, t.name, t.sessionId]),
    ).toEqual([
      [10, "claude", "Fix the parser", "s-1"],
      [11, "codex", "Fix the parser", null],
      [21, "opencode", "opencode", "ses_1"],
      [22, "antigravity", "antigravity", "s-2"],
    ]);
    expect(a.tabIds).toEqual([1, 2, 4]);
    expect(a.root).toBe("D:/work/a");
    // A WSL workspace's folder is not a path on this computer.
    expect(b.root).toBeNull();
    expect(b.threads.map((t) => t.leafId)).toEqual([50]);
  });
});
