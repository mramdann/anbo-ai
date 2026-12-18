import {
  readPromptGhost,
  readTerminalScreen,
  writeToSession,
} from "@/modules/terminal/lib/terminalBridge";
import { remoteForward } from "@/modules/remote/forward";

/**
 * Drives Claude Code's own /rewind as a person would (round 174): opens the
 * menu, steps up to the message, and picks "Restore conversation", so the
 * conversation goes back to before that message and the code stays as it is.
 * Claude writes nothing until the next prompt; that prompt then follows the
 * same parent as the one rewound, which is how the thread drops the rest.
 *
 * Each key goes only while the screen shows what it is meant for, and any
 * surprise backs out with Esc, so a key never lands in another dialog.
 */

export type RewindResult =
  | "ok"
  /** Claude is working, or something is typed in its input. */
  | "busy"
  /** The menu does not list that message. */
  | "not-found"
  | "failed";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

function lastIndex(lines: string[], test: (line: string) => boolean): number {
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    if (test(lines[at])) return at;
  }
  return -1;
}

function screenLines(leafId: number): string[] {
  return (readTerminalScreen(leafId, 80) ?? "")
    .split("\n")
    .map((line) => line.trimEnd());
}

/** The rows of the open rewind menu, below its title; null when none is up. */
function menuRows(lines: string[]): string[] | null {
  const title = lastIndex(lines, (line) => line.trim() === "Rewind");
  if (title < 0) return null;
  const rows = lines.slice(title + 1);
  const footer = rows.some((line) =>
    /to navigate|enter to confirm|esc to go back/.test(line),
  );
  return footer ? rows : null;
}

/** The message row the marker stands on, as the menu prints it. */
export function selectedMessage(lines: string[]): string | null {
  const rows = menuRows(lines);
  if (!rows) return null;
  for (const row of rows) {
    const hit = /^\s*❯\s+(.*)$/.exec(row);
    if (hit && !/^\d+\.\s/.test(hit[1])) return hit[1].trim();
  }
  return null;
}

/** The numbered choices after a message is picked, and the one marked. */
export function restoreOptions(
  lines: string[],
): { options: string[]; selected: number } | null {
  const rows = menuRows(lines);
  if (!rows) return null;
  const options: string[] = [];
  let selected = -1;
  for (const row of rows) {
    const hit = /^\s*(❯\s+)?(\d+)\.\s+(.*)$/.exec(row);
    if (!hit) continue;
    if (hit[1]) selected = options.length;
    options.push(hit[3].trim());
  }
  return options.length ? { options, selected } : null;
}

/**
 * Whether the row the menu prints is `text`: rows are cut to one line with an
 * ellipsis, so a cut row only has to start the message.
 */
export function rowIsMessage(row: string, text: string): boolean {
  const whole = squash(text);
  if (!whole || row === "(current)") return false;
  if (row.endsWith("…")) {
    const start = squash(row.slice(0, -1));
    return start.length > 0 && whole.startsWith(start);
  }
  const shown = squash(row);
  return shown === whole || shown === squash(text.split("\n")[0] ?? "");
}

/** What Claude's input holds, or null when its input is not on screen. */
export function inputText(lines: string[]): string | null {
  // An open menu stands where the input was.
  if (menuRows(lines)) return null;
  const at = lastIndex(lines, (line) => /^❯(\s|$)/.test(line.trimStart()));
  if (at < 0) return null;
  const parts = [lines[at].trimStart().replace(/^❯\s?/, "")];
  for (const line of lines.slice(at + 1)) {
    if (/^[─━]{8,}/.test(line.trim())) break;
    parts.push(line.trim());
  }
  const text = parts.join("\n").trim();
  // A new Claude shows an example in its empty input, such as
  // Try "how does <filepath> work?": nothing is typed there.
  return /^Try "[^"\n]*"$/.test(text) ? "" : text;
}

/**
 * Whether Claude's input in this pane holds nothing typed (round 178): empty,
 * or only the next prompt Claude suggests, drawn faint. Null while a menu
 * stands where the input was.
 */
export function inputIsEmpty(leafId: number): boolean | null {
  const text = inputText(screenLines(leafId));
  if (text === null) return null;
  return text === "" || text === readPromptGhost(leafId);
}

