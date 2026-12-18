import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Comment01Icon,
  RefreshIcon,
  UndoIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import {
  type CommitLine,
  checkpointDiff,
  diffBase,
  recentCommits,
  useCheckpointVersions,
} from "@/modules/agents/lib/checkpoints";
import {
  type DiffFile,
  type DiffLine,
  excerptOf,
  type LineRef,
  lineSpan,
  linesBetween,
  parsePatch,
  splitRows,
} from "./diffParse";
import { useReviewComments } from "./reviewComments";
import { openFileRef } from "./threadFiles";

/**
 * The thread's diff panel (round 177), as T3's Diff pane: what a turn
 * changed, what is not committed, the branch since its base, or a commit;
 * unified or side by side; lines picked and commented on go to the message
 * box as review comments.
 */

export type DiffSource =
  | { kind: "turn"; turnId?: string }
  | { kind: "uncommitted" }
  | { kind: "branch" }
  | { kind: "commits"; sha?: string };

/** A turn whose changes can be shown: from its start checkpoint to its end,
 *  or to now while it runs. */
export type TurnOption = {
  id: string;
  label: string;
  from: string;
  to: string | null;
};

const SOURCES: { kind: DiffSource["kind"]; label: string }[] = [
  { kind: "turn", label: "Turn" },
  { kind: "uncommitted", label: "Uncommitted" },
  { kind: "branch", label: "Branch" },
  { kind: "commits", label: "Commits" },
];

/** Lines a file shows before "Show all". */
const FIRST_LINES = 600;
/** More files than this start folded. */
const FOLD_AFTER = 25;

type Range = { from: string; to: string | null; title: string };

type Loaded =
  | { state: "loading" }
  | { state: "empty"; message: string }
  | { state: "error"; message: string }
  | { state: "ready"; files: DiffFile[]; truncated: boolean; top: string };

function joinPath(top: string, rel: string): string {
  return `${top.replace(/[\\/]+$/, "")}/${rel}`;
}

function statusMark(file: DiffFile): { letter: string; className: string } {
  switch (file.status) {
    case "added":
      return { letter: "A", className: "text-emerald-400" };
    case "deleted":
      return { letter: "D", className: "text-red-400" };
    case "renamed":
      return { letter: "R", className: "text-sky-400" };
    default:
      return { letter: "M", className: "text-amber-400" };
  }
}

type Selection = { file: number; anchor: LineRef; head: LineRef };

function inSelection(sel: Selection | null, file: number, ref: LineRef) {
  if (!sel || sel.file !== file) return false;
  const [a, b] =
    sel.anchor.hunk < sel.head.hunk ||
    (sel.anchor.hunk === sel.head.hunk && sel.anchor.row <= sel.head.row)
      ? [sel.anchor, sel.head]
      : [sel.head, sel.anchor];
  const after = ref.hunk > a.hunk || (ref.hunk === a.hunk && ref.row >= a.row);
  const before = ref.hunk < b.hunk || (ref.hunk === b.hunk && ref.row <= b.row);
  return after && before;
}

function lastOf(sel: Selection): LineRef {
  return sel.anchor.hunk > sel.head.hunk ||
    (sel.anchor.hunk === sel.head.hunk && sel.anchor.row > sel.head.row)
    ? sel.anchor
    : sel.head;
}

const LINE_TONE: Record<DiffLine["kind"], string> = {
  add: "bg-emerald-500/10 text-emerald-200",
  del: "bg-red-500/10 text-red-200",
  context: "text-foreground/80",
  note: "text-muted-foreground italic",
};
const MARK: Record<DiffLine["kind"], string> = {
  add: "+",
  del: "-",
  context: " ",
  note: "\\",
};

function CommentBox({
  label,
  onAdd,
  onCancel,
}: {
  label: string;
  onAdd: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  return (
    <div className="my-1 ml-2 flex max-w-[36rem] flex-col gap-1.5 rounded-lg border border-primary/40 bg-card p-2 font-sans">
      <span className="text-note text-muted-foreground">
        Comment on {label}
      </span>
      <textarea
        // biome-ignore lint/a11y/noAutofocus: the box opens because the user asked to comment
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          }
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            onAdd(text);
          }
        }}
        rows={3}
        placeholder="What should change here? (Ctrl+Enter adds it)"
        className="resize-y rounded-md border border-border/60 bg-background px-2 py-1 text-chrome outline-none focus:border-ring/70"
      />
      <div className="flex items-center justify-end gap-1">
        <button
          type="button"
          onClick={onCancel}
          className="h-6 rounded-md px-2 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onAdd(text)}
          className="inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2 text-chrome text-primary-foreground hover:bg-primary/90"
        >
          <HugeiconsIcon icon={Comment01Icon} size={12} />
          Add to the message
        </button>
      </div>
    </div>
  );
}

