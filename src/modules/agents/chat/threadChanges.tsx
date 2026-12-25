import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  type Checkpoint,
  checkpointDiff,
  instanceFor,
  instancesOf,
  listCheckpoints,
  numstatTotals,
  type RevertPlan,
  revertPlan,
  revertTo,
  threadCheckpoints,
  turnCheckpoints,
  useCheckpointVersions,
} from "@/modules/agents/lib/checkpoints";
import { ptyIdForLeaf } from "@/modules/terminal/lib/terminalBridge";
import { GitCompareIcon, UndoIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { Turn } from "./chatItems";
import type { TurnOption } from "./ThreadDiffPanel";
import { useThreadAwake } from "./threadAwake";

/**
 * A thread's turns and the checkpoints Anbo took around them (round 177):
 * what each turn changed, shown under it and in the Diff tab, and the files
 * put back as they were before a turn, with an undo.
 */

export type TurnRange = {
  from: string;
  /** Null: compare with the files as they are now. */
  to: string | null;
};

/** What the timeline needs to show a turn's changes. */
export type TurnChanges = {
  cwd: string;
  ranges: Map<string, TurnRange>;
  onView: (turnId: string) => void;
  onRevert: (turnId: string) => void;
};

function firstWords(text: string, max = 48): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The thread's turn ranges, and the turns to pick from in the Diff tab. */
export function useTurnRanges(
  cwd: string | null,
  sessionId: string | null,
  leafId: number,
  turns: Turn[],
  working: boolean,
): { ranges: Map<string, TurnRange>; options: TurnOption[] } {
  const version = useCheckpointVersions((s) =>
    cwd ? (s.versions[cwd] ?? 0) : 0,
  );
  const [all, setAll] = useState<Checkpoint[]>([]);
  const awake = useThreadAwake();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new checkpoint reads the list again
  useEffect(() => {
    if (!awake) return;
    if (!cwd) {
      setAll([]);
      return;
    }
    let alive = true;
    void listCheckpoints(cwd)
      .then((list) => alive && setAll(list))
      .catch(() => alive && setAll([]));
    return () => {
      alive = false;
    };
  }, [cwd, version, awake]);

  return useMemo(() => {
    const ranges = new Map<string, TurnRange>();
    const options: TurnOption[] = [];
    if (!cwd || !all.length) return { ranges, options };
    const mine = threadCheckpoints(all, sessionId, instancesOf(leafId));
    const prompts = turns.flatMap((turn) =>
      turn.kind === "turn"
        ? [{ id: turn.id, at: turn.user?.at ?? turn.startedAt, turn }]
        : [],
    );
    const found = turnCheckpoints(prompts, mine);
    const lastId = prompts[prompts.length - 1]?.id;
    const picked = prompts.filter((entry) => found.get(entry.id)?.start);
    picked.forEach((entry, at) => {
      const marks = found.get(entry.id);
      if (!marks?.start) return;
      const next = picked[at + 1];
      const nextStart = next ? found.get(next.id)?.start?.commit : undefined;
      const live = entry.id === lastId && working;
      const to = live ? null : (marks.end?.commit ?? nextStart ?? null);
      ranges.set(entry.id, { from: marks.start.commit, to });
    });
    let n = 0;
    for (const entry of prompts) {
      n += 1;
      const range = ranges.get(entry.id);
      if (!range) continue;
      const words = entry.turn.user ? firstWords(entry.turn.user.text) : "";
      options.push({
        id: entry.id,
        label: `Turn ${n}${words ? `: ${words}` : ""}${range.to ? "" : " (to now)"}`,
        from: range.from,
        to: range.to,
      });
    }
    options.reverse();
    return { ranges, options };
  }, [all, cwd, sessionId, leafId, turns, working]);
}

const stats = new Map<string, { files: number; adds: number; dels: number }>();

/** "Changed 3 files +12 -4" under a finished turn, read once it shows. */
export function ChangesRow({
  turnId,
  changes,
}: {
  turnId: string;
  changes: TurnChanges;
}) {
  const range = changes.ranges.get(turnId);
  const key = range ? `${changes.cwd}\n${range.from}\n${range.to}` : "";
  const [stat, setStat] = useState(() => (key ? stats.get(key) : undefined));
  const [seen, setSeen] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const version = useCheckpointVersions((s) => s.versions[changes.cwd] ?? 0);

  useEffect(() => {
    const element = row.current;
    if (!element || seen) return;
    const watch = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setSeen(true);
        watch.disconnect();
      }
    });
    watch.observe(element);
    return () => watch.disconnect();
  }, [seen]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a live range reads again with each checkpoint
  useEffect(() => {
    if (!range || !seen) return;
    const cached = stats.get(key);
    if (cached && range.to) {
      setStat(cached);
      return;
    }
    let alive = true;
    void checkpointDiff(changes.cwd, range.from, range.to, { stat: true })
      .then((diff) => {
        const totals = numstatTotals(diff.patch);
        if (range.to) stats.set(key, totals);
        if (alive) setStat(totals);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [key, seen, range?.to === null ? version : 0]);

  if (!range) return null;
  return (
    <div ref={row} className="flex min-h-5 items-center gap-1.5 text-note">
      {stat?.files ? (
        <>
          <button
            type="button"
            onClick={() => changes.onView(turnId)}
            title="Show what this turn changed (Ctrl+Alt+D)"
            className="inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <HugeiconsIcon icon={GitCompareIcon} size={12} />
            Changed {stat.files} file{stat.files === 1 ? "" : "s"}
            <span className="text-emerald-400">+{stat.adds}</span>
            <span className="text-red-400">-{stat.dels}</span>
          </button>
          <button
            type="button"
            onClick={() => changes.onRevert(turnId)}
            title="Put the files back as they were before this turn"
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <HugeiconsIcon icon={UndoIcon} size={11} />
            Revert
          </button>
        </>
      ) : null}
    </div>
  );
}

type Ask = {
  commit: string;
  plan: RevertPlan;
  /** Edit from here: the rewind runs after the choice. */
  edit?: () => void;
};

/** The revert flow: a look at what would change, then the change, then an
 *  undo. */
export function useTurnRevert({
  cwd,
  leafId,
  sessionId,
  name,
  working,
  othersWorking,
  ranges,
}: {
  cwd: string | null;
  leafId: number;
  sessionId: string | null;
  name: string;
  working: boolean;
  othersWorking: number;
  ranges: Map<string, TurnRange>;
}) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const instance = () => instanceFor(leafId, ptyIdForLeaf(leafId) ?? 0);

  const run = async (commit: string) => {
    if (!cwd) return;
    try {
      const done = await revertTo(cwd, commit, instance(), sessionId);
      const count = done.write.length + done.remove.length;
      toast.success(
        `Put back ${count} file${count === 1 ? "" : "s"} as before the turn`,
        {
          description: done.remove.length
            ? `${done.remove.length} made by the turn removed.`
            : undefined,
          duration: 20_000,
          action: {
            label: "Undo",
            onClick: () =>
              void revertTo(cwd, done.undo.commit, instance(), sessionId)
                .then(() => toast.success("The files are back as they were"))
                .catch((error) =>
                  toast.error("Could not undo", {
                    description: String(error),
                  }),
                ),
          },
        },
      );
    } catch (error) {
      toast.error("Could not put the files back", {
        description: String(error),
      });
    }
  };

  /** Looks at a turn's start; asks before anything changes. */
  const start = async (turnId: string, edit?: () => void) => {
    const range = ranges.get(turnId);
    if (!cwd || !range) {
      edit?.();
      return;
    }
    if (working) {
      // Edit from here says itself that the agent is busy.
      if (edit) edit();
      else
        toast.error(`${name} is working`, {
          description: "Stop it, or wait until it waits for you, then revert.",
        });
      return;
    }
    try {
      const plan = await revertPlan(cwd, range.from);
      if (!plan.write.length && !plan.remove.length) {
        if (edit) edit();
        else toast("The files are already as they were before this turn");
        return;
      }
      setAsk({ commit: range.from, plan, edit });
    } catch (error) {
      if (edit) edit();
      else
        toast.error("Could not read the checkpoint", {
          description: String(error),
        });
    }
  };

  const plan = ask?.plan;
  const listed = plan
    ? [
        ...plan.write.map((path) => ({ path, how: "put back" })),
        ...plan.remove.map((path) => ({ path, how: "removed" })),
      ]
    : [];
  const dialog = (
    <AlertDialog
      open={ask !== null}
      onOpenChange={(open) => {
        if (!open) setAsk(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {ask?.edit
              ? "Put the files back too?"
              : "Put the files back as before this turn?"}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2">
              <span>
                {ask?.edit
                  ? `The conversation goes back to before this message. The turns after it changed ${listed.length} file${listed.length === 1 ? "" : "s"}; they can go back too.`
                  : `${listed.length} file${listed.length === 1 ? "" : "s"} change. Anbo saves the files as they are now first, so this can be undone.`}
              </span>
              <span className="panel-scrollbar flex max-h-40 flex-col overflow-y-auto rounded-md border border-border/60 px-2 py-1 font-mono text-note">
                {listed.slice(0, 200).map((entry) => (
                  <span key={entry.path} className="truncate">
                    <span className="text-muted-foreground">{entry.how}</span>{" "}
                    {entry.path}
                  </span>
                ))}
                {listed.length > 200 ? (
                  <span className="text-muted-foreground">
                    and {listed.length - 200} more
                  </span>
                ) : null}
              </span>
              {plan?.headMoved ? (
                <span className="text-amber-400">
                  Commits were made since. The files go back; the commits stay.
                </span>
              ) : null}
              {othersWorking ? (
                <span className="text-amber-400">
                  {othersWorking === 1
                    ? "Another agent is"
                    : `${othersWorking} other agents are`}{" "}
                  at work. If one works in this folder, its changes go back too.
                </span>
              ) : null}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => setAsk(null)}>
            Cancel
          </AlertDialogCancel>
          {ask?.edit ? (
            <AlertDialogAction
              variant="outline"
              onClick={() => {
                const edit = ask.edit;
                setAsk(null);
                edit?.();
              }}
            >
              Keep the files
            </AlertDialogAction>
          ) : null}
          <AlertDialogAction
            onClick={() => {
              if (!ask) return;
              const { commit, edit } = ask;
              setAsk(null);
              void run(commit).then(() => edit?.());
            }}
          >
            {ask?.edit ? "Put them back too" : "Put the files back"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { start, dialog };
}
