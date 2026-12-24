import { resolveFontFamily } from "@/lib/fonts";
import {
  isWindowPresentationBlocked,
  subscribeWindowPresentation,
} from "@/lib/windowPresentation";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { TerminalCursorStyle } from "@/modules/settings/store";
import { buildTerminalTheme } from "@/styles/terminalTheme";
import { openLink } from "@/modules/browser/openLink";
import { findUrlAt } from "./terminalLinks";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { type FontWeight, Terminal } from "@xterm/xterm";
import { shouldCursorBlink } from "./cursorBlink";
import { shownTerminalMayTakeFocus } from "./focusGuard";
import { terminalReadlineSequence } from "./keymap";
import { coveredSize, heldScale } from "./ptySize";
import { shouldRepairWebglFrame } from "./rendererRepairPolicy";
import { shouldShowTerminalScrollbar } from "./scrollbarVisibility";
import {
  readTerminalClipboard,
  writeTerminalClipboard,
} from "./terminalClipboard";
import {
  ctrlVPasteAction,
  pasteIntoTerminal,
  textPasteAction,
} from "./terminalPaste";
import {
  chooseTerminalBuffer,
  liveBufferLimit,
  WEBGL_CONTEXT_LIMIT,
} from "./rendererCapacity";

const FIT_DEBOUNCE_MS = 8;
const PTY_RESIZE_DEBOUNCE_MS = 256;
const SNAPSHOT_SCROLLBACK_CAP = 5_000;
// xterm and FitAddon fall back to a 14px gutter when this is missing or zero.
// Reserve one layout pixel, then let CSS paint the wider thumb as an overlay.
// Alternate-screen TUIs therefore do not keep an empty scrollbar gutter.
const TERMINAL_SCROLLBAR_LAYOUT_WIDTH = 1;

export type SlotAdapter = {
  resolveLeaf(leafId: number): LeafBridge | null;
  evictLeaf(leafId: number): void;
  isLeafFocused(leafId: number): boolean;
  isLeafBlocks(leafId: number): boolean;
  isLeafBusy(leafId: number): boolean;
  isLeafVisible(leafId: number): boolean;
  /** Its agent's thread is shown over the terminal. */
  isLeafCovered(leafId: number): boolean;
  storeSnapshot(leafId: number, out: SerializeOutput): void;
};

type LeafBridge = {
  writeToPty(data: string): void;
  resizePty(cols: number, rows: number): void;
  // Force a SIGWINCH on the underlying PTY at the given dims. Implemented
  // as a +1 row / restore bump because the Linux kernel suppresses winsize
  // ioctls that don't actually change the size. Used to make alt-screen
  // TUIs repaint from scratch after they were dormant.
  kickPty(cols: number, rows: number): void;
  /** The size another screen gave the PTY, which this one follows. */
  heldSize(): { cols: number; rows: number } | null;
  /** The user clicked or tapped the terminal here: this screen gives the
   *  PTY its size again. Focus alone does not, as Anbo moves it itself. */
  used(): void;
};

export type Slot = {
  readonly id: number;
  readonly term: Terminal;
  readonly fitAddon: FitAddon;
  readonly searchAddon: SearchAddon;
  readonly serializeAddon: SerializeAddon;
  readonly host: HTMLDivElement;
  webglAddon: WebglAddon | null;
  webglCanvases: HTMLCanvasElement[];
  currentLeafId: number | null;
  // Leaf whose buffer this slot still holds intact after release; serialized
  // only if another leaf steals the slot.
  retainedLeafId: number | null;
  parked: boolean;
  pendingWrites: number;
  oscDisposers: (() => void)[];
  observer: ResizeObserver | null;
  fitTimer: ReturnType<typeof setTimeout> | null;
  ptyTimer: ReturnType<typeof setTimeout> | null;
  webglReapTimer: ReturnType<typeof setTimeout> | null;
  slotReapTimer: ReturnType<typeof setTimeout> | null;
  unhideRaf: number | null;
  revealRepairRaf: number | null;
  frameRepairTimer: ReturnType<typeof setTimeout> | null;
  settledFitRaf: number | null;
  lastCols: number;
  lastRows: number;
  lastW: number;
  lastH: number;
  lastUsedAt: number;
};

const slots: Slot[] = [];
// Resizes of each grid. A resize re-wraps the rows, and one there and back
// between two reads leaves the same width but other rows (round 66, R66-6).
const gridResizes = new WeakMap<Terminal, number>();
let nextSlotId = 0;
let recyclerEl: HTMLDivElement | null = null;
let adapter: SlotAdapter | null = null;
let configuredFont: RendererFont | null = null;

// Glyphs are drawn on a canvas and kept in a texture atlas shared by every
// terminal. A glyph drawn while its font face is not available is drawn with
// the fallback face and stays that way: the atlas never hears that the real
// face has arrived, so only cells drawn afresh (a selection, new output) come
// out right. Two guards. Whenever the document finishes loading fonts, drop
// the cached glyphs and repaint. And each time a renderer is attached, ask
// for the terminal font, so a face that is declared but not loaded (the dev
// server re-declares them on every stylesheet edit) is fetched rather than
// silently substituted — the fetch ends in the same loadingdone event.
function refreshGlyphsAfterFontLoad(): void {
  for (const slot of slots) {
    if (slot.currentLeafId === null || slot.parked) continue;
    try {
      slot.term.clearTextureAtlas();
      slot.term.refresh(0, slot.term.rows - 1);
    } catch {}
  }
}

function requestTerminalFont(term: Terminal): void {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts?.load) return;
  const { fontFamily, fontSize, fontWeight } = term.options;
  if (!fontFamily) return;
  void fonts
    .load(`${fontWeight ?? 400} ${fontSize ?? 14}px ${fontFamily}`)
    .catch(() => {});
}

if (typeof document !== "undefined" && document.fonts?.addEventListener) {
  document.fonts.addEventListener("loadingdone", refreshGlyphsAfterFontLoad);
}

type RendererFont = {
  fontFamily: string;
  fontWeight: string;
  fontSize: number;
};

let windowActive =
  typeof document === "undefined" || (!document.hidden && document.hasFocus());
let windowActivityBound = false;
let cursorBlinkEnabled = false;

function bindWindowActivityListeners(): void {
  if (windowActivityBound || typeof window === "undefined") return;
  windowActivityBound = true;
  const sync = () => setWindowActive(!document.hidden && document.hasFocus());
  window.addEventListener("focus", sync);
  window.addEventListener("blur", sync);
  document.addEventListener("visibilitychange", sync);
  subscribeWindowPresentation((next) => {
    if (next !== "ready") return;
    queueMicrotask(restoreVisibleSlotsAfterWindowRestore);
  });
}

function canFitTerminal(container: HTMLElement): boolean {
  return (
    !isWindowPresentationBlocked() &&
    container.clientWidth >= 2 &&
    container.clientHeight >= 2
  );
}

