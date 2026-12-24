/**
 * Anbo's main window answering paired devices (round 180; round 185: the
 * whole app, as T3 gives its paired devices). Loaded the first time a
 * device connects or asks something; before that nothing of this runs.
 *
 * A device asks through `anbo://remote-request` and is answered through
 * `ui_reply`. It runs Anbo's commands as this window would (commands.ts
 * names the few it never may), hears the events it listens to, shares the
 * workspaces, and drives the computer's agent threads through the same
 * actions the Threads view calls. The terminals a device opens are its own:
 * it closes them when it starts again, never when it only loses its line.
 *
 * Round 186: the tabs are this window's and every device shows them. A
 * device's change to them comes as tab operations (tabSync.ts), and its
 * terminals attach to the PTYs this window runs: a device gets a terminal's
 * screen as it stands, then its output as it comes. The screen used last
 * gives a shared terminal its size (ptySize.ts).
 */
import {
  clearClaudeInput,
  rewindClaude,
} from "@/modules/agents/chat/claudeRewind";
import {
  answerQuestion,
  answerTerminalPrompt,
  cancelTerminalPrompt,
  forceStopAgent,
  interruptAgent,
  pickOpencodeModel,
  pressScreenKey,
  SCREEN_KEYS,
  type ScreenKey,
  sendThreadMessage,
  setClaudeMode,
} from "@/modules/agents/chat/threadInput";
import { useAgentUsageStore } from "@/modules/agents/lib/agentUsage";
import { useAgentWorktrees } from "@/modules/agents/lib/agentWorktree";
import { useCheckpointVersions } from "@/modules/agents/lib/checkpoints";
import { threadActions } from "@/modules/agents/lib/threadActions";
import { useThreadMeta } from "@/modules/agents/lib/threadMeta";
import { useAgentResumeStatus } from "@/modules/agents/store/agentResumeStatus";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { configuredAgentLaunchRequest } from "@/modules/agents/lib/launcher";
import { shouldWarmAgentTabOnReopen } from "@/modules/agents/lib/resume";
import { runTask } from "@/modules/schedule/scheduler";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { useScheduledTasks } from "@/modules/schedule/scheduleStore";
import { leafIds } from "@/modules/terminal";
import {
  ptyIdForLeaf,
  readPromptGhost,
  readTerminalScreen,
} from "@/modules/terminal/lib/terminalBridge";
import { staysAsleep } from "@/modules/spaces/lib/resumeGate";
import {
  resumePendingFor,
  useResumeGate,
} from "@/modules/spaces/lib/resumeGateStore";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { DEVICE_IDS_FROM } from "@/modules/tabs/lib/runtimeId";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import { hasLeaf } from "@/modules/terminal/lib/panes";
import { ptyTaps } from "@/modules/terminal/lib/pty-bridge";
import {
  heldPtySize,
  holdPtySize,
  onPtySizeTaken,
  type PtySize,
} from "@/modules/terminal/lib/ptySize";
import type { PtyWireMessage } from "@/modules/terminal/lib/ptyStream";
import { captureLeafScreen } from "@/modules/terminal/lib/deviceScreen";
import { startedShell } from "@/modules/terminal/lib/startedShell";
import {
  disposeSession,
  getTerminalSessionState,
  leafIdForPty,
  noteDeviceInput,
  prepareTerminalAutomationSession,
  retryShellStart,
  terminalHasLiveBuffer,
} from "@/modules/terminal/lib/useTerminalSession";
import { decodeWindowsPtyInput } from "@/modules/terminal/lib/windowsPtyInput";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  onRemoteAppChange,
  type RemoteAppHooks,
  type RemoteSpace,
  remoteApp,
} from "./appHooks";
import { privateSessionIds, remoteSpaces } from "./threads";
import { applyTabOps, type TabOp } from "./tabSync";
import {
  KEYED_COMMANDS,
  REMOTE_UNWATCHES,
  REMOTE_WATCHES,
  remoteDenied,
  remoteEventDenied,
  SHARED_EMITS,
} from "./commands";
import {
  accountArg as checkedAccount,
  plainText,
  sessionArg as checkedSession,
  visibleThreadRecords,
} from "./hostArgs";

export type RemoteRequest = {
  requestId: string;
  clientId: string | null;
  deviceId: string;
  method: string;
  params: unknown;
};

type ClientsEvent = { clients: Array<{ clientId: string }> };

/** Store actions the page may call, per store. */
const STORE_ACTIONS: Record<string, { store: () => unknown; fns: string[] }> = {
  meta: {
    store: () => useThreadMeta.getState(),
    fns: [
      "rename",
      "setPinned",
      "snooze",
      "setArchived",
      "addSideChat",
      "setSideChatSession",
      "removeSideChat",
      "noteAutoTitle",
    ],
  },
  schedule: {
    store: () => useScheduledTasks.getState(),
    fns: ["save", "remove", "setEnabled", "setPaused", "patch"],
  },
  checkpoints: {
    store: () => useCheckpointVersions.getState(),
    fns: ["bump"],
  },
};