function FileView({
  file,
  index,
  top,
  split,
  folded,
  onFold,
  selection,
  onSelect,
  onComment,
  onCancel,
}: {
  file: DiffFile;
  index: number;
  top: string;
  split: boolean;
  folded: boolean;
  onFold: () => void;
  selection: Selection | null;
  onSelect: (file: number, ref: LineRef, extend: boolean) => void;
  onComment: (text: string) => void;
  onCancel: () => void;
}) {
  const [all, setAll] = useState(false);
  const mark = statusMark(file);
  const total = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  const slash = file.path.lastIndexOf("/");
  const dir = slash >= 0 ? file.path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? file.path.slice(slash + 1) : file.path;
  const firstLine = file.hunks[0]?.lines.find((line) => line.new)?.new ?? null;
  const mine = selection?.file === index ? selection : null;
  const end = mine ? lastOf(mine) : null;
  const picked = mine ? linesBetween(file, mine.anchor, mine.head) : [];
  const where = lineSpan(picked);

  const number = (
    line: DiffLine | undefined,
    ref: LineRef | null,
    side: "old" | "new",
  ) => (
    <button
      type="button"
      tabIndex={-1}
      disabled={!line || !ref || line.kind === "note"}
      onClick={(event) => ref && onSelect(index, ref, event.shiftKey)}
      title="Pick this line to comment on (Shift+click for several)"
      className="w-9 shrink-0 select-none pr-1.5 text-right text-muted-foreground/50 hover:text-foreground disabled:hover:text-muted-foreground/50"
    >
      {line ? ((side === "old" ? line.old : line.new) ?? "") : ""}
    </button>
  );

  let shown = 0;
  return (
    <div className="border-border/50 border-b">
      <div className="sticky top-0 z-[1] flex h-8 items-center gap-1.5 bg-background/95 px-2 text-chrome backdrop-blur">
        <button
          type="button"
          onClick={onFold}
          aria-expanded={!folded}
          aria-label={folded ? `Show ${file.path}` : `Fold ${file.path}`}
          className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <HugeiconsIcon
            icon={folded ? ArrowRight01Icon : ArrowDown01Icon}
            size={11}
          />
        </button>
        <span
          className={cn("w-3 shrink-0 font-mono text-note", mark.className)}
        >
          {mark.letter}
        </span>
        <span
          className="min-w-0 truncate font-mono text-note"
          title={file.path}
        >
          <span className="text-muted-foreground">{dir}</span>
          {base}
          {file.oldPath ? (
            <span className="text-muted-foreground"> ← {file.oldPath}</span>
          ) : null}
        </span>
        <span className="ml-auto shrink-0 font-mono text-note">
          <span className="text-emerald-400">+{file.adds}</span>{" "}
          <span className="text-red-400">-{file.dels}</span>
        </span>
        {file.status !== "deleted" ? (
          <button
            type="button"
            onClick={() =>
              void openFileRef({
                path: joinPath(top, file.path),
                line: firstLine,
              })
            }
            className="shrink-0 rounded px-1.5 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Open
          </button>
        ) : null}
      </div>
      {folded ? null : file.binary ? (
        <p className="px-4 pb-2 text-note text-muted-foreground">
          A binary file: its contents are not shown.
        </p>
      ) : !file.hunks.length ? (
        <p className="px-4 pb-2 text-note text-muted-foreground">
          {file.status === "renamed" ? "Renamed only." : "No line changes."}
        </p>
      ) : (
        <div className="panel-scrollbar overflow-x-auto pb-1 font-mono text-note leading-[1.55]">
          {file.hunks.map((hunk, h) => {
            if (!all && shown >= FIRST_LINES) return null;
            const header = (
              <div className="whitespace-pre px-2 text-sky-300/70">
                {hunk.header}
              </div>
            );
            const commentAt = (ref: LineRef) =>
              end && end.hunk === ref.hunk && end.row === ref.row ? (
                <CommentBox
                  label={`${file.path}${where.span ? `:${where.span}` : ""}`}
                  onAdd={onComment}
                  onCancel={onCancel}
                />
              ) : null;
            if (split) {
              const rows = splitRows(hunk);
              return (
                <Fragment
                  // biome-ignore lint/suspicious/noArrayIndexKey: a diff's hunks and lines have no id and never reorder
                  key={hunk.header + h}
                >
                  {header}
                  {rows.map((row, r) => {
                    if (!all && shown >= FIRST_LINES) return null;
                    shown += 1;
                    const leftRef = row.left
                      ? { hunk: h, row: hunk.lines.indexOf(row.left) }
                      : null;
                    const rightRef = row.right
                      ? { hunk: h, row: hunk.lines.indexOf(row.right) }
                      : null;
                    const lastRef = rightRef ?? leftRef;
                    const half = (
                      line: DiffLine | undefined,
                      ref: LineRef | null,
                      side: "old" | "new",
                    ) => (
                      <div
                        className={cn(
                          "flex min-w-0 flex-1",
                          line &&
                            line.kind !== "context" &&
                            LINE_TONE[line.kind],
                          line?.kind === "context" && LINE_TONE.context,
                          !line && "bg-muted/20",
                          ref &&
                            inSelection(selection, index, ref) &&
                            "ring-1 ring-primary/60 ring-inset",
                        )}
                      >
                        {number(line, ref, side)}
                        <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
                          {line ? line.text || " " : ""}
                        </span>
                      </div>
                    );
                    return (
                      <Fragment
                        // biome-ignore lint/suspicious/noArrayIndexKey: a diff's hunks and lines have no id and never reorder
                        key={`${h}:${r}`}
                      >
                        <div className="flex">
                          {half(row.left, leftRef, "old")}
                          <span className="w-px shrink-0 bg-border/50" />
                          {half(row.right, rightRef, "new")}
                        </div>
                        {row.right && rightRef && commentAt(rightRef)}
                        {!row.right && leftRef && commentAt(leftRef)}
                        {row.right &&
                          leftRef &&
                          lastRef !== leftRef &&
                          commentAt(leftRef)}
                      </Fragment>
                    );
                  })}
                </Fragment>
              );
            }
            return (
              <Fragment
                // biome-ignore lint/suspicious/noArrayIndexKey: a diff's hunks and lines have no id and never reorder
                key={hunk.header + h}
              >
                {header}
                {hunk.lines.map((line, r) => {
                  if (!all && shown >= FIRST_LINES) return null;
                  shown += 1;
                  const ref = { hunk: h, row: r };
                  return (
                    <Fragment
                      // biome-ignore lint/suspicious/noArrayIndexKey: a diff's hunks and lines have no id and never reorder
                      key={`${h}:${r}`}
                    >
                      <div
                        className={cn(
                          "flex min-w-fit",
                          LINE_TONE[line.kind],
                          inSelection(selection, index, ref) &&
                            "ring-1 ring-primary/60 ring-inset",
                        )}
                      >
                        {number(line, ref, "old")}
                        {number(line, ref, "new")}
                        <span className="w-4 shrink-0 select-none text-center text-muted-foreground/70">
                          {MARK[line.kind]}
                        </span>
                        <span className="whitespace-pre pr-3">
                          {line.text || " "}
                        </span>
                      </div>
                      {commentAt(ref)}
                    </Fragment>
                  );
                })}
              </Fragment>
            );
          })}
          {!all && total > FIRST_LINES ? (
            <button
              type="button"
              onClick={() => setAll(true)}
              className="mx-2 my-1 rounded px-1.5 py-0.5 font-sans text-note text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              Show all {total} lines
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function ThreadDiffPanel({
  leafId,
  cwd,
  turns,
  baseHint,
  source,
  onSource,
  onRevertTurn,
}: {
  leafId: number;
  cwd: string | null;
  /** Turns with checkpoints, newest first. */
  turns: TurnOption[];
  /** A worktree's base commit, for the branch's changes. */
  baseHint: string | null;
  source: DiffSource;
  onSource: (source: DiffSource) => void;
  onRevertTurn?: (turnId: string) => void;
}) {
  const [split, setSplit] = useState(false);
  const [ignoreSpace, setIgnoreSpace] = useState(false);
  const [commits, setCommits] = useState<CommitLine[] | null>(null);
  const [range, setRange] = useState<Range | null>(null);
  const [rangeNote, setRangeNote] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<Selection | null>(null);
  const [refresh, setRefresh] = useState(0);
  const version = useCheckpointVersions((s) =>
    cwd ? (s.versions[cwd] ?? 0) : 0,
  );

  const turnId =
    source.kind === "turn" ? (source.turnId ?? turns[0]?.id) : undefined;
  const turn = turns.find((option) => option.id === turnId);
  const sha =
    source.kind === "commits" ? (source.sha ?? commits?.[0]?.sha) : undefined;

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh reads the commits again
  useEffect(() => {
    if (source.kind !== "commits" || !cwd) return;
    let alive = true;
    void recentCommits(cwd)
      .then((list) => alive && setCommits(list))
      .catch(() => alive && setCommits([]));
    return () => {
      alive = false;
    };
  }, [source.kind, cwd, refresh]);

  // Where the diff runs from and to.
  // biome-ignore lint/correctness/useExhaustiveDependencies: version and refresh look again
  useEffect(() => {
    let alive = true;
    setRangeNote(null);
    if (!cwd) {
      setRange(null);
      setRangeNote("This thread has no folder.");
      return;
    }
    if (source.kind === "turn") {
      if (!turn) {
        setRange(null);
        setRangeNote(
          "No turn with a checkpoint yet. Anbo saves one as each turn starts and ends, in a git repository.",
        );
      } else setRange({ from: turn.from, to: turn.to, title: turn.label });
    } else if (source.kind === "uncommitted") {
      setRange({ from: "HEAD", to: null, title: "Not committed yet" });
    } else if (source.kind === "branch") {
      void diffBase(cwd, baseHint)
        .then((found) => {
          if (!alive) return;
          if (!found) {
            setRange(null);
            setRangeNote("No base branch found to compare with.");
          } else
            setRange({
              from: found.sha,
              to: null,
              title: `Since ${found.name}`,
            });
        })
        .catch((error) => {
          if (!alive) return;
          setRange(null);
          setRangeNote(String(error));
        });
    } else {
      const commit = commits?.find((line) => line.sha === sha);
      if (!commit) {
        setRange(null);
        setRangeNote(commits ? "No commits yet." : null);
      } else
        setRange({
          from: commit.root ? "EMPTY" : `${commit.sha}^`,
          to: commit.sha,
          title: `${commit.short} ${commit.subject}`,
        });
    }
    return () => {
      alive = false;
    };
  }, [cwd, source.kind, turn?.from, turn?.to, sha, commits, baseHint]);

  // The diff itself; a live one is read again with each checkpoint.
  // biome-ignore lint/correctness/useExhaustiveDependencies: version and refresh read it again
  useEffect(() => {
    if (!cwd || !range) {
      setLoaded({ state: "empty", message: rangeNote ?? "" });
      return;
    }
    let alive = true;
    setLoaded((before) =>
      before.state === "ready" ? before : { state: "loading" },
    );
    const read = (from: string) =>
      checkpointDiff(cwd, from, range.to, { ignoreSpace });
    void read(range.from)
      .catch((error) =>
        range.from === "HEAD" && /revision/i.test(String(error))
          ? read("EMPTY")
          : Promise.reject(error),
      )
      .then((diff) => {
        if (!alive) return;
        const files = parsePatch(diff.patch);
        setLoaded(
          files.length
            ? {
                state: "ready",
                files,
                truncated: diff.truncated,
                top: diff.top,
              }
            : { state: "empty", message: "No changes." },
        );
        setFolded((before) =>
          files.length > FOLD_AFTER && !before.size
            ? new Set(files.map((file) => file.path))
            : before,
        );
      })
      .catch(
        (error) =>
          alive && setLoaded({ state: "error", message: String(error) }),
      );
    return () => {
      alive = false;
    };
  }, [
    cwd,
    range?.from,
    range?.to,
    ignoreSpace,
    rangeNote,
    refresh,
    range === null ? 0 : range.to === null ? version : 0,
  ]);

  // A picked line belongs to the diff it was picked in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new range drops the pick
  useEffect(() => setSelection(null), [range?.from, range?.to]);

  const files = loaded.state === "ready" ? loaded.files : [];
  const totals = useMemo(
    () =>
      files.reduce(
        (sum, file) => ({
          adds: sum.adds + file.adds,
          dels: sum.dels + file.dels,
        }),
        { adds: 0, dels: 0 },
      ),
    [files],
  );

  const select = (file: number, ref: LineRef, extend: boolean) =>
    setSelection((before) =>
      extend && before && before.file === file
        ? { ...before, head: ref }
        : { file, anchor: ref, head: ref },
    );
  const comment = (text: string) => {
    if (!selection) return;
    const file = files[selection.file];
    if (!file) return;
    const picked = linesBetween(file, selection.anchor, selection.head);
    const where = lineSpan(picked);
    useReviewComments.getState().add(leafId, {
      path: file.path,
      span: where.span,
      side: where.side,
      excerpt: excerptOf(picked),
      comment: text,
    });
    setSelection(null);
  };

  const control = (on: boolean) =>
    cn(
      "h-6 rounded-md px-1.5 text-note",
      on
        ? "bg-accent text-foreground"
        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-1.5 border-border/50 border-b px-2 py-1.5">
        <div className="flex items-center gap-1">
          {SOURCES.map((option) => (
            <button
              key={option.kind}
              type="button"
              onClick={() => onSource({ kind: option.kind })}
              className={control(source.kind === option.kind)}
            >
              {option.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setRefresh((n) => n + 1)}
            aria-label="Read the changes again"
            title="Read the changes again"
            className="ml-auto grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon icon={RefreshIcon} size={12} />
          </button>
        </div>
        {source.kind === "turn" && turns.length ? (
          <div className="flex items-center gap-1">
            <select
              value={turnId}
              onChange={(event) =>
                onSource({ kind: "turn", turnId: event.target.value })
              }
              aria-label="Turn"
              className="h-6 min-w-0 flex-1 truncate rounded-md border border-border/60 bg-background px-1 text-note"
            >
              {turns.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
            {turnId && onRevertTurn ? (
              <button
                type="button"
                onClick={() => onRevertTurn(turnId)}
                title="Put the files back as they were before this turn"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <HugeiconsIcon icon={UndoIcon} size={12} />
                Revert files
              </button>
            ) : null}
          </div>
        ) : null}
        {source.kind === "commits" && commits?.length ? (
          <select
            value={sha}
            onChange={(event) =>
              onSource({ kind: "commits", sha: event.target.value })
            }
            aria-label="Commit"
            className="h-6 min-w-0 truncate rounded-md border border-border/60 bg-background px-1 text-note"
          >
            {commits.map((line) => (
              <option key={line.sha} value={line.sha}>
                {line.short} {line.subject}
              </option>
            ))}
          </select>
        ) : null}
        <div className="flex items-center gap-1 text-note text-muted-foreground">
          <span className="min-w-0 truncate">
            {source.kind === "uncommitted" || source.kind === "branch"
              ? (range?.title ?? "")
              : ""}
            {files.length ? (
              <>
                {source.kind === "uncommitted" || source.kind === "branch"
                  ? " · "
                  : ""}
                {files.length} file{files.length === 1 ? "" : "s"}{" "}
                <span className="text-emerald-400">+{totals.adds}</span>{" "}
                <span className="text-red-400">-{totals.dels}</span>
              </>
            ) : null}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => setSplit(false)}
              className={control(!split)}
            >
              Unified
            </button>
            <button
              type="button"
              onClick={() => setSplit(true)}
              className={control(split)}
            >
              Split
            </button>
            <button
              type="button"
              onClick={() => setIgnoreSpace((on) => !on)}
              title="Leave out changes in spaces only"
              className={control(ignoreSpace)}
            >
              No spaces
            </button>
            <button
              type="button"
              onClick={() =>
                setFolded((before) =>
                  before.size >= files.length
                    ? new Set()
                    : new Set(files.map((file) => file.path)),
                )
              }
              className={control(false)}
            >
              {folded.size >= files.length && files.length
                ? "Unfold all"
                : "Fold all"}
            </button>
          </span>
        </div>
      </div>
      <div className="panel-scrollbar min-h-0 flex-1 overflow-y-auto">
        {loaded.state === "loading" ? (
          <p className="px-3 py-6 text-center text-chrome text-muted-foreground">
            Reading the changes…
          </p>
        ) : loaded.state === "empty" || loaded.state === "error" ? (
          loaded.message ? (
            <p
              className={cn(
                "px-3 py-6 text-center text-chrome",
                loaded.state === "error"
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {loaded.message}
            </p>
          ) : null
        ) : (
          <>
            {loaded.truncated ? (
              <p className="px-3 py-1.5 text-note text-amber-400">
                The diff is too long to show whole; the files at its end are
                cut.
              </p>
            ) : null}
            {loaded.files.map((file, index) => (
              <FileView
                // biome-ignore lint/suspicious/noArrayIndexKey: a diff's hunks and lines have no id and never reorder
                key={`${file.path}:${index}`}
                file={file}
                index={index}
                top={loaded.top}
                split={split}
                folded={folded.has(file.path)}
                onFold={() =>
                  setFolded((before) => {
                    const next = new Set(before);
                    if (next.has(file.path)) next.delete(file.path);
                    else next.add(file.path);
                    return next;
                  })
                }
                selection={selection}
                onSelect={select}
                onComment={comment}
                onCancel={() => setSelection(null)}
              />
            ))}
            <p className="px-3 py-2 text-note text-muted-foreground/80">
              Click a line number to comment on it; Shift+click picks several.
              Comments go to the message box.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
