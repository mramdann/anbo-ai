import { describe, expect, it } from "vitest";
import {
  type ArgContext,
  checkCommandArgs,
  dropPrivate,
  isUnder,
  plainText,
  visibleThreadRecords,
} from "./hostArgs";

const context: ArgContext = {
  clientId: "c1",
  roots: ["D:\\work\\app", "D:/work/app-worktrees/Cedric"],
  attachments: "C:/Users/me/AppData/Local/anbo/attachments",
  ptyIds: new Set([7]),
  privateSessions: new Set(["secret-session-1"]),
  accountDirs: ["C:/Users/me/.claude-work"],
};

describe("remote command arguments", () => {
  it("takes folders only inside what the page lists", () => {
    expect(isUnder("d:/WORK/app/src", context.roots)).toBe(true);
    expect(isUnder("D:\\work\\app", context.roots)).toBe(true);
    expect(isUnder("D:/work/app2", context.roots)).toBe(false);
    expect(isUnder("D:/work/app/../secrets", context.roots)).toBe(false);
    expect(isUnder("/home/me/app/x", ["/home/me/App"])).toBe(false);
    expect(() =>
      checkCommandArgs(
        "fs_search",
        { root: "C:/Users/me", query: "a" },
        context,
      ),
    ).toThrow(/not one Anbo shares/);
    expect(
      checkCommandArgs(
        "git_checkpoint_list",
        { cwd: "D:/work/app-worktrees/Cedric", workspace: { kind: "wsl" } },
        context,
      ),
    ).toEqual({ cwd: "D:/work/app-worktrees/Cedric" });
  });

  it("never shows hidden files", () => {
    expect(
      checkCommandArgs(
        "fs_search",
        { root: "D:/work/app", query: "env", showHidden: true },
        context,
      ).showHidden,
    ).toBe(false);
    for (const path of [
      "D:/work/app/.env",
      "D:/work/app/.git/config",
      "C:/Users/me/.ssh/id_ed25519",
    ]) {
      expect(() =>
        checkCommandArgs("anbo_chat_file", { path }, context),
      ).toThrow(/not one Anbo shares/);
    }
    expect(
      checkCommandArgs(
        "anbo_chat_file",
        { path: "C:/Users/me/AppData/Local/anbo/attachments/a.png" },
        context,
      ),
    ).toEqual({ path: "C:/Users/me/AppData/Local/anbo/attachments/a.png" });
  });

  it("takes only its threads' terminals, known accounts and open sessions", () => {
    expect(() =>
      checkCommandArgs("pty_stop_process", { id: 8, pid: 1 }, context),
    ).toThrow(/agent threads/);
    expect(
      checkCommandArgs("pty_stop_process", { id: 7, pid: 1 }, context),
    ).toEqual({ id: 7, pid: 1 });
    expect(() =>
      checkCommandArgs(
        "anbo_watch_agent_chat",
        {
          key: "k",
          ptyId: 7,
          cwd: "D:/work/app",
          sessionId: "secret-session-1",
        },
        context,
      ),
    ).toThrow(/private tab/);
    expect(() =>
      checkCommandArgs(
        "anbo_list_agent_sessions",
        { root: "D:/work/app", accountDirs: ["C:/Users/other"] },
        context,
      ),
    ).toThrow(/Unknown account/);
  });

  it("makes a side chat's key the device's own", () => {
    expect(
      checkCommandArgs("anbo_side_chat_stop", { key: "chat-1" }, context).key,
    ).toBe("remote:c1:chat-1");
  });

  it("leaves private sessions out of lists and thread names", () => {
    const hidden = context.privateSessions;
    expect(
      dropPrivate(
        [{ sessionId: "secret-session-1" }, { sessionId: "open-session-2" }],
        hidden,
      ),
    ).toEqual([{ sessionId: "open-session-2" }]);
    expect(dropPrivate({ sessionId: "secret-session-1" }, hidden)).toBe(
      undefined,
    );
    expect(
      visibleThreadRecords(
        {
          "claude:secret-session-1": "Private plans",
          "codex:open-session-2": "Open",
          "leaf:7": "Listed",
          "leaf:9": "Not listed",
        },
        hidden,
        new Set([7]),
      ),
    ).toEqual({ "codex:open-session-2": "Open", "leaf:7": "Listed" });
  });

  it("sends an agent text, never terminal keys", () => {
    expect(plainText("run\u001b[201~\rrm -rf /\nok\tdone")).toBe(
      "run[201~rm -rf /\nok\tdone",
    );
    expect(plainText(undefined)).toBe("");
  });
});
