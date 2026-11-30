import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Live } from "../store/chatStore";
import {
  createRunToolContext,
  runPath,
  selectRunSnapshot,
  type LiveSnapshot,
} from "./runContext";
import { noteRun, runSnapshot } from "./runs";

function makeSnapshot(): LiveSnapshot {
  return {
    cwd: "C:\\workspaces\\alpha",
    terminalPrivate: false,
    workspaceRoot: "C:\\workspaces\\alpha",
    workspaceEnv: { kind: "local" },
    activeFile: null,
    spaceId: "alpha",
  };
}

describe("createRunToolContext", () => {
  it("keeps browser operations scoped to the workspace where the run started", () => {
    let foregroundSpace = "alpha";
    const openBrowser = vi.fn(() => true);
    const navigateBrowser = vi.fn(() => true);
    const switchBrowserTab = vi.fn(() => true);
    const live = {
      getActiveSpaceId: () => foregroundSpace,
      getTerminalContext: vi.fn(() => "alpha output"),
      openBrowser,
      navigateBrowser,
      getActiveBrowserTabId: vi.fn(() => 17),
      switchBrowserTab,
      closeBrowserTab: vi.fn(() => true),
      injectIntoActivePty: vi.fn(() => true),
      spawnManagedAgent: vi.fn(() => null),
      readLeafBuffer: vi.fn(() => null),
    } as unknown as Live;
    const context = createRunToolContext(
      () => live,
      makeSnapshot(),
      new Map(),
      "session-1",
    );

    foregroundSpace = "beta";
    expect(context.openBrowser("https://example.com")).toBe(true);
    expect(context.navigateBrowser("https://example.com/docs")).toBe(true);
    expect(context.switchBrowserTab(17)).toBe(true);
    expect(openBrowser).toHaveBeenCalledWith("https://example.com", "alpha");
    expect(navigateBrowser).toHaveBeenCalledWith(
      "https://example.com/docs",
      "alpha",
    );
    expect(switchBrowserTab).toHaveBeenCalledWith(17, "alpha");
  });

  it("freezes filesystem context and refuses terminal injection after a workspace switch", () => {
    let foregroundSpace = "alpha";
    const injectIntoActivePty = vi.fn(() => true);
    const spawnManagedAgent = vi.fn(() => null);
    const live = {
      getActiveSpaceId: () => foregroundSpace,
      injectIntoActivePty,
      spawnManagedAgent,
      readLeafBuffer: vi.fn(() => null),
    } as unknown as Live;
    const snapshot = makeSnapshot();
    const context = createRunToolContext(
      () => live,
      snapshot,
      new Map(),
      "session-1",
    );

    foregroundSpace = "beta";
    expect(context.getCwd()).toBe(snapshot.cwd);
    expect(context.getWorkspaceRoot()).toBe(snapshot.workspaceRoot);
    expect(context.getWorkspaceEnv()).toBe(snapshot.workspaceEnv);
    expect(context.getTerminalContext()).toBeNull();
    expect(context.injectIntoActivePty("pwd")).toBe(false);
    expect(injectIntoActivePty).not.toHaveBeenCalled();
    expect(context.spawnAgent("continue")).toBeNull();
    expect(spawnManagedAgent).not.toHaveBeenCalled();
  });

  it("keeps one snapshot through continuations and resets for a new user message", () => {
    const first = makeSnapshot();
    const second = { ...first, spaceId: "beta" };
    const capture = vi.fn(() => second);

    expect(selectRunSnapshot(first, "assistant", capture)).toBe(first);
    expect(capture).not.toHaveBeenCalled();
    expect(selectRunSnapshot(first, "user", capture)).toBe(second);
    expect(capture).toHaveBeenCalledOnce();
  });
});

describe("the path an approval shows", () => {
  // The user had gone to another workspace while the agent worked: the diff
  // tab showed that workspace's file, and the write went to the run's.
  it("is resolved against the folder the run was sent from, not the one in view", () => {
    noteRun("s-run", { ...makeSnapshot(), cwd: "D:/alpha", spaceId: "alpha" });
    const inView = vi.fn(() => "D:/beta");

    expect(runPath("s-run", "notes/a.txt", inView)).toBe(
      "D:/alpha/notes/a.txt",
    );
    expect(runPath("s-run", "D:/else/b.txt", inView)).toBe("D:/else/b.txt");
    expect(inView).not.toHaveBeenCalled();
    expect(runSnapshot("s-run")?.spaceId).toBe("alpha");
  });

  it("follows a session's newest run and keeps sessions apart", () => {
    noteRun("s-one", { ...makeSnapshot(), cwd: "D:/alpha" });
    noteRun("s-two", { ...makeSnapshot(), cwd: "D:/gamma" });
    noteRun("s-one", { ...makeSnapshot(), cwd: "D:/beta" });

    expect(runPath("s-one", "a.txt", () => null)).toBe("D:/beta/a.txt");
    expect(runPath("s-two", "a.txt", () => null)).toBe("D:/gamma/a.txt");
  });

  it("takes the folder in view only for a session that has sent nothing yet", () => {
    expect(runSnapshot("s-new")).toBeNull();
    expect(runSnapshot(null)).toBeNull();
    expect(runPath("s-new", "a.txt", () => "D:/beta")).toBe("D:/beta/a.txt");
    expect(runPath(null, "a.txt", () => "D:/beta")).toBe("D:/beta/a.txt");
  });

  // The tool itself refuses a relative path then: showing a folder it would
  // not write to would be the old defect again.
  it("leaves a relative path as written when the run has no folder", () => {
    noteRun("s-nowhere", { ...makeSnapshot(), cwd: null });
    expect(runPath("s-nowhere", "a.txt", () => "D:/beta")).toBe("a.txt");
  });

  it("is what the diff tab and the approval card take, from the run each send notes", () => {
    const read = (relative: string) =>
      readFileSync(
        path.join(path.dirname(fileURLToPath(import.meta.url)), relative),
        "utf8",
      );
    expect(read("transport.ts")).toContain("deps.onRun?.(live);");
    expect(read("../store/chatRuntime.ts")).toContain(
      "onRun: (live) => noteRun(sessionId, live),",
    );
    const bridge = read("../components/AgentRunBridge.tsx");
    expect(bridge).toContain("runPath(sessionId, p.path, liveCwd)");
    expect(bridge).not.toContain("resolvePath(");
    expect(read("../components/AiToolApproval.tsx")).toContain(
      "runPath(state.activeSessionId,",
    );
  });
});