const MODEL = /^[A-Za-z0-9._:[\]-]{1,64}$/;
const SCREEN_ROWS = 80;
const SCREEN_EVERY_MS = 450;
const STATE_WAIT_MS = 200;

const clients = new Set<string>();
/** Per page: the transcript followers it started, to stop when it goes. */
const watches = new Map<string, Map<string, string>>();
/** Per page: the events Anbo hears for it, by the page's listener id. */
const heard = new Map<string, Map<number, Promise<UnlistenFn>>>();
/** The terminals devices opened, and whose they are. */
const owned = new Map<number, { deviceId: string; clientId: string }>();
/** The plugins a device's page may use here: the rest act on this window. */
const DEVICE_PLUGINS: ReadonlySet<string> = new Set([
  "store",
  "path",
  "os",
  "app",
]);
const APP_READS: ReadonlySet<string> = new Set([
  "version",
  "name",
  "tauri_version",
  "identifier",
]);
/** Per page: the PTYs it shows, each with the tap that sends it their
 *  output. */
const taps = new Map<string, Map<number, (wire: PtyWireMessage) => void>>();
/** How this window is laid out, which a device takes until it changes its
 *  own: the sidebar's width (a narrower one drops its tabs' icons) and the
 *  AI panel's. */
const LAYOUT_KEYS = ["anbo.sidebar.width", "anbo-ui-ai-panel-width"];
/** Ids a device takes for its tabs and panes come in blocks this big. */
const ID_BLOCK = 2 ** 24;
/** The next block a device gets, above every block given out. */
let nextIdBlock = DEVICE_IDS_FROM;
/** How long a terminal a device names may take to start here. */
const TERMINAL_START_MS = 15_000;
/** How long a device's new tab may take to arrive before its terminal does. */
const TAB_ARRIVAL_MS = 5_000;
/** Another one each time Anbo's window loads: tabs and ids are new then, so a
 *  page that outlived it starts over (remote/device.ts). */
const BOOT = crypto.randomUUID();
/** Per page: the leaves whose screens it shows, and what it was sent. */
const screens = new Map<string, Map<number, string>>();
let lastState = "";
let stateTimer: number | undefined;
let screenTimer: number | undefined;
let unsubscribe: Array<() => void> = [];
let sharedRoots = "";

function push(clientId: string | null, message: unknown): Promise<unknown> {
  return invoke("remote_push", { clientId, message }).catch(() => 0);
}

function spaces(): RemoteSpace[] {
  const app = remoteApp();
  return app ? remoteSpaces(app.tabs(), useSpaces.getState().spaces) : [];
}

function threadLeaves(): Set<number> {
  return new Set(spaces().flatMap((s) => s.threads.map((t) => t.leafId)));
}

function privateSessions(): ReadonlySet<string> {
  const app = remoteApp();
  return app ? privateSessionIds(app.tabs()) : new Set();
}

/** The folders a device may name: the workspaces' and the listed agents'. */
function roots(list = spaces()): string[] {
  const all = list.flatMap((space) => [
    ...(space.root ? [space.root] : []),
    ...space.threads.flatMap((thread) => (thread.cwd ? [thread.cwd] : [])),
  ]);
  return [...new Set(all)].sort();
}

/** Rust serves files only from these; told again when they change. */
function shareRoots(next: string[]) {
  const key = JSON.stringify(next);
  if (key === sharedRoots) return;
  sharedRoots = key;
  void invoke("remote_set_roots", { roots: next }).catch(() => {});
}

function only<T>(record: Record<number, T>, leaves: Set<number>) {
  return Object.fromEntries(
    Object.entries(record).filter(([leaf]) => leaves.has(Number(leaf))),
  );
}

/** What the page's stores and list hold, for the threads it may see. */
export function snapshot() {
  const list = spaces();
  const leaves = new Set(list.flatMap((s) => s.threads.map((t) => t.leafId)));
  const meta = useThreadMeta.getState();
  const tasks = useScheduledTasks.getState();
  const hidden = privateSessions();
  shareRoots(roots(list));
  return {
    spaces: list,
    spaceList: useSpaces.getState().spaces,
    tabs: remoteApp()?.tabs() ?? [],
    boot: BOOT,
    waiting: [...useResumeGate.getState().pending],
    accountDirs: accountDirs(),
    ptyIds: Object.fromEntries(
      (remoteApp()?.tabs() ?? []).flatMap((tab) =>
        tab.kind === "terminal"
          ? leafIds(tab.paneTree).map((leaf) => [leaf, ptyIdForLeaf(leaf)])
          : [],
      ),
    ),
    stores: {
      // Every agent of the tabs above, whatever its CLI.
      agent: { sessions: useAgentStore.getState().sessions },
      usage: { byLeaf: useAgentUsageStore.getState().byLeaf },
      meta: {
        meta: visibleThreadRecords(meta.meta, hidden, leaves),
        autoTitles: visibleThreadRecords(meta.autoTitles, hidden, leaves),
        hydrated: meta.hydrated,
      },
      worktrees: { byLeaf: only(useAgentWorktrees.getState().byLeaf, leaves) },
      resume: { status: useAgentResumeStatus.getState().status },
      checkpoints: { versions: useCheckpointVersions.getState().versions },
      schedule: {
        tasks: tasks.tasks,
        paused: tasks.paused,
        hydrated: tasks.hydrated,
      },
    },
  };
}