/** Whether a terminal's pane can be measured. */
export function canFitSlot(slot: Slot): boolean {
  const pane = slot.host.parentElement;
  return !!pane && canFitTerminal(pane);
}

/** Whether its pane is one a prompt can be read in. A minimized window is
 *  about 160 by 28 pixels, and a pane laid out in it would be too. */
export function slotPaneIsReadable(slot: Slot): boolean {
  const pane = slot.host.parentElement;
  return (
    canFitSlot(slot) &&
    !!pane &&
    pane.clientWidth >= 160 &&
    pane.clientHeight >= 100
  );
}

function restoreVisibleSlotsAfterWindowRestore(): void {
  refitVisibleSlots(true);
}

function scheduleSettledSlotFit(slot: Slot): void {
  // A parked terminal still parses its output, and every write landed here;
  // it cannot be fitted while hidden and is refitted when it is shown.
  if (
    slot.settledFitRaf !== null ||
    slot.parked ||
    isWindowPresentationBlocked()
  )
    return;
  const proposed = slot.fitAddon.proposeDimensions();
  if (
    !proposed ||
    (proposed.cols === slot.term.cols && proposed.rows === slot.term.rows)
  ) {
    return;
  }
  slot.settledFitRaf = requestAnimationFrame(() => {
    slot.settledFitRaf = null;
    const leafId = slot.currentLeafId;
    const container = slot.host.parentElement;
    if (
      leafId === null ||
      slot.parked ||
      !container ||
      !canFitTerminal(container) ||
      !adapter?.isLeafVisible(leafId)
    ) {
      return;
    }
    const next = slot.fitAddon.proposeDimensions();
    if (
      !next ||
      (next.cols === slot.term.cols && next.rows === slot.term.rows)
    ) {
      return;
    }
    slot.fitAddon.fit();
    scheduleWebglFrameRepair(slot, leafId);
    slot.lastW = container.clientWidth;
    slot.lastH = container.clientHeight;
    slot.lastCols = slot.term.cols;
    slot.lastRows = slot.term.rows;
    adapter.resolveLeaf(leafId)?.resizePty(slot.lastCols, slot.lastRows);
  });
}

function refitVisibleSlots(windowRestored: boolean): void {
  if (isWindowPresentationBlocked()) return;
  for (const slot of slots) {
    const leafId = slot.currentLeafId;
    const container = slot.host.parentElement;
    if (
      leafId === null ||
      slot.parked ||
      !container ||
      !canFitTerminal(container) ||
      !adapter?.isLeafVisible(leafId)
    ) {
      continue;
    }
    const previousFrame = {
      width: slot.lastW,
      height: slot.lastH,
      cols: slot.lastCols,
      rows: slot.lastRows,
    };
    const width = container.clientWidth;
    const height = container.clientHeight;
    slot.fitAddon.fit();
    if (
      shouldRepairWebglFrame(
        previousFrame,
        { width, height, cols: slot.term.cols, rows: slot.term.rows },
        windowRestored,
      )
    ) {
      scheduleWebglFrameRepair(slot, leafId);
    }
    slot.lastW = width;
    slot.lastH = height;
    if (windowRestored) {
      // The output was parsed while the window was down, so the buffer is
      // whole and only the picture needs repairing. A size change makes the
      // shell or TUI draw again, and a shell leaves its old prompt in the
      // scrollback each time, so the PTY hears one only when the grid changed.
      syncPtySize(slot, leafId);
    } else {
      slot.lastCols = slot.term.cols;
      slot.lastRows = slot.term.rows;
      adapter.resolveLeaf(leafId)?.resizePty(slot.lastCols, slot.lastRows);
    }
    repaintSlot(slot);
  }
}

export function refitVisibleTerminalSlots(): void {
  refitVisibleSlots(false);
}

function setWindowActive(active: boolean): void {
  if (windowActive === active) return;
  windowActive = active;
  for (const slot of slots) {
    if (slot.currentLeafId === null) continue;
    applyCursorBlinkOnSlot(
      slot,
      adapter?.isLeafFocused(slot.currentLeafId) ?? false,
    );
  }
}

export function configureRendererPool(a: SlotAdapter): void {
  adapter = a;
  bindWindowActivityListeners();
}

export function poolSize(): number {
  return slots.length;
}

/** How many live buffers the pool may hold with the scrollback set now. */
export function currentLiveBufferLimit(): number {
  return liveBufferLimit(usePreferencesStore.getState().terminalScrollback);
}

export type LiveBufferLeaf = {
  leafId: number;
  visible: boolean;
  altScreen: boolean;
};

/** The leaf each live buffer serves, for a notice that says who holds the
 *  pool when it is full. */
export function liveBufferLeaves(): LiveBufferLeaf[] {
  return slots.flatMap((s) => {
    const leafId = s.currentLeafId ?? s.retainedLeafId;
    if (leafId === null) return [];
    return [
      {
        leafId,
        visible:
          s.currentLeafId !== null &&
          (adapter?.isLeafVisible(s.currentLeafId) ?? false),
        altScreen: isAltScreen(s),
      },
    ];
  });
}

export type PoolSlotStat = {
  id: number;
  leafId: number | null;
  retainedLeafId: number | null;
  parked: boolean;
  protected: boolean;
  pendingWrites: number;
  cols: number;
  rows: number;
  bufferLines: number;
  webgl: boolean;
  canvases: number;
};

export function poolSlotStats(): PoolSlotStat[] {
  return slots.map((s) => ({
    id: s.id,
    leafId: s.currentLeafId,
    retainedLeafId: s.retainedLeafId,
    parked: s.parked,
    protected: protectedBuffer(s),
    pendingWrites: s.pendingWrites,
    cols: s.term.cols,
    rows: s.term.rows,
    bufferLines: s.term.buffer.active.length,
    webgl: !!s.webglAddon,
    canvases: s.webglCanvases.length,
  }));
}

// Bracketed paste via xterm, so an app that enabled it (Claude Code) treats a
// dropped path as a real paste while a plain shell gets the literal text.
export function pasteIntoLeaf(leafId: number, text: string): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  return pasteIntoTerminal(slot?.term ?? null, text);
}

function getRecycler(): HTMLDivElement {
  if (recyclerEl?.isConnected) return recyclerEl;
  const el = document.createElement("div");
  el.setAttribute("data-anbo-recycler", "");
  el.style.cssText =
    "position:fixed;left:-99999px;top:-99999px;width:1024px;height:768px;overflow:hidden;pointer-events:none;contain:strict;";
  document.body.appendChild(el);
  recyclerEl = el;
  return el;
}

const MCR_BG_ACTIVE = 4.5;
const MCR_BG_INACTIVE = 1;

function bgActive(
  prefs: ReturnType<typeof usePreferencesStore.getState>,
): boolean {
  return prefs.backgroundKind === "image" && !!prefs.backgroundImageId;
}

