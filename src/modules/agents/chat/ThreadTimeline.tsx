import { Shimmer } from "@/components/ai-elements/shimmer";
import { cn } from "@/lib/utils";
import { BusySpinner } from "@/modules/ai/components/BusySpinner";
import { currentWorkspaceEnv } from "@/modules/workspace/env";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  BrowserIcon,
  BubbleChatQuestionIcon,
  Cancel01Icon,
  CommandLineIcon,
  Copy01Icon,
  FileEditIcon,
  FileViewIcon,
  FloppyDiskIcon,
  GitForkIcon,
  Globe02Icon,
  McpServerIcon,
  NoteIcon,
  PencilEdit02Icon,
  QuoteDownIcon,
  Robot01Icon,
  Search01Icon,
  SparklesIcon,
  Tick02Icon,
  UndoIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { memo, useEffect, useMemo, useState } from "react";
import {
  type ChatItem,
  dayLabel,
  type EditMeta,
  formatDuration,
  groupTitle,
  mcpTool,
  relativeSummary,
  type SubagentMeta,
  type ToolKind,
  type Turn,
  toolKind,
  type WorkEntry,
  workSummary,
} from "./chatItems";
import {
  ImageStrip,
  LiveTail,
  localImage,
  type NoteActions,
  NoteRow,
  ReadAloudButton,
  SteerBubble,
  ToolDetail,
} from "./ThreadRows";
import { useThreadAwake } from "./threadAwake";
import { ChangesRow, type TurnChanges } from "./threadChanges";
import { commandProgram } from "./threadExtras";
import { mediaKindOf, openFileRef } from "./threadFiles";
import { splitAttachments } from "./threadInput";
import { NamedImages, ThreadCwd, ThreadMarkdown } from "./threadMarkdown";
import { FileChip, LocalMedia } from "./threadMedia";

const KIND_ICON: Record<ToolKind, typeof Tick02Icon> = {
  read: FileViewIcon,
  search: Search01Icon,
  edit: FileEditIcon,
  command: CommandLineIcon,
  web: Globe02Icon,
  browser: BrowserIcon,
  subagent: Robot01Icon,
  todos: Tick02Icon,
  question: BubbleChatQuestionIcon,
  plan: NoteIcon,
  mcp: McpServerIcon,
  other: SparklesIcon,
};

/** A tool's name; an MCP tool shows its server, as T3 does. */
function ToolName({ tool }: { tool: string | undefined }) {
  const mcp = mcpTool(tool);
  if (!mcp) return <span className="shrink-0 text-foreground/80">{tool}</span>;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1"
      title={`MCP tool ${mcp.name} on ${mcp.server}`}
    >
      <HugeiconsIcon
        icon={McpServerIcon}
        size={11}
        className="text-muted-foreground"
      />
      <span className="text-muted-foreground">{mcp.server}</span>
      <span className="text-foreground/80">{mcp.name}</span>
    </span>
  );
}

/** A clock that ticks once a second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  const ticking = useThreadAwake() && on;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function clockTime(at: number | undefined): string {
  if (!at) return "";
  return new Date(at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copy"
      title={copied ? "Copied" : "Copy"}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1_200);
        });
      }}
      className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
    >
      <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
    </button>
  );
}

/** Actions on a message that go back in the conversation (round 174). */
export type BranchActions = {
  /** Rewinds to before this prompt; its text comes back to the composer. */
  editFrom?: (item: ChatItem) => void;
  /** A new thread with the conversation up to this answer. */
  forkFrom?: (item: ChatItem) => void;
  /** Puts the files back as they were before this prompt (round 177). */
  revertFrom?: (item: ChatItem) => void;
};