function publishSoon() {
  if (clients.size === 0 || stateTimer !== undefined) return;
  stateTimer = window.setTimeout(() => {
    stateTimer = undefined;
    const state = JSON.stringify(snapshot());
    if (state === lastState) return;
    lastState = state;
    void push(null, { type: "state", state: JSON.parse(state) });
  }, STATE_WAIT_MS);
}

function sendScreens() {
  for (const [clientId, sent] of screens) {
    const changed: Record<
      number,
      { text: string | null; ghost: string | null }
    > = {};
    for (const [leaf, before] of sent) {
      const text = readTerminalScreen(leaf, SCREEN_ROWS);
      const ghost = readPromptGhost(leaf);
      const now = `${text ?? "\0"}\u0001${ghost ?? "\0"}`;
      if (now === before) continue;
      sent.set(leaf, now);
      changed[leaf] = { text, ghost };
    }
    if (Object.keys(changed).length > 0) {
      void push(clientId, { type: "screens", screens: changed });
    }
  }
}

function startFollowing() {
  if (unsubscribe.length > 0) return;
  void useThreadMeta.getState().hydrate();
  void useScheduledTasks.getState().hydrate();
  unsubscribe = [
    useAgentStore.subscribe(publishSoon),
    useAgentUsageStore.subscribe(publishSoon),
    useThreadMeta.subscribe(publishSoon),
    useAgentWorktrees.subscribe(publishSoon),
    useAgentResumeStatus.subscribe(publishSoon),
    useCheckpointVersions.subscribe(publishSoon),
    useScheduledTasks.subscribe(publishSoon),
    useSpaces.subscribe(publishSoon),
    useResumeGate.subscribe(publishSoon),
    onRemoteAppChange(publishSoon),
  ];
  screenTimer = window.setInterval(sendScreens, SCREEN_EVERY_MS);
}

function stopFollowing() {
  for (const stop of unsubscribe) stop();
  unsubscribe = [];
  shareRoots([]);
  window.clearInterval(screenTimer);
  window.clearTimeout(stateTimer);
  screenTimer = undefined;
  stateTimer = undefined;
  lastState = "";
}

function stopHearing(clientId: string): void {
  for (const stop of heard.get(clientId)?.values() ?? []) {
    void stop.then((unlisten) => unlisten()).catch(() => {});
  }
  heard.delete(clientId);
}

/** A page connected or went: start or stop following, and tidy up after it.
 *  Its terminals stay: a phone loses its line often, and comes back. */
export function clientsChanged(event: ClientsEvent): void {
  const now = new Set(event.clients.map((c) => c.clientId));
  for (const id of clients) {
    if (now.has(id)) continue;
    for (const [key, unwatch] of watches.get(id) ?? []) {
      void invoke(unwatch, { key }).catch(() => {});
    }
    watches.delete(id);
    screens.delete(id);
    stopHearing(id);
    untapAll(id);
  }
  clients.clear();
  for (const id of now) clients.add(id);
  if (clients.size > 0) {
    startFollowing();
    publishSoon();
  } else {
    stopFollowing();
  }
}

function leafArg(value: unknown, leaves = threadLeaves()): number {
  if (typeof value !== "number" || !leaves.has(value)) {
    throw new Error("That thread is not one of Anbo's agent threads");
  }
  return value;
}

function sessionArg(value: unknown): string {
  return checkedSession(value, privateSessions());
}

function accountArg(value: unknown): string | null {
  return checkedAccount(value, accountDirs());
}

function accountDirs(): string[] {
  return usePreferencesStore
    .getState()
    .customCliAgents.flatMap((agent) =>
      agent.accountDir ? [agent.accountDir] : [],
    );
}

function argsOf(params: unknown): unknown[] {
  return Array.isArray(params) ? params : [];
}

function base64ToBytes(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    text += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(text);
}

/** A terminal's output as JSON carries it: its bytes as base64 text, which
 *  the page's terminal reads as the whole message (ptyMessageBuffer). */
function wireMessage(message: unknown): unknown {
  if (message instanceof ArrayBuffer) {
    return bytesToBase64(new Uint8Array(message));
  }
  if (ArrayBuffer.isView(message)) {
    return bytesToBase64(
      new Uint8Array(message.buffer, message.byteOffset, message.byteLength),
    );
  }
  return message;
}