function termOptions() {
  const prefs = usePreferencesStore.getState();
  const font = configuredFont ?? {
    fontFamily: resolveFontFamily(prefs.terminalFontFamily),
    fontWeight: prefs.terminalFontWeight,
    fontSize: Math.max(4, Math.round(prefs.terminalFontSize * prefs.zoomLevel)),
  };
  return {
    fontFamily: font.fontFamily,
    fontWeight: font.fontWeight as FontWeight,
    letterSpacing: prefs.terminalLetterSpacing,
    fontSize: font.fontSize,
    theme: buildTerminalTheme(),
    cursorBlink: false,
    cursorStyle: prefs.terminalCursorStyle,
    cursorInactiveStyle: "outline" as const,
    scrollback: prefs.terminalScrollback,
    overviewRuler: { width: TERMINAL_SCROLLBAR_LAYOUT_WIDTH },
    allowProposedApi: true,
    minimumContrastRatio: bgActive(prefs) ? MCR_BG_ACTIVE : MCR_BG_INACTIVE,
  };
}

export function applyBackgroundActive(active: boolean): void {
  const value = active ? MCR_BG_ACTIVE : MCR_BG_INACTIVE;
  for (const slot of slots) {
    if (slot.term.options.minimumContrastRatio === value) continue;
    slot.term.options.minimumContrastRatio = value;
  }
}

/**
 * Open a link on Ctrl+click (Cmd on macOS), reading the URL out of the buffer
 * rather than through xterm's link layer.
 *
 * A program that turns on mouse reporting takes the mouse from the terminal,
 * so an agent's links are underlined and dead to a plain click. This listens in
 * the capture phase, before the event can be forwarded to that program, and
 * only acts when the modifier is held so ordinary clicks still reach the app.
 */
function attachModifierLinkClick(term: Terminal, host: HTMLElement): void {
  host.addEventListener(
    "mousedown",
    (event) => {
      if (event.button !== 0) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      // `.xterm-screen` is the cell grid; falling back to the terminal element
      // keeps this working rather than silently doing nothing if that class
      // ever moves.
      const screen =
        host.querySelector<HTMLElement>(".xterm-screen") ?? term.element;
      if (!screen) return;
      const rect = screen.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const column = Math.floor(
        ((event.clientX - rect.left) / rect.width) * term.cols,
      );
      const row = Math.floor(
        ((event.clientY - rect.top) / rect.height) * term.rows,
      );
      if (column < 0 || row < 0 || column >= term.cols || row >= term.rows) {
        return;
      }
      const buffer = term.buffer.active;
      // A URL long enough to wrap is spread over several buffer rows, so walk
      // back to where the logical line started and count the column from there.
      let index = buffer.viewportY + row;
      let offset = 0;
      while (index > 0 && buffer.getLine(index)?.isWrapped) {
        index -= 1;
        offset += term.cols;
      }
      let text = "";
      for (let cursor = index; cursor <= buffer.viewportY + row; cursor += 1) {
        text += buffer.getLine(cursor)?.translateToString(false) ?? "";
      }
      const url = findUrlAt(text, offset + column);
      if (!url) return;
      // Claim the click so the program underneath never sees it.
      event.preventDefault();
      event.stopPropagation();
      void openLink(url).catch(console.error);
    },
    true,
  );
}

function createSlot(): Slot {
  const term = new Terminal(termOptions());
  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  const serializeAddon = new SerializeAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);
  term.loadAddon(serializeAddon);
  term.loadAddon(
    new WebLinksAddon((_e, uri) => openLink(uri).catch(console.error)),
  );

  const host = document.createElement("div");
  host.style.cssText = "width:100%;height:100%;";
  host.setAttribute("data-anbo-slot", String(slots.length));
  getRecycler().appendChild(host);
  term.open(host);
  attachModifierLinkClick(term, host);
  // A PTY another screen sizes (round 186) is drawn at its size: the fit
  // waits until this screen is used again.
  const heldSize = () =>
    slot.currentLeafId === null
      ? null
      : (adapter?.resolveLeaf(slot.currentLeafId)?.heldSize() ?? null);
  const fitPane = fitAddon.fit.bind(fitAddon);
  const propose = fitAddon.proposeDimensions.bind(fitAddon);
  const screen = host.querySelector<HTMLElement>(".xterm-screen");
  let scale = 1;
  const drawAt = (next: number) => {
    if (next === scale) return;
    scale = next;
    host.style.width = host.style.height = `${100 / next}%`;
    host.style.transform = next === 1 ? "" : `scale(${next})`;
    host.style.transformOrigin = "0 0";
  };
  fitAddon.proposeDimensions = () => {
    const held = heldSize();
    if (held) return held;
    const pane = propose();
    return pane &&
      slot.currentLeafId !== null &&
      adapter?.isLeafCovered(slot.currentLeafId)
      ? coveredSize(pane)
      : pane;
  };
  fitAddon.fit = () => {
    const size = heldSize();
    if (!size) {
      drawAt(1);
      fitPane();
      return;
    }
    if (term.cols !== size.cols || term.rows !== size.rows) {
      term.resize(size.cols, size.rows);
    }
    const pane = host.parentElement;
    if (pane && screen) drawAt(heldScale(pane, screen));
  };
  // xterm gives its screen the new size a moment after a resize.
  if (screen) {
    new ResizeObserver(() => {
      if (heldSize()) fitAddon.fit();
    }).observe(screen);
  }
  // Pressed or focused is used. In the capture phase, so before xterm reports
  // the focus: only the screen in use may (ptySize.ts).
  const used = () => {
    if (!ownFocus && slot.currentLeafId !== null) {
      adapter?.resolveLeaf(slot.currentLeafId)?.used();
    }
  };
  host.addEventListener(
    "pointerdown",
    (event) => {
      const smaller = scale !== 1;
      used();
      // What was pressed is elsewhere at this screen's size: the first press
      // only brings the terminal here, and the program hears none of it.
      if (smaller && scale === 1) {
        event.preventDefault();
        term.focus();
      }
    },
    true,
  );
  host.addEventListener("focus", used, true);

  const slot: Slot = {
    id: nextSlotId++,
    term,
    fitAddon,
    searchAddon,
    serializeAddon,
    host,
    webglAddon: null,
    webglCanvases: [],
    currentLeafId: null,
    retainedLeafId: null,
    parked: false,
    pendingWrites: 0,
    oscDisposers: [],
    observer: null,
    fitTimer: null,
    ptyTimer: null,
    webglReapTimer: null,
    slotReapTimer: null,
    unhideRaf: null,
    revealRepairRaf: null,
    frameRepairTimer: null,
    settledFitRaf: null,
    lastCols: term.cols,
    lastRows: term.rows,
    lastW: 0,
    lastH: 0,
    lastUsedAt: 0,
  };

  const syncTerminalLayout = () => {
    const scrollable = String(shouldShowTerminalScrollbar(term.buffer.active));
    if (host.dataset.anboTerminalScrollable !== scrollable) {
      host.dataset.anboTerminalScrollable = scrollable;
    }
    scheduleSettledSlotFit(slot);
  };
  term.buffer.onBufferChange(syncTerminalLayout);
  term.onRender(syncTerminalLayout);
  term.onScroll(syncTerminalLayout);
  term.onWriteParsed(syncTerminalLayout);
  term.onResize(syncTerminalLayout);
  term.onResize(() => gridResizes.set(term, (gridResizes.get(term) ?? 0) + 1));
  syncTerminalLayout();

  term.attachCustomKeyEventHandler((event) => {
    // During IME composition the browser is assembling a multi-keystroke
    // character (Chinese pinyin → hanzi, Korean jamo → syllable, etc.).
    // Raw keydown events — including the Enter that commits a candidate —
    // must NOT be forwarded to the PTY; xterm will receive the final
    // composed string through its own compositionend handler instead.
    // keyCode 229 ("Process") is what Chromium reports for every key
    // pressed inside an active IME session when isComposing is not yet set.
    if (event.isComposing || event.keyCode === 229) return false;

    const leafId = slot.currentLeafId;
    if (leafId === null) return false;
    const bridge = adapter?.resolveLeaf(leafId);
    if (!bridge) return true;
    const readlineSequence = terminalReadlineSequence(event, {
      isMac: IS_MAC,
      isAlternateScreen: isAltScreen(slot),
    });
    if (readlineSequence) {
      event.preventDefault();
      if (event.type === "keydown") bridge.writeToPty(readlineSequence);
      return false;
    }
    if (isShiftEnter(event)) {
      event.preventDefault();
      if (event.type === "keydown") bridge.writeToPty("\x1b\r");
      return false;
    }
    if (isTerminalCopy(event)) {
      if (event.type === "keydown" && slot.term.hasSelection()) {
        const sel = slot.term.getSelection();
        if (sel) void writeTerminalClipboard(sel);
      }
      event.preventDefault();
      return false;
    }
    // Ctrl+V on Windows pastes, as Windows Terminal does, instead of sending
    // ^V that each program reads its own way (see ctrlVPasteAction).
    const paste = isTerminalPaste(event)
      ? "text"
      : isWindowsCtrlV(event)
        ? "ctrlv"
        : null;
    if (paste) {
      if (event.type === "keydown") pasteClipboard(slot, paste);
      event.preventDefault();
      return false;
    }
    return true;
  });

  term.onData((data) => {
    const leafId = slot.currentLeafId;
    if (leafId === null) return;
    adapter?.resolveLeaf(leafId)?.writeToPty(data);
  });

  // The context menu's Paste and Shift+Insert read the clipboard through
  // Chromium, which gives up after a few milliseconds while another program
  // holds it and pastes nothing. Such an empty paste is read again natively.
  if (IS_WINDOWS) {
    host.addEventListener(
      "paste",
      (event) => {
        if (event.clipboardData?.getData("text/plain")) return;
        event.preventDefault();
        event.stopPropagation();
        pasteClipboard(slot, "text");
      },
      true,
    );
  }

  slots.push(slot);
  return slot;
}

