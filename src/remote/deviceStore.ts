/**
 * The store plugin for a paired device's page (round 185). A device keeps
 * its own files in its browser's storage: its layouts, what it browsed, its
 * AI chats. Its workspaces' tabs are Anbo's since round 186, and come with
 * Anbo's state: the page keeps none of them, so it restores none. The files it shares with the computer
 * (settings, themes, the AI panel's agents) are Anbo's, and the list of
 * workspaces is the computer's: a change to it is made in Anbo.
 */
import { SCREEN_SETTINGS, SHARED_STORE_FILES } from "@/modules/remote/commands";
import type { SpaceMeta } from "@/modules/spaces/lib/store";
import { call } from "./connection";
import { framed } from "./embed";

const PREFIX = "anbo-remote-store:";
const SPACES_FILE = "anbo-spaces.json";
const SPACES_KEY = "spaces";
const SETTINGS_FILE = "anbo-settings.json";
/** A workspace's saved tabs, in the workspaces file. */
const TABS_PREFIX = "state:";

function ownTabs(file: { name: string }, key: string): boolean {
  return file.name === SPACES_FILE && key.startsWith(TABS_PREFIX);
}

type LocalFile = { kind: "local"; name: string; data: Map<string, unknown> };
type SharedFile = { kind: "shared"; name: string; hostRid: number };

const files = new Map<string, LocalFile>();
const byRid = new Map<number, LocalFile | SharedFile>();
let nextRid = 1;

let hostSpaces: SpaceMeta[] = [];
let writeSpaces: (spaces: SpaceMeta[]) => void = () => {};

/** The computer's workspaces, as the page last heard them. */
export function setHostSpaces(spaces: SpaceMeta[]): void {
  hostSpaces = spaces;
}

/** Where a page's change to the list of workspaces goes. */
export function onSpacesWritten(write: (spaces: SpaceMeta[]) => void): void {
  writeSpaces = write;
}

function baseName(path: unknown): string {
  const text = typeof path === "string" ? path : "";
  return text.split(/[\\/]/).pop() ?? text;
}

function localFile(name: string): LocalFile {
  const known = files.get(name);
  if (known) return known;
  let data = new Map<string, unknown>();
  try {
    const raw = localStorage.getItem(PREFIX + name);
    if (raw) data = new Map(Object.entries(JSON.parse(raw)));
  } catch {
    // Unreadable: start empty, as a missing file does.
  }
  const file: LocalFile = { kind: "local", name, data };
  files.set(name, file);
  return file;
}

function persist(file: LocalFile): void {
  const plain: Record<string, unknown> = {};
  for (const [key, value] of file.data) {
    if (file.name === SPACES_FILE && key === SPACES_KEY) continue;
    if (ownTabs(file, key)) continue;
    plain[key] = value;
  }
  try {
    localStorage.setItem(PREFIX + file.name, JSON.stringify(plain));
  } catch {
    // Full or refused (a private window): the page goes on without it.
  }
}

function entriesOf(file: LocalFile): [string, unknown][] {
  const list = [...file.data.entries()];
  if (file.name !== SPACES_FILE) return list;
  return [
    ...list.filter(([key]) => key !== SPACES_KEY && !ownTabs(file, key)),
    [SPACES_KEY, hostSpaces],
  ];
}

function readKey(file: LocalFile, key: string): [unknown, boolean] {
  if (file.name === SPACES_FILE && key === SPACES_KEY) {
    return [hostSpaces, true];
  }
  if (ownTabs(file, key)) return [null, false];
  return file.data.has(key) ? [file.data.get(key), true] : [null, false];
}

function forward(command: string, args: Record<string, unknown>) {
  return call("invoke", { cmd: `plugin:store|${command}`, args });
}

/** The computer's settings with this page's own over them. A page starts with
 *  the computer's, and a change there is none of the page's after that. */
function withOwnSettings(entries: [string, unknown][]): [string, unknown][] {
  const own = localFile(SETTINGS_FILE);
  const all = new Map(entries);
  for (const key of SCREEN_SETTINGS as ReadonlySet<string>) {
    if (!own.data.has(key)) {
      // In another Anbo's frame that window's zoom is on the page already.
      const inherited = framed && key === "zoomLevel";
      own.data.set(key, inherited ? 1 : (all.get(key) ?? null));
    }
    all.set(key, own.data.get(key));
  }
  persist(own);
  return [...all];
}

async function open(path: unknown, options: unknown): Promise<number> {
  const name = baseName(path);
  const rid = nextRid++;
  if (SHARED_STORE_FILES.has(name)) {
    const hostRid = (await forward("load", { path, options })) as number;
    byRid.set(rid, { kind: "shared", name, hostRid });
  } else {
    byRid.set(rid, localFile(name));
  }
  return rid;
}

/** A `plugin:store|…` call from the page. */
export async function storeCall(
  command: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (command === "load" || command === "get_store") {
    return open(args.path, args.options);
  }
  const file = byRid.get(Number(args.rid));
  if (!file) throw new Error("That store is closed");
  if (file.kind === "shared") {
    const settings = file.name === SETTINGS_FILE;
    if (settings && command === "set" && SCREEN_SETTINGS.has(args.key)) {
      const own = localFile(SETTINGS_FILE);
      own.data.set(String(args.key), args.value);
      persist(own);
      return null;
    }
    const answer = await forward(command, { ...args, rid: file.hostRid });
    return settings && command === "entries"
      ? withOwnSettings(answer as [string, unknown][])
      : answer;
  }
  const key = typeof args.key === "string" ? args.key : "";
  switch (command) {
    case "get":
      return readKey(file, key);
    case "has":
      return readKey(file, key)[1];
    case "set":
      if (file.name === SPACES_FILE && key === SPACES_KEY) {
        hostSpaces = (args.value as SpaceMeta[]) ?? [];
        writeSpaces(hostSpaces);
        return null;
      }
      file.data.set(key, args.value);
      persist(file);
      return null;
    case "delete": {
      const had = file.data.delete(key);
      persist(file);
      return had;
    }
    case "clear":
    case "reset":
      file.data.clear();
      persist(file);
      return null;
    case "keys":
      return entriesOf(file).map(([k]) => k);
    case "values":
      return entriesOf(file).map(([, v]) => v);
    case "entries":
      return entriesOf(file);
    case "length":
      return entriesOf(file).length;
    case "reload":
    case "save":
      return null;
    default:
      throw new Error(`plugin:store|${command} is not known here`);
  }
}

/** `plugin:resources|close` for a store the page opened. */
export function closeStore(rid: number): boolean {
  return byRid.delete(rid);
}