/** A command the page runs: any of Anbo's but the few commands.ts names,
 *  with its Channels answered through the page's stream and its keys its
 *  own. A terminal it opens is noted as the device's. */
async function runCommand(
  clientId: string,
  deviceId: string,
  params: unknown,
): Promise<unknown> {
  const { cmd, args, bytes, headers } = (params ?? {}) as {
    cmd?: string;
    args?: Record<string, unknown>;
    bytes?: string;
    headers?: Record<string, string>;
  };
  if (typeof cmd !== "string" || !cmd) throw new Error("No command");
  if (cmd.startsWith("plugin:")) {
    const [plugin = "", command = ""] = cmd.slice("plugin:".length).split("|");
    if (
      !DEVICE_PLUGINS.has(plugin) ||
      (plugin === "app" && !APP_READS.has(command))
    ) {
      throw new Error(`${cmd} acts on the computer's window only`);
    }
  } else if (remoteDenied(cmd)) {
    throw new Error(`${cmd} works in Anbo on the computer only`);
  }
  if (typeof bytes === "string") {
    if (cmd === "pty_write") {
      const leafId = leafIdForPty(Number(headers?.["x-pty-id"]));
      if (leafId !== null) {
        noteDeviceInput(
          leafId,
          decodeWindowsPtyInput(new TextDecoder().decode(base64ToBytes(bytes))),
        );
      }
    }
    return invoke(cmd, base64ToBytes(bytes), {
      headers: { ...(headers ?? {}) },
    });
  }
  const given: Record<string, unknown> = { ...(args ?? {}) };
  if (KEYED_COMMANDS.has(cmd)) {
    if (typeof given.key !== "string") throw new Error("No key");
    const own = `remote:${clientId}:${given.key}`;
    const unwatchOf = REMOTE_WATCHES[cmd];
    if (unwatchOf || REMOTE_UNWATCHES.has(cmd)) {
      const mine = watches.get(clientId) ?? new Map<string, string>();
      watches.set(clientId, mine);
      if (unwatchOf) mine.set(own, unwatchOf);
      else mine.delete(own);
    }
    given.key = own;
  }
  for (const [name, value] of Object.entries(given)) {
    const id =
      typeof value === "string" && value.startsWith("__CHANNEL__:")
        ? Number(value.slice("__CHANNEL__:".length))
        : Number.NaN;
    if (!Number.isInteger(id)) continue;
    const channel = new Channel<unknown>();
    let index = 0;
    channel.onmessage = (message) => {
      void push(clientId, {
        type: "channel",
        id,
        data: { index: index++, message: wireMessage(message) },
      });
    };
    given[name] = channel;
  }
  if (cmd === "pty_resize" && typeof given.id === "number") {
    const size = { cols: Number(given.cols), rows: Number(given.rows) };
    if (size.cols > 0 && size.rows > 0) {
      sizedByPage(clientId, given.id, size);
    }
  }
  const result = await invoke(cmd, given);
  if (cmd === "pty_open" && typeof result === "number") {
    owned.set(result, { deviceId, clientId });
  } else if (cmd === "pty_close" && typeof given.id === "number") {
    owned.delete(given.id);
  }
  return result;
}

/** The device's page starts again: the terminals it had are closed, as Anbo
 *  closes its own when it starts, and so are those of its earlier pages
 *  that are gone. Another page of the device that is still open keeps its. */
async function resetClient(clientId: string, deviceId: string) {
  untapAll(clientId);
  const closing = [...owned].filter(
    ([, owner]) =>
      owner.clientId === clientId ||
      (owner.deviceId === deviceId && !clients.has(owner.clientId)),
  );
  for (const [id] of closing) owned.delete(id);
  await Promise.allSettled(closing.map(([id]) => invoke("pty_close", { id })));
  return closing.length;
}

/** A device was disconnected for good: its terminals go. */
export function forgetDevice(deviceId: string): void {
  for (const [id, owner] of [...owned]) {
    if (owner.deviceId !== deviceId) continue;
    owned.delete(id);
    void invoke("pty_close", { id }).catch(() => {});
  }
}

function hear(clientId: string, id: number, event: string): void {
  if (remoteEventDenied(event)) return;
  const mine = heard.get(clientId) ?? new Map<number, Promise<UnlistenFn>>();
  heard.set(clientId, mine);
  if (mine.has(id)) return;
  mine.set(
    id,
    listen(event, (heardEvent) => {
      void push(clientId, {
        type: "event",
        id,
        event,
        payload: heardEvent.payload,
      });
    }),
  );
}

function unhear(clientId: string, id: number): void {
  const stop = heard.get(clientId)?.get(id);
  if (!stop) return;
  heard.get(clientId)?.delete(id);
  void stop.then((unlisten) => unlisten()).catch(() => {});
}

