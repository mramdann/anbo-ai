import { describe, expect, it } from "vitest";
import {
  inputText,
  restoreOptions,
  rowIsMessage,
  selectedMessage,
} from "./claudeRewind";

// Screens as Claude Code 2.1.351 drew them in Dev (round 174).
const MENU = `✻ Crunched for 2s · done 8:40 PM
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
  Rewind
  Restore the code and/or conversation to the point before…
    ↑ 39 more
    Uji tombol Anbo. Jalankan perintah shell: sleep 12. Setelah sele…
    No code changes
    okey bagus
    No code changes
  ❯ jadi
    No code changes
    ↓ 1 more
  ↑/↓ to navigate · enter to continue · esc to cancel`.split("\n");

const OPTIONS = `✻ Crunched for 2s · done 8:40 PM
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
  Rewind
  Restore to the point before you sent this message:
  │ jadi
  │ (2h ago)
  The conversation goes back to before this message.
  The code will be unchanged.
  ❯ 1. Restore conversation
    2. Summarize from here
    3. Summarize up to here
    4. Never mind
  enter to confirm · esc to go back`.split("\n");

const INPUT = (text: string) =>
  `● Siap, senang tesnya lancar!
✻ Sautéed for 0s · done 8:40 PM
──────────────────────────────────────────
❯ ${text}
──────────────────────────────────────────
  Opus 5.5 Xhigh | ctx: [81K/159] 8%
  ⏵⏵ bypass permissions on (shift+tab to cycle)`.split("\n");

describe("Claude's rewind menu", () => {
  it("reads the message the marker stands on, not the restore choices", () => {
    expect(selectedMessage(MENU)).toBe("jadi");
    expect(selectedMessage(OPTIONS)).toBeNull();
    expect(selectedMessage(INPUT("hi"))).toBeNull();
  });

  it("reads the restore choices and the one marked", () => {
    expect(restoreOptions(OPTIONS)).toEqual({
      options: [
        "Restore conversation",
        "Summarize from here",
        "Summarize up to here",
        "Never mind",
      ],
      selected: 0,
    });
    expect(restoreOptions(INPUT(""))).toBeNull();
  });

  it("matches a row cut with an ellipsis by its start, a whole row exactly", () => {
    const long =
      "Uji tombol Anbo. Jalankan perintah shell: sleep 12. Setelah selesai balas hanya OK.";
    expect(
      rowIsMessage(
        "Uji tombol Anbo. Jalankan perintah shell: sleep 12. Setelah sele…",
        long,
      ),
    ).toBe(true);
    expect(rowIsMessage("jadi", "jadi")).toBe(true);
    expect(rowIsMessage("jadi", "jadi dong")).toBe(false);
    expect(rowIsMessage("ok", "okey bagus")).toBe(false);
    expect(rowIsMessage("(current)", "(current)")).toBe(false);
    expect(rowIsMessage("first line", "first line\nsecond line")).toBe(true);
  });

  it("reads Claude's input, empty or not, and nothing while a menu is up", () => {
    expect(inputText(INPUT(""))).toBe("");
    expect(inputText(INPUT("jadi"))).toBe("jadi");
    // A new Claude's example in its empty input is not typed text.
    expect(inputText(INPUT('Try "how does <filepath> work?"'))).toBe("");
    expect(inputText(INPUT('Try "x" and more'))).toBe('Try "x" and more');
    expect(inputText(MENU)).toBeNull();
  });
});
