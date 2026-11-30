import { describe, expect, it } from "vitest";
import type { LiveSnapshot } from "./runContext";
import {
  forgetShellFolders,
  noteRun,
  noteShellFolder,
  shellFolder,
  shellKey,
} from "./runs";

const run = (root: string): LiveSnapshot => ({
  cwd: root,
  terminalPrivate: false,
  workspaceRoot: root,
  workspaceEnv: { kind: "local" },
  activeFile: null,
  spaceId: root,
});

describe("the folder a session's shell command runs in", () => {
  it("is the run's own folder until a command has moved its shell", () => {
    expect(shellFolder(null)).toBeNull();
    expect(shellFolder("never-sent")).toBeNull();

    const alpha = run("D:/alpha");
    noteRun("s1", alpha);
    expect(shellFolder("s1")).toBe("D:/alpha");

    noteShellFolder(shellKey("s1", alpha), "D:/alpha/build");
    expect(shellFolder("s1")).toBe("D:/alpha/build");
  });

  it("keeps one shell for each workspace and each session", () => {
    const alpha = run("D:/alpha");
    const beta = run("D:/beta");
    noteRun("s2", alpha);
    noteShellFolder(shellKey("s2", alpha), "D:/alpha/build");
    noteRun("s3", alpha);

    // Another session in the same workspace, and the same session sent from
    // another workspace, each start in their own run's folder.
    expect(shellFolder("s3")).toBe("D:/alpha");
    noteRun("s2", beta);
    expect(shellFolder("s2")).toBe("D:/beta");
    noteRun("s2", alpha);
    expect(shellFolder("s2")).toBe("D:/alpha/build");
  });

  it("forgets a session's shells when they are closed", () => {
    const alpha = run("D:/alpha");
    noteRun("s4", alpha);
    noteRun("s40", alpha);
    noteShellFolder(shellKey("s4", alpha), "D:/alpha/build");
    noteShellFolder(shellKey("s40", alpha), "D:/alpha/dist");

    forgetShellFolders("s4");

    expect(shellFolder("s4")).toBe("D:/alpha");
    expect(shellFolder("s40")).toBe("D:/alpha/dist");
  });
});