function eventAction(clientId: string, name: string, params: unknown) {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (name) {
    case "listen":
      hear(clientId, Number(p.id), String(p.event ?? ""));
      return null;
    case "unlisten":
      unhear(clientId, Number(p.id));
      return null;
    case "relisten": {
      stopHearing(clientId);
      const list = Array.isArray(p.listeners) ? p.listeners : [];
      for (const item of list as Array<{ id?: unknown; event?: unknown }>) {
        hear(clientId, Number(item.id), String(item.event ?? ""));
      }
      return null;
    }
    case "emit": {
      const event = String(p.event ?? "");
      if (!SHARED_EMITS.has(event))
        throw new Error(`${event} stays on the device`);
      return emit(event, p.payload);
    }
    default:
      throw new Error(`Unknown event action ${name}`);
  }
}

function runningApp(): RemoteAppHooks {
  const app = remoteApp();
  if (!app) throw new Error("Anbo is still starting");
  return app;
}

/** Delete on a device, which has asked the user already. */
function removeSpace(id: unknown): boolean {
  const spaceId = String(id);
  if (useSpaces.getState().spaces.some((space) => space.id === spaceId)) {
    runningApp().removeSpace(spaceId);
  }
  return true;
}

/** Resume on a device: the workspace's agents come back here, as they do
 *  when Resume is pressed on the computer, or every terminal of it (`all`),
 *  as the Task Manager's Resume does. */
function resumeSpace(id: unknown, all: unknown): boolean {
  const spaceId = String(id);
  if (all === true) {
    runningApp().resumeSpace(spaceId);
    return true;
  }
  useResumeGate.getState().release(spaceId);
  const app = remoteApp();
  for (const tab of app?.tabs() ?? []) {
    if (tab.kind === "terminal" && shouldWarmAgentTabOnReopen(tab, spaceId)) {
      app?.warmTab(tab.id);
    }
  }
  return true;
}

/** Pause on a device, which has asked the user already. */
function pauseSpace(id: unknown): boolean {
  const spaceId = String(id);
  if (useSpaces.getState().activeId === spaceId) {
    throw new Error("That workspace is open on the computer, so it runs on.");
  }
  runningApp().pauseSpace(spaceId);
  return true;
}

/** The device's list of workspaces, made Anbo's: new ones are made here and
 *  changed ones changed. One the device does not list stays, as it may be
 *  newer than the device's list: a Delete comes as its own (removeSpace). */
async function setSpaces(list: unknown): Promise<SpaceMeta[]> {
  const wanted = (Array.isArray(list) ? list : []).filter(
    (space): space is SpaceMeta =>
      !!space &&
      typeof (space as SpaceMeta).id === "string" &&
      typeof (space as SpaceMeta).name === "string",
  );
  const store = useSpaces.getState();
  const known = new Map(store.spaces.map((space) => [space.id, space]));
  for (const space of wanted) {
    const before = known.get(space.id);
    if (!before) {
      store.create({
        id: space.id,
        name: space.name,
        root: space.root ?? null,
        env: space.env,
      });
      if (space.root) {
        await invoke("workspace_authorize", {
          path: space.root,
          workspace: space.env,
        }).catch(() => {});
      }
    } else {
      if (before.name !== space.name) store.rename(space.id, space.name);
      if (space.root && before.root !== space.root) {
        store.setRoot(space.id, space.root);
      }
      if (JSON.stringify(before.env) !== JSON.stringify(space.env)) {
        store.setEnv(space.id, space.env);
      }
    }
    if (before?.color !== space.color) store.setColor(space.id, space.color);
    if (before?.layout !== space.layout) {
      store.setLayout(space.id, space.layout ?? "free");
    }
  }
  useSpaces.getState().reorder(wanted.map((space) => space.id));
  return useSpaces.getState().spaces;
}

function hostInfo() {
  const target = window as unknown as {
    __TAURI_OS_PLUGIN_INTERNALS__?: Record<string, unknown>;
    __TAURI_INTERNALS__?: { plugins?: { path?: Record<string, unknown> } };
  };
  return {
    os: target.__TAURI_OS_PLUGIN_INTERNALS__ ?? null,
    path: target.__TAURI_INTERNALS__?.plugins?.path ?? null,
    spaces: useSpaces.getState().spaces,
    layout: Object.fromEntries(
      LAYOUT_KEYS.map((key) => [key, localStorage.getItem(key)]),
    ),
    ...idBlock(),
  };
}

/** A block of ids for a device's page, above any a device's tab holds. */
function idBlock(): { idBase: number; idBlock: number } {
  let highest = 0;
  for (const tab of remoteApp()?.tabs() ?? []) {
    highest = Math.max(highest, tab.id);
    if (tab.kind === "terminal") {
      for (const leaf of leafIds(tab.paneTree)) {
        highest = Math.max(highest, leaf);
      }
    }
  }
  if (highest >= nextIdBlock) {
    nextIdBlock =
      DEVICE_IDS_FROM +
      (Math.floor((highest - DEVICE_IDS_FROM) / ID_BLOCK) + 1) * ID_BLOCK;
  }
  const idBase = nextIdBlock;
  nextIdBlock += ID_BLOCK;
  return { idBase, idBlock: ID_BLOCK };
}

