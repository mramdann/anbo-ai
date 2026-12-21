/**
 * A paired device's terminals are the computer's (round 186). The page never
 * opens a shell of its own: it attaches to the PTY Anbo's window runs for the
 * leaf, gets the screen as it stands and then the output as it comes, with
 * the offsets Anbo's window sees, and types into the same PTY. The size goes
 * to the screen used last; until this page is used, it follows Anbo's.
 */
import { IS_WINDOWS } from "@/lib/platform";
import { LatestResizeQueue } from "@/modules/terminal/lib/latestResizeQueue";
import type {
  PtyHandlers,
  PtySession,
} from "@/modules/terminal/lib/pty-bridge";
import { PtyInputQueue } from "@/modules/terminal/lib/ptyInputQueue";
import {
  heldPtySize,
  holdPtySize,
  onPtySizeTaken,
  type PtySize,
} from "@/modules/terminal/lib/ptySize";
import {
  parsePtyMessage,
  ptyMessageBuffer,
  type PtyWireMessage,
  unseenPart,
} from "@/modules/terminal/lib/ptyStream";
import { encodeWindowsPtyInput } from "@/modules/terminal/lib/windowsPtyInput";
import { invoke } from "@tauri-apps/api/core";
import { call } from "./connection";

type Attached = {
  ptyId: number;
  cols: number;
  rows: number;
  /** The screen as Anbo's window holds it, escape sequences and all. */
  text: string;
  /** Output since that screen was kept, as base64. */
  since: string;
  /** How far the PTY's output had come when the screen was taken. */
  offset: number;
  /** This page sized the PTY last, and no other screen has since. */
  yours: boolean;
};

type Stream = {
  leafId: number;
  received: number;
  handlers: PtyHandlers;
  sizeTo: (size: PtySize) => void;
  take: () => void;
  /** Anbo knows that this page sizes the PTY. */
  told: boolean;
  ended: boolean;
};

const streams = new Map<number, Stream>();
/** Output for a PTY whose attach has not answered yet: Anbo taps the PTY
 *  before it takes the screen, so nothing after the screen goes missing. */
const early = new Map<number, PtyWireMessage[]>();
const EARLY_LIMIT = 2048;
const EARLY_KEEP_MS = 30_000;
const WRITE_ANSWER_LIMIT_MS = 15_000;
/** Clears the screen and its scrollback before a screen sent again. */
const RESET = "\x1bc";
const textEncoder = new TextEncoder();

function base64Bytes(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function receive(stream: Stream, wire: PtyWireMessage): void {
  if (stream.ended) return;
  const message = parsePtyMessage(ptyMessageBuffer(wire));
  if (!message) return;
  if (message.kind === "exit") {
    stream.ended = true;
    stream.handlers.onExit?.(message.code);
    return;
  }
  const next = unseenPart(stream.received, message.offset, message.bytes);
  stream.received = next.received;
  if (next.part) stream.handlers.onData(next.part);
}

/** A PTY's output, from the event stream. */
export function deliverPty(ptyId: number, wire: unknown): void {
  const stream = streams.get(ptyId);
  if (stream) {
    receive(stream, wire as PtyWireMessage);
    return;
  }
  let kept = early.get(ptyId);
  if (!kept) {
    kept = [];
    early.set(ptyId, kept);
    setTimeout(() => {
      if (early.get(ptyId) === kept) early.delete(ptyId);
    }, EARLY_KEEP_MS);
  }
  if (kept.length < EARLY_LIMIT) kept.push(wire as PtyWireMessage);
}

/** Another screen gave the PTY its size: this page follows it. */
export function deliverPtySize(ptyId: number, size: PtySize): void {
  const stream = streams.get(ptyId);
  if (!stream) return;
  stream.told = false;
  holdPtySize(ptyId, size);
}

// Anbo hears a resize, but a page used at the size the PTY already has sends
// none. Without a word both screens would speak for the terminal's focus.
onPtySizeTaken((ptyId, size) => {
  const stream = streams.get(ptyId);
  if (!stream || stream.told) return;
  stream.told = true;
  void call("term.used", { ptyId, ...size }).catch(() => {
    stream.told = false;
  });
});

/** The screen as Anbo has it, then the output that came meanwhile. */
function show(stream: Stream, answer: Attached, again: boolean): void {
  stream.received = answer.offset;
  stream.told = false;
  holdPtySize(answer.ptyId, { cols: answer.cols, rows: answer.rows });
  stream.sizeTo({ cols: answer.cols, rows: answer.rows });
  const text = `${again ? RESET : ""}${answer.text}`;
  if (text) stream.handlers.onData(textEncoder.encode(text));
  if (answer.since) stream.handlers.onData(base64Bytes(answer.since));
  const before = early.get(answer.ptyId) ?? [];
  early.delete(answer.ptyId);
  for (const wire of before) receive(stream, wire);
}

/** The line came back: Anbo forgot this page's taps, so each terminal is
 *  attached again and drawn from the screen Anbo sends. */
export function reattachAll(): void {
  for (const [ptyId, stream] of streams) {
    void call<Attached>("term.attach", { leafId: stream.leafId }, 30_000)
      .then((answer) => {
        if (stream.ended || streams.get(ptyId) !== stream) return;
        if (answer.ptyId !== ptyId) {
          // The shell there started again: this one has ended.
          void call("term.detach", { ptyId: answer.ptyId }).catch(() => {});
          stream.ended = true;
          stream.handlers.onExit?.(0);
          return;
        }
        show(stream, answer, true);
        // The screen used last keeps its say over a short cut.
        if (answer.yours) stream.take();
      })
      .catch(() => {});
  }
}

export async function attachDevicePty(
  leafId: number,
  handlers: PtyHandlers,
  sizeTo: (size: PtySize) => void,
  take: () => void,
): Promise<PtySession> {
  const answer = await call<Attached>("term.attach", { leafId }, 30_000);
  const id = answer.ptyId;
  const stream: Stream = {
    leafId,
    received: answer.offset,
    handlers,
    sizeTo,
    take,
    told: false,
    ended: false,
  };
  streams.set(id, stream);
  show(stream, answer, false);

  // One write at a time, in order: a page's calls could overtake each other.
  const headers = { "x-pty-id": String(id) };
  const input = new PtyInputQueue(
    (data) =>
      invoke(
        "pty_write",
        textEncoder.encode(IS_WINDOWS ? encodeWindowsPtyInput(data) : data),
        { headers },
      ),
    WRITE_ANSWER_LIMIT_MS,
  );
  const resizes = new LatestResizeQueue(({ cols, rows }) =>
    invoke("pty_resize", { id, cols, rows }),
  );
  let closed = false;
  return {
    id,
    write: (data) => input.write(data),
    resize: async (cols, rows) => {
      // Another screen sizes it now: this page only follows.
      if (closed || heldPtySize(id)) return;
      await resizes.request({ cols, rows });
    },
    close: async () => {
      if (closed) return;
      closed = true;
      resizes.dispose();
      input.close(new Error("the terminal closed"));
      if (streams.get(id) === stream) streams.delete(id);
      await call("term.detach", { ptyId: id }).catch(() => {});
    },
  };
}
