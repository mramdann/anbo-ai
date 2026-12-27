import { ensureMonoFontsLoaded } from "@/lib/fonts";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { invoke } from "@tauri-apps/api/core";
import type { SearchAddon } from "@xterm/addon-search";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  BlockDecorations,
  type BlockMatch,
  type VisibleBlocks,
} from "../block/lib/blockDecorations";
import type { BlockMode } from "../block/lib/modeMachine";
import { BufferWaitList } from "./bufferWait";
import { DormantRing } from "./dormantRing";
import {
  awaitingFirstPrompt,
  FIRST_PROMPT_WAIT_MS,
  matchPromptEnd,
  PROMPT_END_LENGTH,
} from "./firstPrompt";
import { shownTerminalMayTakeFocus, terminalMayTakeFocus } from "./focusGuard";
import { claimLivePty, paneName, takeKeptAgent } from "./livePtys";
import {
  createPromptMarks,
  createShellIntegrationState,
  type PromptMarks,
  registerCwdHandler,
  registerOsc52ClipboardHandler,
  registerPromptTracker,
} from "./osc-handlers";
import {
  EMPTY_PROMPT,
  type PromptInput,
  promptInputAfter,
  type TerminalInputSource,
} from "./promptInput";
import {
  adoptLivePty,
  openPty,
  type PtyHandlers,
  type PtySession,
  ptyOutputStalledSince,
} from "./pty-bridge";
import {
  focusReportHeldBack,
  heldPtySize,
  isFocusReport,
  onPtySizeHeld,
  ptySizeTaken,
  releasePtySize,
  roomToType,
} from "./ptySize";
import {
  joinTerminalBufferRows,
  releasedTerminalText,
  rowWithoutBlanksAfterCaret,
} from "./terminalBuffer";
import "../block/block.css";
import { ensureAgentActivityListener, isAgentActivePty } from "./agentActivity";
import { markChoice } from "./markChoice";
import {
  acquireSlot,
  applyBackgroundActive,
  applyCursorBlink,
  applyCursorStyle,
  applyLetterSpacing,
  applyTheme as applyPoolTheme,
  applyScrollback,
  applyTerminalFont,
  applyWebglPreference,
  canFitSlot,
  configureRendererPool,
  currentLiveBufferLimit,
  discardRetainedSlot,
  disposeLeafSlot,
  focusSlot,
  focusUnasked,
  getLiveSlotForLeaf,
  getSlotForLeaf,
  isLeafAltScreen,
  liveBufferLeaves,
  liveGridResizes,
  parkLeafSlot,
  poolSize,
  poolSlotStats,
  refitLeafSlot,
  refreshLeafSlot,
  releaseSlot,
  setSlotFocused,
  slotPaneIsReadable,
  writeSlot,
} from "./rendererPool";
import { setTerminalBridge } from "./terminalBridge";
import { useTerminalFont } from "./useTerminalFont";

type Callbacks = {
  onSearchReady?: (addon: SearchAddon) => void;
  onExit?: (code: number) => void;
  onCwd?: (cwd: string) => void;
};

type Session = {
  pty: PtySession | null;
  ptyOpening: boolean;
  initialCwd: string | undefined;
  lastCwd: string | null;
  pendingExit: number | null;
  shellExited: boolean;
  callbacks: Callbacks;
  visibleNow: boolean;
  /** Its agent's thread is shown over it. */
  coveredNow: boolean;
  focusedNow: boolean;
  disposed: boolean;
  ready: Promise<void>;
  cols: number;
  rows: number;
  container: HTMLDivElement | null;
  snapshot: string | null;
  searchQuery: string | null;
  dormantRing: DormantRing;
  pendingInput: string;
  hasSlot: boolean;
  blocks: boolean;
  blockMode: BlockMode;
  blockListeners: Set<() => void>;
  blockDecorations: BlockDecorations | null;
  // Set by the block shell-input; called to pull focus back when the xterm
  // grid steals it at the prompt (e.g. on a click), so typing stays in the bar.
  inputFocus: (() => void) | null;
  // Per-leaf unsent shell-input text; the single workspace bar swaps it on focus change.
  inputDraft: string;
  // Live "input has text" flag from the block shell-input (gates the watermark).
  inputActive: boolean;
  // True while the interactive prompt contains unsubmitted text. Automation
  // uses this to avoid concatenating an exact command onto user/tool input.
  inputPending: boolean;
  // Who typed that text: the user, once a key, paste, voice text or history
  // pick of theirs is part of it, else a tool (terminal_insert). A tool does
  // not clear what the user typed (round 102).
  inputPendingBy: TerminalInputSource | null;
  // How much of it was typed straight through at the end of the line, and
  // whether that is still all of it (promptInput.ts).
  inputPendingChars: number;
  inputPendingExact: boolean;
  // The user sent it and the shell has not marked what became of it
  // (promptInput.ts `unsettled`): still theirs until `settlePrompt`.
  inputPendingUnsettled: boolean;
  // A command was submitted on this leaf; kills the watermark synchronously,
  // before the shell's OSC 133 C round-trips through the PTY.
  everSubmitted: boolean;
  // True if the slot was in alt-screen mode (TUI like vim, htop, dofek)
  // at the most recent release. Read once on the next bind to trigger a
  // SIGWINCH-driven repaint instead of replaying dormant bytes.
  altScreenAtRelease: boolean;
  // OSC 133 C..D window (or blocks running mode): a foreground process owns
  // the terminal, so the leaf must keep its live grid while hidden.
  commandRunning: boolean;
  // Until when (performance.now()) the buffer stays this leaf's for a command
  // that was sent, or is about to be, and has not marked its start yet.
  startHeldUntil: number;
  commandGeneration: number;
  lastExitCode: number | null;
  commandCompletions: TerminalCommandCompletion[];
  shell: string | null;
  hiddenReleaseTimer: ReturnType<typeof setTimeout> | null;
  spawnFailed: boolean;
  /** Why the shell last failed to start, until it starts again. */
  spawnError: string | null;
  // When the PTY opened (performance.now()), and whether the shell has ended a
  // prompt since, read from its raw output (firstPrompt.ts).
  ptyOpenedAt: number | null;
  promptEnded: boolean;
  promptEndMatched: number;
  /** The last input the PTY refused, and when. */
  writeError: { at: number; message: string } | null;
  promptMarks: PromptMarks;
};

const MAX_COMMAND_COMPLETIONS = 64;

type TerminalCommandCompletion = {
  generation: number;
  exitCode: number | null;
  /** Date.now() when the shell's end mark was parsed. */
  at?: number;
};

const sessions = new Map<number, Session>();

// A line was sent to the shell, or an agent's command is about to be, and the
// shell has not marked its start. Until it does, nothing else says the
// terminal is in use: when its workspace was shown, its pane was put up again
// and let the buffer go for a moment, the terminal shown on top took it, and
// the command's start and end were never read (round 93, R93-1). The buffer
// stays the leaf's own this long, or until the start mark comes. It ends by
// itself, so a shell that marks no start does not keep a buffer for good.
const START_HOLD_MS = 10_000;

function holdForStart(s: Session): void {
  s.startHeldUntil = performance.now() + START_HOLD_MS;
}

function awaitsStart(s: Session): boolean {
  return performance.now() < s.startHeldUntil;
}

let defaultShellNamePromise: Promise<string> | null = null;

function shellName(value: string): string {
  const leaf = value.replace(/\\/g, "/").split("/").pop() ?? value;
  return leaf.replace(/\.exe$/i, "").toLowerCase() || "unknown";
}

async function resolveShellName(configured?: string): Promise<string> {
  if (configured) return shellName(configured);
  defaultShellNamePromise ??= invoke<string>("pty_shell_name")
    .then(shellName)
    .catch(() => "unknown");
  return defaultShellNamePromise;
}

type TerminalInputListener = (leafId: number, data: string) => void;
const terminalInputListeners = new Set<TerminalInputListener>();

export function subscribeTerminalInput(
  listener: TerminalInputListener,
): () => void {
  terminalInputListeners.add(listener);
  return () => terminalInputListeners.delete(listener);
}

function promptOf(session: Session): PromptInput {
  return {
    pending: session.inputPending,
    by: session.inputPendingBy,
    chars: session.inputPendingChars,
    exact: session.inputPendingExact,
    unsettled: session.inputPendingUnsettled,
  };
}

function setPrompt(session: Session, prompt: PromptInput): void {
  session.inputPending = prompt.pending;
  session.inputPendingBy = prompt.by;
  session.inputPendingChars = prompt.chars;
  session.inputPendingExact = prompt.exact;
  session.inputPendingUnsettled = prompt.unsettled;
}

// The shell marked a command's start or end, or drew a new prompt: a line the
// user had sent is settled, whatever became of it.
function settlePrompt(session: Session): void {
  if (session.inputPendingUnsettled) setPrompt(session, EMPTY_PROMPT);
}

