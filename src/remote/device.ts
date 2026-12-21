/**
 * A paired device's page starting the whole app (round 185). Before App
 * loads, the page takes on the computer's OS and paths (so a path, a key or
 * a terminal's input is the computer's kind) and closes the terminals its
 * earlier start left open there. The computer's thread names, scheduled
 * tasks and workspaces are mirrored here, and a change made here goes to
 * Anbo, whose next state is what counts.
 */
// The terminals' styles load with the app, not with the pairing screen.
import "@xterm/xterm/css/xterm.css";
import { useAgentUsageStore } from "@/modules/agents/lib/agentUsage";
import { useCheckpointVersions } from "@/modules/agents/lib/checkpoints";
import { useThreadMeta } from "@/modules/agents/lib/threadMeta";
import { useAgentResumeStatus } from "@/modules/agents/store/agentResumeStatus";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { setHostPtyIds, setRemoteForward } from "@/modules/remote/forward";
import { useScheduledTasks } from "@/modules/schedule/scheduleStore";
import { useResumeGate } from "@/modules/spaces/lib/resumeGateStore";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { runtimeTabIdAllocator } from "@/modules/tabs/lib/runtimeId";
import {
  retryShell,
  shellStartError,
} from "@/modules/terminal/lib/terminalBridge";
import { toast } from "sonner";
import { create } from "zustand";
import {
  call,
  connect,
  type LinkState,
  me,
  RemoteError,
  type ServerMessage,
} from "./connection";
import { deliverEvent, relistenAll } from "./deviceEvents";
import { onSpacesWritten, setHostSpaces } from "./deviceStore";
import { adoptHost, deliverChannel } from "./shim";

export const useDeviceLink = create<{ link: LinkState }>(() => ({
  link: "connecting",
}));

type StateOf<S extends { getState: () => unknown }> = ReturnType<S["getState"]>;

type Snapshot = {
  /** Which start of Anbo's window this is. */
  boot?: string;
  spaceList?: SpaceMeta[];
  tabs?: unknown[];
  /** Workspaces that wait for a word before their tabs come back. */
  waiting?: string[];
  ptyIds?: Record<number, number | null>;
  stores?: {
    agent?: Pick<StateOf<typeof useAgentStore>, "sessions">;
    usage?: Pick<StateOf<typeof useAgentUsageStore>, "byLeaf">;
    resume?: Pick<StateOf<typeof useAgentResumeStatus>, "status">;
    checkpoints?: Pick<StateOf<typeof useCheckpointVersions>, "versions">;
    meta?: {
      meta: Record<string, unknown>;
      autoTitles: Record<string, string>;
    };
    schedule?: { tasks: unknown[]; paused: boolean };
  };
};

type HostInfo = {
  os?: Record<string, unknown>;
  path?: Record<string, unknown>;
  spaces?: SpaceMeta[];
  idBase?: number;
  idBlock?: number;
  layout?: Record<string, string | null>;
};

/** The computer's sidebar and panel widths, where this page has none. */
function takeLayout(layout: HostInfo["layout"]): void {
  for (const [key, value] of Object.entries(layout ?? {})) {
    try {
      if (value !== null && localStorage.getItem(key) === null) {
        localStorage.setItem(key, value);
      }
    } catch {
      // Storage refused: the page keeps its own widths.
    }
  }
}

type PtyModule = typeof import("./devicePty");
let ptyModule: PtyModule | null = null;
const ptyWaiting: Array<(module: PtyModule) => void> = [];

/** The terminals' side, in the order the messages came. */
function withPty(run: (module: PtyModule) => void): void {
  if (ptyModule) {
    run(ptyModule);
    return;
  }
  ptyWaiting.push(run);
  if (ptyWaiting.length > 1) return;
  void import("./devicePty").then((module) => {
    ptyModule = module;
    for (const waiting of ptyWaiting.splice(0)) waiting(module);
  });
}

function takeTabs(tabs: unknown[] | undefined): void {
  if (!Array.isArray(tabs)) return;
  void import("./deviceTabs").then((mirror) => mirror.hostTabsArrived(tabs));
}

/** The computer's workspaces as they last came. */
let hostList: SpaceMeta[] = [];

