import { useMemo, useState } from "react";
import { buildTurns } from "./chatItems";
import { type EarlierSession, useFreshSessions } from "./freshSession";
import type { TranscriptSource } from "./threadTranscript";
import { useChatTranscript } from "./threadTranscript";
import { ThreadTimeline } from "./ThreadTimeline";

const NONE: EarlierSession[] = [];

/**
 * The sessions a thread had before `/clear`, above a "New session" divider
 * (round 178), as T3 keeps them: folded to one line each, read again from
 * their transcripts when opened.
 */
export function EarlierSessions({
  source,
  processKey,
}: {
  source: TranscriptSource;
  processKey: number | undefined;
}) {
  const earlier = useFreshSessions((s) => s.earlier[source.leafId] ?? NONE);
  if (!earlier.length) return null;
  return (
    <>
      {earlier.map((session) => (
        <Earlier
          key={session.sessionId}
          source={{ ...source, sessionId: session.sessionId, forkedFrom: null }}
          processKey={processKey}
          endedAt={session.endedAt}
        />
      ))}
      <div className="flex items-center gap-3 text-note text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        New session
        <span className="h-px flex-1 bg-border" />
      </div>
    </>
  );
}

function Earlier({
  source,
  processKey,
  endedAt,
}: {
  source: TranscriptSource;
  processKey: number | undefined;
  endedAt: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="self-center rounded-md px-2 py-1 text-note text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {open ? "Hide" : "Show"} the earlier session (cleared at{" "}
        {new Date(endedAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })}
        )
      </button>
      {open ? (
        <EarlierTimeline source={source} processKey={processKey} />
      ) : null}
    </div>
  );
}

function EarlierTimeline({
  source,
  processKey,
}: {
  source: TranscriptSource;
  processKey: number | undefined;
}) {
  const { list, load } = useChatTranscript(source, processKey);
  const turns = useMemo(() => buildTurns(list.items), [list.items]);
  if (load !== "ready" && !list.items.length)
    return (
      <p className="text-center text-note text-muted-foreground">
        {load === "loading"
          ? "Reading it…"
          : "Its transcript is not there any more."}
      </p>
    );
  return (
    <div className="flex flex-col gap-5 opacity-80">
      <ThreadTimeline
        turns={turns}
        cwd={source.cwd}
        working={false}
        onOpenSubagent={() => {}}
      />
    </div>
  );
}