/** A device's changes to the tabs: carried out here, then the tabs as they
 *  stand go back to it. */
function applyDeviceTabs(params: unknown): {
  tabs: readonly Tab[];
  refused: string[];
} {
  const app = remoteApp();
  if (!app) throw new Error("Anbo is still starting");
  const ops = (Array.isArray(params) ? params : []) as TabOp[];
  const done = applyTabOps(app.tabs(), ops);
  app.setTabs(done.tabs);
  for (const leafId of done.endLeaves) disposeSession(leafId);
  for (const id of done.close) app.closeTab(id);
  const closing = new Set(done.close);
  return {
    tabs: done.tabs.filter((tab) => !closing.has(tab.id)),
    refused: done.refused,
  };
}

function tabOfLeaf(leafId: number): Tab | undefined {
  return remoteApp()
    ?.tabs()
    .find((tab) => tab.kind === "terminal" && hasLeaf(tab.paneTree, leafId));
}

function untap(clientId: string, ptyId: number): void {
  const mine = taps.get(clientId);
  const tap = mine?.get(ptyId);
  if (!mine || !tap) return;
  mine.delete(ptyId);
  const set = ptyTaps.get(ptyId);
  set?.delete(tap);
  if (set?.size === 0) ptyTaps.delete(ptyId);
}

function untapAll(clientId: string): void {
  for (const ptyId of [...(taps.get(clientId)?.keys() ?? [])]) {
    untap(clientId, ptyId);
  }
  taps.delete(clientId);
}

/** A screen gave a PTY its size: the pages that show it follow. */
function tellSize(ptyId: number, size: PtySize, from?: string): void {
  for (const [clientId, mine] of taps) {
    if (clientId === from || !mine.has(ptyId)) continue;
    void push(clientId, { type: "pty-size", id: ptyId, ...size });
  }
}

/** The page that sized a PTY last, while Anbo's window has not since. */
const sizers = new Map<number, string>();

onPtySizeTaken((ptyId, size) => {
  sizers.delete(ptyId);
  tellSize(ptyId, size);
});

/** A page sizes a PTY: Anbo's window and the other pages follow it. */
function sizedByPage(clientId: string, ptyId: number, size: PtySize): void {
  sizers.set(ptyId, clientId);
  holdPtySize(ptyId, size);
  tellSize(ptyId, size, clientId);
}

/**
 * A device shows a terminal of Anbo's: the tab wakes here if it slept, the
 * PTY's output goes to the page from now on, and the page gets the screen
 * as it stands with the offset it was taken at. Output from before the
 * offset that the page also gets, it drops by the offsets.
 */
async function attachTerminal(clientId: string, params: unknown) {
  const leafId = Number((params as { leafId?: unknown } | null)?.leafId);
  if (!Number.isSafeInteger(leafId)) throw new Error("No terminal named");
  let tab = tabOfLeaf(leafId);
  // Showing a terminal wakes it, but not one whose workspace waits for the
  // user's word: a page's own Resume arrives just after.
  const asleep = () =>
    staysAsleep(
      resumePendingFor(
        useResumeGate.getState().pending,
        usePreferencesStore.getState().askBeforeResume,
      ),
      tab,
    );
  for (
    let waited = 0;
    (!tab || asleep()) && waited < TAB_ARRIVAL_MS;
    waited += 100
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    tab = tabOfLeaf(leafId);
  }
  if (!tab) throw new Error("That terminal is not open in Anbo");
  if (asleep()) throw new Error("Resume the workspace first");
  if (tab.cold) remoteApp()?.warmTab(tab.id);
  await startedShell({
    state: () => getTerminalSessionState(leafId),
    retry: () => retryShellStart(leafId),
    timeoutMs: TERMINAL_START_MS,
  });
  const ptyId = ptyIdForLeaf(leafId);
  if (ptyId === null) throw new Error("The terminal has not started in Anbo");
  untap(clientId, ptyId);
  // Anbo's own look at an agent's screen, and the screen sent now, read a
  // live buffer: a tab only a device has shown never had one (round 190).
  if (!terminalHasLiveBuffer(leafId)) prepareTerminalAutomationSession(leafId);
  const tap = (wire: PtyWireMessage) => {
    void push(clientId, { type: "pty", id: ptyId, data: wireMessage(wire) });
  };
  const mine = taps.get(clientId) ?? new Map();
  taps.set(clientId, mine);
  mine.set(ptyId, tap);
  const set = ptyTaps.get(ptyId) ?? new Set();
  ptyTaps.set(ptyId, set);
  set.add(tap);
  const screen = await captureLeafScreen(leafId);
  if (!screen) {
    untap(clientId, ptyId);
    throw new Error("The terminal has not started in Anbo");
  }
  const size = heldPtySize(ptyId) ?? { cols: screen.cols, rows: screen.rows };
  return {
    ptyId,
    cols: size.cols,
    rows: size.rows,
    text: screen.text,
    since: bytesToBase64(screen.since),
    offset: screen.offset,
    yours: sizers.get(ptyId) === clientId,
  };
}