type PickResult = { slot: Slot; previousLeafId: number | null };

function isAltScreen(s: Slot): boolean {
  try {
    return s.term.buffer.active.type === "alternate";
  } catch {
    return false;
  }
}

function protectedBuffer(s: Slot): boolean {
  const leafId = s.currentLeafId ?? s.retainedLeafId;
  return (
    // Bound hidden leaves have not yet passed the asynchronous foreground-job
    // check. Treating an absent OSC marker as "idle" can steal a running shell
    // or a freshly submitted agent before its first output is parsed.
    s.currentLeafId !== null ||
    s.pendingWrites > 0 ||
    isAltScreen(s) ||
    (leafId !== null && (adapter?.isLeafBusy(leafId) ?? true))
  );
}

function pickSlotFor(leafId: number): PickResult | null {
  const choice = chooseTerminalBuffer(
    slots.map((s) => ({
      leafId: s.currentLeafId,
      retainedLeafId: s.retainedLeafId,
      protected: protectedBuffer(s),
      visible:
        s.currentLeafId !== null &&
        (adapter?.isLeafVisible(s.currentLeafId) ?? false),
      lastUsedAt: s.lastUsedAt,
    })),
    leafId,
    currentLiveBufferLimit(),
  );
  if (choice === "full") return null;
  if (choice === "create") return { slot: createSlot(), previousLeafId: null };
  const slot = slots[choice];
  return { slot, previousLeafId: slot.currentLeafId };
}

export type AcquireParams = {
  leafId: number;
  container: HTMLDivElement;
  snapshot: string | null;
  // True if the slot was in alt-screen mode (TUI like vim, htop, dofek)
  // at the time it was released. When set, bindSlot skips ring replay
  // and kicks SIGWINCH so the TUI repaints from scratch.
  altScreen: boolean;
  drainRing: (write: (bytes: Uint8Array) => void) => void;
  shellExited: boolean;
  searchQuery: string | null;
  cols: number;
  rows: number;
  registerOsc: (term: Terminal) => (() => void)[];
  onSearchReady: (addon: SearchAddon) => void;
};

export function acquireSlot(params: AcquireParams): Slot | null {
  const existing = slots.find((s) => s.currentLeafId === params.leafId);
  if (existing) {
    rewireSlot(existing, params);
    return existing;
  }

  const pick = pickSlotFor(params.leafId);
  if (!pick) return null;
  if (pick.previousLeafId !== null) {
    adapter?.evictLeaf(pick.previousLeafId);
  }
  if (
    pick.slot.currentLeafId !== null &&
    pick.slot.currentLeafId !== params.leafId
  ) {
    detachSlotFromLeaf(pick.slot, false);
  }
  if (
    pick.slot.retainedLeafId !== null &&
    pick.slot.retainedLeafId !== params.leafId
  ) {
    adapter?.storeSnapshot(pick.slot.retainedLeafId, serializeSlot(pick.slot));
    discardRetention(pick.slot);
  }
  bindSlot(pick.slot, params);
  return pick.slot;
}

function discardRetention(slot: Slot): void {
  slot.retainedLeafId = null;
  for (const d of slot.oscDisposers) {
    try {
      d();
    } catch {}
  }
  slot.oscDisposers = [];
}

