/**
 * Anbo's main window answering the remote page (round 180). Loaded the first
 * time a paired device connects or asks something; before that nothing of
 * this runs.
 *
 * A device asks through `anbo://remote-request` and is answered through
 * `ui_reply`. It reads what the Threads view reads: the workspaces' agent
 * threads, a few stores, the agents' screens, and a short list of commands.
 * What it changes goes through the same actions the Threads view calls, and
 * each is checked here again: a thread has to be one of the agent threads
 * the list shows (never a private tab), a session id has to look like one,
 * and a launch uses the command configured in Anbo, never one from the page.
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
import { runTask } from "@/modules/schedule/scheduler";
import { useScheduledTasks } from "@/modules/schedule/scheduleStore";
import {
  ptyIdForLeaf,
  readPromptGhost,
  readTerminalScreen,
} from "@/modules/terminal/lib/terminalBridge";
import { Channel, invoke } from "@tauri-apps/api/core";
import { appLocalDataDir, join } from "@tauri-apps/api/path";
import { onRemoteAppChange, type RemoteSpace, remoteApp } from "./appHooks";
import { REMOTE_COMMANDS, REMOTE_UNWATCHES, REMOTE_WATCHES } from "./commands";
import {
  accountArg as checkedAccount,
  checkCommandArgs,
  dropPrivate,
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
    fns: ["setEnabled"],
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
/** Per page: the leaves whose screens it shows, and what it was sent. */
const screens = new Map<string, Map<number, string>>();
let lastState = "";
let stateTimer: number | undefined;
let screenTimer: number | undefined;
let unsubscribe: Array<() => void> = [];
let sharedRoots = "";
let attachmentsDir: Promise<string | null> | null = null;

function push(clientId: string | null, message: unknown): Promise<unknown> {
  return invoke("remote_push", { clientId, message }).catch(() => 0);
}

function spaces(): RemoteSpace[] {
  return remoteApp()?.spaces() ?? [];
}

function threadLeaves(): Set<number> {
  return new Set(spaces().flatMap((s) => s.threads.map((t) => t.leafId)));
}

function privateSessions(): ReadonlySet<string> {
  return remoteApp()?.privateSessions() ?? new Set();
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

function attachments(): Promise<string | null> {
  attachmentsDir ??= appLocalDataDir()
    .then((dir) => join(dir, "attachments"))
    .catch(() => null);
  return attachmentsDir;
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
    accountDirs: remoteApp()?.accountDirs() ?? [],
    ptyIds: Object.fromEntries(
      [...leaves].map((leaf) => [leaf, ptyIdForLeaf(leaf)]),
    ),
    stores: {
      agent: { sessions: only(useAgentStore.getState().sessions, leaves) },
      usage: { byLeaf: only(useAgentUsageStore.getState().byLeaf, leaves) },
      meta: {
        meta: visibleThreadRecords(meta.meta, hidden, leaves),
        autoTitles: visibleThreadRecords(meta.autoTitles, hidden, leaves),
        hydrated: meta.hydrated,
      },
      worktrees: { byLeaf: only(useAgentWorktrees.getState().byLeaf, leaves) },
      resume: { status: only(useAgentResumeStatus.getState().status, leaves) },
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

/** A page connected or went: start or stop following, and tidy up after it. */
export function clientsChanged(event: ClientsEvent): void {
  const now = new Set(event.clients.map((c) => c.clientId));
  for (const id of clients) {
    if (now.has(id)) continue;
    for (const [key, unwatch] of watches.get(id) ?? []) {
      void invoke(unwatch, { key }).catch(() => {});
    }
    watches.delete(id);
    screens.delete(id);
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
  return checkedAccount(value, remoteApp()?.accountDirs() ?? []);
}

function argsOf(params: unknown): unknown[] {
  return Array.isArray(params) ? params : [];
}

/** A command the page runs, with its Channels and watch keys made its own. */
async function runCommand(clientId: string, params: unknown): Promise<unknown> {
  const { cmd, args } = (params ?? {}) as {
    cmd?: string;
    args?: Record<string, unknown>;
  };
  if (typeof cmd !== "string") throw new Error("No command");
  const unwatchOf = REMOTE_WATCHES[cmd];
  if (!REMOTE_COMMANDS.has(cmd) && !unwatchOf && !REMOTE_UNWATCHES.has(cmd)) {
    throw new Error(`${cmd} is not open to remote devices`);
  }
  const list = spaces();
  const hidden = privateSessions();
  const leaves = new Set(list.flatMap((s) => s.threads.map((t) => t.leafId)));
  const given = checkCommandArgs(cmd, args ?? {}, {
    clientId,
    roots: roots(list),
    attachments: "path" in (args ?? {}) ? await attachments() : null,
    ptyIds: new Set(
      [...leaves]
        .map((leaf) => ptyIdForLeaf(leaf))
        .filter((id): id is number => typeof id === "number"),
    ),
    privateSessions: hidden,
    accountDirs: remoteApp()?.accountDirs() ?? [],
  });
  if (unwatchOf || REMOTE_UNWATCHES.has(cmd)) {
    if (typeof given.key !== "string") throw new Error("No key");
    const own = `remote:${clientId}:${given.key}`;
    const mine = watches.get(clientId) ?? new Map<string, string>();
    watches.set(clientId, mine);
    if (unwatchOf) mine.set(own, unwatchOf);
    else mine.delete(own);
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
      // A search's hit from a private tab's session stays here.
      if (dropPrivate(message, hidden) === undefined) return;
      void push(clientId, {
        type: "channel",
        id,
        data: { index: index++, message },
      });
    };
    given[name] = channel;
  }
  const result = await invoke(cmd, given);
  return cmd === "anbo_list_agent_sessions"
    ? dropPrivate(result, hidden)
    : result;
}

async function thread(name: string, args: unknown[]): Promise<unknown> {
  const leaves = threadLeaves();
  switch (name) {
    case "send":
      return sendThreadMessage(
        String(args[0]),
        leafArg(args[1], leaves),
        plainText(args[2]),
        { steer: (args[3] as { steer?: boolean })?.steer === true },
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
  if (!app.spaces().some((space) => space.id === spaceId)) {
    throw new Error("Unknown workspace");
  }
  const instances = Math.min(4, Math.max(1, Math.round(Number(p.instances))));
  return app.launch(spaceId, {
    agent: String(p.agent ?? ""),
    instances: Number.isFinite(instances) ? instances : 1,
    worktree: p.worktree === true,
    ...(p.resumeSessionId !== undefined && {
      resumeSessionId: sessionArg(p.resumeSessionId),
    }),
    ...(p.forkSessionId !== undefined && {
      forkSessionId: sessionArg(p.forkSessionId),
    }),
  });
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
      return runCommand(clientId, request.params);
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