function notifyTerminalInput(
  leafId: number,
  data: string,
  from: TerminalInputSource,
): void {
  const session = sessions.get(leafId);
  if (session) {
    const { prompt, submitted } = promptInputAfter(
      promptOf(session),
      data,
      from,
      session.shell,
      // At its shell's prompt, where the shell marks the start of a command:
      // a program that reads the line (a REPL, an agent CLI) marks nothing.
      session.promptMarks.seenStart &&
        !session.commandRunning &&
        session.blockMode === "prompt",
    );
    setPrompt(session, prompt);
    if (submitted) holdForStart(session);
  }
  for (const listener of terminalInputListeners) listener(leafId, data);
}

// Agent status reads every agent terminal five times a second; one with no
// live buffer decodes up to 256 KB each time, so the text is reused until its
// ring or snapshot changes.
const dormantReads = new WeakMap<
  Session,
  { revision: number; snapshot: string | null; maxLines: number; text: string }
>();

/** A number that changes whenever the live grid readTerminalBuffer reads is
 *  resized, which re-wraps its rows; undefined for a terminal without one,
 *  whose text does not wrap. */
export function readTerminalLayout(leafId: number): number | undefined {
  return liveGridResizes(leafId);
}

export function readTerminalBuffer(
  leafId: number,
  maxLines = 200,
): string | null {
  const session = sessions.get(leafId);
  if (!session) return null;
  const slot = getLiveSlotForLeaf(leafId);
  if (slot) {
    const buffer = slot.term.buffer.active;
    const rows: { text: string; wrapped: boolean }[] = [];
    let start = Math.max(0, buffer.length - maxLines);
    let rewind = 0;
    while (start > 0 && buffer.getLine(start)?.isWrapped && rewind < 64) {
      start -= 1;
      rewind += 1;
    }
    const caretRow = buffer.baseY + buffer.cursorY;
    for (let index = start; index < buffer.length; index++) {
      const line = buffer.getLine(index);
      const row = line?.translateToString(true) ?? "";
      const text =
        index === caretRow
          ? rowWithoutBlanksAfterCaret(row, buffer.cursorX)
          : row;
      rows.push({ text, wrapped: line?.isWrapped ?? false });
    }
    return joinTerminalBufferRows(rows, maxLines);
  }
  const revision = session.dormantRing.revision();
  const cached = dormantReads.get(session);
  if (
    cached &&
    cached.revision === revision &&
    cached.snapshot === session.snapshot &&
    cached.maxLines === maxLines
  ) {
    return cached.text;
  }
  const text = releasedTerminalText(
    session.snapshot,
    new TextDecoder().decode(session.dormantRing.tail(256 * 1024)),
    maxLines,
  );
  dormantReads.set(session, {
    revision,
    snapshot: session.snapshot,
    maxLines,
    text,
  });
  return text;
}

/**
 * The bottom of the terminal as the rows it draws, one per line.
 *
 * readTerminalBuffer joins a wrapped row onto the one above it, which is right
 * for flowing shell output and wrong for a full-screen app: Claude Code and
 * OpenCode pad every row to the full width, so the terminal marks the next row
 * wrapped and the join glues a spinner onto the end of a prompt. Agent status
 * reads these rows instead. A terminal without a live grid has no rows to
 * offer, so its stripped output lines stand in.
 */
export function readTerminalScreen(
  leafId: number,
  maxRows = 64,
): string | null {
  if (!sessions.has(leafId)) return null;
  const slot = getLiveSlotForLeaf(leafId);
  if (!slot) return readTerminalBuffer(leafId, maxRows);
  const buffer = slot.term.buffer.active;
  const rows: string[] = [];
  const first = Math.max(0, buffer.length - maxRows);
  for (let index = first; index < buffer.length; index++) {
    rows.push(buffer.getLine(index)?.translateToString(true) ?? "");
  }
  // Claude fills the empty rows under its dialogs with spaces.
  while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
  markChoice(
    rows,
    (row, column) => {
      const cell = buffer.getLine(first + row)?.getCell(column);
      return cell ? { fg: cell.getFgColor(), bg: cell.getBgColor() } : null;
    },
    (row, columns) =>
      buffer.getLine(first + row)?.translateToString(true, 0, columns) ?? "",
  );
  return rows.join("\n");
}

/** A faint cell: Claude Code draws a suggested prompt this way. */
function faint(cell: {
  isDim(): number;
  isFgPalette(): boolean;
  isFgRGB(): boolean;
  getFgColor(): number;
}): boolean {
  if (cell.isDim()) return true;
  if (cell.isFgPalette()) {
    const color = cell.getFgColor();
    return color === 8 || (color >= 238 && color <= 250);
  }
  if (cell.isFgRGB()) {
    const color = cell.getFgColor();
    const r = (color >> 16) & 255;
    const g = (color >> 8) & 255;
    const b = color & 255;
    return Math.max(r, g, b) - Math.min(r, g, b) < 12 && r > 70 && r < 175;
  }
  return false;
}

/**
 * The prompt Claude Code suggests next (round 178): faint text in its empty
 * input row, after the "❯" marker. Null when the row holds typed text, or
 * only Claude's "Try …" placeholder, or the pane is not live.
 */
export function readPromptGhost(leafId: number): string | null {
  if (!sessions.has(leafId)) return null;
  const slot = getLiveSlotForLeaf(leafId);
  if (!slot) return null;
  const buffer = slot.term.buffer.active;
  const cell = buffer.getNullCell();
  const top = Math.max(0, buffer.length - 16);
  for (let index = buffer.length - 1; index >= top; index--) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const text = line.translateToString(true);
    const marker = /^(\s*│?\s*)(❯|>)\s/.exec(text);
    if (!marker) continue;
    let ghost = "";
    for (let x = marker[0].length; x < line.length; x++) {
      line.getCell(x, cell);
      const chars = cell.getChars();
      if (cell.getWidth() === 0) continue;
      if (!chars || chars === " ") {
        ghost += " ";
        continue;
      }
      if (chars === "│") break;
      // Claude draws its cursor on the suggestion's first letter, inverted.
      if (!faint(cell) && !cell.isInverse()) return null;
      ghost += chars;
    }
    const suggestion = ghost.replace(/\s+/g, " ").trim();
    if (!suggestion || /^Try "/.test(suggestion)) return null;
    return suggestion;
  }
  return null;
}

// Block-overlay viewport listeners, keyed by leafId at module scope so the
// overlay (a child) can subscribe before the parent effect creates the session.
const blockViewportListeners = new Map<number, Set<() => void>>();

const readyLeaves = new Set<number>();
const readyWaiters = new Map<
  number,
  { resolve: () => void; timer: ReturnType<typeof setTimeout> }[]
>();

function markSessionReady(leafId: number): void {
  if (readyLeaves.has(leafId)) return;
  readyLeaves.add(leafId);
  const waiters = readyWaiters.get(leafId);
  if (!waiters) return;
  readyWaiters.delete(leafId);
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.resolve();
  }
}

export function whenSessionReady(
  leafId: number,
  timeoutMs = 4000,
): Promise<void> {
  if (readyLeaves.has(leafId)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const arr = readyWaiters.get(leafId);
      const i = arr?.findIndex((w) => w.timer === timer) ?? -1;
      if (arr && i >= 0) arr.splice(i, 1);
      resolve();
    }, timeoutMs);
    const arr = readyWaiters.get(leafId) ?? [];
    arr.push({ resolve, timer });
    readyWaiters.set(leafId, arr);
  });
}

const PENDING_INPUT_MAX = 256 * 1024;

// Input typed before the pty attaches is queued and flushed on attach. Cap the
// queue so a large paste into a still-spawning pane can't grow it without bound.
function queuePendingInput(s: Session, data: string): void {
  if (s.pendingInput.length + data.length > PENDING_INPUT_MAX) return;
  s.pendingInput += data;
}

// A refused write is kept, so a command typed into it is not left waiting for
// a start that never comes.
function sendToPty(leafId: number, s: Session, data: string): void {
  const pty = s.pty;
  if (!pty) return;
  void pty.write(data).catch((cause: unknown) => {
    s.writeError = { at: Date.now(), message: String(cause) };
    console.warn("[anbo] terminal input was not delivered", leafId, cause);
  });
}

/** `from` is "user" for text the user put there by other means than keys:
 *  voice, or a pick from the command history. */
export function writeToSession(
  leafId: number,
  data: string,
  from: TerminalInputSource = "automation",
): boolean {
  const s = sessions.get(leafId);
  if (!s || s.shellExited) return false;
  if (s.pty) {
    notifyTerminalInput(leafId, data, from);
    sendToPty(leafId, s, data);
    return true;
  }
  notifyTerminalInput(leafId, data, from);
  queuePendingInput(s, data);
  return true;
}