function MessageActions({
  item,
  align,
  onQuote,
  onAskSide,
  branch,
}: {
  item: ChatItem;
  align: "start" | "end";
  onQuote?: (text: string) => void;
  /** Opens a side chat on this reply or the part of it selected. */
  onAskSide?: (text: string) => void;
  branch?: BranchActions;
}) {
  return (
    <div
      className={cn(
        "flex h-5 items-center gap-1 text-note text-muted-foreground opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100",
        align === "end" && "justify-end",
      )}
    >
      <span>{clockTime(item.at)}</span>
      <CopyButton text={item.text} />
      {align === "start" ? (
        <ReadAloudButton id={item.id} text={item.text} />
      ) : null}
      {onQuote ? (
        <button
          type="button"
          aria-label="Reply to this"
          title="Reply to this (quotes the selection, or the whole reply)"
          onClick={() => {
            const picked = window.getSelection()?.toString().trim();
            onQuote(picked || item.text);
          }}
          className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={QuoteDownIcon} size={12} />
        </button>
      ) : null}
      {align === "start" && onAskSide ? (
        <button
          type="button"
          aria-label="Ask in side chat"
          title="Ask in side chat (about the selection, or the whole reply)"
          onClick={() => {
            const picked = window.getSelection()?.toString().trim();
            onAskSide(picked || item.text);
          }}
          className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={BubbleChatQuestionIcon} size={12} />
        </button>
      ) : null}
      {align === "end" && branch?.editFrom ? (
        <button
          type="button"
          aria-label="Edit from here"
          title="Edit from here: the conversation goes back to before this message, and the message comes back to the box below"
          onClick={() => branch.editFrom?.(item)}
          className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={PencilEdit02Icon} size={12} />
        </button>
      ) : null}
      {align === "end" && branch?.revertFrom ? (
        <button
          type="button"
          aria-label="Put the files back as before this message"
          title="Put the files back as they were before this message"
          onClick={() => branch.revertFrom?.(item)}
          className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={UndoIcon} size={12} />
        </button>
      ) : null}
      {align === "start" && branch?.forkFrom ? (
        <button
          type="button"
          aria-label="Fork from here"
          title="Fork from here: a new thread with the conversation up to this answer"
          onClick={() => branch.forkFrom?.(item)}
          className="grid size-5 place-items-center rounded hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon icon={GitForkIcon} size={12} />
        </button>
      ) : null}
    </div>
  );
}

const LONG_MESSAGE = 900;

const UserMessage = memo(function UserMessage({
  item,
  branch,
  scheduled,
}: {
  item: ChatItem;
  branch?: BranchActions;
  /** The scheduled task that sent it (round 179). */
  scheduled?: string | null;
}) {
  const { text, files } = splitAttachments(item.text);
  const images = files.filter((file) => mediaKindOf(file.path) === "image");
  const players = files.filter((file) => {
    const kind = mediaKindOf(file.path);
    return kind === "video" || kind === "audio";
  });
  const others = files.filter((file) => !mediaKindOf(file.path));
  const long = text.length > LONG_MESSAGE;
  const [open, setOpen] = useState(false);
  return (
    <div
      data-thread-item={item.id}
      data-thread-user=""
      className="group/message flex flex-col items-end gap-1"
    >
      {scheduled ? (
        <span className="text-note text-muted-foreground">
          Scheduled · {scheduled}
        </span>
      ) : null}
      {images.length ? (
        <div className="max-w-[80%]">
          <ImageStrip
            ids={images.map((file) => localImage(file.path))}
            size={96}
            align="end"
          />
        </div>
      ) : null}
      {players.map((file) => (
        <div key={file.path} className="flex max-w-[80%] justify-end">
          <LocalMedia path={file.path} name={file.name} small />
        </div>
      ))}
      {others.length ? (
        <div className="flex max-w-[80%] flex-wrap justify-end gap-1">
          {others.map((file) => (
            <FileChip key={file.path} path={file.path} name={file.name} />
          ))}
        </div>
      ) : null}
      {item.images?.length ? (
        <div className="max-w-[80%]">
          <ImageStrip ids={item.images} size={96} align="end" />
        </div>
      ) : null}
      {text ? (
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-muted px-3.5 py-2 text-main leading-relaxed text-foreground">
          {long && !open ? `${text.slice(0, LONG_MESSAGE)}…` : text}
          {long ? (
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              className="mt-1 block text-chrome text-muted-foreground hover:text-foreground"
            >
              {open ? "Show less" : "Show full message"}
            </button>
          ) : null}
        </div>
      ) : null}
      <MessageActions item={item} align="end" branch={branch} />
    </div>
  );
});

