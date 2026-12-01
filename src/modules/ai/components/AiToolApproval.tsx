import { Button } from "@/components/ui/button";
import { joinBeat } from "@/lib/beat";
import { cn } from "@/lib/utils";
import {
  Cancel01Icon,
  Edit02Icon,
  FileEditIcon,
  FilePlusIcon,
  FolderAddIcon,
  TerminalIcon,
  Tick02Icon,
  ToolsIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ToolUIPart } from "ai";
import { memo } from "react";
import { runPath } from "../lib/runContext";
import { runSnapshot, shellFolder } from "../lib/runs";
import { useChatStore } from "../store/chatStore";

type Props = {
  part: Extract<ToolUIPart, { state: "approval-requested" }>;
  toolName: string;
  onRespond: (approved: boolean) => void;
};

const TOOL_META: Record<string, { label: string; icon: typeof FilePlusIcon }> =
  {
    write_file: { label: "Write file", icon: FilePlusIcon },
    edit: { label: "Edit file", icon: FileEditIcon },
    multi_edit: { label: "Edit file (batch)", icon: Edit02Icon },
    create_directory: { label: "Create directory", icon: FolderAddIcon },
    bash_run: { label: "Run shell command", icon: TerminalIcon },
    bash_background: { label: "Spawn background process", icon: TerminalIcon },
    terminal_open: { label: "Open shared terminal", icon: TerminalIcon },
    terminal_close: { label: "Close shared terminal", icon: TerminalIcon },
    terminal_insert: {
      label: "Insert into shared terminal",
      icon: TerminalIcon,
    },
    terminal_execute: { label: "Run in shared terminal", icon: TerminalIcon },
    terminal_interrupt: {
      label: "Interrupt shared terminal",
      icon: TerminalIcon,
    },
  };

function AiToolApprovalImpl({ part, toolName, onRespond }: Props) {
  const meta = TOOL_META[toolName];
  const label = meta?.label ?? toolName;
  const Icon = meta?.icon ?? ToolsIcon;
  const input = part.input as Record<string, unknown>;

  return (
    <div className="rounded-lg border border-border bg-card shadow-sm">
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <span
          ref={joinBeat}
          className="anbo-beat size-1.5 shrink-0 rounded-full bg-amber-500"
        />
        <HugeiconsIcon
          icon={Icon}
          size={13}
          strokeWidth={1.75}
          className="shrink-0 text-muted-foreground"
        />
        <span className="text-[12px] font-medium text-foreground">{label}</span>
        <span className="ml-auto text-[10px] text-muted-foreground">
          needs approval
        </span>
      </div>

      <div className="px-3 py-2.5">
        <PreviewBlock
          toolName={toolName}
          input={input}
          approvalId={part.approval.id}
        />
        {part.approval.requestReason ? (
          <div className="mt-1.5 text-[10.5px] text-muted-foreground">
            Asks: {part.approval.requestReason}
          </div>
        ) : null}
      </div>

      {/* A press on an answer leaves the keyboard where the user types: a
          terminal or an editor keeps its keys (`data-ai-answer`, diffTabPlan). */}
      <div
        data-ai-answer
        className="flex items-center justify-end gap-1.5 border-t border-border/60 px-3 py-2"
      >
        <Button
          size="sm"
          variant="ghost"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onRespond(false)}
          className="h-7 gap-1.5 text-[11px]"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={12} strokeWidth={2} />
          Deny
        </Button>
        <Button
          size="sm"
          variant="default"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onRespond(true)}
          className="h-7 gap-1.5 text-[11px]"
        >
          <HugeiconsIcon icon={Tick02Icon} size={12} strokeWidth={2} />
          Approve
        </Button>
      </div>
    </div>
  );
}

export const AiToolApproval = memo(AiToolApprovalImpl, (a, b) => {
  // The approval card never changes content for a given approvalId — once
  // the model has emitted the approval-requested part with its input, we
  // don't want to re-render on every downstream token.
  return (
    a.toolName === b.toolName &&
    a.part.approval.id === b.part.approval.id &&
    a.onRespond === b.onRespond
  );
});

/**
 * A file tool's path as the tool will resolve it, so the card names the file
 * the answer is about: the model's own path may be relative, and the
 * workspace in view may not be the one the run works in.
 */
function landed(path: unknown): string {
  const state = useChatStore.getState();
  return runPath(state.activeSessionId, String(path ?? ""), state.live.getCwd);
}

