import { describe, expect, it } from "vitest";
import {
  accountArg,
  plainText,
  sessionArg,
  visibleThreadRecords,
} from "./hostArgs";

describe("what a device asks of the computer's agent threads", () => {
  it("takes a session id only when it looks like one and is not private", () => {
    const hidden = new Set(["secret-session-1"]);
    expect(sessionArg("open-session-2", hidden)).toBe("open-session-2");
    expect(() => sessionArg("secret-session-1", hidden)).toThrow(/private/);
    expect(() => sessionArg("../x", hidden)).toThrow(/not a session id/);
  });

  it("takes only account folders Anbo knows", () => {
    const known = ["C:/Users/me/.claude-work"];
    expect(accountArg("C:/Users/me/.claude-work", known)).toBe(
      "C:/Users/me/.claude-work",
    );
    expect(accountArg(null, known)).toBe(null);
    expect(() => accountArg("C:/Users/me", known)).toThrow(/Unknown/);
  });

  it("leaves private sessions out of thread names", () => {
    expect(
      visibleThreadRecords(
        {
          "claude:secret-session-1": "Private plans",
          "codex:open-session-2": "Open",
          "leaf:7": "Listed",
          "leaf:9": "Not listed",
        },
        new Set(["secret-session-1"]),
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