function applySpaces(list: SpaceMeta[] | undefined): void {
  if (!Array.isArray(list)) return;
  setHostSpaces(list);
  const state = useSpaces.getState();
  if (!state.hydrated) return;
  const { activeId } = state;
  const here = (spaces: SpaceMeta[]) => spaces.some((s) => s.id === activeId);
  // Deleted on the computer while this page showed it. One the computer never
  // had is this page's own new one, on its way there.
  const deleted = here(hostList) && !here(list);
  hostList = list;
  if (JSON.stringify(state.spaces) !== JSON.stringify(list)) {
    useSpaces.setState({ spaces: list });
  }
  if (deleted && list[0]) state.setActive(list[0].id);
}

const taken = new Map<string, string>();

/** Takes a part of Anbo's state, unless it is as it was the last time. */
function take<T>(name: string, part: T | undefined, apply: (part: T) => void) {
  if (part === undefined) return;
  const text = JSON.stringify(part);
  if (taken.get(name) === text) return;
  taken.set(name, text);
  apply(part);
}

/** The computer's terminals this page tried once more, by pane. */
const retried = new Map<number, number>();

/** A shell that could not start on the computer when this page asked for it
 *  runs there by now: the page takes it, once for each start. */
function retryStarted(ptyIds: Record<number, number | null>): void {
  for (const [pane, ptyId] of Object.entries(ptyIds)) {
    const leafId = Number(pane);
    if (ptyId === null || retried.get(leafId) === ptyId) continue;
    if (!shellStartError(leafId)) continue;
    retried.set(leafId, ptyId);
    retryShell(leafId);
  }
}

let boot: string | undefined;

/** False when the page starts over instead. */
function applySnapshot(raw: unknown): boolean {
  const state = raw as Snapshot | null;
  if (!state) return true;
  // Anbo was started again: other tabs, other ids, maybe a newer version.
  if (boot !== undefined && state.boot !== boot) {
    window.location.reload();
    return false;
  }
  boot = state.boot;
  applySpaces(state.spaceList);
  // Before the tabs, which wake by it.
  take("waiting", state.waiting, (ids) =>
    useResumeGate.setState({ pending: new Set(ids) }),
  );
  // Anbo watches the agents; a page's own look at their screens would start
  // from nothing at each reload and call a running agent gone (round 190).
  take("agent", state.stores?.agent, (part) => useAgentStore.setState(part));
  take("usage", state.stores?.usage, (part) =>
    useAgentUsageStore.setState(part),
  );
  take("resume", state.stores?.resume, (part) =>
    useAgentResumeStatus.setState(part),
  );
  take("checkpoints", state.stores?.checkpoints, (part) =>
    useCheckpointVersions.setState(part),
  );
  if (state.ptyIds) {
    setHostPtyIds(state.ptyIds);
    retryStarted(state.ptyIds);
  }
  takeTabs(state.tabs);
  const meta = state.stores?.meta;
  if (meta) {
    useThreadMeta.setState({
      meta: meta.meta as ReturnType<typeof useThreadMeta.getState>["meta"],
      autoTitles: meta.autoTitles,
      hydrated: true,
    });
  }
  const schedule = state.stores?.schedule;
  if (schedule) {
    useScheduledTasks.setState({
      tasks: schedule.tasks as ReturnType<
        typeof useScheduledTasks.getState
      >["tasks"],
      paused: schedule.paused,
      hydrated: true,
    });
  }
  return true;
}

function failed(error: unknown): void {
  toast.error(error instanceof Error ? error.message : String(error));
}

function forwarded<A extends unknown[], R>(
  local: (...args: A) => R,
  method: string,
): (...args: A) => R {
  return (...args: A) => {
    // At once here, so the page answers the tap; Anbo's state follows.
    const result = local(...args);
    void call(method, args).catch(failed);
    return result;
  };
}

/** The computer's thread names and scheduled tasks are its own: a change
 *  goes to Anbo, which runs the tasks. */