const AssistantText = memo(function AssistantText({
  item,
  quiet,
  onQuote,
  onAskSide,
  branch,
}: {
  item: ChatItem;
  quiet?: boolean;
  onQuote?: (text: string) => void;
  /** Opens a side chat on this reply or the part of it selected. */
  onAskSide?: (text: string) => void;
  branch?: BranchActions;
}) {
  return (
    <div data-thread-item={item.id} className="group/message min-w-0">
      <div
        className={cn(
          "thread-md min-w-0",
          quiet
            ? "text-body text-muted-foreground"
            : "text-main text-foreground",
        )}
      >
        <ThreadMarkdown text={item.text} />
        {quiet ? null : <NamedImages text={item.text} />}
      </div>
      {quiet ? null : (
        <MessageActions
          item={item}
          align="start"
          onQuote={onQuote}
          onAskSide={onAskSide}
          branch={branch}
        />
      )}
    </div>
  );
});

function absolutePath(file: string, cwd: string | null): string {
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(file) || !cwd) return file;
  return `${cwd.replace(/[\\/]+$/, "")}/${file}`;
}

function openFile(path: string) {
  void openFileRef({ path, line: null });
}

function DiffLines({ meta, cwd }: { meta: EditMeta; cwd: string | null }) {
  return (
    <div className="mt-1 overflow-hidden rounded-md border border-border/60">
      <div className="flex items-center justify-between gap-2 border-border/60 border-b bg-muted/40 px-2 py-1 text-note">
        <span className="min-w-0 truncate font-mono text-muted-foreground">
          {relativeSummary(meta.file, cwd)}
        </span>
        <button
          type="button"
          onClick={() => openFile(absolutePath(meta.file, cwd))}
          className="shrink-0 rounded px-1.5 text-foreground hover:bg-accent"
        >
          Open file
        </button>
      </div>
      <pre className="panel-scrollbar max-h-72 overflow-auto py-1 font-mono text-note leading-[1.55]">
        {meta.lines.map((line, at) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have no id and never reorder
            key={at}
            className={cn(
              "whitespace-pre px-2",
              line.startsWith("+") && "bg-emerald-500/10 text-emerald-300",
              line.startsWith("-") && "bg-red-500/10 text-red-300",
              !line.startsWith("+") &&
                !line.startsWith("-") &&
                "text-muted-foreground",
            )}
          >
            {line || " "}
          </div>
        ))}
        {meta.more > 0 ? (
          <div className="px-2 text-muted-foreground">
            {meta.more} more lines
          </div>
        ) : null}
      </pre>
    </div>
  );
}

function StatusIcon({ status }: { status: ChatItem["status"] }) {
  if (status === "running")
    return <BusySpinner decorative className="size-3 text-muted-foreground" />;
  return (
    <HugeiconsIcon
      icon={status === "error" ? Cancel01Icon : Tick02Icon}
      size={12}
      className={cn(
        "shrink-0",
        status === "error" && "text-destructive",
        status === "done" && "text-muted-foreground/60",
      )}
    />
  );
}