export function prepareTerminalAutomationSession(leafId: number): boolean {
  const session = sessions.get(leafId);
  if (
    !session?.pty ||
    session.shellExited ||
    session.disposed ||
    !session.container
  ) {
    return false;
  }
  cancelHiddenRelease(session);
  if (!session.hasSlot) {
    bindLeafToSlot(leafId, session);
    if (!session.visibleNow) parkLeafSlot(leafId);
  }
  // The command is typed a moment from now: the buffer stays until then.
  if (session.hasSlot) holdForStart(session);
  return session.hasSlot;
}

/** Keys a paired device typed into the terminal (round 190), which reach the
 *  shell without passing this screen: what watches an agent's input hears
 *  them, and a command or message sent has a live buffer to be read from. */
export function noteDeviceInput(leafId: number, data: string): void {
  if (data.includes("\r") && !terminalHasLiveBuffer(leafId)) {
    prepareTerminalAutomationSession(leafId);
  }
  notifyTerminalInput(leafId, data, "user");
}

/** Whether a live buffer reads the terminal's output now: one bound to it, or
 *  one it let go of and still holds. Without one the shell's marks wait
 *  unread, and a command's end is not seen. */
export function terminalHasLiveBuffer(leafId: number): boolean {
  return getLiveSlotForLeaf(leafId) !== null;
}

/** Why prepareTerminalAutomationSession refused a leaf, in words an agent can
 *  act on. Nothing reached the shell. */
export function terminalAutomationRefusal(leafId: number): string {
  const session = sessions.get(leafId);
  if (!session || session.disposed)
    return "The terminal closed before the command was sent.";
  if (session.shellExited)
    return "The shell exited before the command was sent.";
  if (!session.pty)
    return "The shell had not started yet, so nothing was sent. Try again once it shows its prompt.";
  if (!session.container)
    return "The terminal has no view in Anbo right now, so nothing was sent. Showing its tab once brings it back; or use another terminal.";
  const limit = currentLiveBufferLimit();
  if (poolSize() < limit)
    return "The terminal could not get a live buffer, so nothing was sent. Run the command again.";
  return `All ${limit} live terminal buffers are in use, so nothing was sent. Every workspace shares them, and running commands, agent CLIs and terminals on screen keep theirs. Close a terminal or agent tab that is no longer needed (terminal_close closes one you opened) or let a command finish, then try again.`;
}

export async function writeToReadySession(
  leafId: number,
  data: string,
  timeoutMs = 15_000,
): Promise<boolean> {
  await whenSessionReady(leafId, timeoutMs);
  const session = sessions.get(leafId);
  if (!session?.pty || session.shellExited) return false;
  if (!prepareTerminalAutomationSession(leafId)) return false;
  try {
    notifyTerminalInput(leafId, data, "automation");
    await session.pty.write(data);
    return true;
  } catch {
    return false;
  }
}

export function submitToLeaf(leafId: number, text: string): void {
  const s = sessions.get(leafId);
  if (!s || s.shellExited) return;
  s.everSubmitted = true;
  // Bracketed paste keeps a multiline command atomic; trailing CR runs it.
  const data = text.includes("\n")
    ? `\x1b[200~${text}\x1b[201~\r`
    : `${text}\r`;
  notifyTerminalInput(leafId, data, "user");
  takePtySize(leafId, s);
  if (s.pty) sendToPty(leafId, s, data);
  else queuePendingInput(s, data);
}

export function interruptLeaf(leafId: number): void {
  const s = sessions.get(leafId);
  if (s) sendToPty(leafId, s, "\x03");
}

export function leafCwd(leafId: number): string | null {
  return sessions.get(leafId)?.lastCwd ?? null;
}

export function navigateFocusedBlocks(dir: -1 | 1): boolean {
  for (const [, s] of sessions) {
    if (!s.visibleNow || !s.focusedNow || !s.blockDecorations) continue;
    s.blockDecorations.navigateBlocks(dir);
    return true;
  }
  return false;
}

export function clearLeafBlockSelection(leafId: number): boolean {
  return sessions.get(leafId)?.blockDecorations?.clearBlockSelection() ?? false;
}

export function leafGridSelection(leafId: number): string | null {
  const sel = getSlotForLeaf(leafId)?.term.getSelection() ?? "";
  return sel.length > 0 ? sel : null;
}

export function getLeafBlockMode(leafId: number): BlockMode {
  return sessions.get(leafId)?.blockMode ?? "prompt";
}

export type TerminalSessionState = {
  ready: boolean;
  shellExited: boolean;
  commandRunning: boolean;
  blockMode: BlockMode;
  commandGeneration?: number;
  lastExitCode?: number | null;
  commandCompletions?: readonly TerminalCommandCompletion[];
  shell?: string | null;
  columns?: number;
  rows?: number;
  inputPending?: boolean;
  /** Who typed the input that stands at the prompt unsubmitted, null when
   *  there is none: the user, or a tool (terminal_insert). */
  inputPendingBy?: TerminalInputSource | null;
  /** The shell has not ended its first prompt yet and still may. */
  awaitingFirstPrompt?: boolean;
  /** The shell could not start (Enter in it, or retryShellStart, tries again). */
  spawnFailed?: boolean;
  spawnError?: string | null;
  /** The last input the PTY refused, and when. */
  writeError?: { at: number; message: string } | null;
  /** Since when the UI has stood behind the shell's output, while it does:
   *  it is asking for the rest again. */
  outputStalledSince?: number | null;
};

export function getTerminalSessionState(
  leafId: number,
): TerminalSessionState | null {
  const session = sessions.get(leafId);
  if (!session) return null;
  return {
    ready: session.pty !== null && readyLeaves.has(leafId),
    shellExited: session.shellExited,
    commandRunning: session.commandRunning,
    blockMode: session.blockMode,
    commandGeneration: session.commandGeneration,
    lastExitCode: session.lastExitCode,
    commandCompletions: session.commandCompletions,
    shell: session.shell,
    columns: session.cols || undefined,
    rows: session.rows || undefined,
    inputPending:
      session.inputPending || (session.blocks && !!session.inputDraft.trim()),
    inputPendingBy: session.inputPending
      ? (session.inputPendingBy ?? "automation")
      : session.blocks && session.inputDraft.trim()
        ? "user"
        : null,
    awaitingFirstPrompt:
      session.pty !== null &&
      awaitingFirstPrompt(
        session.promptEnded,
        session.ptyOpenedAt,
        performance.now(),
      ),
    spawnFailed: session.spawnFailed,
    spawnError: session.spawnError,
    writeError: session.writeError,
    outputStalledSince: session.pty
      ? ptyOutputStalledSince(session.pty.id)
      : null,
  };
}

/** Starts again a shell that could not start, as Enter in its terminal does.
 *  False when the terminal's shell did not fail to start. */
export function retryShellStart(leafId: number): boolean {
  const session = sessions.get(leafId);
  if (!session?.spawnFailed || session.disposed || session.ptyOpening) {
    return false;
  }
  void respawnSession(leafId);
  return true;
}

export function subscribeLeafBlockMode(
  leafId: number,
  cb: () => void,
): () => void {
  const s = sessions.get(leafId);
  if (!s) return () => {};
  s.blockListeners.add(cb);
  return () => {
    s.blockListeners.delete(cb);
  };
}

export function setLeafInputFocus(
  leafId: number,
  fn: (() => void) | null,
): void {
  const s = sessions.get(leafId);
  if (s) s.inputFocus = fn;
}

export function focusLeafInput(leafId: number): void {
  sessions.get(leafId)?.inputFocus?.();
}

export function getLeafDraft(leafId: number): string {
  return sessions.get(leafId)?.inputDraft ?? "";
}

export function setLeafDraft(leafId: number, text: string): void {
  const s = sessions.get(leafId);
  if (s) {
    s.inputDraft = text;
    // A line the user sent that the shell has not taken yet stays theirs,
    // whatever the bar holds now (it empties with the send).
    if (s.inputPendingUnsettled) return;
    s.inputPending = !!text.trim();
    // The shell input bar holds what the user typed into it.
    s.inputPendingBy = s.inputPending ? "user" : null;
    s.inputPendingChars = 0;
    s.inputPendingExact = false;
  }
}

export function setLeafInputActivity(leafId: number, active: boolean): void {
  const s = sessions.get(leafId);
  if (!s || s.inputActive === active) return;
  s.inputActive = active;
  const set = blockViewportListeners.get(leafId);
  if (set) for (const l of set) l();
}

export type WatermarkState = "visible" | "hidden" | "dead";

