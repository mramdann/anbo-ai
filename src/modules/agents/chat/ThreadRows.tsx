import { cn } from "@/lib/utils";
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  FileEditIcon,
  GitBranchIcon,
  Loading03Icon,
  PauseIcon,
  PlayIcon,
  StopIcon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { type ChatItem, relativeSummary } from "./chatItems";
import { fileName, joinPath, mediaUrl, openFileRef } from "./threadFiles";
import {
  exitCodeOf,
  isSignInError,
  numberedLines,
  searchGroups,
  usageLimitOf,
} from "./threadExtras";

// ---------------------------------------------------------------- images

const imageCache = new Map<string, Promise<string>>();

// An image the strip and the lightbox show is either one a transcript held,
// by its id, or a file on disk, by this prefix and its path.
const LOCAL = "file:";

/** The strip's name for an image file on disk. */
export function localImage(path: string): string {
  return LOCAL + path;
}

function localPathOf(ref: string): string | null {
  return ref.startsWith(LOCAL) ? ref.slice(LOCAL.length) : null;
}

function loadImage(id: string): Promise<string> {
  let image = imageCache.get(id);
  if (!image) {
    const path = localPathOf(id);
    image = path ? mediaUrl(path) : invoke<string>("anbo_chat_image", { id });
    image.catch(() => imageCache.delete(id));
    imageCache.set(id, image);
    if (imageCache.size > 200) {
      const first = imageCache.keys().next().value;
      if (first) imageCache.delete(first);
    }
  }
  return image;
}

function useImage(id: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    loadImage(id).then(
      (value) => live && setUrl(value),
      () => live && setUrl(null),
    );
    return () => {
      live = false;
    };
  }, [id]);
  return url;
}

function Thumbnail({
  id,
  size,
  onOpen,
}: {
  id: string;
  size: number;
  onOpen: () => void;
}) {
  const url = useImage(id);
  const path = localPathOf(id);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={path ? `Open ${fileName(path)}` : "Open the image"}
      style={{ width: size, height: size }}
      className="shrink-0 overflow-hidden rounded-md border border-border/60 bg-muted/40 hover:border-border"
    >
      {url ? <img src={url} alt="" className="size-full object-cover" /> : null}
    </button>
  );
}

