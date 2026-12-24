import type { TerminalInputSource } from "./promptInput";

/**
 * The terminal reads and writes the Threads view uses (round 180). In
 * Anbo's window they are the live sessions' own (useTerminalSession
 * registers them); on the remote page, which has no terminals, they read
 * the screens Anbo mirrors there and send keys back to it. Importing this
 * instead of the terminal module keeps xterm out of the remote page.
 */
export type TerminalBridge = {
  readTerminalScreen: (leafId: number, maxRows: number) => string | null;
  readPromptGhost: (leafId: number) => string | null;
  writeToSession: (
    leafId: number,
    data: string,
    from: TerminalInputSource,
  ) => boolean;
  ptyIdForLeaf: (leafId: number) => number | null;
  spawnError: (leafId: number) => string | null;
  retryShellStart: (leafId: number) => boolean;
  /** This screen sizes the terminal again, which another one may have. */
  terminalUsedHere: (leafId: number) => void;
};

let bridge: TerminalBridge | null = null;

export function setTerminalBridge(next: TerminalBridge): void {
  bridge = next;
}

/** The last `maxRows` rows of a leaf's screen, or null without a terminal. */
export function readTerminalScreen(
  leafId: number,
  maxRows = 64,
): string | null {
  return bridge?.readTerminalScreen(leafId, maxRows) ?? null;
}

/** The dim suggestion Claude Code shows in its empty input, if any. */
export function readPromptGhost(leafId: number): string | null {
  return bridge?.readPromptGhost(leafId) ?? null;
}

export function writeToSession(
  leafId: number,
  data: string,
  from: TerminalInputSource = "automation",
): boolean {
  return bridge?.writeToSession(leafId, data, from) ?? false;
}

export function ptyIdForLeaf(leafId: number): number | null {
  return bridge?.ptyIdForLeaf(leafId) ?? null;
}

/** Starts again a shell that could not start; false when it did start. */
export function retryShell(leafId: number): boolean {
  return bridge?.retryShellStart(leafId) ?? false;
}

/** Why a leaf's shell could not start, as a sentence, or null when it did. */
export function shellStartError(leafId: number): string | null {
  const error = bridge?.spawnError(leafId);
  return error
    ? error.replace(/^(?:Error:\s*|resource_\w+:\s*)+/, "").trim()
    : null;
}

/** A message goes out from this screen: the terminal takes its size. */
export function terminalUsedHere(leafId: number): void {
  bridge?.terminalUsedHere(leafId);
}
