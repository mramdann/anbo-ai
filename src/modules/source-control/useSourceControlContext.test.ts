import { describe, expect, it } from "vitest";
import { workspaceSourceControlPath } from "./useSourceControlContext";

describe("workspaceSourceControlPath", () => {
  it("uses the active space root instead of a terminal working directory", () => {
    expect(workspaceSourceControlPath("C:/Documents/notaris")).toBe(
      "C:/Documents/notaris",
    );
  });

  it("follows the worktree of the agent tab in front", () => {
    expect(
      workspaceSourceControlPath("C:/work/repo", "C:/work/repo-worktrees/Vega"),
    ).toBe("C:/work/repo-worktrees/Vega");
    expect(workspaceSourceControlPath("C:/work/repo", null)).toBe(
      "C:/work/repo",
    );
  });

  it("does not inherit a cwd for an unconfigured space", () => {
    expect(workspaceSourceControlPath(null)).toBeNull();
  });
});