export function Lightbox({
  ids,
  at,
  onAt,
  onClose,
}: {
  ids: string[];
  at: number;
  onAt: (at: number) => void;
  onClose: () => void;
}) {
  const url = useImage(ids[at]);
  const path = localPathOf(ids[at]);
  // The pane the image was opened from, which a file opened from here goes
  // beside: the view below is drawn outside it.
  const pane = useRef(
    document.activeElement?.closest<HTMLElement>("[data-pane-leaf]") ?? null,
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key === "ArrowLeft" && at > 0) onAt(at - 1);
      if (event.key === "ArrowRight" && at < ids.length - 1) onAt(at + 1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [at, ids.length, onAt, onClose]);
  // Over the whole window, from the page's body: drawn inside the thread, the
  // workspace's panes held it (their layout containment), and the line
  // between two panes stayed above it and could still be dragged.
  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop closes on click, Esc on the window
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ids.length > 1 ? `Image ${at + 1} of ${ids.length}` : "Image"}
      className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-8"
      onClick={onClose}
    >
      {url ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: only stops the backdrop's click
        // biome-ignore lint/a11y/noStaticElementInteractions: as above
        <img
          src={url}
          alt=""
          onClick={(event) => event.stopPropagation()}
          className="max-h-full max-w-full rounded-md shadow-2xl"
        />
      ) : null}
      {path ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
            void openFileRef({ path, line: null }, pane.current);
          }}
          title={`Open ${path} in the editor`}
          className="absolute top-4 right-4 inline-flex items-center gap-1.5 rounded-full bg-popover px-3 py-1 text-chrome text-muted-foreground hover:text-foreground"
        >
          <HugeiconsIcon icon={FileEditIcon} size={12} />
          {fileName(path)}
        </button>
      ) : null}
      {ids.length > 1 ? (
        <div className="-translate-x-1/2 absolute bottom-4 left-1/2 flex items-center gap-2 rounded-full bg-popover px-3 py-1 text-chrome text-muted-foreground">
          <button
            type="button"
            disabled={at === 0}
            onClick={(event) => {
              event.stopPropagation();
              onAt(at - 1);
            }}
            aria-label="Previous image"
            className="disabled:opacity-40"
          >
            <HugeiconsIcon icon={ArrowLeft01Icon} size={12} />
          </button>
          {at + 1} of {ids.length}
          <button
            type="button"
            disabled={at === ids.length - 1}
            onClick={(event) => {
              event.stopPropagation();
              onAt(at + 1);
            }}
            aria-label="Next image"
            className="disabled:opacity-40"
          >
            <HugeiconsIcon icon={ArrowRight01Icon} size={12} />
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

/** Images the agent looked at or the user sent, as small thumbnails. */
export function ImageStrip({
  ids,
  size = 56,
  align = "start",
}: {
  ids: string[];
  size?: number;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState<number | null>(null);
  if (!ids.length) return null;
  return (
    <div
      className={cn(
        "flex flex-wrap gap-1.5",
        align === "end" ? "justify-end" : "pl-1",
      )}
    >
      {ids.slice(0, 12).map((id, at) => (
        <Thumbnail key={id} id={id} size={size} onOpen={() => setOpen(at)} />
      ))}
      {ids.length > 12 ? (
        <span className="self-center text-note text-muted-foreground">
          +{ids.length - 12}
        </span>
      ) : null}
      {open !== null ? (
        <Lightbox
          ids={ids}
          at={open}
          onAt={setOpen}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </div>
  );
}

// ----------------------------------------------------------- tool details

function openPath(path: string, cwd: string | null) {
  void openFileRef({ path: joinPath(cwd, path), line: null });
}

const PRE =
  "panel-scrollbar mt-1 max-h-64 overflow-auto rounded-md border border-border/60 bg-muted/30 font-mono text-note";

/**
 * What an opened tool row shows, as T3's row inspector: a command's exit
 * code and output, a file's lines with their numbers, a search's matches by
 * file, an MCP tool's arguments and result.
 */
export function ToolDetail({
  item,
  cwd,
  kind,
}: {
  item: ChatItem;
  cwd: string | null;
  kind: string;
}) {
  const output = item.detail ?? "";
  const failed = item.status === "error";
  const exit = kind === "command" ? exitCodeOf(output) : null;
  const lines = kind === "read" && !failed ? numberedLines(output) : null;
  const groups =
    kind === "search" && !failed && !lines ? searchGroups(output) : null;
  return (
    <div className="flex flex-col gap-1">
      {item.input ? (
        <div>
          <div className="mt-1 text-note text-muted-foreground">Arguments</div>
          <pre
            className={cn(PRE, "whitespace-pre px-2 py-1.5 text-foreground/80")}
          >
            {item.input}
          </pre>
        </div>
      ) : null}
      {exit !== null ? (
        <span
          className={cn(
            "mt-1 w-fit rounded px-1.5 font-mono text-note",
            exit === 0
              ? "bg-muted text-muted-foreground"
              : "bg-destructive/15 text-destructive",
          )}
        >
          exit {exit}
        </span>
      ) : null}
      {lines ? (
        <div className={cn(PRE, "py-1")}>
          {lines.map((line) => (
            <div key={line.n} className="flex whitespace-pre">
              <span className="w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/60">
                {line.n}
              </span>
              <span className="text-foreground/85">{line.text || " "}</span>
            </div>
          ))}
        </div>
      ) : groups ? (
        <div className={cn(PRE, "flex flex-col gap-1 px-2 py-1.5")}>
          {groups.map((group) => (
            <div key={group.file} className="min-w-0">
              <button
                type="button"
                onClick={() => openPath(group.file, cwd)}
                className="truncate text-left text-foreground/90 hover:underline"
              >
                {relativeSummary(group.file, cwd)}
              </button>
              {group.lines.map((line, at) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: matches have no id and never reorder
                  key={at}
                  className="flex whitespace-pre"
                >
                  <span className="w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/60">
                    {line.n ?? ""}
                  </span>
                  <span className="text-muted-foreground">{line.text}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : output ? (
        <pre
          className={cn(
            PRE,
            "whitespace-pre-wrap break-words px-2 py-1.5",
            failed ? "text-destructive/90" : "text-muted-foreground",
          )}
        >
          {output}
        </pre>
      ) : null}
      {item.images?.length ? (
        <div className="mt-1">
          <ImageStrip ids={item.images} />
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------ note rows

export type NoteActions = {
  /** When the thread will say "continue" by itself, if planned. */
  resumeAt: number | null;
  onResumeAt: (at: number | null) => void;
  onResumeNow: () => void;
  onSignIn: () => void;
  onShowTerminal: () => void;
};

function clock(at: number): string {
  const date = new Date(at);
  const sameDay = new Date().toDateString() === date.toDateString();
  return date.toLocaleString([], {
    weekday: sameDay ? undefined : "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A note in the thread: a plain line, or an error with what to do about it. */
export function NoteRow({
  item,
  latest,
  actions,
}: {
  item: ChatItem;
  /** No message came after it: its actions still apply. */
  latest: boolean;
  actions?: NoteActions;
}) {
  const meta = item.meta;
  if (meta?.kind === "error") {
    const limit = usageLimitOf(item);
    const signIn = isSignInError(item);
    return (
      <div
        data-thread-item={item.id}
        className="flex flex-col gap-1.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-chrome"
      >
        <div className="flex items-start gap-2">
          <HugeiconsIcon
            icon={Alert02Icon}
            size={13}
            className="mt-0.5 shrink-0 text-destructive"
          />
          <span className="min-w-0 flex-1 text-foreground/90">{item.text}</span>
        </div>
        {limit?.resetsAt ? (
          <span className="pl-5 text-note text-muted-foreground">
            Resets at {clock(limit.resetsAt)} your time
          </span>
        ) : null}
        {latest && actions && (limit || signIn) ? (
          <div className="flex flex-wrap items-center gap-1.5 pl-5">
            {signIn ? (
              <button
                type="button"
                onClick={actions.onSignIn}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-foreground hover:bg-accent"
              >
                <HugeiconsIcon icon={ComputerTerminal01Icon} size={12} />
                Sign in again (/login)
              </button>
            ) : null}
            {limit ? (
              <>
                <button
                  type="button"
                  onClick={actions.onResumeNow}
                  className="inline-flex h-7 items-center rounded-md border border-border/70 bg-background px-2 text-foreground hover:bg-accent"
                >
                  Resume now
                </button>
                {limit.resetsAt && limit.resetsAt > Date.now() ? (
                  actions.resumeAt ? (
                    <button
                      type="button"
                      onClick={() => actions.onResumeAt(null)}
                      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      Resuming at {clock(actions.resumeAt)} · Cancel
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => actions.onResumeAt(limit.resetsAt)}
                      className="inline-flex h-7 items-center rounded-md border border-border/70 bg-background px-2 text-foreground hover:bg-accent"
                    >
                      Resume at reset
                    </button>
                  )
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div
      data-thread-item={item.id}
      className="flex items-center gap-2 text-note text-muted-foreground"
    >
      <span className="h-px flex-1 bg-border/70" />
      {meta?.kind === "branch" ? (
        <HugeiconsIcon icon={GitBranchIcon} size={11} />
      ) : null}
      {item.text}
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

// ------------------------------------------------------------ the goal

/** The session's /goal, as T3 shows it above the composer. */
export function GoalRow({
  goal,
  disabled,
  onClear,
}: {
  goal: {
    condition: string;
    met: boolean;
    reason?: string;
    iterations?: number;
  };
  disabled: boolean;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/60 bg-card/40 px-3 py-1.5 text-chrome">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            goal.met ? "bg-emerald-500" : "bg-amber-500",
          )}
        />
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="min-w-0 flex-1 truncate text-left text-foreground/90"
          title={goal.condition}
        >
          Goal: {goal.condition}
        </button>
        <span className="shrink-0 text-note text-muted-foreground">
          {goal.met
            ? "Met"
            : goal.iterations
              ? `Checked ${goal.iterations}×`
              : "Working toward it"}
        </span>
        {!goal.met ? (
          <button
            type="button"
            disabled={disabled}
            onClick={onClear}
            title="Stop working toward the goal (/goal clear)"
            className="shrink-0 rounded px-1.5 text-note text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            Clear
          </button>
        ) : null}
      </div>
      {open && goal.reason ? (
        <p className="whitespace-pre-wrap pl-3.5 text-note text-muted-foreground">
          {goal.reason}
        </p>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------- steers, queue

/** A message the user typed while the agent worked, read mid-turn. */
export function SteerBubble({ item }: { item: ChatItem }) {
  return (
    <div
      data-thread-item={item.id}
      data-thread-user=""
      className="flex flex-col items-end gap-0.5 py-1"
    >
      <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-muted px-3 py-1.5 text-body text-foreground">
        {item.text}
      </div>
      <span className="text-note text-muted-foreground">Steer · read</span>
    </div>
  );
}

/** Messages in the agent's own queue that it has not read yet. */
export function QueuedBubbles({ texts }: { texts: string[] }) {
  if (!texts.length) return null;
  return (
    <div className="flex flex-col items-end gap-1.5">
      {texts.map((text, at) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: the same text may wait twice
          key={at}
          className="flex flex-col items-end gap-0.5"
        >
          <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl border border-border/70 border-dashed px-3 py-1.5 text-body text-muted-foreground">
            {text}
          </div>
          <span className="text-note text-muted-foreground">
            Steer · waiting to be read
          </span>
        </div>
      ))}
    </div>
  );
}

/** Commands the agent left running in the background. */
export function BackgroundLine({
  items,
  cwd,
}: {
  items: ChatItem[];
  cwd: string | null;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/60 bg-card/30 px-3 py-1.5 text-chrome">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
      >
        <HugeiconsIcon
          icon={Loading03Icon}
          size={12}
          className="shrink-0 motion-safe:animate-spin"
        />
        <span className="min-w-0 truncate">
          Running in the background ·{" "}
          <span className="font-mono text-note">
            {relativeSummary(items[items.length - 1].text, cwd)}
          </span>
        </span>
        {items.length > 1 ? (
          <span className="shrink-0">and {items.length - 1} more</span>
        ) : null}
      </button>
      {open ? (
        <ul className="flex flex-col gap-0.5 pl-5">
          {items.map((item) => (
            <li
              key={item.id}
              className="truncate font-mono text-note text-muted-foreground"
            >
              {relativeSummary(item.text, cwd)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** What the agent's terminal shows of its work right now. */
export function LiveTail({
  status,
  lines,
}: {
  status: string | null;
  lines: string[];
}) {
  if (!status && !lines.length) return null;
  return (
    <div className="flex flex-col gap-0.5 pl-1" aria-hidden>
      {status ? (
        <span className="truncate text-note text-muted-foreground">
          {status}
        </span>
      ) : null}
      {lines.length ? (
        <pre className="max-h-24 overflow-hidden whitespace-pre-wrap break-words rounded-md bg-muted/25 px-2 py-1 font-mono text-note text-muted-foreground/90">
          {lines.join("\n")}
        </pre>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------ read aloud

type Speech = {
  id: string | null;
  paused: boolean;
  rate: number;
};

export const useReadAloud = create<Speech>(() => ({
  id: null,
  paused: false,
  rate: 1,
}));

/** Text to say: Markdown marks, links and code blocks left out. */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " (code) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~>|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function chunks(text: string): string[] {
  const parts = text.match(/[^.!?]+[.!?]*\s*/g) ?? [text];
  const out: string[] = [];
  let current = "";
  for (const part of parts) {
    if ((current + part).length > 220 && current) {
      out.push(current);
      current = "";
    }
    current += part;
  }
  if (current.trim()) out.push(current);
  return out;
}

export function stopReading() {
  window.speechSynthesis?.cancel();
  useReadAloud.setState({ id: null, paused: false });
}

export function readAloud(id: string, markdown: string) {
  const synth = window.speechSynthesis;
  if (!synth) return;
  synth.cancel();
  const parts = chunks(speakable(markdown));
  if (!parts.length) return;
  const { rate } = useReadAloud.getState();
  useReadAloud.setState({ id, paused: false });
  parts.forEach((part, at) => {
    const utterance = new SpeechSynthesisUtterance(part);
    utterance.rate = rate;
    if (at === parts.length - 1)
      utterance.onend = () => {
        if (useReadAloud.getState().id === id)
          useReadAloud.setState({ id: null, paused: false });
      };
    synth.speak(utterance);
  });
}

export function ReadAloudButton({ id, text }: { id: string; text: string }) {
  const speaking = useReadAloud((s) => s.id === id);
  return (
    <button
      type="button"
      aria-label={speaking ? "Stop reading" : "Read aloud"}
      title={speaking ? "Stop reading" : "Read aloud"}
      onClick={() => (speaking ? stopReading() : readAloud(id, text))}
      className={cn(
        "grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground",
        speaking && "text-primary",
      )}
    >
      <HugeiconsIcon icon={speaking ? StopIcon : VolumeHighIcon} size={12} />
    </button>
  );
}

const RATES = [1, 1.25, 1.5, 2, 0.75];

/** The player while a reply is read aloud. */
export function ReadAloudBar() {
  const { id, paused, rate } = useReadAloud();
  if (!id) return null;
  return (
    <div className="flex items-center gap-1 rounded-full border border-border/70 bg-popover px-2 py-0.5 text-chrome text-muted-foreground shadow-md">
      <HugeiconsIcon icon={VolumeHighIcon} size={12} />
      <span className="px-1">Reading aloud</span>
      <button
        type="button"
        aria-label={paused ? "Go on" : "Pause"}
        onClick={() => {
          if (paused) window.speechSynthesis.resume();
          else window.speechSynthesis.pause();
          useReadAloud.setState({ paused: !paused });
        }}
        className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={paused ? PlayIcon : PauseIcon} size={11} />
      </button>
      <button
        type="button"
        title="Speed, for the next reply read"
        onClick={() =>
          useReadAloud.setState({
            rate: RATES[(RATES.indexOf(rate) + 1) % RATES.length],
          })
        }
        className="rounded px-1 font-mono text-note hover:bg-accent hover:text-foreground"
      >
        {rate}×
      </button>
      <button
        type="button"
        aria-label="Stop reading"
        onClick={stopReading}
        className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={Cancel01Icon} size={11} />
      </button>
    </div>
  );
}