// Watermark gate: a block terminal that has never run a command, whose grid is
// still untouched, and whose input is empty. Synchronous so tab switches, slot
// rebinds and the Enter-to-OSC-133 gap never flash it over real content.
// "dead" is permanent and lets the component unmount for good. The grid check
// scans glyphs, not the cursor: the prompt integration prints a blank gap line
// at spawn, so the cursor sits below row 0 even on a visually empty terminal.
export function blockWatermarkState(leafId: number): WatermarkState {
  const s = sessions.get(leafId);
  if (!s || s.disposed) return "dead";
  if (s.everSubmitted || s.blockDecorations?.hasAnyBlock()) return "dead";
  if (!s.blockDecorations || s.inputActive) return "hidden";
  const slot = getSlotForLeaf(leafId);
  if (!slot) return "hidden";
  const buf = slot.term.buffer.active;
  if (buf.baseY > 0) return "dead";
  const rows = Math.min(buf.length, slot.term.rows);
  for (let i = 0; i < rows; i++) {
    if (buf.getLine(i)?.translateToString(true)) return "dead";
  }
  return "visible";
}

/**
 * Clear the scrollback and screen of the currently focused terminal, keeping
 * the active prompt line — macOS Terminal's ⌘K behaviour. Returns false when no
 * focused terminal slot is bound (e.g. focus is in the editor or AI panel).
 */
export function clearFocusedTerminal(): boolean {
  for (const [leafId, s] of sessions) {
    if (!s.visibleNow || !s.focusedNow) continue;
    const slot = getSlotForLeaf(leafId);
    if (!slot) continue;
    slot.term.clear();
    return true;
  }
  return false;
}

export function leafIdForPty(ptyId: number): number | null {
  for (const [leafId, s] of sessions) {
    if (s.pty?.id === ptyId) return leafId;
  }
  return null;
}

export function ptyIdForLeaf(leafId: number): number | null {
  return sessions.get(leafId)?.pty?.id ?? null;
}

function leafBusy(s: Session): boolean {
  return s.commandRunning || (s.pty !== null && isAgentActivePty(s.pty.id));
}

const HIDDEN_RELEASE_DELAY_MS = 300;

// A parked hidden leaf went idle: give the post-command prompt a moment to
// render into the live buffer, then hand the slot back to the pool.
function scheduleHiddenRelease(leafId: number, s: Session): void {
  if (s.visibleNow || !s.hasSlot) return;
  cancelHiddenRelease(s);
  s.hiddenReleaseTimer = setTimeout(() => {
    s.hiddenReleaseTimer = null;
    if (s.disposed || s.visibleNow || !s.hasSlot) return;
    if (s.blocks || isLeafAltScreen(leafId) || leafBusy(s)) return;
    unbindLeafFromSlot(leafId, s);
  }, HIDDEN_RELEASE_DELAY_MS);
}

function cancelHiddenRelease(s: Session): void {
  if (s.hiddenReleaseTimer !== null) {
    clearTimeout(s.hiddenReleaseTimer);
    s.hiddenReleaseTimer = null;
  }
}

async function releaseIfIdle(leafId: number, s: Session): Promise<void> {
  const busy = await leafHasForegroundJob(leafId);
  if (busy || s.disposed || s.visibleNow || !s.hasSlot) return;
  if (s.blocks || isLeafAltScreen(leafId) || leafBusy(s)) return;
  unbindLeafFromSlot(leafId, s);
}

async function leafHasForegroundJob(leafId: number): Promise<boolean> {
  const s = sessions.get(leafId);
  if (!s?.pty || s.shellExited) return false;
  try {
    return await invoke<boolean>("pty_has_foreground_job", { id: s.pty.id });
  } catch (e) {
    console.error("[anbo] pty_has_foreground_job failed for leaf", leafId, e);
    // Closing a terminal is destructive. If the backend cannot verify whether
    // a foreground process exists, fail safe and require confirmation.
    return true;
  }
}

function recordCommandCompletion(
  leafId: number,
  exitCode: number | null,
): void {
  const session = sessions.get(leafId);
  if (!session) return;
  session.commandGeneration += 1;
  session.lastExitCode = exitCode;
  session.commandCompletions.push({
    generation: session.commandGeneration,
    exitCode,
    at: Date.now(),
  });
  if (session.commandCompletions.length > MAX_COMMAND_COMPLETIONS) {
    session.commandCompletions.splice(
      0,
      session.commandCompletions.length - MAX_COMMAND_COMPLETIONS,
    );
  }
  setPrompt(session, EMPTY_PROMPT);
}

function onLeafCommandState(
  leafId: number,
  change: { running: boolean; exitCode: number | null; completed: boolean },
): void {
  const s = sessions.get(leafId);
  if (!s) return;
  settlePrompt(s);
  if (change.completed) recordCommandCompletion(leafId, change.exitCode);
  // The start mark came: commandRunning keeps the buffer from here.
  if (change.running) s.startHeldUntil = 0;
  if (s.commandRunning === change.running) return;
  s.commandRunning = change.running;
  if (!change.running) {
    scheduleHiddenRelease(leafId, s);
    return;
  }
  cancelHiddenRelease(s);
  // A command started in a hidden released leaf (e.g. submitted by the AI):
  // rebind its retained slot so output parses live instead of filling the
  // ring. Deferred: this callback fires inside xterm's parse loop and the
  // rebind touches the same terminal (fit/resize).
  if (!s.visibleNow && !s.hasSlot && s.container && !s.disposed) {
    setTimeout(() => {
      if (s.disposed || s.visibleNow || s.hasSlot || !s.container) return;
      if (!leafBusy(s)) return;
      bindLeafToSlot(leafId, s);
      parkLeafSlot(leafId);
    }, 0);
  }
}

// What a terminal answers by itself: device attributes, a status or cursor
// report, a mode, a colour, a terminal's name.
const TERMINAL_ANSWER = /^\x1b(?:\[[?>=]?[\d;]*(?:[cnR]|\$y)|\](?:4|1\d);|P)/;

/** A terminal another screen sized is used here: it fits its pane again and
 *  gives the PTY its size, which the other screens then follow (round 186). A
 *  pane out of view has no size to give (round 190: 12 columns). */
function takePtySize(leafId: number, s: Session): void {
  const pty = s.pty;
  if (!pty || !s.visibleNow) return;
  const before = heldPtySize(pty.id);
  const slot = getSlotForLeaf(leafId);
  // A pane that cannot be measured would give the PTY one row.
  if (!before || (slot && !canFitSlot(slot))) return;
  if (!releasePtySize(pty.id) || !slot) return;
  slot.fitAddon.fit();
  s.cols = slot.lastCols = slot.term.cols;
  s.rows = slot.lastRows = slot.term.rows;
  if (s.cols !== before.cols || s.rows !== before.rows) {
    void pty.resize(s.cols, s.rows);
  }
  ptySizeTaken(pty.id, { cols: s.cols, rows: s.rows });
  // What this screen kept to itself while it followed (focusReportHeldBack).
  if (
    slot.term.modes.sendFocusMode &&
    slot.term.textarea === document.activeElement
  ) {
    sendToPty(leafId, s, "\x1b[I");
  }
}

/** This window's thread sends a message: its screen is the one used now. */
export function terminalUsedHere(leafId: number): void {
  const s = sessions.get(leafId);
  if (s) takePtySize(leafId, s);
}

/** A message is about to be typed into a terminal that may have a phone's
 *  size: it gets room for the message to be read back. */
export function makeRoomToType(leafId: number, message: string): void {
  const s = sessions.get(leafId);
  const pty = s?.pty;
  const room = pty ? roomToType(pty.id, message) : null;
  if (!s || !pty || !room) return;
  const shown = s.visibleNow ? getSlotForLeaf(leafId) : null;
  // The tab in front, unless Anbo is minimized.
  if (shown && slotPaneIsReadable(shown)) {
    takePtySize(leafId, s);
    return;
  }
  releasePtySize(pty.id);
  s.cols = room.cols;
  s.rows = room.rows;
  const slot = getLiveSlotForLeaf(leafId);
  if (slot) {
    slot.term.resize(room.cols, room.rows);
    slot.lastCols = room.cols;
    slot.lastRows = room.rows;
  }
  void pty.resize(room.cols, room.rows);
  ptySizeTaken(pty.id, room);
}

// Back at the computer, the terminals in view fit its panes again, not only
// the one pressed: a page made small had left them small here (round 205).
if (!__ANBO_REMOTE__ && typeof window !== "undefined") {
  window.addEventListener("focus", () => {
    for (const [leafId, s] of sessions) takePtySize(leafId, s);
  });
}

onPtySizeHeld((ptyId) => {
  const leafId = leafIdForPty(ptyId);
  const size = heldPtySize(ptyId);
  const s = leafId === null ? undefined : sessions.get(leafId);
  if (leafId === null || !size || !s) return;
  s.cols = size.cols;
  s.rows = size.rows;
  const slot = getLiveSlotForLeaf(leafId);
  if (!slot) return;
  // A terminal out of view keeps parsing output too: at its old width the
  // agent's prompt on it reads broken, and a message is not sent (round 190).
  if (slot.currentLeafId === leafId) slot.fitAddon.fit();
  else if (slot.term.cols !== size.cols || slot.term.rows !== size.rows) {
    slot.term.resize(size.cols, size.rows);
  }
});

