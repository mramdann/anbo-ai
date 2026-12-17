import type { Tab } from "@/modules/tabs/lib/useTabs";
import { buildAgentRestoreCommand } from "@/modules/agents/lib/resume";
import type { PaneNode } from "@/modules/terminal/lib/panes";
import { describe, expect, it } from "vitest";
import { hydrateTabs, type SerializedTab, serializeTabs } from "./serialize";

function counter(start = 100): () => number {
  let n = start;
  return () => n++;
}

function leafIdsOf(node: PaneNode): number[] {
  return node.kind === "leaf" ? [node.id] : node.children.flatMap(leafIdsOf);
}

function term(over: Partial<Extract<Tab, { kind: "terminal" }>>): Tab {
  return {
    id: 1,
    kind: "terminal",
    spaceId: "s1",
    title: "shell",
    paneTree: { kind: "leaf", id: 2, cwd: "/a" },
    activeLeafId: 2,
    ...over,
  } as Tab;
}

describe("serializeTabs", () => {
  it("keeps an agent's worktree, and drops a saved one that is not", () => {
    const worktree = {
      path: "D:/repo-worktrees/Vega",
      branch: "anbo/Vega",
      repoRoot: "D:/repo",
      base: "abc123",
      baseBranch: "main",
    };
    const saved = JSON.parse(
      JSON.stringify(serializeTabs([term({ worktree })])),
    );
    const [restored] = hydrateTabs(saved, "s1", counter());
    expect(restored.kind === "terminal" && restored.worktree).toEqual(worktree);

    const [broken] = hydrateTabs(
      [{ ...saved[0], worktree: { path: 7, branch: "anbo/x" } }],
      "s1",
      counter(),
    );
    expect(broken.kind === "terminal" && broken.worktree).toBeUndefined();
  });

  it("persists an external profile and panel key without restoring session authority", () => {
    const external = {
      browser: "edge" as const,
      profileId: "00112233-4455-6677-8899-aabbccddeeff",
      name: "Work",
      connectionId: "old-connection",
      browserTabId: 12,
      selectionId: "old-lease",
      connected: true,
    };
    const [saved] = serializeTabs([
      {
        id: 9,
        kind: "browser",
        spaceId: "s1",
        title: "Page",
        url: "https://example.com/",
        layoutKey: "browser-panel",
        external,
      },
    ]);
    expect(JSON.stringify(saved)).not.toContain("old-connection");
    expect(JSON.stringify(saved)).not.toContain("old-lease");
    const [restored] = hydrateTabs([saved], "s1", counter());
    expect(restored).toMatchObject({
      kind: "browser",
      layoutKey: "browser-panel",
      external: { browser: "edge", profileId: external.profileId },
      loading: false,
    });
    if (restored.kind === "browser")
      expect(restored.external?.connected).toBeUndefined();
  });

  it("never converts an invalid external binding into a WebView2 tab on later saves", () => {
    const invalid = {
      kind: "browser",
      url: "https://signed-in.example/",
      external: { profileId: "invalid" },
    } as SerializedTab;
    let restored = hydrateTabs([invalid], "s1", counter());
    for (let index = 0; index < 3; index += 1) {
      const saved = JSON.parse(JSON.stringify(serializeTabs(restored)));
      restored = hydrateTabs(saved, "s1", counter());
      expect(restored[0]).toMatchObject({
        kind: "browser",
        external: { name: "Reconnect profile" },
      });
    }
  });
  it.each([undefined, "process-v1", "explicit"] as const)(
    "round-trips Antigravity binding %s without blessing legacy ids",
    (sessionBinding) => {
      const sessionId = "00000000-0000-4000-8000-000000000001";
      const original = term({
        paneTree: {
          kind: "leaf",
          id: 2,
          agentResume: {
            agent: "antigravity",
            command: "agy",
            sessionId,
            ...(sessionBinding && { sessionBinding }),
          },
        },
      });
      const [restored] = hydrateTabs(
        serializeTabs([original]),
        "s1",
        counter(),
      );
      if (restored.kind !== "terminal" || restored.paneTree.kind !== "leaf")
        throw Error("expected terminal leaf");
      const resume = restored.paneTree.agentResume;
      if (!resume) throw Error("missing descriptor");
      expect(resume.sessionId).toBe(sessionId);
      expect(resume.sessionBinding).toBe(sessionBinding);
      expect(buildAgentRestoreCommand(resume)).toBe(
        sessionBinding ? `agy --conversation ${sessionId}` : null,
      );
    },
  );
  it("drops private terminals and transient kinds", () => {
    const tabs: Tab[] = [
      term({ id: 1 }),
      term({ id: 3, private: true }),
      {
        id: 5,
        kind: "git-diff",
        spaceId: "s1",
        title: "d",
        path: "/a/x",
        repoRoot: "/a",
        mode: "+",
        originalPath: null,
        preview: true,
      },
      {
        id: 7,
        kind: "editor",
        spaceId: "s1",
        title: "x",
        path: "/a/x.ts",
        dirty: false,
        preview: false,
      },
    ];
    const out = serializeTabs(tabs);
    expect(out.map((t) => t.kind)).toEqual(["terminal", "editor"]);
  });

  it("marks the active leaf in a split tree", () => {
    const tree: PaneNode = {
      kind: "split",
      id: 10,
      dir: "row",
      children: [
        { kind: "leaf", id: 11, cwd: "/a" },
        { kind: "leaf", id: 12, cwd: "/b" },
      ],
    };
    const [s] = serializeTabs([term({ paneTree: tree, activeLeafId: 12 })]);
    const node = s as Extract<SerializedTab, { kind: "terminal" }>;
    expect(node.tree.kind).toBe("split");
    if (node.tree.kind === "split") {
      expect(node.tree.children[1]).toMatchObject({ cwd: "/b", active: true });
      expect(node.tree.children[0]).not.toHaveProperty("active");
    }
  });

  it("persists agent resume metadata without its runtime restore flag", () => {
    const [serialized] = serializeTabs([
      term({
        paneTree: {
          kind: "leaf",
          id: 2,
          cwd: "/a",
          agentResume: {
            agent: "claude",
            command: "claude --model opus",
            sessionId: "00000000-0000-4000-8000-000000000001",
            resumeOnStart: true,
          },
        },
      }),
    ]);
    expect(serialized).toMatchObject({
      kind: "terminal",
      tree: {
        agentResume: {
          agent: "claude",
          command: "claude --model opus",
          sessionId: "00000000-0000-4000-8000-000000000001",
        },
      },
    });
    expect(JSON.stringify(serialized)).not.toContain("resumeOnStart");
  });

  it("round-trips stable agent callsign metadata", () => {
    const [serialized] = serializeTabs([
      term({
        title: "Atlas",
        agent: {
          launcherId: "claude",
          icon: "claude",
          label: "Claude",
          name: "Atlas",
        },
      }),
    ]);
    expect(serialized).toMatchObject({
      kind: "terminal",
      agent: {
        launcherId: "claude",
        icon: "claude",
        label: "Claude",
        name: "Atlas",
      },
    });

    const [hydrated] = hydrateTabs([serialized], "s1", counter());
    expect(hydrated).toMatchObject({
      kind: "terminal",
      title: "Atlas",
      agent: {
        launcherId: "claude",
        icon: "claude",
        label: "Claude",
        name: "Atlas",
      },
      paneTree: {
        agentResume: {
          agent: "claude",
          command: "claude",
          armed: true,
          relaunchOnRestore: true,
          resumeOnStart: true,
        },
      },
    });
  });

  it("ignores malformed persisted agent identity metadata", () => {
    const serialized = {
      kind: "terminal",
      tree: { kind: "leaf", cwd: "/a" },
      agent: {
        launcherId: "claude",
        icon: "claude",
        label: "Claude",
        name: "Not a callsign",
      },
    } as unknown as SerializedTab;
    const [hydrated] = hydrateTabs([serialized], "s1", counter());
    expect(hydrated).not.toHaveProperty("agent");
    expect(hydrated).toMatchObject({ title: "a" });
  });

  it("repairs duplicate persisted callsigns within one workspace", () => {
    const identity = {
      launcherId: "claude" as const,
      icon: "claude" as const,
      label: "Claude",
      name: "Claude",
    };
    const restored = hydrateTabs(
      [
        { kind: "terminal", tree: { kind: "leaf" }, agent: identity },
        { kind: "terminal", tree: { kind: "leaf" }, agent: identity },
      ],
      "s1",
      counter(),
    );
    const names = restored.map((tab) =>
      tab.kind === "terminal" ? tab.agent?.name : undefined,
    );
    expect(names[0]).toBe("Claude");
    expect(names[1]).not.toBe("Claude");
    expect(names[1]).toMatch(/^[A-Za-z][A-Za-z0-9]{0,6}$/);
  });

  it("persists a dormant agent descriptor without a stale session id", () => {
    const [serialized] = serializeTabs([
      term({
        paneTree: {
          kind: "leaf",
          id: 2,
          agentResume: {
            agent: "claude",
            command: "claude",
            sessionId: "00000000-0000-4000-8000-000000000001",
            armed: false,
          },
        },
      }),
    ]);
    expect(serialized).toMatchObject({
      kind: "terminal",
      tree: {
        agentResume: {
          agent: "claude",
          command: "claude",
        },
      },
    });
    expect(JSON.stringify(serialized)).not.toContain("sessionId");
  });

  it("round-trips a live sessionless agent as a fresh restore launch", () => {
    const [serialized] = serializeTabs([
      term({
        paneTree: {
          kind: "leaf",
          id: 2,
          agentResume: {
            agent: "codex",
            command: "codex --model gpt-5.6-sol",
            armed: false,
            relaunchOnRestore: true,
          },
        },
      }),
    ]);
    expect(serialized).toMatchObject({
      kind: "terminal",
      tree: {
        agentResume: {
          agent: "codex",
          command: "codex --model gpt-5.6-sol",
          relaunchOnRestore: true,
        },
      },
    });

    const [restored] = hydrateTabs([serialized], "s1", counter());
    expect(restored).toMatchObject({
      kind: "terminal",
      paneTree: {
        agentResume: {
          agent: "codex",
          command: "codex --model gpt-5.6-sol",
          armed: true,
          relaunchOnRestore: true,
          resumeOnStart: true,
        },
      },
    });
  });

  it("keeps an explicitly exited agent dormant after restore", () => {
    const [serialized] = serializeTabs([
      term({
        paneTree: {
          kind: "leaf",
          id: 2,
          agentResume: {
            agent: "opencode",
            command: "opencode",
            armed: false,
          },
        },
      }),
    ]);
    const [restored] = hydrateTabs([serialized], "s1", counter());
    expect(restored).toMatchObject({
      kind: "terminal",
      paneTree: {
        agentResume: {
          agent: "opencode",
          command: "opencode",
          armed: false,
        },
      },
    });
    if (restored.kind === "terminal" && restored.paneTree.kind === "leaf") {
      expect(restored.paneTree.agentResume?.resumeOnStart).toBeUndefined();
    }
  });
});