function bindSlot(slot: Slot, p: AcquireParams): void {
  const fast = slot.retainedLeafId === p.leafId;
  const wasParked = slot.parked;
  const stale =
    !slot.webglAddon ||
    slot.parked ||
    performance.now() - slot.lastUsedAt > SLOT_STALE_MS;
  const hadWebgl = !!slot.webglAddon;
  slot.retainedLeafId = null;
  slot.currentLeafId = p.leafId;
  slot.lastUsedAt = performance.now();

  cancelPendingUnhide(slot);
  cancelRevealRepair(slot);
  cancelWebglReap(slot);
  cancelSlotReap(slot);
  unparkSlotHost(slot);
  if (!fast) {
    slot.host.style.visibility = "hidden";
    if (hadWebgl) disposeSlotWebgl(slot);
  }

  if (slot.host.parentNode !== p.container) {
    p.container.appendChild(slot.host);
  }

  slot.term.options.disableStdin = p.shellExited;

  if (!fast) {
    slot.term.clear();
    slot.term.reset();

    for (const d of slot.oscDisposers) {
      try {
        d();
      } catch {}
    }
    slot.oscDisposers = p.registerOsc(slot.term);

    if (
      p.cols > 0 &&
      p.rows > 0 &&
      (slot.term.cols !== p.cols || slot.term.rows !== p.rows)
    ) {
      slot.term.resize(p.cols, p.rows);
    }

    if (p.snapshot) {
      try {
        writeSlot(slot, p.snapshot);
      } catch (e) {
        console.warn("[anbo] snapshot replay failed:", e);
      }
    }
    if (p.altScreen) {
      // TUI output is incremental cursor-positioned updates that can't be
      // replayed on top of a stale snapshot; the SIGWINCH kick below makes
      // the TUI redraw from scratch instead.
      p.drainRing(() => {});
    } else {
      p.drainRing((bytes) => writeSlot(slot, bytes));
    }
    try {
      writeSlot(slot, "\x1b[?25h");
    } catch {}
  } else {
    // The ring holds what the PTY wrote for its own width: parse it there.
    if (
      p.cols > 0 &&
      p.rows > 0 &&
      (slot.term.cols !== p.cols || slot.term.rows !== p.rows)
    ) {
      slot.term.resize(p.cols, p.rows);
    }
    p.drainRing((bytes) => writeSlot(slot, bytes));
  }

  setupResizeObserver(slot, p);
  // A leaf that is not shown has no box of its own: its hidden host takes the
  // shown workspace's dock size, so fitting there resized the PTY (and the grid
  // parsing it) to another workspace's pane on every bind. ConPTY then drew at
  // one width while xterm wrapped at another, and every TUI redrew. It keeps
  // its PTY's size until it shows; the reveal paths fit it to its pane then.
  if (adapter?.isLeafVisible(p.leafId) && canFitTerminal(p.container)) {
    slot.fitAddon.fit();
  }
  slot.lastCols = slot.term.cols;
  slot.lastRows = slot.term.rows;
  slot.lastW = p.container.clientWidth;
  slot.lastH = p.container.clientHeight;
  if (slot.lastCols !== p.cols || slot.lastRows !== p.rows) {
    // resizePty updates session.cols/rows + pty backend; no separate scope call.
    adapter?.resolveLeaf(p.leafId)?.resizePty(slot.lastCols, slot.lastRows);
  }
  if (!fast && p.searchQuery) {
    try {
      slot.searchAddon.findNext(p.searchQuery);
    } catch {}
  }

  applyCursorBlinkOnSlot(slot, adapter?.isLeafFocused(p.leafId) ?? false);

  if (!fast && p.altScreen && !p.shellExited) {
    adapter?.resolveLeaf(p.leafId)?.kickPty(slot.term.cols, slot.term.rows);
  }

  if (fast) {
    if (stale) {
      if (!slot.webglAddon) attachWebgl(slot);
      repaintSlot(slot);
    }
    if (shownLeafMayTakeFocus(p.leafId)) slot.term.focus();
    if (wasParked) scheduleRevealRepair(slot, p.leafId);
  } else {
    scheduleUnhide(slot, stale || hadWebgl);
  }

  p.onSearchReady(slot.searchAddon);
}

function scheduleUnhide(slot: Slot, stale: boolean): void {
  slot.unhideRaf = requestAnimationFrame(() => {
    slot.unhideRaf = requestAnimationFrame(() => {
      slot.unhideRaf = null;
      slot.host.style.visibility = "";
      if (stale) {
        if (!slot.webglAddon) attachWebgl(slot);
        repaintSlot(slot);
      }
      const leafId = slot.currentLeafId;
      if (leafId !== null && !slot.parked && shownLeafMayTakeFocus(leafId)) {
        slot.term.focus();
      }
    });
  });
}

// The focused leaf of the tab in view takes the keyboard as it is bound,
// unless its tab came into view by itself while the user types elsewhere.
function shownLeafMayTakeFocus(leafId: number): boolean {
  return (
    !!adapter?.isLeafFocused(leafId) &&
    adapter.isLeafVisible(leafId) &&
    shownTerminalMayTakeFocus()
  );
}

function cancelPendingUnhide(slot: Slot): void {
  if (slot.unhideRaf !== null) {
    cancelAnimationFrame(slot.unhideRaf);
    slot.unhideRaf = null;
  }
}

function scheduleRevealRepair(slot: Slot, leafId: number): void {
  cancelRevealRepair(slot);
  slot.revealRepairRaf = requestAnimationFrame(() => {
    slot.revealRepairRaf = null;
    if (slot.currentLeafId !== leafId || slot.parked) return;
    const container = slot.host.parentElement;
    if (
      container &&
      adapter?.isLeafVisible(leafId) &&
      canFitTerminal(container)
    ) {
      slot.fitAddon.fit();
      slot.lastW = container.clientWidth;
      slot.lastH = container.clientHeight;
      syncPtySize(slot, leafId);
    }
    repaintSlot(slot);
  });
}

/** Repaints every row; xterm can throw while a terminal is being torn down. */
function repaintSlot(slot: Slot): void {
  try {
    slot.term.refresh(0, slot.term.rows - 1);
  } catch {}
}

/** Tells the PTY when a fit changed the terminal's grid. */
function syncPtySize(slot: Slot, leafId: number): void {
  if (slot.term.cols === slot.lastCols && slot.term.rows === slot.lastRows)
    return;
  slot.lastCols = slot.term.cols;
  slot.lastRows = slot.term.rows;
  adapter?.resolveLeaf(leafId)?.resizePty(slot.lastCols, slot.lastRows);
}

function cancelRevealRepair(slot: Slot): void {
  if (slot.revealRepairRaf === null) return;
  cancelAnimationFrame(slot.revealRepairRaf);
  slot.revealRepairRaf = null;
}

function scheduleWebglFrameRepair(slot: Slot, leafId: number): void {
  cancelWebglFrameRepair(slot);
  if (!slot.webglAddon) return;
  slot.frameRepairTimer = setTimeout(() => {
    slot.frameRepairTimer = null;
    const container = slot.host.parentElement;
    if (
      slot.currentLeafId !== leafId ||
      slot.parked ||
      !container ||
      !canFitTerminal(container) ||
      !adapter?.isLeafVisible(leafId)
    ) {
      return;
    }
    repaintSlot(slot);
  }, WEBGL_FRAME_REPAIR_DELAY_MS);
}

function cancelWebglFrameRepair(slot: Slot): void {
  if (slot.frameRepairTimer === null) return;
  clearTimeout(slot.frameRepairTimer);
  slot.frameRepairTimer = null;
}

