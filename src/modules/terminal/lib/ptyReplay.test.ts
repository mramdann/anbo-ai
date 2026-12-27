import { describe, expect, it } from "vitest";
import { replayScreen } from "./ptyReplay";

const bytes = (text: string) => new TextEncoder().encode(text);
const SIZE = { cols: 40, rows: 6 };

describe("a terminal's screen from its past output", () => {
  it("draws what the output left, colours included", async () => {
    const { text, altScreen } = await replayScreen(
      bytes("working\r\x1b[2K\x1b[31mdone\x1b[0m\r\n> "),
      SIZE,
      100,
    );
    expect(text).toContain("done");
    expect(text).toContain("\x1b[31m");
    expect(text).not.toContain("working");
    expect(altScreen).toBe(false);
  });

  it("carries no question and no copy a program once sent", async () => {
    const { text } = await replayScreen(
      bytes("\x1b[6n\x1b[c\x1b]52;c;c2VjcmV0\x07ready"),
      SIZE,
      100,
    );
    expect(text).toContain("ready");
    expect(text).not.toMatch(/\x1b\[6n|\x1b\[c|\]52;/);
  });

  it("knows a full-screen program", async () => {
    const { text, altScreen } = await replayScreen(
      bytes("shell\r\n\x1b[?1049h\x1b[Hfull"),
      SIZE,
      100,
    );
    expect(altScreen).toBe(true);
    expect(text).toContain("full");
  });

  it("says whether a command runs, by the shell's last mark", async () => {
    const replay = (text: string) => replayScreen(bytes(text), SIZE, 100);
    const prompt = "\x1b]133;A\x07> \x1b]133;B\x07";
    expect((await replay(`${prompt}ls\x1b]133;C\x07out`)).running).toBe(true);
    expect((await replay(`out\x1b]133;D;0\x07${prompt}`)).running).toBe(false);
    expect((await replay("no marks")).running).toBeNull();
  });

  it("ends in the modes the program had left on", async () => {
    const { text } = await replayScreen(
      bytes("agent"),
      SIZE,
      100,
      "\x1b[?1006h",
    );
    expect(text.endsWith("\x1b[?1006h")).toBe(true);
  });
});
