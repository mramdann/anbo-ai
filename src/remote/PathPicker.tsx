import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { ArrowUp01Icon, Folder01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { joinPath, pathName } from "./pathNames";

/**
 * The computer's folders, to pick one from (round 191): the page's stand-in
 * for the folder dialog, which would open on the computer's screen. Files are
 * the device's own (ThreadComposer).
 */
type Browsed = {
  path: string;
  parent: string | null;
  roots: string[];
  folders: string[];
  more: boolean;
};

type Ask = {
  id: number;
  start: string | undefined;
  answer: (picked: string | null) => void;
};

const useAsk = create<{ ask: Ask | null }>(() => ({ ask: null }));
let asked = 0;
/** Where the last pick was made: the next one starts there. */
let lastFolder: string | undefined;

/** What the dialog plugin's `open` answers for a folder: its path or null. */
export function askForFolder(start: unknown): Promise<string | null> {
  useAsk.getState().ask?.answer(null);
  return new Promise((resolve) => {
    asked += 1;
    useAsk.setState({
      ask: {
        id: asked,
        start: typeof start === "string" ? start : lastFolder,
        answer: (picked) => {
          useAsk.setState({ ask: null });
          resolve(picked);
        },
      },
    });
  });
}

export function PathPicker() {
  const ask = useAsk((s) => s.ask);
  return ask ? <Picker key={ask.id} ask={ask} /> : null;
}

const ROW =
  "flex w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent pointer-coarse:py-2.5";

function Picker({ ask }: { ask: Ask }) {
  const [shown, setShown] = useState<Browsed | null>(null);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const turn = useRef(0);
  const list = useRef<HTMLDivElement>(null);

  const go = async (path: string | undefined): Promise<boolean> => {
    turn.current += 1;
    const mine = turn.current;
    setBusy(true);
    try {
      const next = await invoke<Browsed>("fs_browse", {
        path: path ?? null,
      });
      if (turn.current !== mine) return true;
      setShown(next);
      setTyped(next.path);
      setError(null);
      list.current?.scrollTo({ top: 0 });
      return true;
    } catch (caught) {
      if (turn.current === mine)
        setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      if (turn.current === mine) setBusy(false);
    }
  };

  // The folder of the last pick may be gone since: home then.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on open
  useEffect(() => {
    void go(ask.start).then((ok) => {
      if (!ok && ask.start) void go(undefined);
    });
  }, []);

  const choose = () => {
    if (!shown) return;
    lastFolder = shown.path;
    ask.answer(shown.path);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && ask.answer(null)}>
      <DialogContent
        className="flex max-h-[85dvh] flex-col gap-3 rounded-xl p-4 sm:max-w-lg"
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          // No keyboard over a phone's half screen before it is asked for.
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        <div>
          <DialogTitle>Choose a folder on the computer</DialogTitle>
          <DialogDescription className="sr-only">
            The computer's folders. Open one to look inside.
          </DialogDescription>
        </div>
        <form
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (shown && typed === shown.path) choose();
            else void go(typed);
          }}
        >
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-9 shrink-0"
            aria-label="The folder above"
            title="The folder above"
            disabled={!shown?.parent}
            onClick={() => shown?.parent && void go(shown.parent)}
          >
            <HugeiconsIcon icon={ArrowUp01Icon} size={16} />
          </Button>
          <input
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            aria-label="Path on the computer"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-9 min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 text-[13px] outline-none focus:border-foreground/50 pointer-coarse:text-base"
          />
          {shown && typed !== shown.path ? (
            <Button type="submit" variant="outline" className="h-9 shrink-0">
              Go
            </Button>
          ) : null}
        </form>
        {shown && shown.roots.length > 1 ? (
          <div className="flex flex-wrap gap-1">
            {shown.roots.map((root) => (
              <button
                key={root}
                type="button"
                onClick={() => void go(root)}
                className={cn(
                  "rounded-md border border-border px-2 py-0.5 text-[12px] hover:bg-accent pointer-coarse:px-3 pointer-coarse:py-1.5",
                  shown.path.startsWith(root) && "bg-accent",
                )}
              >
                {root}
              </button>
            ))}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-[12px] text-destructive">
            {error}
          </p>
        ) : null}
        <div
          ref={list}
          aria-busy={busy}
          className={cn(
            "panel-scrollbar h-[45dvh] min-h-0 overflow-y-auto rounded-md border border-border p-1 text-[13px]",
            busy && "opacity-60",
          )}
        >
          {shown?.folders.map((name) => (
            <button
              key={name}
              type="button"
              className={ROW}
              onClick={() => void go(joinPath(shown.path, name))}
            >
              <HugeiconsIcon
                icon={Folder01Icon}
                size={16}
                className="shrink-0 text-muted-foreground"
              />
              <span className="truncate">{name}</span>
            </button>
          ))}
          {shown && !shown.folders.length ? (
            <p className="px-2.5 py-6 text-center text-muted-foreground">
              No folders in here.
            </p>
          ) : null}
          {shown?.more ? (
            <p className="px-2.5 py-2 text-muted-foreground">
              There is more in here. Type the path to reach it.
            </p>
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={() => ask.answer(null)}>
            Cancel
          </Button>
          <Button
            className="min-w-0 max-w-[70%]"
            disabled={!shown || busy}
            onClick={choose}
          >
            <span className="truncate">
              Choose {shown ? pathName(shown.path) : "this folder"}
            </span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
