import { Toaster } from "@/components/ui/sonner";
import AgentChatView from "@/modules/agents/chat/AgentChatView";
import { AgentsPanel } from "@/modules/agents/components/AgentsPanel";
import type { AgentLaunchRequest } from "@/modules/agents/lib/launcher";
import { REMOTE_SCREEN_EVENT } from "@/modules/remote/forward";
import { cn } from "@/lib/utils";
import {
  Cancel01Icon,
  Logout01Icon,
  Menu01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { call, connect, logout, me, type ServerMessage } from "./connection";
import {
  applyScreens,
  applySnapshot,
  installRemote,
  screenOf,
  useRemote,
  watchScreens,
} from "./remoteState";
import { deliverChannel } from "./shim";

const VIEW_KEY = "anbo-remote-view";
const WIDE = "(min-width: 900px)";

type View = { spaceId: string | null; leafId: number | null };

function readView(): View {
  try {
    const raw = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "{}") as View;
    return {
      spaceId: typeof raw.spaceId === "string" ? raw.spaceId : null,
      leafId: typeof raw.leafId === "number" ? raw.leafId : null,
    };
  } catch {
    return { spaceId: null, leafId: null };
  }
}

function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => {
    const query = matchMedia(WIDE);
    const change = () => setWide(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return wide;
}

installRemote();

export function RemoteApp({ onUnpaired }: { onUnpaired: () => void }) {
  const link = useRemote((s) => s.link);
  const ready = useRemote((s) => s.ready);
  const spaces = useRemote((s) => s.spaces);
  const accountDirs = useRemote((s) => s.accountDirs);
  const [view, setView] = useState<View>(readView);
  const [drawer, setDrawer] = useState(false);
  const [screenLeaf, setScreenLeaf] = useState<number | null>(null);
  const wide = useWide();

  useEffect(() => {
    const load = () =>
      call("state.get")
        .then(applySnapshot)
        .catch(() => {});
    const onMessage = (message: ServerMessage) => {
      switch (message.type) {
        case "hello":
          void load();
          break;
        case "state":
          applySnapshot(message.state);
          break;
        case "screens":
          applyScreens(message.screens);
          break;
        case "channel":
          deliverChannel(message.id, message.data);
          break;
      }
    };
    const stop = connect(onMessage, (state) => {
      useRemote.setState({ link: state });
      if (state === "lost") {
        // Revoked, or remote access turned off: say so, or pair again.
        void me()
          .then((who) => {
            if (!who.paired) onUnpaired();
          })
          .catch(() => {});
      }
    });
    return stop;
  }, [onUnpaired]);

  const space =
    spaces.find((s) => s.id === view.spaceId) ??
    spaces.find((s) => s.threads.length > 0) ??
    spaces[0] ??
    null;
  const thread = space?.threads.find((t) => t.leafId === view.leafId) ?? null;

  useEffect(() => {
    try {
      localStorage.setItem(
        VIEW_KEY,
        JSON.stringify({
          spaceId: space?.id ?? null,
          leafId: thread?.leafId ?? null,
        }),
      );
    } catch {
      // A private window may refuse; the view is only a convenience.
    }
  }, [space?.id, thread?.leafId]);

  // Anbo mirrors the open thread's screen: its menus and its live output.
  useEffect(() => {
    if (link !== "open") return;
    const leaves = [thread?.leafId, screenLeaf].filter(
      (leaf): leaf is number => typeof leaf === "number",
    );
    void watchScreens([...new Set(leaves)]);
  }, [thread?.leafId, screenLeaf, link]);

  useEffect(() => {
    const show = (event: Event) => {
      const leafId = (event as CustomEvent<{ leafId: number }>).detail?.leafId;
      if (typeof leafId === "number") setScreenLeaf(leafId);
    };
    window.addEventListener(REMOTE_SCREEN_EVENT, show);
    return () => window.removeEventListener(REMOTE_SCREEN_EVENT, show);
  }, []);

  const tabIds = useMemo(() => new Set(space?.tabIds ?? []), [space]);

  const launch = (request: AgentLaunchRequest) => {
    if (!space) return;
    void call("agent.launch", {
      spaceId: space.id,
      agent: request.agent,
      instances: request.instances,
      worktree: request.worktree === true,
      resumeSessionId: request.resumeSessionId,
      forkSessionId: request.forkSessionId,
    })
      .then((started) => {
        if (started) toast.success("Started in Anbo");
        else toast.error("Anbo could not start that agent");
      })
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      );
  };

  const signOut = async () => {
    await logout();
    onUnpaired();
  };

  const list = (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <select
          aria-label="Workspace"
          value={space?.id ?? ""}
          onChange={(event) =>
            setView({ spaceId: event.target.value, leafId: null })
          }
          className="h-8 min-w-0 flex-1 truncate rounded-md border border-border/60 bg-background px-2 text-sm"
        >
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {!wide && (
          <button
            type="button"
            aria-label="Close the list"
            onClick={() => setDrawer(false)}
            className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent"
          >
            <HugeiconsIcon icon={Cancel01Icon} size={16} />
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {space && (
          <AgentsPanel
            tabIds={tabIds}
            threads={space.threads}
            root={space.root}
            accountDirs={accountDirs}
            activeLeafId={thread?.leafId ?? null}
            visible={wide || drawer}
            onActivate={(_tabId, leafId) => {
              setView({ spaceId: space.id, leafId });
              setDrawer(false);
            }}
            onLaunch={launch}
          />
        )}
      </div>
      <button
        type="button"
        onClick={() => void signOut()}
        className="flex items-center gap-2 border-t border-border/60 px-3 py-2.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={Logout01Icon} size={14} />
        Disconnect this device
      </button>
    </div>
  );

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-2">
        {!wide && (
          <button
            type="button"
            aria-label="Threads"
            onClick={() => setDrawer(true)}
            className="grid size-9 place-items-center rounded-md hover:bg-accent"
          >
            <HugeiconsIcon icon={Menu01Icon} size={18} />
          </button>
        )}
        <img src="/logo.svg" alt="" className="size-5" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {thread?.name ?? space?.name ?? "Anbo"}
        </span>
        <span
          role="status"
          title={
            link === "open"
              ? "Connected to Anbo"
              : link === "connecting"
                ? "Connecting to Anbo"
                : "Not connected: Anbo is closed, or remote access is off"
          }
          className={cn(
            "mr-1 size-2 rounded-full",
            link === "open"
              ? "bg-emerald-500"
              : link === "connecting"
                ? "bg-amber-500"
                : "bg-destructive",
          )}
        />
      </header>

      {link === "lost" && (
        <div className="shrink-0 border-b border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs text-destructive">
          Not connected to Anbo. It is closed, or remote access is off. Trying
          again…
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {wide && (
          <aside className="w-[300px] shrink-0 border-r border-border/60">
            {list}
          </aside>
        )}
        <main className="relative min-h-0 min-w-0 flex-1">
          {!ready ? (
            <div className="grid h-full place-items-center text-sm text-muted-foreground">
              Loading your threads…
            </div>
          ) : thread && space ? (
            <AgentChatView
              key={thread.leafId}
              leafId={thread.leafId}
              spaceId={space.id}
              agent={thread.agent}
              sessionId={thread.sessionId}
              forkedFrom={thread.forkedFrom}
              accountDir={thread.accountDir}
              cwd={thread.cwd}
              className="h-full"
            />
          ) : (
            <div className="grid h-full place-items-center p-6 text-center text-sm text-muted-foreground">
              {space?.threads.length
                ? "Pick a thread."
                : "No Claude or Codex thread in this workspace yet. Start one with New agent."}
            </div>
          )}
        </main>
      </div>

      {!wide && drawer && (
        <div className="fixed inset-0 z-40 flex">
          <div className="h-full w-[min(88vw,340px)] shadow-xl">{list}</div>
          <button
            type="button"
            aria-label="Close the list"
            className="h-full flex-1 bg-black/40"
            onClick={() => setDrawer(false)}
          />
        </div>
      )}

      {screenLeaf !== null && (
        <ScreenSheet leafId={screenLeaf} onClose={() => setScreenLeaf(null)} />
      )}

      <Toaster position={wide ? "bottom-right" : "top-center"} />
    </div>
  );
}

/** The agent's screen, read-only: what it asks in its terminal. */
function ScreenSheet({
  leafId,
  onClose,
}: {
  leafId: number;
  onClose: () => void;
}) {
  const [text, setText] = useState(() => screenOf(leafId)?.text ?? "");
  useEffect(() => {
    const id = window.setInterval(
      () => setText(screenOf(leafId)?.text ?? ""),
      400,
    );
    return () => window.clearInterval(id);
  }, [leafId]);
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-3">
        <span className="flex-1 text-sm font-medium">Agent's screen</span>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="grid size-9 place-items-center rounded-md hover:bg-accent"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={16} />
        </button>
      </div>
      <p className="shrink-0 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground">
        What the agent shows in its terminal. Menus it asks with appear in the
        thread as cards; anything else is answered in Anbo on the computer.
      </p>
      <pre className="min-h-0 flex-1 overflow-auto whitespace-pre p-3 font-mono text-[11px] leading-snug">
        {text || "The screen is not available."}
      </pre>
    </div>
  );
}
