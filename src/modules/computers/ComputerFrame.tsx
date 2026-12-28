import { Button } from "@/components/ui/button";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Away, comeBack } from "./away";

/** A page that keeps asking to be let in is not asked about for ever. */
const ENTER_AGAIN_MS = 10_000;
/** A page that says nothing by then has not loaded. */
const SILENT_MS = 45_000;

/**
 * Another computer's Anbo over the workspace (round 217): its own page, the
 * one a paired browser shows, in a frame. That page belongs to that computer
 * alone: it has none of this window's powers, and the two only pass where to
 * go. It is let in by a ticket good for one use, so what opens a computer is
 * never in an address that lasts.
 */
export default function ComputerFrame({ away }: { away: Away }) {
  const [url, setUrl] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const enteredAt = useRef(0);
  const target = useRef(away.target);
  target.current = away.target;
  const { id } = away;

  const enter = useCallback(async () => {
    setProblem(null);
    setReady(false);
    enteredAt.current = Date.now();
    const asked = enteredAt.current;
    try {
      const next = await invoke<string>("remote_computer_open", { id });
      if (enteredAt.current === asked) setUrl(next);
    } catch (error) {
      if (enteredAt.current === asked) {
        setUrl(null);
        setProblem(String(error));
      }
    }
  }, [id]);

  useEffect(() => {
    setUrl(null);
    void enter();
    return () => {
      enteredAt.current = 0;
    };
  }, [enter]);

  const origin = url ? new URL(url).origin : null;
  const goThere = useCallback(() => {
    if (!origin || !target.current) return;
    frame.current?.contentWindow?.postMessage(
      { type: "anbo:open", target: target.current },
      origin,
    );
  }, [origin]);

  useEffect(() => {
    const hear = (event: MessageEvent) => {
      if (
        event.source !== frame.current?.contentWindow ||
        event.origin !== origin
      )
        return;
      const type = (event.data as { type?: unknown } | null)?.type;
      if (type === "anbo:ready") {
        setReady(true);
        goThere();
        frame.current?.focus();
      } else if (type === "anbo:enter") {
        // Its Anbo started again, so the ticket's session is gone.
        if (Date.now() - enteredAt.current > ENTER_AGAIN_MS) void enter();
        else setProblem("That computer does not let this Anbo in.");
      }
    };
    window.addEventListener("message", hear);
    return () => window.removeEventListener("message", hear);
  }, [origin, enter, goThere]);

  useEffect(() => {
    if (!url || ready) return;
    const timer = window.setTimeout(
      () => setProblem("That computer's Anbo did not load."),
      SILENT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [url, ready]);

  // Another place on the same computer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each ask counts, the same place too
  useEffect(() => {
    if (ready) goThere();
  }, [away.ask, ready, goThere]);

  // A workspace of this computer was picked: back to it.
  useEffect(
    () =>
      useSpaces.subscribe((state, before) => {
        if (state.activeId !== before.activeId) comeBack();
      }),
    [],
  );

  return (
    <div className="absolute inset-0 z-20 bg-background">
      {url && !problem ? (
        <iframe
          key={url}
          ref={frame}
          src={url}
          title={`Anbo on ${away.name}`}
          // Its own origin, so this gives it nothing of this window's.
          sandbox="allow-scripts allow-same-origin allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox allow-forms"
          allow="clipboard-read; clipboard-write; fullscreen"
          className="size-full border-0"
        />
      ) : null}
      {ready && !problem ? null : (
        <div className="absolute inset-0 grid place-items-center bg-background p-6 text-center text-sm text-muted-foreground">
          <div>
            <p>{problem ?? `Opening Anbo on ${away.name}…`}</p>
            {problem ? (
              <div className="mt-3 flex justify-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void enter()}
                >
                  Try again
                </Button>
                <Button size="sm" variant="ghost" onClick={comeBack}>
                  Back to this computer
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