async function waitFor<T>(
  probe: () => T | null | undefined | false,
  ms: number,
): Promise<T | null> {
  const until = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > until) return null;
    await delay(60);
  }
}

async function backOut(leafId: number): Promise<void> {
  for (let press = 0; press < 3; press += 1) {
    if (!menuRows(screenLines(leafId))) break;
    writeToSession(leafId, "\x1b", "user");
    await delay(350);
  }
}

/** Empties Claude's input, a line at a time for a message of many lines. */
export async function clearClaudeInput(leafId: number): Promise<boolean> {
  const remote = remoteForward();
  if (remote) return (await remote("thread.clearInput", [leafId])) === true;
  for (let round = 0; round < 40; round += 1) {
    const text = inputText(screenLines(leafId));
    if (text === null) return false;
    if (!text) return true;
    writeToSession(leafId, "\x15", "user");
    await delay(120);
    const after = inputText(screenLines(leafId));
    if (after) writeToSession(leafId, "\x7f", "user");
    await delay(80);
  }
  return !inputText(screenLines(leafId));
}

/**
 * Rewinds Claude's conversation to before `message`. `skip` passes over as
 * many later prompts with the same text, so the one meant is reached.
 * With `keepInput`, the message Claude puts back in its input stays there.
 */
export async function rewindClaude(
  leafId: number,
  message: string,
  { skip = 0, keepInput = false }: { skip?: number; keepInput?: boolean } = {},
): Promise<RewindResult> {
  const remote = remoteForward();
  if (remote) {
    return (await remote("thread.rewind", [
      leafId,
      message,
      { skip, keepInput },
    ])) as RewindResult;
  }
  if (!inputIsEmpty(leafId)) return "busy";
  if (!writeToSession(leafId, "/rewind", "user")) return "failed";
  await delay(450);
  writeToSession(leafId, "\r", "user");
  const opened = await waitFor(
    () => selectedMessage(screenLines(leafId)),
    4_000,
  );
  if (!opened) {
    await backOut(leafId);
    await clearClaudeInput(leafId);
    return "failed";
  }
  let passed = 0;
  for (let step = 0; step < 400; step += 1) {
    const row = selectedMessage(screenLines(leafId));
    if (!row) {
      await backOut(leafId);
      return "failed";
    }
    if (rowIsMessage(row, message)) {
      if (passed === skip) break;
      passed += 1;
    }
    writeToSession(leafId, "\x1b[A", "user");
    const moved = await waitFor(() => {
      const now = selectedMessage(screenLines(leafId));
      return now !== row ? (now ?? "") || "gone" : null;
    }, 900);
    // The marker stayed: the top of the list, and no such message.
    if (!moved || moved === "gone") {
      await backOut(leafId);
      return "not-found";
    }
  }
  writeToSession(leafId, "\r", "user");
  const choice = await waitFor(() => {
    const options = restoreOptions(screenLines(leafId));
    return options?.options.some((option) => option === "Restore conversation")
      ? options
      : null;
  }, 3_000);
  if (!choice) {
    await backOut(leafId);
    return "failed";
  }
  const target = choice.options.indexOf("Restore conversation");
  for (let guard = 0; guard < 8; guard += 1) {
    const now = restoreOptions(screenLines(leafId));
    if (!now) {
      await backOut(leafId);
      return "failed";
    }
    if (now.selected === target) break;
    writeToSession(leafId, now.selected < target ? "\x1b[B" : "\x1b[A", "user");
    await waitFor(
      () => restoreOptions(screenLines(leafId))?.selected !== now.selected,
      700,
    );
  }
  if (restoreOptions(screenLines(leafId))?.selected !== target) {
    await backOut(leafId);
    return "failed";
  }
  writeToSession(leafId, "\r", "user");
  const closed = await waitFor(() => {
    const lines = screenLines(leafId);
    return !menuRows(lines) && inputText(lines) !== null;
  }, 4_000);
  if (!closed) {
    await backOut(leafId);
    return "failed";
  }
  if (!keepInput) await clearClaudeInput(leafId);
  return "ok";
}