const ToolRow = memo(function ToolRow({
  item,
  cwd,
}: {
  item: ChatItem;
  cwd: string | null;
}) {
  const edit = item.meta?.kind === "edit" ? item.meta : null;
  const kind = toolKind(item);
  const output = item.detail;
  const openable =
    !!edit?.lines.length || !!output || !!item.input || !!item.images?.length;
  const [open, setOpen] = useState(false);
  const summary = relativeSummary(
    edit ? edit.file || item.text : item.text,
    cwd,
  );
  // A command reads as T3 names it: "Ran npm", "Failed cargo".
  const background = item.meta?.kind === "background" ? item.meta : null;
  const program = kind === "command" ? commandProgram(item.text) : "";
  const ran =
    kind === "command" && program
      ? background && item.status === "running"
        ? background.moved
          ? `Running ${program} in the background to read your message`
          : `Running ${program} in the background`
        : `${item.status === "running" ? "Running" : item.status === "error" ? "Failed" : "Ran"} ${program}`
      : null;
  return (
    <div className="min-w-0">
      <button
        type="button"
        disabled={!openable}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={openable ? open : undefined}
        className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-chrome enabled:hover:bg-accent/60"
      >
        <StatusIcon status={item.status} />
        {ran ? (
          <span
            className={cn(
              "shrink-0",
              item.status === "error"
                ? "text-destructive"
                : "text-foreground/80",
            )}
            title={item.tool}
          >
            {ran}
          </span>
        ) : (
          <ToolName tool={item.tool} />
        )}
        <span className="min-w-0 truncate font-mono text-note text-muted-foreground">
          {summary}
        </span>
        {edit ? (
          <span className="shrink-0 font-mono text-note">
            <span className="text-emerald-400">+{edit.added}</span>{" "}
            <span className="text-red-400">-{edit.removed}</span>
          </span>
        ) : null}
        {openable ? (
          <HugeiconsIcon
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={11}
            className="ml-auto shrink-0 text-muted-foreground"
          />
        ) : null}
      </button>
      {open && edit ? <DiffLines meta={edit} cwd={cwd} /> : null}
      {open && !edit ? <ToolDetail item={item} cwd={cwd} kind={kind} /> : null}
      {!open && item.images?.length ? (
        <div className="mt-1">
          <ImageStrip ids={item.images} size={40} />
        </div>
      ) : null}
    </div>
  );
});