async function thread(name: string, args: unknown[]): Promise<unknown> {
  const leaves = threadLeaves();
  switch (name) {
    case "send":
      return sendThreadMessage(
        String(args[0]),
        leafArg(args[1], leaves),
        plainText(args[2]),
        {
          steer: (args[3] as { steer?: boolean })?.steer === true,
          here: false,
        },
      );
    case "interrupt":
      return interruptAgent(leafArg(args[0], leaves));
    case "forceStop":
      return forceStopAgent(leafArg(args[0], leaves));
    case "answerQuestion":
      return answerQuestion(
        leafArg(args[0], leaves),
        plainText(args[1]),
        Array.isArray(args[2]) ? args[2].map(plainText) : [],
        Number(args[3]),
      );
    case "answerPrompt":
      return answerTerminalPrompt(
        leafArg(args[0], leaves),
        args[1] as Parameters<typeof answerTerminalPrompt>[1],
        Number(args[2]),
        ...(args[3] === undefined ? [] : [plainText(args[3])]),
      );
    case "screenKey":
      return pressScreenKey(
        leafArg(args[0], leaves),
        Object.keys(SCREEN_KEYS).includes(String(args[1]))
          ? (args[1] as ScreenKey)
          : null,
        plainText(args[2]),
      );
    case "cancelPrompt":
      return cancelTerminalPrompt(
        leafArg(args[0], leaves),
        args[1] as Parameters<typeof cancelTerminalPrompt>[1],
      );
    case "setMode":
      return setClaudeMode(
        leafArg(args[0], leaves),
        args[1] as Parameters<typeof setClaudeMode>[1],
      );
    case "clearInput":
      return clearClaudeInput(leafArg(args[0], leaves));
    case "pickModel":
      return pickOpencodeModel(leafArg(args[0], leaves), plainText(args[1]));
    case "rewind":
      return rewindClaude(
        leafArg(args[0], leaves),
        String(args[1] ?? ""),
        args[2] as Parameters<typeof rewindClaude>[2],
      );
    default:
      throw new Error(`Unknown thread action ${name}`);
  }
}

function action(name: string, args: unknown[]): unknown {
  const actions = threadActions();
  if (!actions) throw new Error("Anbo is still starting");
  switch (name) {
    case "openSession": {
      const ref = (args[0] ?? {}) as Record<string, unknown>;
      if (ref.agent !== "claude" && ref.agent !== "codex") {
        throw new Error("Unknown agent");
      }
      const fork = (args[1] as { fork?: boolean } | undefined)?.fork === true;
      return actions.openSession(
        {
          agent: ref.agent,
          sessionId: sessionArg(ref.sessionId),
          accountDir: accountArg(ref.accountDir),
        },
        { fork },
      );
    }
    case "forkThread": {
      const options = (args[1] ?? {}) as { before?: unknown; skip?: unknown };
      return actions.forkThread(leafArg(args[0]), {
        ...(typeof options.before === "string" && { before: options.before }),
        ...(typeof options.skip === "number" && { skip: options.skip }),
      });
    }
    case "restartThread":
      return actions.restartThread(leafArg(args[0]));
    case "archiveThread":
      return actions.archiveThread(leafArg(args[0]));
    case "sendToModels": {
      const models = Array.isArray(args[2]) ? args[2] : [];
      if (models.length > 4 || !models.every((m) => MODEL.test(String(m)))) {
        throw new Error("Unknown model");
      }
      return actions.sendToModels(
        leafArg(args[0]),
        plainText(args[1]),
        models.map(String),
      );
    }
    case "followFreshSession":
      return actions.followFreshSession(leafArg(args[0]), Number(args[1]));
    default:
      throw new Error(`Unknown action ${name}`);
  }
}

function storeAction(name: string, args: unknown[]): unknown {
  const [store, fn] = name.split(".");
  const allowed = STORE_ACTIONS[store ?? ""];
  if (!allowed || !fn || !allowed.fns.includes(fn)) {
    throw new Error(`${name} is not open to remote devices`);
  }
  const target = (allowed.store() as Record<string, unknown>)[fn];
  if (typeof target !== "function") throw new Error(`No ${name}`);
  return target(...args);
}