function mirrorStores(): void {
  // What types into an agent's terminal runs in Anbo, next to it.
  setRemoteForward((method, args) => call(method, args, 120_000));
  const gate = useResumeGate.getState();
  useResumeGate.setState({
    release: (spaceId) => {
      gate.release(spaceId);
      // Start fresh closes the sleeping tabs first: Anbo hears that before
      // it wakes what is left.
      void import("./deviceTabs")
        .then((mirror) => mirror.tabsSent())
        .then(() => call("spaces.resume", [spaceId]))
        .catch(failed);
    },
  });
  const meta = useThreadMeta.getState();
  useThreadMeta.setState({
    hydrate: () => Promise.resolve(),
    rename: forwarded(meta.rename, "store.meta.rename"),
    setPinned: forwarded(meta.setPinned, "store.meta.setPinned"),
    snooze: forwarded(meta.snooze, "store.meta.snooze"),
    setArchived: forwarded(meta.setArchived, "store.meta.setArchived"),
    addSideChat: forwarded(meta.addSideChat, "store.meta.addSideChat"),
    setSideChatSession: forwarded(
      meta.setSideChatSession,
      "store.meta.setSideChatSession",
    ),
    removeSideChat: forwarded(meta.removeSideChat, "store.meta.removeSideChat"),
    noteAutoTitle: forwarded(meta.noteAutoTitle, "store.meta.noteAutoTitle"),
  });
  const tasks = useScheduledTasks.getState();
  useScheduledTasks.setState({
    hydrate: () => Promise.resolve(),
    save: forwarded(tasks.save, "store.schedule.save"),
    remove: forwarded(tasks.remove, "store.schedule.remove"),
    setEnabled: forwarded(tasks.setEnabled, "store.schedule.setEnabled"),
    setPaused: forwarded(tasks.setPaused, "store.schedule.setPaused"),
    patch: forwarded(tasks.patch, "store.schedule.patch"),
  });
  onSpacesWritten((list) => {
    void call<SpaceMeta[]>("spaces.set", list)
      .then(applySpaces)
      .catch((error: unknown) => {
        failed(error);
        void call<SpaceMeta[]>("spaces.list").then(applySpaces);
      });
  });
}

const ASK_AGAIN_MS = 3_000;
/** Lines to Anbo so far; what an earlier one still waits for is dropped. */
let lines = 0;

/**
 * The line is up: Anbo's state, and then, on a line that came back, what this
 * page had there. Anbo forgot the page's listeners and terminals if it
 * counted the page gone. The state comes first: after a restart of Anbo the
 * page starts over, and an old terminal of it would wake a sleeping agent
 * nobody resumed (round 190).
 */
async function catchUp(): Promise<void> {
  const line = ++lines;
  for (;;) {
    try {
      const state = await call("state.get");
      if (line !== lines || !applySnapshot(state)) return;
      break;
    } catch (error) {
      if (error instanceof RemoteError && error.status === 401) return;
      await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
      if (line !== lines) return;
    }
  }
  if (line === 1) return;
  void relistenAll();
  withPty((pty) => pty.reattachAll());
}

/**
 * Gets the page ready for App: the computer's OS and paths, the mirrored
 * stores, the line to Anbo, and the computer cleared of the terminals this
 * page left there before. Resolves when App may load.
 *
 * Round 186: Anbo's tabs come with its state (deviceTabs.ts), and this page's
 * terminals are Anbo's PTYs (devicePty.ts). The page's new tabs and panes
 * take their ids from a block Anbo gives it, which no other screen uses.
 */
export async function startDevice(onUnpaired: () => void): Promise<void> {
  const info = await call<HostInfo>("host.info");
  adoptHost({
    ...(info.os && { os: info.os }),
    ...(info.path && { path: info.path }),
  });
  setHostSpaces(info.spaces ?? []);
  takeLayout(info.layout);
  // New tabs and panes here take ids no other screen does.
  if (info.idBase && info.idBlock) {
    const ids = runtimeTabIdAllocator();
    ids.current = info.idBase;
    ids.ceiling = info.idBase + info.idBlock;
  }
  mirrorStores();
  const onMessage = (message: ServerMessage) => {
    switch (message.type) {
      case "hello":
        void catchUp();
        break;
      case "state":
        applySnapshot(message.state);
        break;
      case "channel":
        deliverChannel(message.id, message.data);
        break;
      case "event":
        deliverEvent(message.id, message.event, message.payload);
        break;
      case "pty":
        withPty((pty) => pty.deliverPty(message.id, message.data));
        break;
      case "pty-size":
        withPty((pty) =>
          pty.deliverPtySize(message.id, {
            cols: message.cols,
            rows: message.rows,
          }),
        );
        break;
    }
  };
  connect(onMessage, (link) => {
    useDeviceLink.setState({ link });
    if (link === "lost") {
      // Revoked, or remote access turned off: pair again.
      void me()
        .then((who) => {
          if (!who.paired) onUnpaired();
        })
        .catch(() => {});
    }
  });
  await call("client.reset").catch(() => 0);
}