/** What a paired device's first screen of a leaf is made of (round 186,
 *  deviceScreen.ts): the screen kept when its buffer was let go, and the
 *  output since, which no buffer has parsed. */
export function leafKeptScreen(leafId: number) {
  const s = sessions.get(leafId);
  return s?.pty
    ? {
        ptyId: s.pty.id,
        snapshot: s.snapshot,
        since: () => s.dormantRing.tail(Number.MAX_SAFE_INTEGER),
        cols: s.cols,
        rows: s.rows,
      }
    : null;
}

ensureAgentActivityListener((ptyId) => {
  const leafId = leafIdForPty(ptyId);
  if (leafId === null) return;
  const s = sessions.get(leafId);
  if (s) scheduleHiddenRelease(leafId, s);
});

function repaintPty(s: Session, wantedCols: number, wantedRows: number): void {
  const pty = s.pty;
  // A size another screen gave stays: the kick repaints at it.
  const held = pty ? heldPtySize(pty.id) : null;
  const cols = held?.cols ?? wantedCols;
  const rows = held?.rows ?? wantedRows;
  if (!pty || cols <= 0 || rows <= 0) return;
  // Linux only emits SIGWINCH when the winsize ioctl actually
  // changes dims, so bump +1 row then restore. The TUI receives
  // (possibly two) SIGWINCHes and repaints from scratch.
  pty
    .resize(cols, rows + 1)
    .then(() => pty.resize(cols, rows))
    .catch((e) => console.warn("[anbo] repainting a terminal failed:", e));
}

configureRendererPool({
  resolveLeaf(leafId) {
    const s = sessions.get(leafId);
    if (!s) return null;
    return {
      writeToPty: (data) => {
        // Shell spawn failed (bad cwd, missing binary): Enter retries.
        if (s.spawnFailed) {
          if (data.includes("\r")) void respawnSession(leafId);
          return;
        }
        if (s.pty && focusReportHeldBack(s.pty.id, data)) return;
        // What the terminal itself takes in: the user's keys and pastes.
        notifyTerminalInput(leafId, data, "user");
        if (!TERMINAL_ANSWER.test(data) && !isFocusReport(data)) {
          takePtySize(leafId, s);
        }
        if (s.pty) sendToPty(leafId, s, data);
        else queuePendingInput(s, data);
      },
      resizePty: (cols, rows) => {
        s.cols = cols;
        s.rows = rows;
        const pty = s.pty;
        // Another screen sizes it now (round 186): this one only follows.
        if (!pty || heldPtySize(pty.id)) return;
        void pty.resize(cols, rows);
        ptySizeTaken(pty.id, { cols, rows });
      },
      heldSize: () => (s.pty ? heldPtySize(s.pty.id) : null),
      used: () => takePtySize(leafId, s),
      kickPty: (cols, rows) => repaintPty(s, cols, rows),
    };
  },
  evictLeaf(leafId) {
    const s = sessions.get(leafId);
    if (!s) return;
    unbindLeafFromSlot(leafId, s);
  },
  isLeafFocused(leafId) {
    const s = sessions.get(leafId);
    return !!s && s.visibleNow && s.focusedNow;
  },
  isLeafBlocks(leafId) {
    return sessions.get(leafId)?.blocks ?? false;
  },
  isLeafBusy(leafId) {
    const s = sessions.get(leafId);
    return !!s && (leafBusy(s) || awaitsStart(s));
  },
  isLeafVisible(leafId) {
    return sessions.get(leafId)?.visibleNow ?? false;
  },
  isLeafCovered(leafId) {
    return sessions.get(leafId)?.coveredNow ?? false;
  },
  storeSnapshot(leafId, out) {
    const s = sessions.get(leafId);
    if (!s) return;
    s.snapshot = out.snapshot;
    if (out.cols > 0) s.cols = out.cols;
    if (out.rows > 0) s.rows = out.rows;
    s.altScreenAtRelease = out.altScreen;
  },
});

function ensureSession(
  leafId: number,
  initialCwd?: string,
  blocks = false,
): Session {
  const existing = sessions.get(leafId);
  if (existing) return existing;

  const session: Session = {
    pty: null,
    ptyOpening: false,
    initialCwd,
    lastCwd: null,
    pendingExit: null,
    shellExited: false,
    callbacks: {},
    visibleNow: false,
    coveredNow: false,
    focusedNow: false,
    disposed: false,
    ready: Promise.resolve(),
    cols: 0,
    rows: 0,
    container: null,
    snapshot: null,
    searchQuery: null,
    dormantRing: new DormantRing(),
    pendingInput: "",
    hasSlot: false,
    blocks,
    blockMode: "prompt",
    blockListeners: new Set(),
    blockDecorations: null,
    inputFocus: null,
    inputDraft: "",
    inputActive: false,
    inputPending: false,
    inputPendingBy: null,
    inputPendingChars: 0,
    inputPendingExact: true,
    inputPendingUnsettled: false,
    everSubmitted: false,
    altScreenAtRelease: false,
    commandRunning: false,
    startHeldUntil: 0,
    commandGeneration: 0,
    lastExitCode: null,
    commandCompletions: [],
    shell: null,
    hiddenReleaseTimer: null,
    spawnFailed: false,
    spawnError: null,
    ptyOpenedAt: null,
    promptEnded: false,
    promptEndMatched: 0,
    writeError: null,
    promptMarks: createPromptMarks(),
  };
  sessions.set(leafId, session);

  session.ready = (async () => {
    await ensureMonoFontsLoaded();
    await document.fonts.ready;
  })();

  return session;
}

function deliverPtyBytes(leafId: number, bytes: Uint8Array): void {
  const s = sessions.get(leafId);
  if (!s) return;
  if (!s.promptEnded) watchFirstPrompt(s, bytes);
  // Retained slots keep parsing live (render paused); the ring is only for
  // leaves whose buffer was stolen or never bound.
  const slot = getLiveSlotForLeaf(leafId);
  if (slot) writeSlot(slot, bytes);
  else s.dormantRing.push(bytes);
}

// Read before any buffer parses the bytes, so a leaf without a live buffer
// sees its first prompt too. The search ends where the wait for it does.
function watchFirstPrompt(s: Session, bytes: Uint8Array): void {
  if (
    s.ptyOpenedAt !== null &&
    performance.now() - s.ptyOpenedAt >= FIRST_PROMPT_WAIT_MS
  ) {
    return;
  }
  s.promptEndMatched = matchPromptEnd(s.promptEndMatched, bytes);
  s.promptEnded = s.promptEndMatched === PROMPT_END_LENGTH;
}

const SPAWN_RETRY_DELAY_MS = 250;

async function openPtyWithRetry(
  leafId: number,
  s: Session,
  cwd: string | undefined,
): Promise<PtySession> {
  try {
    return await openPtyForSession(leafId, s, cwd);
  } catch (e) {
    if (String(e).includes("resource_")) throw e;
    console.error("[anbo] openPty failed, retrying once:", e);
    await new Promise((r) => setTimeout(r, SPAWN_RETRY_DELAY_MS));
    if (s.disposed) throw e;
    return openPtyForSession(leafId, s, cwd);
  }
}

// Spawn failure must not flow through onExit: handleLeafExit closes the pane
// (or respawns the last one, which would loop). Show the error in the pane
// and let Enter retry instead of leaving a dead black grid.
/**
 * Hands a PTY that just opened to its session, or closes it when the session
 * went away while it opened.
 */
function adoptPty(leafId: number, s: Session, pty: PtySession): void {
  s.ptyOpening = false;
  if (s.disposed) {
    pty.close();
    return;
  }
  s.pty = pty;
  s.ptyOpenedAt = performance.now();
  // This page did not hear the agent in it start.
  if (pty.adopted) {
    void invoke<boolean>("pty_agent_again", { id: pty.id }).then((runs) => {
      if (!runs) takeKeptAgent(leafId);
    }, console.error);
    showWhatRunsOn(leafId, s, pty.adopted);
  }
  // Ready for typing, which conhost holds until the shell reads it; terminal
  // automation also waits for the first prompt (awaitingFirstPrompt).
  markSessionReady(leafId);
  if (s.pendingInput) {
    sendToPty(leafId, s, s.pendingInput);
    s.pendingInput = "";
  }
  // Windows draws a terminal's whole screen again at each size it is told, the
  // same one too: under the screen a taken-over terminal already shows.
  const same = pty.adopted?.cols === s.cols && pty.adopted?.rows === s.rows;
  if (s.cols > 0 && s.rows > 0 && !same) pty.resize(s.cols, s.rows);
}