/** The folder a shell command of the conversation shown will run in. */
function shellHome(toolName: string): string | null {
  const state = useChatStore.getState();
  const id = state.activeSessionId;
  if (toolName === "bash_run") return shellFolder(id) ?? state.live.getCwd();
  if (toolName !== "bash_background") return null;
  const run = runSnapshot(id);
  return run ? run.cwd : state.live.getCwd();
}

/**
 * The way from a file change's card to its diff tab. The tab comes in front
 * by itself only while the user is in the AI panel or nowhere (see
 * `diffTabMayComeForward`): from a terminal or an editor this brings it. Like
 * the card's answers, its press leaves the focus where the user types.
 */
function DiffTabLink({ approvalId }: { approvalId: string }) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => useChatStore.getState().live.showAiDiffTab(approvalId)}
      className="rounded-sm underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      review in the diff tab
    </button>
  );
}

function PreviewBlock({
  toolName,
  input,
  approvalId,
}: {
  toolName: string;
  input: Record<string, unknown>;
  approvalId: string;
}) {
  if (toolName === "terminal_open") {
    return (
      <div className="font-mono text-[11px] text-muted-foreground">
        {String(input.title ?? "")}
      </div>
    );
  }
  if (toolName === "terminal_close") {
    return (
      <div className="font-mono text-[11px] text-muted-foreground">
        {String(input.terminalId ?? "")}
      </div>
    );
  }
  if (toolName === "terminal_interrupt") {
    return (
      <div className="space-y-1.5 font-mono text-[11px]">
        <div className="text-muted-foreground">
          {String(input.terminalId ?? "")}
        </div>
        <pre className="rounded-md bg-muted/60 p-2">Ctrl+C</pre>
      </div>
    );
  }
  if (
    toolName === "bash_run" ||
    toolName === "bash_background" ||
    toolName === "terminal_insert" ||
    toolName === "terminal_execute"
  ) {
    const cwd =
      typeof input.cwd === "string" && input.cwd
        ? input.cwd
        : shellHome(toolName);
    return (
      <div className="space-y-1.5">
        {cwd && (
          <div className="break-all font-mono text-[10.5px] text-muted-foreground">
            {cwd}
          </div>
        )}
        <pre
          className={cn(
            "max-h-40 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-relaxed",
          )}
        >
          {String(input.command ?? input.text ?? "")}
        </pre>
      </div>
    );
  }
  // For file mutations we deliberately do NOT preview content here —
  // streamed write/edit content thrashes the UI and the AI diff tab is the
  // authoritative place to review the change. Show just the path + a
  // one-line size hint so the user knows what's being touched.
  if (toolName === "write_file") {
    const content = typeof input.content === "string" ? input.content : "";
    const lines = content ? content.split("\n").length : 0;
    return (
      <div className="space-y-0.5 font-mono text-[11px]">
        <div className="break-all text-muted-foreground">
          {landed(input.path)}
        </div>
        <div className="text-[10.5px] text-muted-foreground/80">
          {lines} line{lines === 1 ? "" : "s"} ·{" "}
          <DiffTabLink approvalId={approvalId} />
        </div>
      </div>
    );
  }
  if (toolName === "edit") {
    const oldStr = typeof input.old_string === "string" ? input.old_string : "";
    const newStr = typeof input.new_string === "string" ? input.new_string : "";
    const removed = oldStr ? oldStr.split("\n").length : 0;
    const added = newStr ? newStr.split("\n").length : 0;
    return (
      <div className="space-y-0.5 font-mono text-[11px]">
        <div className="break-all text-muted-foreground">
          {landed(input.path)}
          {input.replace_all ? " · replace all" : ""}
        </div>
        <div className="text-[10.5px] text-muted-foreground/80">
          −{removed} / +{added} line{added === 1 && removed === 1 ? "" : "s"} ·{" "}
          <DiffTabLink approvalId={approvalId} />
        </div>
      </div>
    );
  }
  if (toolName === "multi_edit") {
    const edits = Array.isArray(input.edits)
      ? (input.edits as Array<{ old_string?: string; new_string?: string }>)
      : [];
    return (
      <div className="space-y-0.5 font-mono text-[11px]">
        <div className="break-all text-muted-foreground">
          {landed(input.path)}
        </div>
        <div className="text-[10.5px] text-muted-foreground/80">
          {edits.length} edit{edits.length === 1 ? "" : "s"} ·{" "}
          <DiffTabLink approvalId={approvalId} />
        </div>
      </div>
    );
  }
  if (toolName === "create_directory") {
    return (
      <div className="break-all font-mono text-[11px] text-muted-foreground">
        {landed(input.path)}
      </div>
    );
  }
  return (
    <pre className="overflow-auto rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-relaxed">
      {JSON.stringify(input, null, 2)}
    </pre>
  );
}
