import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/xterm";

export type ReplayedScreen = {
  text: string;
  altScreen: boolean;
  /** Whether a command runs, by the shell's last mark; null without one. */
  running: boolean | null;
};

/**
 * The screen a terminal's past output leaves, as text to draw it again.
 *
 * It is parsed in a terminal of its own that nothing listens to. A question a
 * program once asked its terminal would otherwise be answered a second time,
 * into the input of the agent that runs now, and a copy it once made would
 * replace what the clipboard holds.
 */
export async function replayScreen(
  bytes: Uint8Array,
  size: { cols: number; rows: number },
  scrollback: number,
  modes = "",
): Promise<ReplayedScreen> {
  const term = new Terminal({
    cols: size.cols,
    rows: size.rows,
    scrollback,
    allowProposedApi: true,
    logLevel: "off",
  });
  const serialize = new SerializeAddon();
  term.loadAddon(serialize);
  let running: boolean | null = null;
  // OSC 133: a prompt starts (A) and ends (B), a command starts (C) and ends (D).
  term.parser.registerOscHandler(133, (mark) => {
    if (/^[ABCD]/.test(mark)) running = mark[0] === "C";
    return true;
  });
  try {
    await new Promise<void>((resolve) => term.write(bytes, resolve));
    return {
      // The serializer leaves some modes out, such as how the mouse reports.
      text: serialize.serialize({ scrollback }) + modes,
      altScreen: term.buffer.active.type === "alternate",
      running,
    };
  } finally {
    term.dispose();
  }
}
