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
import { useThreadMeta } from "@/modules/agents/lib/threadMeta";
import { useScheduledTasks } from "@/modules/schedule/scheduleStore";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { runtimeTabIdAllocator } from "@/modules/tabs/lib/runtimeId";
import { toast } from "sonner";
import { create } from "zustand";
import {
  call,
  connect,
  type LinkState,
  me,
  type ServerMessage,
} from "./connection";
import { deliverEvent, relistenAll } from "./deviceEvents";
import { onSpacesWritten, setHostSpaces } from "./deviceStore";
import { adoptHost, deliverChannel } from "./shim";

export const useDeviceLink = create<{ link: LinkState }>(() => ({
  link: "connecting",
}));

type Snapshot = {
  spaceList?: SpaceMeta[];
  tabs?: unknown[];
  stores?: {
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

function applySpaces(list: SpaceMeta[] | undefined): void {
  if (!Array.isArray(list)) return;
  setHostSpaces(list);
  const state = useSpaces.getState();
  if (!state.hydrated) return;
  if (JSON.stringify(state.spaces) === JSON.stringify(list)) return;
  useSpaces.setState({ spaces: list });
}

function applySnapshot(raw: unknown): void {
  const state = raw as Snapshot | null;
  if (!state) return;
  applySpaces(state.spaceList);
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

function loadState(): void {
  void call("state.get")
    .then(applySnapshot)
    .catch(() => {});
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
  let first = true;
  const onMessage = (message: ServerMessage) => {
    switch (message.type) {
      case "hello":
        loadState();
        // Anbo forgot this page's listeners and terminals if it counted
        // the page gone.
        if (!first) {
          void relistenAll();
          withPty((pty) => pty.reattachAll());
        }
        first = false;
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