describe("hydrateTabs", () => {
  it("round-trips structure, cwd, blocks and active leaf", () => {
    const tree: PaneNode = {
      kind: "split",
      id: 10,
      dir: "col",
      children: [
        { kind: "leaf", id: 11, cwd: "/a" },
        { kind: "leaf", id: 12, cwd: "/b" },
      ],
    };
    const tabs: Tab[] = [
      term({
        paneTree: tree,
        activeLeafId: 12,
        blocks: true,
        customTitle: "x",
      }),
    ];
    const serialized = serializeTabs(tabs);
    const [restored] = hydrateTabs(serialized, "s2", counter());
    expect(restored.kind).toBe("terminal");
    if (restored.kind !== "terminal") return;

    expect(restored.spaceId).toBe("s2");
    expect(restored.cold).toBe(true);
    expect(restored.blocks).toBe(true);
    expect(restored.customTitle).toBe("x");
    expect(restored.paneTree.kind).toBe("split");

    const leaves = leafIdsOf(restored.paneTree);
    expect(new Set(leaves).size).toBe(2);
    expect(leaves).toContain(restored.activeLeafId);
    // active leaf was the second one, which carried /b
    expect(restored.cwd).toBe("/b");
  });

  it("allocates fresh, unique, monotonic ids across all tabs and leaves", () => {
    const tree: PaneNode = {
      kind: "split",
      id: 10,
      dir: "row",
      children: [
        { kind: "leaf", id: 11, cwd: "/a" },
        { kind: "leaf", id: 12, cwd: "/b" },
      ],
    };
    const serialized = serializeTabs([
      term({ id: 1, paneTree: tree, activeLeafId: 11 }),
      term({ id: 2 }),
    ]);
    const restored = hydrateTabs(serialized, "s1", counter(100));

    const ids: number[] = [];
    for (const t of restored) {
      ids.push(t.id);
      if (t.kind === "terminal") ids.push(...leafIdsOf(t.paneTree));
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(Math.min(...ids)).toBeGreaterThanOrEqual(100);
  });

  it("restores per-leaf agent sessions and marks them for lazy resume", () => {
    const serialized: SerializedTab[] = [
      {
        kind: "terminal",
        tree: {
          kind: "split",
          dir: "row",
          children: [
            {
              kind: "leaf",
              cwd: "/a",
              agentResume: {
                agent: "claude",
                command: "claude",
                sessionId: "00000000-0000-4000-8000-000000000001",
              },
            },
            {
              kind: "leaf",
              cwd: "/b",
              agentResume: {
                agent: "pi",
                command: "pi",
                sessionId: "00000000-0000-4000-8000-000000000002",
              },
            },
          ],
        },
      },
    ];
    const [restored] = hydrateTabs(serialized, "s1", counter());
    expect(restored.kind).toBe("terminal");
    if (restored.kind !== "terminal" || restored.paneTree.kind !== "split") {
      return;
    }
    expect(
      restored.paneTree.children.map((node) =>
        node.kind === "leaf" ? node.agentResume : undefined,
      ),
    ).toEqual([
      {
        agent: "claude",
        command: "claude",
        sessionId: "00000000-0000-4000-8000-000000000001",
        armed: true,
        resumeOnStart: true,
      },
      {
        agent: "pi",
        command: "pi",
        sessionId: "00000000-0000-4000-8000-000000000002",
        armed: true,
        resumeOnStart: true,
      },
    ]);
  });

  it("ignores malformed agent resume metadata", () => {
    const serialized = [
      {
        kind: "terminal",
        tree: {
          kind: "leaf",
          agentResume: {
            agent: "claude",
            command: "claude",
            sessionId: "invalid",
          },
        },
      },
    ] as unknown as SerializedTab[];
    const [restored] = hydrateTabs(serialized, "s1", counter());
    expect(restored.kind).toBe("terminal");
    if (restored.kind === "terminal" && restored.paneTree.kind === "leaf") {
      expect(restored.paneTree.agentResume).toBeUndefined();
    }
  });

  it("keeps a tab's layout key across a restart and gives a repeated one up", () => {
    const [saved] = serializeTabs([term({ id: 7, layoutKey: "kept" })]);
    expect(saved.key).toBe("kept");
    // A tab opened this launch gets a key tied to this launch and its id.
    const [fresh] = serializeTabs([term({ id: 7 })]);
    expect(fresh.key).toMatch(/:7$/);

    const restored = hydrateTabs(
      [
        { kind: "browser", key: "twice", url: "https://a.test/" },
        { kind: "browser", key: "twice", url: "https://b.test/" },
        {
          kind: "browser",
          key: 42 as unknown as string,
          url: "https://c.test/",
        },
        { kind: "editor", key: "solo", path: "/a/x.ts" },
      ],
      "s1",
      counter(),
    );
    expect(restored.map((tab) => tab.layoutKey)).toEqual([
      "twice",
      undefined,
      undefined,
      "solo",
    ]);
  });

  it("returns empty for corrupted input without throwing", () => {
    expect(hydrateTabs([] as SerializedTab[], "s1", counter())).toEqual([]);
    expect(
      hydrateTabs(null as unknown as SerializedTab[], "s1", counter()),
    ).toEqual([]);
  });

  it("hydrates editor/browser/markdown as cold with derived titles", () => {
    const serialized: SerializedTab[] = [
      { kind: "editor", path: "/a/foo.ts" },
      { kind: "browser", url: "http://localhost:5173/x" },
      { kind: "markdown", path: "/a/README.md" },
    ];
    const out = hydrateTabs(serialized, "s1", counter());
    expect(out.every((t) => t.cold === true)).toBe(true);
    expect(out.map((t) => t.title)).toEqual([
      "foo.ts",
      "localhost:5173",
      "README.md",
    ]);
  });

  it("hydrates a blank browser tab with a capitalized default title", () => {
    const [restored] = hydrateTabs(
      [{ kind: "browser", url: "" }],
      "s1",
      counter(),
    );
    expect(restored?.title).toBe("Browser");
  });

  it('migrates legacy kind "preview" tabs to browser', () => {
    const serialized = [
      { kind: "preview", url: "http://localhost:3000" },
    ] as unknown as SerializedTab[];
    const [restored] = hydrateTabs(serialized, "s1", counter());
    expect(restored?.kind).toBe("browser");
    if (restored?.kind === "browser") {
      expect(restored.url).toBe("http://localhost:3000");
      expect(restored.title).toBe("localhost:3000");
    }
  });
});