async function launch(params: unknown): Promise<boolean> {
  const app = remoteApp();
  if (!app) throw new Error("Anbo is still starting");
  const p = (params ?? {}) as Record<string, unknown>;
  const spaceId = String(p.spaceId ?? "");
  if (!spaces().some((space) => space.id === spaceId)) {
    throw new Error("Unknown workspace");
  }
  const instances = Math.min(4, Math.max(1, Math.round(Number(p.instances))));
  const space = useSpaces
    .getState()
    .spaces.find((candidate) => candidate.id === spaceId);
  if (!space?.root) return false;
  const preferences = usePreferencesStore.getState();
  // The command Anbo has for this agent, never one from the page.
  const request = configuredAgentLaunchRequest(
    String(p.agent ?? ""),
    preferences.agentLaunchCommands,
    preferences.customCliAgents,
  );
  if (!request) return false;
  const launched = await app.launchGroup(
    {
      ...request,
      instances: (Number.isFinite(instances)
        ? instances
        : 1) as typeof request.instances,
      ...(p.worktree === true && { worktree: true }),
      ...(p.resumeSessionId !== undefined && {
        resumeSessionId: sessionArg(p.resumeSessionId),
      }),
      ...(p.forkSessionId !== undefined && {
        forkSessionId: sessionArg(p.forkSessionId),
      }),
    },
    {
      spaceId: space.id,
      root: space.root,
      cwd: space.root,
      workspace: space.env,
      activate: "if-empty",
    },
  );
  return launched !== null;
}

async function dispatch(request: RemoteRequest): Promise<unknown> {
  const clientId = request.clientId ?? "";
  const [namespace, ...rest] = request.method.split(".");
  const name = rest.join(".");
  switch (namespace) {
    case "state":
      if (clientId && !clients.has(clientId)) {
        clients.add(clientId);
        startFollowing();
      }
      return snapshot();
    case "view": {
      const wanted = (request.params as { leafIds?: unknown })?.leafIds;
      const leaves = threadLeaves();
      const list = Array.isArray(wanted)
        ? wanted.filter((leaf): leaf is number => leaves.has(leaf as number))
        : [];
      const sent = new Map<number, string>();
      const now: Record<number, { text: string | null; ghost: string | null }> =
        {};
      for (const leaf of list.slice(0, 8)) {
        const text = readTerminalScreen(leaf, SCREEN_ROWS);
        const ghost = readPromptGhost(leaf);
        sent.set(leaf, `${text ?? "\0"}\u0001${ghost ?? "\0"}`);
        now[leaf] = { text, ghost };
      }
      screens.set(clientId, sent);
      return now;
    }
    case "invoke":
      return runCommand(clientId, request.deviceId, request.params);
    case "client":
      if (name !== "reset") throw new Error(`Unknown client action ${name}`);
      return resetClient(clientId, request.deviceId);
    case "event":
      return eventAction(clientId, name, request.params);
    case "spaces":
      if (name === "list") return useSpaces.getState().spaces;
      if (name === "set") return setSpaces(request.params);
      if (name === "resume") {
        const [id, all] = argsOf(request.params);
        return resumeSpace(id, all);
      }
      if (name === "pause") return pauseSpace(argsOf(request.params)[0]);
      if (name === "pauseWork") {
        return runningApp().pauseWork(String(argsOf(request.params)[0]));
      }
      if (name === "openWork") {
        return runningApp().openWork(String(argsOf(request.params)[0]));
      }
      if (name === "remove") return removeSpace(argsOf(request.params)[0]);
      throw new Error(`Unknown workspace action ${name}`);
    case "host":
      if (name !== "info") throw new Error(`Unknown host action ${name}`);
      return hostInfo();
    case "tabs":
      if (name !== "apply") throw new Error(`Unknown tab action ${name}`);
      return applyDeviceTabs(request.params);
    case "term":
      if (name === "attach") return attachTerminal(clientId, request.params);
      if (name === "detach") {
        untap(clientId, Number((request.params as { ptyId?: unknown })?.ptyId));
        return true;
      }
      if (name === "used") {
        const p = (request.params ?? {}) as Record<string, unknown>;
        const [ptyId, cols, rows] = [p.ptyId, p.cols, p.rows].map(Number);
        if (!taps.get(clientId)?.has(ptyId) || !(cols > 0 && rows > 0)) {
          throw new Error("That terminal is not shown on this page");
        }
        sizedByPage(clientId, ptyId, { cols, rows });
        return true;
      }
      throw new Error(`Unknown terminal action ${name}`);
    case "thread":
      return thread(name, argsOf(request.params));
    case "actions":
      return action(name, argsOf(request.params));
    case "store":
      return storeAction(name, argsOf(request.params));
    case "schedule":
      if (name !== "run") throw new Error(`Unknown schedule action ${name}`);
      return runTask(String(argsOf(request.params)[0] ?? ""), {
        manual: true,
      });
    case "agent":
      if (name !== "launch") throw new Error(`Unknown agent action ${name}`);
      return launch(request.params);
    default:
      throw new Error(`Unknown method ${request.method}`);
  }
}

export async function handleRequest(request: RemoteRequest): Promise<void> {
  let response: unknown;
  try {
    const result = await dispatch(request);
    response = { result: result === undefined ? null : result };
  } catch (error) {
    response = {
      error: error instanceof Error ? error.message : String(error),
    };
  }
  await invoke("ui_reply", {
    requestId: request.requestId,
    response,
  }).catch(() => {});
}