function WorkGroup({
  tool,
  items,
  cwd,
  open: startOpen,
}: {
  tool: ToolKind;
  items: ChatItem[];
  cwd: string | null;
  open: boolean;
}) {
  const [open, setOpen] = useState(startOpen);
  const running = items.some((item) => item.status === "running");
  const failed = items.filter((item) => item.status === "error").length;
  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-chrome text-muted-foreground hover:bg-accent/60 hover:text-foreground"
      >
        {running ? (
          <BusySpinner decorative className="size-[13px]" />
        ) : (
          <HugeiconsIcon
            icon={KIND_ICON[tool]}
            size={13}
            className="shrink-0"
          />
        )}
        <span>{groupTitle(tool, items)}</span>
        {failed ? (
          <span className="text-destructive">{failed} failed</span>
        ) : null}
        <HugeiconsIcon
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          size={11}
          className="shrink-0"
        />
      </button>
      {open ? (
        <div className="ml-[7px] flex flex-col border-border/60 border-l pl-2.5">
          {items.map((item) => (
            <ToolRow key={item.id} item={item} cwd={cwd} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function SubagentCard({
  item,
  onOpen,
}: {
  item: ChatItem;
  onOpen: (item: ChatItem) => void;
}) {
  const meta = item.meta as SubagentMeta;
  const running = item.status === "running";
  const now = useNow(running);
  const elapsed = running
    ? item.at
      ? now - item.at
      : undefined
    : meta.durationMs;
  const state =
    item.status === "error"
      ? "Failed"
      : running
        ? meta.background
          ? "Running in the background"
          : "Running"
        : "Done";
  const facts = [
    meta.agentType,
    elapsed !== undefined ? `${state} ${formatDuration(elapsed)}` : state,
    meta.toolUses
      ? `${meta.toolUses} tool call${meta.toolUses === 1 ? "" : "s"}`
      : null,
  ].filter(Boolean);
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-border/60 bg-card/40 px-3 py-2 text-left hover:bg-accent/50"
    >
      <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
        {running ? (
          <BusySpinner decorative className="size-[13px]" />
        ) : (
          <HugeiconsIcon icon={Robot01Icon} size={13} />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body text-foreground">
          {meta.description || item.text || "Subagent"}
        </span>
        <span
          className={cn(
            "truncate text-note",
            item.status === "error"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {facts.join(" · ")}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-0.5 text-chrome text-muted-foreground">
        Open
        <HugeiconsIcon icon={ArrowRight01Icon} size={11} />
      </span>
    </button>
  );
}

/** The plan Claude proposed, to read, copy or keep in the workspace. */
function PlanCard({ item, cwd }: { item: ChatItem; cwd: string | null }) {
  const plan = item.meta?.kind === "plan" ? item.meta.plan : item.text;
  const [open, setOpen] = useState(true);
  const [saved, setSaved] = useState<string | null>(null);
  const save = async () => {
    if (!cwd) return;
    // Local time, as the user reads it: plan-20261217-1504.md.
    const now = new Date();
    const two = (value: number) => String(value).padStart(2, "0");
    const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
    const slash = cwd.includes("\\") || !cwd.includes("/") ? "\\" : "/";
    const path = `${cwd.replace(/[\\/]+$/, "")}${slash}plan-${stamp}.md`;
    try {
      await invoke("fs_write_file", {
        path,
        content: plan,
        workspace: currentWorkspaceEnv(),
        protected: true,
      });
      setSaved(path);
    } catch (caught) {
      setSaved(
        `Not saved: ${caught instanceof Error ? caught.message : String(caught)}`,
      );
    }
  };
  return (
    <div className="rounded-lg border border-border/70 bg-card/40">
      <div className="flex items-center gap-2 px-3 py-1.5 text-chrome">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <HugeiconsIcon
            icon={NoteIcon}
            size={13}
            className="shrink-0 text-muted-foreground"
          />
          <span className="text-foreground">Proposed plan</span>
          <HugeiconsIcon
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={11}
            className="text-muted-foreground"
          />
        </button>
        <CopyButton text={plan} />
        {cwd ? (
          <button
            type="button"
            aria-label="Save the plan in the workspace"
            title="Save it as a .md file in the workspace"
            onClick={() => void save()}
            className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon icon={FloppyDiskIcon} size={12} />
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="thread-md max-h-[28rem] overflow-y-auto border-border/60 border-t px-3 py-2 text-body text-foreground panel-scrollbar">
          <ThreadMarkdown text={plan} />
        </div>
      ) : null}
      {saved ? (
        <p className="border-border/60 border-t px-3 py-1 text-note text-muted-foreground">
          {saved.startsWith("Not saved") ? saved : `Saved: ${saved}`}
        </p>
      ) : null}
    </div>
  );
}

function WorkList({
  work,
  cwd,
  live,
  onOpenSubagent,
}: {
  work: WorkEntry[];
  cwd: string | null;
  live: boolean;
  onOpenSubagent: (item: ChatItem) => void;
}) {
  let lastGroup = -1;
  work.forEach((entry, at) => {
    if (entry.kind === "group") lastGroup = at;
  });
  return (
    <div className="flex flex-col gap-1">
      {work.map((entry, at) => {
        if (entry.kind === "text")
          return <AssistantText key={entry.item.id} item={entry.item} quiet />;
        if (entry.kind === "subagent")
          return (
            <SubagentCard
              key={entry.item.id}
              item={entry.item}
              onOpen={onOpenSubagent}
            />
          );
        if (entry.kind === "plan")
          return <PlanCard key={entry.item.id} item={entry.item} cwd={cwd} />;
        if (entry.kind === "steer")
          return <SteerBubble key={entry.item.id} item={entry.item} />;
        return (
          <WorkGroup
            key={entry.id}
            tool={entry.tool}
            items={entry.items}
            cwd={cwd}
            open={live && at === lastGroup}
          />
        );
      })}
    </div>
  );
}

/** How much of a turn's tool calls a thread shows, as T3's choice. */
export type ToolView = "all" | "failed" | "none";

const TurnView = memo(function TurnView({
  turn,
  cwd,
  live,
  stopped,
  toolView,
  liveTail,
  onOpenSubagent,
  onQuote,
  onAskSide,
  branch,
  changes,
  scheduledTitle,
}: {
  turn: Extract<Turn, { kind: "turn" }>;
  cwd: string | null;
  live: boolean;
  stopped: boolean;
  toolView: ToolView;
  liveTail?: { status: string | null; lines: string[] } | null;
  onOpenSubagent: (item: ChatItem) => void;
  onQuote?: (text: string) => void;
  /** Opens a side chat on this reply or the part of it selected. */
  onAskSide?: (text: string) => void;
  branch?: BranchActions;
  changes?: TurnChanges;
  scheduledTitle?: (text: string) => string | null;
}) {
  // A prompt whose turn has a checkpoint can put the files back.
  const hasRange = !!changes?.ranges.has(turn.id);
  const turnBranch = useMemo(
    () =>
      branch && hasRange && changes
        ? { ...branch, revertFrom: () => changes.onRevert(turn.id) }
        : branch,
    [branch, hasRange, changes, turn.id],
  );
  // The subagents at work in the live turn, shown as avatars as T3 does.
  const atWork = live
    ? turn.work.flatMap((entry) =>
        entry.kind === "subagent" && entry.item.status === "running"
          ? [entry.item]
          : [],
      )
    : [];
  const busy = atWork.length;
  const [open, setOpen] = useState(false);
  const now = useNow(live);
  const hasWork = turn.work.length > 0;
  const span =
    turn.startedAt !== undefined
      ? (live ? now : (turn.endedAt ?? turn.startedAt)) - turn.startedAt
      : undefined;
  // Subagents and plans stay in view when the turn is folded.
  const pinned = turn.work.filter(
    (entry) => entry.kind === "subagent" || entry.kind === "plan",
  );
  const summary = workSummary(turn.work);
  const facts = [
    summary || null,
    turn.subagents
      ? `${turn.subagents} subagent${turn.subagents === 1 ? "" : "s"}`
      : null,
    turn.failed ? `${turn.failed} failed` : null,
  ].filter(Boolean);
  // "Failed only": the groups with a failed call, and the cards.
  const failedWork = turn.work.filter(
    (entry) =>
      entry.kind !== "group" ||
      entry.items.some((item) => item.status === "error"),
  );
  const label = live
    ? `Working${span !== undefined ? ` for ${formatDuration(span)}` : ""}${busy ? ` · ${busy} subagent${busy === 1 ? "" : "s"} at work` : ""}`
    : turn.cutOff
      ? `Cut off by your next message${span !== undefined && hasWork ? ` after ${formatDuration(span)}` : ""}`
      : stopped && !hasWork
        ? "Stopped"
        : `${stopped ? "Stopped after" : "Worked for"} ${span !== undefined ? formatDuration(span) : "a while"}`;
  return (
    <ThreadCwd.Provider value={cwd}>
      <div className="flex flex-col gap-2">
        {turn.user ? (
          <UserMessage
            item={turn.user}
            branch={live ? undefined : turnBranch}
            scheduled={scheduledTitle?.(turn.user.text)}
          />
        ) : null}
        {toolView === "none" && !live ? (
          pinned.length ? (
            <WorkList
              work={pinned}
              cwd={cwd}
              live={false}
              onOpenSubagent={onOpenSubagent}
            />
          ) : null
        ) : toolView === "failed" && !live ? (
          failedWork.length ? (
            <WorkList
              work={failedWork}
              cwd={cwd}
              live={false}
              onOpenSubagent={onOpenSubagent}
            />
          ) : null
        ) : hasWork || live || stopped ? (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={live || open}
                disabled={live || !hasWork}
                className={cn(
                  "flex w-fit items-center gap-1.5 rounded px-1 py-0.5 text-chrome text-muted-foreground",
                  !live &&
                    hasWork &&
                    "hover:bg-accent/60 hover:text-foreground",
                )}
              >
                {live ? (
                  <Shimmer as="span">{label}</Shimmer>
                ) : (
                  <span>{label}</span>
                )}
                {facts.length && !live ? (
                  <span className="text-muted-foreground/70">
                    · {facts.join(" · ")}
                  </span>
                ) : null}
                {!live && hasWork ? (
                  <HugeiconsIcon
                    icon={open ? ArrowDown01Icon : ArrowRight01Icon}
                    size={11}
                  />
                ) : null}
              </button>
              {busy ? (
                <span className="-space-x-1 flex items-center">
                  {atWork.slice(0, 5).map((item) => {
                    const meta = item.meta as SubagentMeta;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onOpenSubagent(item)}
                        aria-label={`Open subagent ${meta.description || "at work"}`}
                        title={`${meta.description || "Subagent"}${meta.agentType ? ` (${meta.agentType})` : ""}: open its work`}
                        className="grid size-5 place-items-center rounded-full border border-background bg-muted text-muted-foreground hover:z-10 hover:text-foreground"
                      >
                        <HugeiconsIcon icon={Robot01Icon} size={11} />
                      </button>
                    );
                  })}
                  {busy > 5 ? (
                    <span className="pl-1.5 text-note text-muted-foreground">
                      +{busy - 5}
                    </span>
                  ) : null}
                </span>
              ) : null}
            </div>
            {live || open ? (
              <WorkList
                work={turn.work}
                cwd={cwd}
                live={live}
                onOpenSubagent={onOpenSubagent}
              />
            ) : null}
            {live && liveTail ? (
              <LiveTail status={liveTail.status} lines={liveTail.lines} />
            ) : null}
            {live || open ? null : pinned.length ? (
              <WorkList
                work={pinned}
                cwd={cwd}
                live={false}
                onOpenSubagent={onOpenSubagent}
              />
            ) : null}
          </div>
        ) : null}
        {turn.answer.map((item) => (
          <AssistantText
            key={item.id}
            item={item}
            onQuote={onQuote}
            onAskSide={onAskSide}
            branch={live ? undefined : branch}
          />
        ))}
        {changes && !live ? (
          <ChangesRow turnId={turn.id} changes={changes} />
        ) : null}
      </div>
    </ThreadCwd.Provider>
  );
});

function DayDivider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-note text-muted-foreground/80">
      <span className="h-px flex-1 bg-border/50" />
      {label}
      <span className="h-px flex-1 bg-border/50" />
    </div>
  );
}

export function ThreadTimeline({
  turns,
  cwd,
  working,
  toolView = "all",
  liveTail,
  noteActions,
  onOpenSubagent,
  onQuote,
  onAskSide,
  branch,
  changes,
  scheduledTitle,
}: {
  turns: Turn[];
  cwd: string | null;
  working: boolean;
  toolView?: ToolView;
  /** What the agent's terminal shows of its work, for the live turn. */
  liveTail?: { status: string | null; lines: string[] } | null;
  noteActions?: NoteActions;
  onOpenSubagent: (item: ChatItem) => void;
  onQuote?: (text: string) => void;
  /** Opens a side chat on this reply or the part of it selected. */
  onAskSide?: (text: string) => void;
  branch?: BranchActions;
  /** What each turn changed, from Anbo's checkpoints (round 177). */
  changes?: TurnChanges;
  /** The title of the scheduled task that sent a prompt, if one did. */
  scheduledTitle?: (text: string) => string | null;
}) {
  let day = "";
  let lastTurn = -1;
  turns.forEach((turn, at) => {
    if (turn.kind === "turn") lastTurn = at;
  });
  return (
    <div className="flex flex-col gap-5">
      {turns.map((turn, at) => {
        const when =
          turn.kind === "note"
            ? turn.item.at
            : (turn.user?.at ?? turn.startedAt);
        const label = when ? dayLabel(when) : "";
        // A line where the day changes, as T3 dates its rows.
        const divider =
          label && label !== day ? (
            <DayDivider
              key={`day:${turn.kind === "note" ? turn.item.id : turn.id}`}
              label={label}
            />
          ) : null;
        if (label) day = label;
        if (turn.kind === "note")
          return [
            divider,
            <NoteRow
              key={turn.item.id}
              item={turn.item}
              latest={at > lastTurn}
              actions={noteActions}
            />,
          ];
        const last = at === turns.length - 1;
        return [
          divider,
          <TurnView
            key={turn.id}
            turn={turn}
            cwd={cwd}
            live={last && working && !turn.stopped}
            stopped={turn.stopped}
            toolView={toolView}
            liveTail={last ? liveTail : null}
            onOpenSubagent={onOpenSubagent}
            onQuote={onQuote}
            onAskSide={onAskSide}
            branch={branch}
            changes={changes}
            scheduledTitle={scheduledTitle}
          />,
        ];
      })}
    </div>
  );
}
