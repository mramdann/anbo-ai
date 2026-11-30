import { Button } from "@/components/ui/button";
import { lastPathPart } from "@/lib/path";
import { cn } from "@/lib/utils";
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  Cancel01Icon,
  FileEditIcon,
  FilePlusIcon,
  FolderAddIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { useChatStore, type AgentRunStatus } from "../store/chatStore";
import { usePlanStore, type QueuedEdit } from "../store/planStore";

const REST_MS = 400;

// An empty file has no lines, and a final line break ends the last line: it
// does not start an empty one. Counted as one, a new one-line file with no
// final line break read "+1 −1", with a blank line shown as removed.
function linesOf(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The lines a change takes out and puts in. Coarse (set membership, no
 * order): enough for a review at a glance, the diff tab shows the real one.
 */
export function changedLines(
  original: string,
  proposed: string,
): { removed: string[]; added: string[] } {
  const a = linesOf(original);
  const b = linesOf(proposed);
  const setA = new Set(a);
  const setB = new Set(b);
  return {
    removed: a.filter((line) => !setB.has(line)),
    added: b.filter((line) => !setA.has(line)),
  };
}

const atRest = (status: AgentRunStatus) =>
  status === "idle" || status === "error";

export function PlanDiffReview() {
  const queue = usePlanStore((s) => s.queue);
  const hidden = usePlanStore((s) => s.reviewHidden);
  const hideReview = usePlanStore((s) => s.hideReview);
  const removeOne = usePlanStore((s) => s.removeOne);
  const clear = usePlanStore((s) => s.clear);
  const applyAll = usePlanStore((s) => s.applyAll);
  const [busy, setBusy] = useState(false);

  // The review lay over the panel from the first queued change on: over the
  // run, its Stop and the next approval card, which then could not be
  // answered. It comes up once the conversation shown rests, and a moment
  // after, so that the instant between an answer and the run going on does
  // not flash it.
  const rests = atRest(useChatStore((s) => s.agentMeta.status));
  const [rested, setRested] = useState(false);
  useEffect(() => {
    if (!rests) return;
    const timer = setTimeout(() => setRested(true), REST_MS);
    return () => {
      clearTimeout(timer);
      setRested(false);
    };
  }, [rests]);

  if (queue.length === 0 || hidden || !rests || !rested) return null;

  // What could not be applied stays in the queue and says why on its row.
  // No try and finally here: the React compiler gives up on a component that
  // has them, and the health check then counts nothing of the file.
  const onApply = () => {
    setBusy(true);
    void applyAll().finally(() => setBusy(false));
  };

  return (
    <PlanReviewPanel
      queue={queue}
      busy={busy}
      onBack={hideReview}
      onDiscard={clear}
      onApply={onApply}
      onReject={removeOne}
    />
  );
}

export function PlanReviewPanel({
  queue,
  busy,
  onBack,
  onDiscard,
  onApply,
  onReject,
}: {
  queue: QueuedEdit[];
  busy: boolean;
  onBack: () => void;
  onDiscard: () => void;
  onApply: () => void;
  onReject: (id: string) => void;
}) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-background/85 backdrop-blur-xl">
      <div className="flex items-center justify-between gap-2 border-b border-border/40 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {/* The way back: the answer and the composer are under the review. */}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6 shrink-0"
            onClick={onBack}
            aria-label="Back to chat"
            title="Back to chat · the changes stay queued"
          >
            <HugeiconsIcon icon={ArrowLeft01Icon} size={13} strokeWidth={2} />
          </Button>
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-[13px] font-semibold tracking-tight">
              Plan review
            </span>
            <span className="truncate text-[10.5px] text-muted-foreground">
              {queue.length} pending change{queue.length === 1 ? "" : "s"}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 text-[11px] hover:bg-destructive/10 hover:text-destructive"
            onClick={onDiscard}
            disabled={busy}
          >
            <HugeiconsIcon icon={Cancel01Icon} size={12} strokeWidth={2} />
            Discard all
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 text-[11px]"
            onClick={onApply}
            disabled={busy}
          >
            <HugeiconsIcon icon={Tick02Icon} size={12} strokeWidth={2} />
            Apply {queue.length}
          </Button>
        </div>
      </div>
      <ul className="flex flex-1 flex-col gap-1.5 overflow-auto p-3">
        {queue.map((q) => (
          <PlanRow key={q.id} item={q} onReject={() => onReject(q.id)} />
        ))}
      </ul>
    </div>
  );
}

/**
 * The strip under the panel's header: plan mode's own mark, and what waits in
 * the queue. It stays after plan mode is left with changes queued, since its
 * Review is then the way to them.
 */