function failPtyOpen(leafId: number, s: Session, e: unknown): void {
  s.ptyOpening = false;
  if (!s.disposed) surfaceSpawnFailure(leafId, s, e);
}

function surfaceSpawnFailure(leafId: number, s: Session, e: unknown): void {
  console.error("[anbo] shell spawn failed:", e);
  s.shellExited = true;
  s.spawnFailed = true;
  const detail = String(e)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 300);
  s.spawnError = detail;
  deliverPtyBytes(
    leafId,
    new TextEncoder().encode(
      `\r\n\x1b[31m[anbo] failed to start shell: ${detail}\x1b[0m\r\n\x1b[2mpress Enter to retry\x1b[0m\r\n`,
    ),
  );
}

async function openPtyForSession(
  leafId: number,
  s: Session,
  cwd: string | undefined,
): Promise<PtySession> {
  const startCols = s.cols > 0 ? s.cols : 80;
  const startRows = s.rows > 0 ? s.rows : 24;
  const configuredShell =
    usePreferencesStore.getState().terminalShell || undefined;
  s.shell = await resolveShellName(configuredShell);
  const handlers: PtyHandlers = {
    onData: (bytes) => deliverPtyBytes(leafId, bytes),
    onExit: (code) => {
      s.shellExited = true;
      s.pty = null;
      s.pendingInput = "";
      s.commandRunning = false;
      const slot = getSlotForLeaf(leafId);
      if (slot) slot.term.options.disableStdin = true;
      scheduleHiddenRelease(leafId, s);
      if (s.callbacks.onExit) s.callbacks.onExit(code);
      else s.pendingExit = code;
    },
  };
  // A paired device's page (round 186) shows the computer's terminal for
  // the leaf: Anbo's window opens it, the page follows it.
  if (__ANBO_REMOTE__) {
    const { attachDevicePty } = await import("@/remote/devicePty");
    return attachDevicePty(
      leafId,
      handlers,
      (size) => {
        s.cols = size.cols;
        s.rows = size.rows;
        const slot = getSlotForLeaf(leafId);
        if (
          slot &&
          (slot.term.cols !== size.cols || slot.term.rows !== size.rows)
        ) {
          slot.term.resize(size.cols, size.rows);
        }
      },
      () => takePtySize(leafId, s),
    );
  }
  const outlived = claimLivePty(leafId);
  if (outlived !== null) {
    const adopted = await takeOverPty(leafId, s, outlived, handlers);
    if (adopted) return adopted;
  }
  const pty = await openPty(
    startCols,
    startRows,
    handlers,
    cwd,
    s.blocks,
    configuredShell,
    paneName(leafId),
  );
  // Only resize if the bound dims changed during the spawn: a same-size
  // ResizePseudoConsole during conhost warmup is a known ConPTY trigger for
  // a console that never renders (blank tab).
  if (
    s.cols > 0 &&
    s.rows > 0 &&
    (s.cols !== startCols || s.rows !== startRows)
  ) {
    void pty.resize(s.cols, s.rows);
  }
  // A leaf no pane has fitted yet keeps the size its PTY opened at, so a
  // hidden bind parses its output at that width (rendererPool bindSlot).
  if (s.cols <= 0 || s.rows <= 0) {
    s.cols = startCols;
    s.rows = startRows;
  }
  return pty;
}

/** A terminal that ran on after its page died: its screen is drawn from its
 *  past output, and what runs in it is asked of Rust. */
async function takeOverPty(
  leafId: number,
  s: Session,
  id: number,
  handlers: PtyHandlers,
): Promise<PtySession | null> {
  const { replayScreen } = await import("./ptyReplay");
  const pty = await adoptLivePty(id, handlers, async (past, live) => {
    const screen = await replayScreen(
      past,
      live,
      usePreferencesStore.getState().terminalScrollback,
      live.modes,
    );
    if (s.cols <= 0 || s.rows <= 0) {
      s.cols = live.cols;
      s.rows = live.rows;
    }
    if (getLiveSlotForLeaf(leafId)) {
      deliverPtyBytes(leafId, new TextEncoder().encode(screen.text));
    } else {
      s.snapshot = screen.text;
      s.altScreenAtRelease = screen.altScreen;
    }
    return screen;
  });
  if (!pty?.adopted) return null;
  // Its first prompt was long ago, on the page before.
  s.promptEnded = true;
  s.commandGeneration = Math.max(1, s.commandGeneration);
  if (s.blocks) applyBlockMode(leafId, pty.adopted.busy ? "running" : "prompt");
  else s.commandRunning = pty.adopted.busy;
  return pty;
}

/** What runs in a terminal keeps a live buffer while its tab is hidden, as it
 *  had on the page that died: an agent's state is read from it. */
function showWhatRunsOn(
  leafId: number,
  s: Session,
  { busy, altScreen }: { busy: boolean; altScreen: boolean },
): void {
  if (s.hasSlot) {
    // Its size is the pane's by now: a full-screen program draws itself anew.
    if (altScreen) repaintPty(s, s.cols, s.rows);
    return;
  }
  if (!busy || !s.container) return;
  bindLeafToSlot(leafId, s);
  if (s.hasSlot && !s.visibleNow) parkLeafSlot(leafId);
}

function applyBlockMode(leafId: number, mode: BlockMode): void {
  const s = sessions.get(leafId);
  if (!s) return;
  settlePrompt(s);
  s.blockMode = mode;
  s.commandRunning = mode !== "prompt";
  if (s.commandRunning) s.startHeldUntil = 0;
  const slot = getSlotForLeaf(leafId);
  if (slot) {
    const prompt = mode === "prompt";
    slot.term.options.disableStdin = prompt;
    // Disable the helper textarea at the prompt so a grid click can't focus the
    // xterm (no flashing cursor) and can't steal focus from the shell input.
    if (slot.term.textarea) slot.term.textarea.disabled = prompt;
    if (!prompt) {
      if (terminalMayTakeFocus()) focusUnasked(slot);
    } else if (s.visibleNow && s.focusedNow && terminalMayTakeFocus()) {
      const inputFocus = s.inputFocus;
      if (inputFocus) setTimeout(inputFocus, 0);
    }
  }
  for (const l of s.blockListeners) l();
}

type TerminalCapacityHolder = {
  leafId: number;
  /** What keeps its buffer: an agent CLI, a command or full-screen program,
   *  a pane on screen, or a busy check that has not answered yet. */
  kind: "agent" | "command" | "screen" | "busy";
  visible: boolean;
};

export type TerminalCapacityReport = {
  limit: number;
  /** The leaf that found no buffer, and whether it is on screen. */
  leafId: number;
  visible: boolean;
  holders: TerminalCapacityHolder[];
};

const CAPACITY_TOAST_ID = "terminal-capacity";
let capacityHandler: ((report: TerminalCapacityReport) => void) | null = null;

/** Who tells the user the pool is full; without one, a plain toast does. */
export function setTerminalCapacityHandler(
  next: ((report: TerminalCapacityReport) => void) | null,
): void {
  capacityHandler = next;
}

function capacityReport(leafId: number, s: Session): TerminalCapacityReport {
  return {
    limit: currentLiveBufferLimit(),
    leafId,
    visible: s.visibleNow,
    holders: liveBufferLeaves().map((held) => {
      const session = sessions.get(held.leafId);
      const kind =
        session?.pty && isAgentActivePty(session.pty.id)
          ? "agent"
          : session?.commandRunning || held.altScreen
            ? "command"
            : held.visible
              ? "screen"
              : "busy";
      return { leafId: held.leafId, kind, visible: held.visible };
    }),
  };
}

function reportCapacity(leafId: number, s: Session): void {
  const report = capacityReport(leafId, s);
  if (capacityHandler) capacityHandler(report);
  else
    toast.error("Terminal capacity reached", {
      id: CAPACITY_TOAST_ID,
      description: `All ${report.limit} live buffers are in use. Close an unused terminal and select this tab again. Running agents were not evicted.`,
    });
}

// Leaves on screen that found every buffer held get the next one that frees
// (bufferWait.ts); the pool is reported full only if none frees in time.
const waitingForBuffer = new BufferWaitList(400);

function waitForBuffer(leafId: number): void {
  waitingForBuffer.wait(leafId, () => {
    const s = sessions.get(leafId);
    if (!s || s.disposed || s.hasSlot || !s.visibleNow) {
      waitingForBuffer.stop(leafId);
      return;
    }
    reportCapacity(leafId, s);
  });
}

/** A buffer may have freed: give it to a leaf still waiting on screen. */
function retryWaitingForBuffer(): void {
  waitingForBuffer.retrySoon((leafId) => {
    const s = sessions.get(leafId);
    if (!s || s.disposed || s.hasSlot || !s.visibleNow || !s.container) {
      waitingForBuffer.stop(leafId);
      return;
    }
    bindLeafToSlot(leafId, s);
  });
}