function rewireSlot(slot: Slot, p: AcquireParams): void {
  slot.lastUsedAt = performance.now();
  const previousFrame = {
    width: slot.lastW,
    height: slot.lastH,
    cols: slot.lastCols,
    rows: slot.lastRows,
  };
  unparkSlotHost(slot);
  if (slot.host.parentNode !== p.container) {
    p.container.appendChild(slot.host);
  }
  setupResizeObserver(slot, p);
  // As in bindSlot: only a shown leaf is fitted to its container; a hidden
  // one's grid follows its PTY instead of the PTY following the grid.
  if (adapter?.isLeafVisible(p.leafId)) {
    if (canFitTerminal(p.container)) slot.fitAddon.fit();
  } else if (
    p.cols > 0 &&
    p.rows > 0 &&
    (slot.term.cols !== p.cols || slot.term.rows !== p.rows)
  ) {
    slot.term.resize(p.cols, p.rows);
  }
  const width = p.container.clientWidth;
  const height = p.container.clientHeight;
  slot.lastW = width;
  slot.lastH = height;
  if (slot.term.cols !== p.cols || slot.term.rows !== p.rows) {
    adapter?.resolveLeaf(p.leafId)?.resizePty(slot.term.cols, slot.term.rows);
  }
  slot.lastCols = slot.term.cols;
  slot.lastRows = slot.term.rows;
  if (
    shouldRepairWebglFrame(previousFrame, {
      width,
      height,
      cols: slot.lastCols,
      rows: slot.lastRows,
    })
  ) {
    scheduleWebglFrameRepair(slot, p.leafId);
  }
  p.onSearchReady(slot.searchAddon);
}

function setupResizeObserver(slot: Slot, p: AcquireParams): void {
  slot.observer?.disconnect();
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;

  const container = p.container;
  const flushPty = () => {
    slot.ptyTimer = null;
    if (slot.currentLeafId !== p.leafId || isWindowPresentationBlocked())
      return;
    syncPtySize(slot, p.leafId);
  };

  slot.observer = new ResizeObserver(() => {
    if (slot.parked || isWindowPresentationBlocked()) return;
    if (slot.fitTimer) clearTimeout(slot.fitTimer);
    slot.fitTimer = setTimeout(() => {
      slot.fitTimer = null;
      // A hidden host follows the shown workspace's layout (a sidebar
      // toggled there resized every hidden terminal's PTY).
      if (
        slot.currentLeafId !== p.leafId ||
        slot.parked ||
        !canFitTerminal(container) ||
        !adapter?.isLeafVisible(p.leafId)
      )
        return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === slot.lastW && h === slot.lastH) return;
      slot.lastW = w;
      slot.lastH = h;
      slot.fitAddon.fit();
      scheduleWebglFrameRepair(slot, p.leafId);
      if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
      slot.ptyTimer = setTimeout(flushPty, PTY_RESIZE_DEBOUNCE_MS);
    }, FIT_DEBOUNCE_MS);
  });
  slot.observer.observe(container);
}

type SerializeOutput = {
  snapshot: string | null;
  cols: number;
  rows: number;
  altScreen: boolean;
};

export type ReleaseOutput = { cols: number; rows: number };

export function releaseSlot(leafId: number): ReleaseOutput | null {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return null;
  detachSlotFromLeaf(slot, true);
  return { cols: slot.term.cols, rows: slot.term.rows };
}

export function writeSlot(slot: Slot, data: string | Uint8Array): void {
  slot.pendingWrites++;
  try {
    slot.term.write(data, () => {
      slot.pendingWrites--;
    });
  } catch (error) {
    slot.pendingWrites--;
    throw error;
  }
}

function serializeSlot(slot: Slot): SerializeOutput {
  let snapshot: string | null = null;
  try {
    const cap = Math.min(
      SNAPSHOT_SCROLLBACK_CAP,
      usePreferencesStore.getState().terminalScrollback,
    );
    snapshot = slot.serializeAddon.serialize({ scrollback: cap });
  } catch (e) {
    console.warn("[anbo] serialize failed:", e);
  }
  return {
    snapshot,
    cols: slot.term.cols,
    rows: slot.term.rows,
    altScreen: isAltScreen(slot),
  };
}

function detachSlotFromLeaf(slot: Slot, retain: boolean): void {
  if (retain && slot.currentLeafId !== null) {
    slot.retainedLeafId = slot.currentLeafId;
    parkSlotHost(slot);
  } else {
    discardRetention(slot);
    unparkSlotHost(slot);
    if (slot.host.parentNode !== getRecycler()) {
      getRecycler().appendChild(slot.host);
    }
  }

  slot.observer?.disconnect();
  slot.observer = null;
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  slot.fitTimer = null;
  if (slot.ptyTimer) {
    clearTimeout(slot.ptyTimer);
    slot.ptyTimer = null;
    // A fit changed the grid and the leaf leaves with it (releaseSlot reports
    // it as the PTY's size): the PTY hears it now, not at the next layout.
    if (slot.currentLeafId !== null) syncPtySize(slot, slot.currentLeafId);
  }

  cancelPendingUnhide(slot);
  cancelRevealRepair(slot);
  cancelWebglFrameRepair(slot);
  slot.host.style.visibility = "";

  slot.currentLeafId = null;
  slot.lastUsedAt = performance.now();
  scheduleWebglReap(slot);
  scheduleSlotReap(slot);
}

// display:none makes xterm's IntersectionObserver pause rendering while the
// buffer keeps parsing writes; visibility:hidden would not (geometry remains).
function parkSlotHost(slot: Slot): void {
  cancelRevealRepair(slot);
  if (slot.parked) return;
  slot.parked = true;
  slot.host.style.display = "none";
}

function unparkSlotHost(slot: Slot): void {
  if (!slot.parked) return;
  slot.parked = false;
  slot.host.style.display = "";
}

function scheduleWebglReap(slot: Slot): void {
  cancelWebglReap(slot);
  if (!slot.webglAddon) return;
  slot.webglReapTimer = setTimeout(() => {
    slot.webglReapTimer = null;
    if (slot.currentLeafId === null || slot.parked) disposeSlotWebgl(slot);
  }, WEBGL_REAP_GRACE_MS);
}

function cancelWebglReap(slot: Slot): void {
  if (slot.webglReapTimer !== null) {
    clearTimeout(slot.webglReapTimer);
    slot.webglReapTimer = null;
  }
}

function scheduleSlotReap(slot: Slot): void {
  cancelSlotReap(slot);
  slot.slotReapTimer = setTimeout(() => {
    slot.slotReapTimer = null;
    reapIdleSlot(slot);
  }, SLOT_REAP_GRACE_MS);
}

function cancelSlotReap(slot: Slot): void {
  if (slot.slotReapTimer !== null) {
    clearTimeout(slot.slotReapTimer);
    slot.slotReapTimer = null;
  }
}