export function PlanModeStrip() {
  const active = usePlanStore((s) => s.active);
  const queued = usePlanStore((s) => s.queue.length);
  const disable = usePlanStore((s) => s.disable);
  const showReview = usePlanStore((s) => s.showReview);
  const rests = atRest(useChatStore((s) => s.agentMeta.status));
  if (!active && queued === 0) return null;
  const action =
    "shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border/40 bg-muted/40 px-3 py-1.5">
      <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
      <span className="shrink-0 text-[11px] font-medium text-foreground">
        {active ? "Plan mode" : "Plan mode off"}
      </span>
      <span className="min-w-0 truncate text-[11px] text-muted-foreground">
        {queued > 0 ? `· ${queued} queued` : "· no edits queued"}
      </span>
      <span className="flex-1" />
      {/* Never over a run or a waiting card: the review opens at rest alone. */}
      {queued > 0 && rests ? (
        <button type="button" onClick={showReview} className={action}>
          Review
        </button>
      ) : null}
      {active ? (
        <button type="button" onClick={() => disable()} className={action}>
          Exit
        </button>
      ) : null}
    </div>
  );
}

function PlanRow({
  item,
  onReject,
}: {
  item: QueuedEdit;
  onReject: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isDir = item.kind === "create_directory";
  const isNew = item.isNewFile && !isDir;
  const stats = isDir
    ? null
    : changedLines(item.originalContent, item.proposedContent);
  const Icon = isDir
    ? FolderAddIcon
    : isNew
      ? FilePlusIcon
      : FileEditIcon;

  return (
    <li className="group/row overflow-hidden rounded-md border border-border/50 bg-card">
      <div className="flex items-start gap-2 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => !isDir && setOpen((v) => !v)}
          disabled={isDir}
          className={cn(
            "mt-0.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
            isDir && "invisible",
          )}
          aria-label="Toggle diff"
        >
          <HugeiconsIcon icon={ArrowDown01Icon} size={11} strokeWidth={1.75} />
        </button>
        <HugeiconsIcon
          icon={Icon}
          size={13}
          strokeWidth={1.75}
          className="mt-0.5 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5 font-mono text-[11.5px]">
            <span className="truncate text-foreground">
              {lastPathPart(item.path)}
            </span>
            {isNew ? (
              <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                new
              </span>
            ) : null}
          </div>
          <div className="truncate font-mono text-[10px] text-muted-foreground">
            {item.path}
          </div>
          {stats ? (
            <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">
                +{stats.added.length}
              </span>
              <span className="text-destructive">−{stats.removed.length}</span>
              <span className="text-muted-foreground">
                {item.kind === "multi_edit" ? "multi-edit" : item.kind}
              </span>
            </div>
          ) : (
            <div className="mt-0.5 text-[10px] text-muted-foreground">
              {item.description ?? "create directory"}
            </div>
          )}
          {item.error ? (
            <div className="mt-0.5 break-words text-[10px] text-destructive">
              Not applied: {item.error}
            </div>
          ) : null}
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-5 shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100"
          onClick={onReject}
          aria-label="Reject"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={1.75} />
        </Button>
      </div>
      {open && !isDir ? (
        <div className="border-t border-border/40 bg-muted/20 px-2.5 py-2">
          <UnifiedDiffPreview
            original={item.originalContent}
            proposed={item.proposedContent}
          />
        </div>
      ) : null}
    </li>
  );
}

function UnifiedDiffPreview({
  original,
  proposed,
}: {
  original: string;
  proposed: string;
}) {
  const { removed, added } = changedLines(original, proposed);
  const lines = [
    ...removed.map((text) => ({ kind: "del" as const, text })),
    ...added.map((text) => ({ kind: "add" as const, text })),
  ];

  if (lines.length === 0) {
    return (
      <div className="text-[11px] italic text-muted-foreground">
        no line-level changes
      </div>
    );
  }

  const MAX = 80;
  const shown = lines.slice(0, MAX);
  const rest = lines.length - shown.length;

  return (
    <div className="overflow-hidden rounded border border-border/40 font-mono text-[11px] leading-relaxed">
      <div className="max-h-72 overflow-auto">
        {shown.map((l, i) => (
          <div
            key={i}
            className={cn(
              "flex whitespace-pre",
              l.kind === "add"
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive",
            )}
          >
            <span className="w-4 shrink-0 select-none px-1 text-center opacity-70">
              {l.kind === "add" ? "+" : "-"}
            </span>
            <span className="min-w-0 flex-1 overflow-x-auto pr-2">
              {l.text || " "}
            </span>
          </div>
        ))}
        {rest > 0 ? (
          <div className="px-2 py-1 text-[10px] italic text-muted-foreground">
            … {rest} more changes
          </div>
        ) : null}
      </div>
    </div>
  );
}