function bindLeafToSlot(leafId: number, s: Session): void {
  if (!s.container) return;
  const altScreen = s.altScreenAtRelease;
  const slot = acquireSlot({
    leafId,
    container: s.container,
    snapshot: s.snapshot,
    altScreen,
    drainRing: (write) => s.dormantRing.drain(write),
    // Keep stdin alive after a spawn failure so Enter can trigger the retry.
    shellExited: s.shellExited && !s.spawnFailed,
    searchQuery: s.searchQuery,
    cols: s.cols,
    rows: s.rows,
    registerOsc: (term) => {
      if (s.blocks) {
        const osc52 = registerOsc52ClipboardHandler(term);
        const deco = new BlockDecorations(term, {
          promptMarks: s.promptMarks,
          onCwd: (next) => {
            markSessionReady(leafId);
            if (s.lastCwd === next) return;
            s.lastCwd = next;
            s.callbacks.onCwd?.(next);
          },
          onMode: (mode) => applyBlockMode(leafId, mode),
          onPrompt: () => settlePrompt(s),
          onCommandComplete: (exitCode) =>
            recordCommandCompletion(leafId, exitCode),
          onViewport: () => {
            const set = blockViewportListeners.get(leafId);
            if (set) for (const l of set) l();
          },
        });
        s.blockDecorations = deco;
        const onGridFocus = () => {
          if (s.blockMode === "prompt") s.inputFocus?.();
        };
        term.textarea?.addEventListener("focus", onGridFocus);
        return [
          () => {
            s.blockDecorations = null;
            osc52();
            deco.dispose();
            term.textarea?.removeEventListener("focus", onGridFocus);
          },
        ];
      }
      // Shared in-command flag — see osc-handlers.ts. The prompt tracker
      // flips it on OSC 133 B/C/D/A; the cwd handler reads it to ignore OSC
      // 7 emitted by untrusted command output (remote SSH, `cat` of an
      // attacker file, etc.).
      const shellState = createShellIntegrationState();
      const prompt = registerPromptTracker(
        term,
        shellState,
        (change) => onLeafCommandState(leafId, change),
        s.promptMarks,
      );
      const cwd = registerCwdHandler(
        term,
        (next) => {
          markSessionReady(leafId);
          if (s.lastCwd === next) return;
          s.lastCwd = next;
          s.callbacks.onCwd?.(next);
        },
        shellState,
      );
      const osc52 = registerOsc52ClipboardHandler(term);
      return [prompt.dispose, cwd, osc52];
    },
    onSearchReady: (addon) => s.callbacks.onSearchReady?.(addon),
  });
  if (!slot) {
    if (s.visibleNow) waitForBuffer(leafId);
    else reportCapacity(leafId, s);
    return;
  }
  // A report already on screen no longer holds.
  if (waitingForBuffer.stop(leafId)) toast.dismiss(CAPACITY_TOAST_ID);
  s.altScreenAtRelease = false;
  s.snapshot = null;
  s.hasSlot = true;
  if (s.blocks) applyBlockMode(leafId, s.blockMode);
  if (s.lastCwd !== null) s.callbacks.onCwd?.(s.lastCwd);
  if (s.pendingExit !== null) {
    const code = s.pendingExit;
    s.pendingExit = null;
    s.callbacks.onExit?.(code);
  }
}

function unbindLeafFromSlot(leafId: number, s: Session): void {
  if (!s.hasSlot) return;
  const out = releaseSlot(leafId);
  if (out) {
    if (out.cols > 0) s.cols = out.cols;
    if (out.rows > 0) s.rows = out.rows;
  }
  s.hasSlot = false;
  retryWaitingForBuffer();
}

function attachSession(
  leafId: number,
  container: HTMLDivElement,
  callbacks: Callbacks,
): void {
  const s = sessions.get(leafId);
  if (!s || s.disposed) return;
  s.callbacks = callbacks;
  s.container = container;

  if (s.visibleNow) bindLeafToSlot(leafId, s);

  if (!s.pty && !s.ptyOpening && !s.shellExited) {
    s.ptyOpening = true;
    openPtyWithRetry(leafId, s, s.initialCwd)
      .then((pty) => adoptPty(leafId, s, pty))
      .catch((e) => failPtyOpen(leafId, s, e));
  }
}

function detachSession(leafId: number): void {
  const s = sessions.get(leafId);
  if (!s) return;
  unbindLeafFromSlot(leafId, s);
  s.callbacks = {};
  s.container = null;
}

async function respawnSession(leafId: number, cwd?: string): Promise<void> {
  const s = sessions.get(leafId);
  if (!s || s.disposed) return;
  s.pty?.close();
  s.pty = null;
  s.snapshot = null;
  s.dormantRing = new DormantRing();
  s.shellExited = false;
  s.pendingExit = null;
  s.pendingInput = "";
  s.altScreenAtRelease = false;
  s.commandRunning = false;
  s.startHeldUntil = 0;
  s.lastExitCode = null;
  s.commandCompletions = [];
  setPrompt(s, EMPTY_PROMPT);
  s.spawnFailed = false;
  s.spawnError = null;
  s.ptyOpenedAt = null;
  s.promptEnded = false;
  s.promptEndMatched = 0;
  s.writeError = null;
  s.promptMarks = createPromptMarks();
  cancelHiddenRelease(s);

  const slot = getSlotForLeaf(leafId);
  if (slot) {
    slot.term.options.disableStdin = false;
    slot.term.clear();
    slot.term.reset();
  } else {
    discardRetainedSlot(leafId);
  }

  s.ptyOpening = true;
  let pty: PtySession;
  try {
    pty = await openPtyWithRetry(leafId, s, cwd ?? s.initialCwd);
  } catch (e) {
    failPtyOpen(leafId, s, e);
    return;
  }
  adoptPty(leafId, s, pty);
}

export async function leafHasForegroundProcess(
  leafId: number,
): Promise<boolean> {
  const s = sessions.get(leafId);
  if (!s?.pty || s.shellExited) return false;
  try {
    const result = await invoke<boolean>("pty_has_foreground_process", {
      id: s.pty.id,
    });
    return result;
  } catch (e) {
    console.error(
      "[anbo] pty_has_foreground_process failed for leaf",
      leafId,
      e,
    );
    return false;
  }
}

/** The programs a leaf's shell runs, by PID and name, with when each started
 *  (ms since 1970) where the platform tells. */
export async function leafForegroundProcesses(
  leafId: number,
): Promise<{ pid: number; name: string; startedAt?: number }[]> {
  const s = sessions.get(leafId);
  if (!s?.pty || s.shellExited) return [];
  try {
    return await invoke<{ pid: number; name: string; startedAt?: number }[]>(
      "pty_foreground_processes",
      { id: s.pty.id },
    );
  } catch (e) {
    console.warn("[anbo] pty_foreground_processes failed for leaf", leafId, e);
    return [];
  }
}

export function disposeSession(leafId: number): void {
  const s = sessions.get(leafId);
  if (!s) return;
  s.disposed = true;
  cancelHiddenRelease(s);
  disposeLeafSlot(leafId);
  s.hasSlot = false;
  waitingForBuffer.stop(leafId);
  retryWaitingForBuffer();
  s.snapshot = null;
  s.pty?.close();
  s.pty = null;
  s.pendingInput = "";
  sessions.delete(leafId);
  blockViewportListeners.delete(leafId);
  readyLeaves.delete(leafId);
  const waiters = readyWaiters.get(leafId);
  if (waiters) {
    readyWaiters.delete(leafId);
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }
}

export function disposeSessionsOutside(
  retainedLeafIds: ReadonlySet<number>,
): void {
  for (const leafId of [...sessions.keys()]) {
    if (!retainedLeafIds.has(leafId)) disposeSession(leafId);
  }
}

type Options = {
  leafId: number;
  container: React.RefObject<HTMLDivElement | null>;
  visible: boolean;
  focused?: boolean;
  covered?: boolean;
  initialCwd?: string;
  blocks?: boolean;
  onSearchReady?: (addon: SearchAddon) => void;
  onExit?: (code: number) => void;
  onCwd?: (cwd: string) => void;
};