function reapIdleSlot(slot: Slot): void {
  if (slot.currentLeafId !== null || protectedBuffer(slot)) return;
  const idle = slots.filter(
    (s) => s.currentLeafId === null && !protectedBuffer(s),
  );
  if (idle.length <= IDLE_SLOTS_KEEP_WARM) return;
  idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const surplus = idle.slice(0, idle.length - IDLE_SLOTS_KEEP_WARM);
  if (!surplus.includes(slot)) return;
  if (slot.retainedLeafId !== null) {
    adapter?.storeSnapshot(slot.retainedLeafId, serializeSlot(slot));
  }
  disposeSlot(slot);
}

function disposeSlot(slot: Slot): void {
  cancelSlotReap(slot);
  cancelWebglReap(slot);
  cancelPendingUnhide(slot);
  cancelRevealRepair(slot);
  cancelWebglFrameRepair(slot);
  if (slot.settledFitRaf !== null) {
    cancelAnimationFrame(slot.settledFitRaf);
    slot.settledFitRaf = null;
  }
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;
  slot.observer?.disconnect();
  slot.observer = null;
  for (const d of slot.oscDisposers) {
    try {
      d();
    } catch {}
  }
  slot.oscDisposers = [];
  disposeSlotWebgl(slot);
  try {
    slot.term.dispose();
  } catch (e) {
    console.warn("[anbo] slot dispose failed:", e);
  }
  slot.host.remove();
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
}

const WEBGL_RECOVERY_DELAY_MS = 250;
const WEBGL_FRAME_REPAIR_DELAY_MS = 80;
// Below this a re-shown slot is fresh enough to trust; above it, repaint on
// unhide to defeat silent GPU/context staleness.
const SLOT_STALE_MS = 10_000;
const WEBGL_REAP_GRACE_MS = 30_000;
const SLOT_REAP_GRACE_MS = 45_000;
const IDLE_SLOTS_KEEP_WARM = 1;

function attachWebgl(slot: Slot): void {
  if (slot.webglAddon || !slot.term.element) return;
  if (
    slot.parked ||
    slot.currentLeafId === null ||
    !adapter?.isLeafVisible(slot.currentLeafId)
  )
    return;
  if (!usePreferencesStore.getState().terminalWebglEnabled) return;
  // Reclaim only GPU resources under pressure; its xterm parser/grid survives.
  if (slots.filter((s) => s.webglAddon).length >= WEBGL_CONTEXT_LIMIT) {
    const parked = slots
      .filter((s) => s.webglAddon && (s.parked || s.currentLeafId === null))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (parked) disposeSlotWebgl(parked);
    else return; // Additional visible panes use xterm's DOM renderer.
  }
  const elem = slot.term.element;
  const before = new Set<HTMLCanvasElement>(
    elem.querySelectorAll<HTMLCanvasElement>("canvas"),
  );
  requestTerminalFont(slot.term);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      const cur = slot.webglAddon;
      if (cur === webgl) {
        slot.webglAddon = null;
        slot.webglCanvases = [];
      }
      try {
        webgl.dispose();
      } catch {}
      // Recovery: WebKit may transiently lose contexts on sleep/wake or GPU
      // reset; without re-attach the slot would silently fall back to DOM
      // forever. Defer past WebKit's reset window before retrying.
      setTimeout(() => {
        if (slot.webglAddon || slot.currentLeafId === null || slot.parked)
          return;
        if (!usePreferencesStore.getState().terminalWebglEnabled) return;
        attachWebgl(slot);
        if (slot.webglAddon) {
          repaintSlot(slot);
        }
      }, WEBGL_RECOVERY_DELAY_MS);
    });
    slot.term.loadAddon(webgl);
    const after = elem.querySelectorAll<HTMLCanvasElement>("canvas");
    const added: HTMLCanvasElement[] = [];
    for (const c of after) if (!before.has(c)) added.push(c);
    slot.webglAddon = webgl;
    slot.webglCanvases = added;
  } catch (e) {
    console.warn("[anbo-webgl] unavailable:", e);
  }
}

function disposeSlotWebgl(slot: Slot): void {
  if (!slot.webglAddon) return;
  const addon = slot.webglAddon;
  for (const canvas of slot.webglCanvases) releaseCanvasContext(canvas);
  slot.webglCanvases = [];
  try {
    addon.dispose();
  } catch (e) {
    console.warn("[anbo-webgl] dispose failed:", e);
  }
  try {
    const r = (
      addon as unknown as { _renderer?: Record<string, unknown> | null }
    )._renderer;
    if (r) {
      r._canvas = null;
      r._gl = null;
      r._charAtlas = null;
      r._atlas = null;
    }
    (
      addon as unknown as { _renderer?: unknown; _renderService?: unknown }
    )._renderer = null;
    (
      addon as unknown as { _renderer?: unknown; _renderService?: unknown }
    )._renderService = null;
  } catch {}
  slot.webglAddon = null;
}

function releaseCanvasContext(canvas: HTMLCanvasElement): void {
  let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
  } catch {}
  if (!gl) {
    try {
      gl = canvas.getContext("webgl") as WebGLRenderingContext | null;
    } catch {}
  }
  if (gl) {
    try {
      const ext = gl.getExtension("WEBGL_lose_context");
      if (ext && !gl.isContextLost()) ext.loseContext();
    } catch {}
  }
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {}
}

export function applyWebglPreference(enabled: boolean): void {
  for (const slot of slots) {
    if (enabled) {
      if (slot.currentLeafId !== null && !slot.parked && !slot.webglAddon) {
        attachWebgl(slot);
        if (slot.webglAddon) {
          repaintSlot(slot);
        }
      }
    } else if (slot.webglAddon) {
      cancelWebglReap(slot);
      disposeSlotWebgl(slot);
    }
  }
}

// Parked and retained slots can't be measured (display:none); poison lastW
// so the refit happens on unpark/rebind instead.
function refitSlot(slot: Slot): void {
  if (
    slot.parked ||
    slot.currentLeafId === null ||
    !adapter?.isLeafVisible(slot.currentLeafId) ||
    !slot.host.parentElement ||
    !canFitTerminal(slot.host.parentElement)
  ) {
    slot.lastW = -1;
    slot.lastH = -1;
    return;
  }
  slot.fitAddon.fit();
  scheduleWebglFrameRepair(slot, slot.currentLeafId);
  slot.lastCols = slot.term.cols;
  slot.lastRows = slot.term.rows;
  adapter
    ?.resolveLeaf(slot.currentLeafId)
    ?.resizePty(slot.term.cols, slot.term.rows);
}

export function applyLetterSpacing(spacing: number): void {
  for (const slot of slots) {
    if (slot.term.options.letterSpacing === spacing) continue;
    slot.term.options.letterSpacing = spacing;
    refitSlot(slot);
  }
}

