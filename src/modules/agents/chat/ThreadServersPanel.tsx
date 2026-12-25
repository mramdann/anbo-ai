import { cn } from "@/lib/utils";
import { openLink } from "@/modules/browser/openLink";
import { ptyIdForLeaf } from "@/modules/terminal/lib/terminalBridge";
import {
  Copy01Icon,
  Globe02Icon,
  StopCircleIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useThreadAwake } from "./threadAwake";

/**
 * The servers an agent started (round 177), as T3's servers panel: each port
 * its processes listen on, a page to open where one answers, and a way to
 * stop the process without stopping the agent.
 */

type ListeningPort = {
  pid: number;
  name: string;
  port: number;
  address: string;
  startedAt?: number;
  http: boolean;
};

/** How often the list is read while it shows. */
const POLL_MS = 3000;

function hostFor(address: string): string {
  if (address === "0.0.0.0" || address === "127.0.0.1") return "localhost";
  if (address === "::" || address === "::1") return "localhost";
  return address.includes(":") ? `[${address}]` : address;
}

function urlFor(row: ListeningPort): string {
  return `http://${hostFor(row.address)}:${row.port}`;
}

function since(ms: number | undefined, now: number): string {
  if (!ms) return "";
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function ServerRow({
  row,
  now,
  agent,
  onStop,
}: {
  row: ListeningPort;
  now: number;
  /** The agent's name: it hears when a command it started ends. */
  agent: string;
  onStop: (row: ListeningPort) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const url = urlFor(row);
  const up = since(row.startedAt, now);
  return (
    <div className="flex flex-col gap-1 rounded-lg px-2 py-1.5 hover:bg-accent/40">
      <div className="flex items-center gap-1.5">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            row.http ? "bg-emerald-500" : "bg-muted-foreground/50",
          )}
        />
        {row.http ? (
          <button
            type="button"
            onClick={() => void openLink(url)}
            title={`Open ${url} in Anbo's browser`}
            className="min-w-0 truncate font-mono text-chrome text-foreground hover:underline"
          >
            {hostFor(row.address)}:{row.port}
          </button>
        ) : (
          <span className="min-w-0 truncate font-mono text-chrome">
            {hostFor(row.address)}:{row.port}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          {row.http ? (
            <>
              <button
                type="button"
                onClick={() => void openLink(url)}
                aria-label={`Open ${url}`}
                title="Open in Anbo's browser"
                className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <HugeiconsIcon icon={Globe02Icon} size={12} />
              </button>
              <button
                type="button"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(url)
                    .then(() => toast.success("Address copied"))
                    .catch(() => {})
                }
                aria-label={`Copy ${url}`}
                title="Copy the address"
                className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <HugeiconsIcon icon={Copy01Icon} size={12} />
              </button>
            </>
          ) : null}
          <button
            type="button"
            onClick={() => setConfirm(true)}
            aria-label={`Stop ${row.name}`}
            title="Stop this process"
            className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive"
          >
            <HugeiconsIcon icon={StopCircleIcon} size={12} />
          </button>
        </span>
      </div>
      <span className="pl-3 text-note text-muted-foreground">
        {row.name} · pid {row.pid}
        {up ? ` · up ${up}` : ""}
      </span>
      {confirm ? (
        <div className="ml-3 flex items-center gap-1 rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1 text-note">
          <span className="min-w-0 flex-1">
            Stop {row.name} and the processes it started? {agent} hears when a
            command it started ends, and may answer or start it again.
          </span>
          <button
            type="button"
            onClick={() => setConfirm(false)}
            className="h-5 rounded px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Cancel
          </button>
          <button
            type="button"
            // biome-ignore lint/a11y/noAutofocus: the confirm opens on the user's click
            autoFocus
            onClick={() => {
              setConfirm(false);
              onStop(row);
            }}
            className="h-5 rounded bg-destructive px-1.5 text-white hover:bg-destructive/90"
          >
            Stop
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function ThreadServersPanel({
  leafId,
  name,
}: {
  leafId: number;
  name: string;
}) {
  const [rows, setRows] = useState<ListeningPort[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [tick, setTick] = useState(0);

  const awake = useThreadAwake();
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick reads it again after a stop
  useEffect(() => {
    if (!awake) return;
    let alive = true;
    let timer: number | undefined;
    const read = async () => {
      const id = ptyIdForLeaf(leafId);
      if (id === null) {
        if (alive) {
          setRows([]);
          setError(`${name} is not running.`);
        }
      } else {
        try {
          const found = await invoke<ListeningPort[]>("pty_listening_ports", {
            id,
          });
          if (alive) {
            setRows(found);
            setError(null);
          }
        } catch (failure) {
          if (alive) setError(String(failure));
        }
      }
      if (!alive) return;
      setNow(Date.now());
      if (document.visibilityState === "visible")
        timer = window.setTimeout(() => void read(), POLL_MS);
      else
        document.addEventListener(
          "visibilitychange",
          () => alive && void read(),
          { once: true },
        );
    };
    void read();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [leafId, name, tick, awake]);

  const stop = (row: ListeningPort) => {
    const id = ptyIdForLeaf(leafId);
    if (id === null) return;
    void invoke<number>("pty_stop_process", { id, pid: row.pid })
      .then((count) =>
        toast.success(
          `Stopped ${row.name}${count > 1 ? ` and ${count - 1} more` : ""}`,
        ),
      )
      .catch((failure) =>
        toast.error(`Could not stop ${row.name}`, {
          description: String(failure),
        }),
      )
      .finally(() => setTick((n) => n + 1));
  };

  const pages = rows?.filter((row) => row.http) ?? [];
  const others = rows?.filter((row) => !row.http) ?? [];
  return (
    <div className="panel-scrollbar min-h-0 flex-1 overflow-y-auto p-2">
      {rows === null ? (
        <p className="px-2 py-6 text-center text-chrome text-muted-foreground">
          Looking for servers…
        </p>
      ) : !rows.length ? (
        <p className="px-2 py-6 text-center text-chrome text-muted-foreground">
          {error ??
            `No servers yet. When ${name} starts one, such as a dev server, its address shows here.`}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {pages.length ? (
            <div className="flex flex-col">
              {pages.map((row) => (
                <ServerRow
                  key={`${row.pid}:${row.port}`}
                  row={row}
                  now={now}
                  agent={name}
                  onStop={stop}
                />
              ))}
            </div>
          ) : null}
          {others.length ? (
            <div className="flex flex-col">
              <span className="px-2 pb-0.5 text-note text-muted-foreground">
                Other ports
              </span>
              {others.map((row) => (
                <ServerRow
                  key={`${row.pid}:${row.port}`}
                  row={row}
                  now={now}
                  agent={name}
                  onStop={stop}
                />
              ))}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