export function useTerminalSession({
  leafId,
  container,
  visible,
  focused = true,
  covered = false,
  initialCwd,
  blocks = false,
  onSearchReady,
  onExit,
  onCwd,
}: Options) {
  const cbRef = useRef({ onSearchReady, onExit, onCwd });
  cbRef.current = { onSearchReady, onExit, onCwd };

  // initialCwd seeds the first PTY spawn only. It must NOT be an effect dep:
  // OSC 7 updates the leaf cwd on every `cd`, and re-running the bind effect
  // would detach/rebind the renderer slot (disposing block markers) on each cd.
  const initialCwdRef = useRef(initialCwd);
  initialCwdRef.current = initialCwd;

  useEffect(() => {
    let cancelled = false;
    const s = ensureSession(leafId, initialCwdRef.current, blocks);
    s.ready.then(() => {
      if (cancelled || s.disposed) return;
      const node = container.current;
      if (!node) return;
      attachSession(leafId, node, {
        onSearchReady: (a) => cbRef.current.onSearchReady?.(a),
        onExit: (c) => cbRef.current.onExit?.(c),
        onCwd: (c) => cbRef.current.onCwd?.(c),
      });
      if (
        s.visibleNow &&
        s.focusedNow &&
        !s.blocks &&
        shownTerminalMayTakeFocus()
      ) {
        focusSlot(leafId);
      }
    });
    return () => {
      cancelled = true;
      detachSession(leafId);
    };
  }, [leafId, container, blocks]);

  const [blockMode, setBlockMode] = useState<BlockMode>("prompt");
  useEffect(() => {
    if (!blocks) return;
    const s = ensureSession(leafId, initialCwdRef.current, blocks);
    setBlockMode(s.blockMode);
    const cb = () => setBlockMode(sessions.get(leafId)?.blockMode ?? "prompt");
    s.blockListeners.add(cb);
    return () => {
      s.blockListeners.delete(cb);
    };
  }, [leafId, blocks]);

  const { fontFamily, fontWeight, fontSize } = useTerminalFont();
  const zoomLevel = usePreferencesStore((p) => p.zoomLevel);
  useLayoutEffect(() => {
    applyTerminalFont({
      fontFamily,
      fontWeight,
      fontSize: Math.max(4, Math.round(fontSize * zoomLevel)),
    });
  }, [fontFamily, fontWeight, fontSize, zoomLevel]);

  const letterSpacing = usePreferencesStore((p) => p.terminalLetterSpacing);
  useEffect(() => {
    applyLetterSpacing(letterSpacing);
  }, [letterSpacing]);

  const scrollback = usePreferencesStore((p) => p.terminalScrollback);
  useEffect(() => {
    applyScrollback(scrollback);
  }, [scrollback]);

  const webglPref = usePreferencesStore((p) => p.terminalWebglEnabled);
  useEffect(() => {
    applyWebglPreference(webglPref);
  }, [webglPref]);

  const cursorBlink = usePreferencesStore((p) => p.terminalCursorBlink);
  useEffect(() => {
    applyCursorBlink(cursorBlink);
  }, [cursorBlink]);

  const cursorStyle = usePreferencesStore((p) => p.terminalCursorStyle);
  useEffect(() => {
    applyCursorStyle(cursorStyle);
  }, [cursorStyle]);

  const bgActive = usePreferencesStore(
    (p) => p.backgroundKind === "image" && !!p.backgroundImageId,
  );
  useEffect(() => {
    applyBackgroundActive(bgActive);
  }, [bgActive]);

  // Before the terminal is bound below, so its first fit knows.
  useEffect(() => {
    const s = sessions.get(leafId);
    if (!s || s.coveredNow === covered) return;
    s.coveredNow = covered;
    refitLeafSlot(leafId);
  }, [leafId, covered]);

  useEffect(() => {
    const s = sessions.get(leafId);
    if (!s) return;
    s.visibleNow = visible;
    s.focusedNow = focused;
    if (visible) {
      cancelHiddenRelease(s);
      if (s.container && !s.hasSlot) bindLeafToSlot(leafId, s);
      else if (s.hasSlot) refreshLeafSlot(leafId);
      setSlotFocused(leafId, focused);
      if (focused && !blocks && shownTerminalMayTakeFocus()) focusSlot(leafId);
    } else if (s.hasSlot) {
      // Always park first (keeps the grid live, pauses rendering); release
      // only after confirming nothing owns the terminal. Sync signals (OSC
      // 133, agent detect) short-circuit; the async foreground-process check
      // covers shells without integration.
      parkLeafSlot(leafId);
      if (!s.blocks && !isLeafAltScreen(leafId) && !leafBusy(s)) {
        void releaseIfIdle(leafId, s);
      }
    }
  }, [leafId, visible, focused, blocks]);

  const write = useCallback(
    (data: string) => {
      const s = sessions.get(leafId);
      if (!s || s.shellExited) return;
      // Text Anbo types for the user at their own word (cd to a folder).
      notifyTerminalInput(leafId, data, "user");
      if (s.pty) sendToPty(leafId, s, data);
      else queuePendingInput(s, data);
    },
    [leafId],
  );

  const focus = useCallback(() => focusSlot(leafId), [leafId]);

  const getBuffer = useCallback(
    (maxLines = 200): string | null => readTerminalBuffer(leafId, maxLines),
    [leafId],
  );

  const getSelection = useCallback((): string | null => {
    const slot = getSlotForLeaf(leafId);
    const sel = slot?.term.getSelection() ?? "";
    return sel.length > 0 ? sel : null;
  }, [leafId]);

  const applyTheme = useCallback(() => {
    applyPoolTheme();
  }, []);

  const selectBlockAt = useCallback(
    (clientY: number) =>
      sessions.get(leafId)?.blockDecorations?.selectBlockAt(clientY),
    [leafId],
  );

  const readBlockId = useCallback(
    (id: string) =>
      sessions.get(leafId)?.blockDecorations?.readById(id) ?? null,
    [leafId],
  );

  const subscribeBlocks = useCallback(
    (cb: () => void) => {
      let set = blockViewportListeners.get(leafId);
      if (!set) {
        set = new Set();
        blockViewportListeners.set(leafId, set);
      }
      set.add(cb);
      return () => {
        const live = blockViewportListeners.get(leafId);
        live?.delete(cb);
        if (live && live.size === 0) blockViewportListeners.delete(leafId);
      };
    },
    [leafId],
  );

  const visibleBlocks = useCallback(
    (): VisibleBlocks =>
      sessions.get(leafId)?.blockDecorations?.visibleBlocks() ?? {
        blocks: [],
        sticky: null,
      },
    [leafId],
  );

  const searchBlock = useCallback(
    (id: string, query: string) =>
      sessions.get(leafId)?.blockDecorations?.searchBlock(id, query) ?? [],
    [leafId],
  );

  const revealMatch = useCallback(
    (m: BlockMatch) => sessions.get(leafId)?.blockDecorations?.revealMatch(m),
    [leafId],
  );

  const clearSearch = useCallback(
    () => sessions.get(leafId)?.blockDecorations?.clearSearch(),
    [leafId],
  );

  return useMemo(
    () => ({
      write,
      focus,
      getBuffer,
      getSelection,
      applyTheme,
      blockMode,
      selectBlockAt,
      readBlockId,
      subscribeBlocks,
      visibleBlocks,
      searchBlock,
      revealMatch,
      clearSearch,
    }),
    [
      write,
      focus,
      getBuffer,
      getSelection,
      applyTheme,
      blockMode,
      selectBlockAt,
      readBlockId,
      subscribeBlocks,
      visibleBlocks,
      searchBlock,
      revealMatch,
      clearSearch,
    ],
  );
}

function terminalDebugStats() {
  const liveSessions = [...sessions.entries()].map(([leafId, s]) => ({
    leafId,
    pty: !!s.pty,
    visible: s.visibleNow,
    focused: s.focusedNow,
    hasSlot: s.hasSlot,
    ringBytes: s.dormantRing.byteLength(),
    snapshotLen: s.snapshot?.length ?? 0,
    shellExited: s.shellExited,
  }));
  const ringTotal = liveSessions.reduce((n, s) => n + s.ringBytes, 0);
  const snapshotTotal = liveSessions.reduce((n, s) => n + s.snapshotLen, 0);
  const slots = poolSlotStats();
  return {
    poolSize: poolSize(),
    webglContexts: slots.filter((s) => s.webgl).length,
    idleSlots: slots.filter((s) => s.leafId === null).length,
    slots,
    sessionCount: liveSessions.length,
    sessions: liveSessions,
    ringBytesTotal: ringTotal,
    snapshotCharsTotal: snapshotTotal,
    domCanvases: document.querySelectorAll("canvas").length,
    domScreens: document.querySelectorAll(".xterm-screen").length,
    domRows: document.querySelectorAll(".xterm-rows > div").length,
    jsHeapBytes:
      (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
        ?.usedJSHeapSize ?? null,
  };
}

if (import.meta.env?.DEV && typeof window !== "undefined") {
  (window as unknown as { __anboTerm?: unknown }).__anboTerm =
    terminalDebugStats;
}

// The Threads view reaches the sessions through this, so the remote page
// can put its own in their place (round 180).
setTerminalBridge({
  readTerminalScreen,
  readPromptGhost,
  writeToSession,
  ptyIdForLeaf,
  spawnError: (leafId) => sessions.get(leafId)?.spawnError ?? null,
  retryShellStart,
  terminalUsedHere,
});
