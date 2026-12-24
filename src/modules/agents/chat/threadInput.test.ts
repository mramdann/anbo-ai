import { setTerminalBridge } from "@/modules/terminal/lib/terminalBridge";
import { describe, expect, it } from "vitest";
import {
  answerTerminalPrompt,
  composeMessage,
  pressScreenKey,
  sendThreadMessage,
  splitAttachments,
  terminalPromptOf,
} from "./threadInput";

describe("sendThreadMessage", () => {
  it("never pastes into the shell of an agent that has quit", async () => {
    // Two lines go as a paste: a shell would run each as a command.
    await expect(sendThreadMessage("sp-1", 7, "satu\ndua")).rejects.toThrow(
      "not running",
    );
  });
});

describe("splitAttachments", () => {
  it("shows the paths composeMessage added as files", () => {
    const sent = composeMessage("What color is it?", [
      {
        path: "C:\\Users\\me\\AppData\\Local\\app\\attachments\\7de5acf4-red_square.png",
        name: "7de5acf4-red_square.png",
        image: true,
      },
      { path: "D:\\work\\my notes.txt", name: "my notes.txt", image: false },
    ]);
    const { text, files } = splitAttachments(sent);
    expect(text).toBe("What color is it?");
    expect(files.map((file) => [file.name, file.image])).toEqual([
      ["red_square.png", true],
      ["my notes.txt", false],
    ]);
  });

  it("leaves a message without paths alone", () => {
    expect(splitAttachments("fix the /api route")).toEqual({
      text: "fix the /api route",
      files: [],
    });
  });

  it("keeps a path that is not a drive path or a saved attachment", () => {
    expect(splitAttachments("look at /etc/hosts").files).toEqual([]);
    expect(
      splitAttachments("see /home/me/.local/app/attachments/1a2b3c4d-x.png")
        .files[0]?.name,
    ).toBe("x.png");
  });
});

/** A CLI's menu in a terminal: arrows move, the rest is noted. */
function fakeMenu(
  draw: (state: { at: number; ticked: boolean[]; typed: string }) => string[],
  count: number,
  across = false,
) {
  const state = {
    at: 0,
    ticked: Array.from({ length: count }, () => false),
    typed: "",
  };
  const pressed: string[] = [];
  const [back, on] = across ? ["\x1b[D", "\x1b[C"] : ["\x1b[A", "\x1b[B"];
  setTerminalBridge({
    readTerminalScreen: () => draw(state).join("\n"),
    readPromptGhost: () => null,
    writeToSession: (_leaf, data) => {
      if (data === back) state.at -= 1;
      else if (data === on) state.at += 1;
      else {
        pressed.push(data);
        if (data === " ") state.ticked[state.at] = !state.ticked[state.at];
        else if (!/^[\r\t\x1b]/.test(data)) state.typed += data;
      }
      return true;
    },
    ptyIdForLeaf: () => null,
    spawnError: () => null,
    retryShellStart: () => false,
    terminalUsedHere: () => {},
  });
  const prompt = () => {
    const now = terminalPromptOf(1);
    if (!now) throw new Error("no menu");
    return now;
  };
  return { state, pressed, prompt };
}

describe("answerTerminalPrompt", () => {
  const mark = (on: boolean) => (on ? "❯" : " ");

  it("moves to the option of a trust question before Enter", async () => {
    const menu = fakeMenu(
      ({ at }) => [
        " Trust this folder?",
        "",
        ` ${mark(at === 0)} No, exit`,
        ` ${mark(at === 1)} Yes, I trust this folder`,
        "",
        " enter to confirm · esc to cancel",
      ],
      2,
    );
    expect(await answerTerminalPrompt(1, menu.prompt(), 1)).toBe(true);
    expect(menu.state.at).toBe(1);
    expect(menu.pressed).toEqual(["\r"]);
  });

  it("goes left and right along buttons", async () => {
    const menu = fakeMenu(
      ({ at }) => [
        "  ┃  △ Permission required",
        "  ┃",
        "  ┃  $ echo halo",
        "  ┃",
        `  ┃  ${mark(at === 0)}Allow once  ${mark(at === 1)}Always allow  ${mark(at === 2)}Reject    ⇆ select  enter confirm`,
      ],
      3,
      true,
    );
    expect(await answerTerminalPrompt(1, menu.prompt(), 2)).toBe(true);
    expect(menu.state.at).toBe(2);
    expect(menu.pressed).toEqual(["\r"]);
  });

  it("ticks with Space, and goes on with Enter", async () => {
    const menu = fakeMenu(
      ({ at, ticked }) => [
        "  Which fruit?",
        ...["Apel", "Jeruk"].map(
          (label, index) =>
            `  ${mark(at === index)} ${index + 1}. [${ticked[index] ? "✔" : " "}] ${label}`,
        ),
        `  ${mark(at === 2)}    Submit`,
        "",
        "  ↑/↓ to navigate · space to toggle · esc to cancel",
      ],
      3,
    );
    expect(await answerTerminalPrompt(1, menu.prompt(), 1)).toBe(true);
    expect(menu.prompt().options[1].checked).toBe(true);
    expect(await answerTerminalPrompt(1, menu.prompt(), 2)).toBe(true);
    expect(menu.pressed).toEqual([" ", "\r"]);
  });

  it("types an answer of its own where the menu takes one", async () => {
    const menu = fakeMenu(
      ({ at, typed }) => [
        "  Which colour?",
        `  ${mark(at === 0)} 1. Merah`,
        `  ${mark(at === 1)} 2. ${typed || "Type something else"}`,
        "",
        "  enter to select · esc to cancel",
      ],
      2,
    );
    const asked = menu.prompt();
    expect(await answerTerminalPrompt(1, asked, 0, "hijau")).toBe(false);
    expect(await answerTerminalPrompt(1, asked, 1, "hijau\r\n muda")).toBe(
      true,
    );
    expect(menu.pressed).toEqual(["hijau  muda", "\r"]);
  });

  it("presses nothing once the terminal asks about something else", async () => {
    let command = "npm test";
    const menu = fakeMenu(
      ({ at }) => [
        `  ${command}`,
        "",
        "  Do you want to proceed?",
        `  ${mark(at === 0)} 1. Yes`,
        `  ${mark(at === 1)} 2. No`,
      ],
      2,
    );
    const asked = menu.prompt();
    command = "rm -r out";
    expect(await answerTerminalPrompt(1, asked, 0)).toBe(false);
    expect(menu.pressed).toEqual([]);
  });

  it("never types into a shell from the screen's keys", async () => {
    const menu = fakeMenu(() => ["PS D:\\work>"], 1);
    expect(await pressScreenKey(1, "enter")).toBe(false);
    expect(await pressScreenKey(1, null, "dir")).toBe(false);
    expect(menu.pressed).toEqual([]);
  });
});