export function applyTerminalFont(font: RendererFont): void {
  const next = {
    fontFamily: resolveFontFamily(font.fontFamily),
    fontWeight: font.fontWeight,
    fontSize: font.fontSize,
  };
  configuredFont = next;
  for (const slot of slots) {
    let refit = false;
    if (slot.term.options.fontFamily !== next.fontFamily) {
      slot.term.options.fontFamily = next.fontFamily;
      refit = true;
    }
    if (slot.term.options.fontSize !== next.fontSize) {
      slot.term.options.fontSize = next.fontSize;
      refit = true;
    }
    if (slot.term.options.fontWeight !== next.fontWeight) {
      slot.term.options.fontWeight = next.fontWeight as FontWeight;
    }
    if (refit) refitSlot(slot);
  }
}

export function applyScrollback(value: number): void {
  for (const slot of slots) {
    if (slot.term.options.scrollback === value) continue;
    slot.term.options.scrollback = value;
  }
}

export function applyTheme(): void {
  const theme = buildTerminalTheme();
  for (const slot of slots) {
    slot.term.options.theme = theme;
  }
}

let ownFocus = false;

/** The focus Anbo moves by itself, on every screen that shows the terminal, is
 *  no use of it here (round 191: a command took the size back and forth). */
export function focusUnasked(slot: Slot): void {
  ownFocus = true;
  slot.term.focus();
  ownFocus = false;
}

export function focusSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  slot?.term.focus();
}

export function setSlotFocused(leafId: number, focused: boolean): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  applyCursorBlinkOnSlot(slot, focused);
}

export function applyCursorBlink(enabled: boolean): void {
  cursorBlinkEnabled = enabled;
  for (const slot of slots) {
    if (slot.currentLeafId === null) continue;
    applyCursorBlinkOnSlot(
      slot,
      adapter?.isLeafFocused(slot.currentLeafId) ?? false,
    );
  }
}

export function applyCursorStyle(style: TerminalCursorStyle): void {
  for (const slot of slots) {
    if (slot.term.options.cursorStyle === style) continue;
    slot.term.options.cursorStyle = style;
  }
}

function applyCursorBlinkOnSlot(slot: Slot, focused: boolean): void {
  const desired = shouldCursorBlink(cursorBlinkEnabled, windowActive, focused);
  if (slot.term.options.cursorBlink === desired) return;
  slot.term.options.cursorBlink = desired;
}

export function getSlotForLeaf(leafId: number): Slot | null {
  return slots.find((s) => s.currentLeafId === leafId) ?? null;
}

export function isLeafAltScreen(leafId: number): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  return slot ? isAltScreen(slot) : false;
}

export function parkLeafSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  parkSlotHost(slot);
  scheduleWebglReap(slot);
}

export function refreshLeafSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  const wasParked = slot.parked;
  cancelWebglReap(slot);
  cancelRevealRepair(slot);
  unparkSlotHost(slot);
  if (usePreferencesStore.getState().terminalWebglEnabled && !slot.webglAddon) {
    attachWebgl(slot);
  }
  // The observer skips parked slots; catch up on container resizes here.
  const container = slot.host.parentElement;
  if (!container || !canFitTerminal(container)) {
    slot.lastW = -1;
    slot.lastH = -1;
    if (wasParked) scheduleRevealRepair(slot, leafId);
    return;
  }
  if (
    container.clientWidth !== slot.lastW ||
    container.clientHeight !== slot.lastH
  ) {
    slot.lastW = container.clientWidth;
    slot.lastH = container.clientHeight;
    slot.fitAddon.fit();
    syncPtySize(slot, leafId);
  }
  repaintSlot(slot);
  if (wasParked) scheduleRevealRepair(slot, leafId);
}

/** A thread came over the terminal or left it: the pane is the same, the size
 *  it asks for is not. One out of view is fitted when it shows. */
export function refitLeafSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  const container = slot?.host.parentElement;
  if (!slot || slot.parked || !container || !canFitTerminal(container)) return;
  slot.fitAddon.fit();
  syncPtySize(slot, leafId);
}

export function disposeLeafSlot(leafId: number): void {
  const slot = slots.find(
    (s) => s.currentLeafId === leafId || s.retainedLeafId === leafId,
  );
  if (slot) disposeSlot(slot);
}

export function discardRetainedSlot(leafId: number): void {
  const slot = slots.find(
    (s) => s.currentLeafId === null && s.retainedLeafId === leafId,
  );
  if (!slot) return;
  discardRetention(slot);
  slot.term.clear();
  slot.term.reset();
}

export function getLiveSlotForLeaf(leafId: number): Slot | null {
  return (
    slots.find(
      (s) => s.currentLeafId === leafId || s.retainedLeafId === leafId,
    ) ?? null
  );
}

/** The SearchAddon of the slot that holds the leaf's grid now. Asked at each
 *  use, so nothing outside the pool keeps an addon whose slot was disposed
 *  (round 90, R87-2). */
export function searchAddonForLeaf(leafId: number): SearchAddon | null {
  return getLiveSlotForLeaf(leafId)?.searchAddon ?? null;
}

/** How many times the leaf's live grid has been resized, or undefined when
 *  it has none. */
export function liveGridResizes(leafId: number): number | undefined {
  const slot = getLiveSlotForLeaf(leafId);
  return slot ? (gridResizes.get(slot.term) ?? 0) : undefined;
}

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.userAgent);
const IS_WINDOWS =
  typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent);

// A clipboard read that a newer paste overtook, whose slot moved to another
// leaf, or that took longer than this is dropped, so one key never pastes
// twice or late.
const PASTE_STALE_MS = 2_000;
let pasteRequest = 0;

function pasteClipboard(slot: Slot, mode: "text" | "ctrlv"): void {
  const leafId = slot.currentLeafId;
  if (leafId === null) return;
  const request = ++pasteRequest;
  const started = performance.now();
  void readTerminalClipboard().then(
    (text) => {
      if (
        request !== pasteRequest ||
        slot.currentLeafId !== leafId ||
        performance.now() - started > PASTE_STALE_MS
      )
        return;
      const action =
        mode === "text"
          ? textPasteAction(text)
          : ctrlVPasteAction(text, slot.term.modes.bracketedPasteMode);
      if (action.kind === "paste") slot.term.paste(action.text);
      else if (action.kind === "key")
        adapter?.resolveLeaf(leafId)?.writeToPty("\x16");
    },
    (error) => console.warn("[terminal] clipboard read failed:", error),
  );
}

function isWindowsCtrlV(e: KeyboardEvent): boolean {
  return (
    IS_WINDOWS &&
    e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === "KeyV" || e.key === "v" || e.key === "V")
  );
}

function isTerminalCopy(e: KeyboardEvent): boolean {
  return (
    !IS_MAC &&
    e.ctrlKey &&
    e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === "KeyC" || e.key === "c" || e.key === "C")
  );
}

function isTerminalPaste(e: KeyboardEvent): boolean {
  return (
    !IS_MAC &&
    e.ctrlKey &&
    e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === "KeyV" || e.key === "v" || e.key === "V")
  );
}

function isShiftEnter(e: KeyboardEvent): boolean {
  return (
    e.key === "Enter" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
  );
}
