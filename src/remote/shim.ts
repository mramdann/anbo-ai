/**
 * Tauri's page-side internals for a paired device's page (round 185: the
 * whole app, as T3 gives a paired device). Every command goes to Anbo on the
 * computer, which runs it as its own window would; a Channel passed along is
 * answered through the event stream. The page answers itself only what is
 * the device's: its window, its clipboard, its notifications, its own files
 * (deviceStore.ts) and the events it emits (deviceEvents.ts).
 */
import { remoteDenied } from "@/modules/remote/commands";
import { call, upload } from "./connection";
import { eventCall, setEventRunner, unregisterListener } from "./deviceEvents";
import { closeStore, storeCall } from "./deviceStore";

type Callback = (payload: unknown) => void;

const callbacks = new Map<number, Callback>();
let nextCallback = 1;

/** A Channel's batch from Anbo, in the order Anbo numbered them. */
export function deliverChannel(id: number, data: unknown): void {
  callbacks.get(id)?.(data);
}

function runCallback(id: number, payload: unknown): void {
  callbacks.get(id)?.(payload);
}

setEventRunner(runCallback);

/** Commands that can wait long on the computer: a push, a search, a run. */
const SLOW =
  /^(git_(push|pull|fetch|clone|commit)|shell_|fs_grep|fs_glob|fs_list_files|lsp_|ai_http_|anbo_side_chat_run|anbo_list_pull_requests|anbo_search_agent_sessions)/;

export function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    text += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(text);
}

function forward(cmd: string, args: unknown): Promise<unknown> {
  // JSON turns a Channel into "__CHANNEL__:<id>", which Anbo answers.
  const plain = JSON.parse(JSON.stringify(args ?? {}));
  return call(
    "invoke",
    { cmd, args: plain },
    SLOW.test(cmd) ? 600_000 : 60_000,
  );
}

function notOnDevice(what: string): Error {
  return new Error(`${what} works in Anbo on the computer only`);
}

const resolved = new Map<string, Promise<unknown>>();

function windowCall(command: string, args: Record<string, unknown>): unknown {
  switch (command) {
    case "is_maximized":
    case "is_minimized":
    case "is_fullscreen":
    case "is_decorated":
    case "is_always_on_top":
      return false;
    case "is_visible":
    case "is_enabled":
    case "is_resizable":
    case "is_closable":
    case "is_maximizable":
    case "is_minimizable":
      return true;
    case "is_focused":
      return document.hasFocus();
    case "scale_factor":
      return window.devicePixelRatio || 1;
    case "inner_size":
    case "outer_size":
      return {
        width: Math.round(window.innerWidth * (window.devicePixelRatio || 1)),
        height: Math.round(window.innerHeight * (window.devicePixelRatio || 1)),
      };
    case "inner_position":
    case "outer_position":
      return { x: 0, y: 0 };
    case "title":
      return document.title;
    case "set_title":
      document.title = String(args.value ?? args.title ?? document.title);
      return null;
    case "theme":
      return matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
    case "get_all_windows":
    case "get_all_webviews":
      return [{ label: "main", windowLabel: "main" }];
    default:
      return null;
  }
}

async function clipboardRead(): Promise<string> {
  try {
    return (await navigator.clipboard?.readText()) ?? "";
  } catch {
    return "";
  }
}

async function clipboardWrite(text: string): Promise<null> {
  await navigator.clipboard?.writeText(text);
  return null;
}

function dialogCall(command: string, args: Record<string, unknown>): unknown {
  const message = String(args.message ?? args.title ?? "");
  switch (command) {
    case "message":
      window.alert(message);
      return "Ok";
    case "ask":
    case "confirm":
      return window.confirm(message);
    case "open":
    case "save": {
      const options = (args.options ?? {}) as Record<string, unknown>;
      const what = options.directory ? "folder" : "file";
      const path = window.prompt(
        `The ${what}'s full path on the computer:`,
        typeof options.defaultPath === "string" ? options.defaultPath : "",
      );
      if (!path?.trim()) return null;
      return options.multiple ? [path.trim()] : path.trim();
    }
    default:
      return null;
  }
}

async function plugin(
  name: string,
  command: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "event":
      return eventCall(command, args);
    case "store":
      return storeCall(command, args);
    case "resources":
      closeStore(Number(args.rid));
      return null;
    case "path":
      if (command === "resolve_directory") {
        const key = JSON.stringify(args);
        let answer = resolved.get(key);
        if (!answer) {
          answer = forward(`plugin:${name}|${command}`, args);
          answer.catch(() => resolved.delete(key));
          resolved.set(key, answer);
        }
        return answer;
      }
      return forward(`plugin:${name}|${command}`, args);
    case "window":
    case "webview":
    case "webview_window":
      return windowCall(command, args);
    case "app":
      return command === "version" ||
        command === "name" ||
        command === "tauri_version" ||
        command === "identifier"
        ? forward(`plugin:${name}|${command}`, args)
        : null;
    case "log":
      return null;
    case "notification":
      return command === "is_permission_granted" ? false : null;
    case "opener":
      if (command === "open_url" && typeof args.url === "string") {
        window.open(args.url, "_blank", "noopener,noreferrer");
        return null;
      }
      throw notOnDevice("Opening a file in another program");
    case "dialog":
      return dialogCall(command, args);
    case "updater":
      return null;
    case "autostart":
      return command === "is_enabled" ? false : null;
    default:
      return forward(`plugin:${name}|${command}`, args);
  }
}

async function invoke(
  cmd: string,
  args: unknown = {},
  options?: { headers?: Record<string, string> },
): Promise<unknown> {
  if (args instanceof Uint8Array || args instanceof ArrayBuffer) {
    const bytes = args instanceof Uint8Array ? args : new Uint8Array(args);
    if (cmd === "anbo_chat_save_attachment") {
      const name = decodeURIComponent(options?.headers?.["x-name"] ?? "file");
      return upload(new Blob([bytes.slice()]), name);
    }
    return call("invoke", {
      cmd,
      bytes: bytesToBase64(bytes),
      headers: options?.headers ?? {},
    });
  }
  const given = (args ?? {}) as Record<string, unknown>;
  if (cmd.startsWith("plugin:")) {
    const [name = "", command = ""] = cmd.slice("plugin:".length).split("|");
    return plugin(name, command, given);
  }
  switch (cmd) {
    case "clipboard_read_text":
      return clipboardRead();
    case "clipboard_write_text":
      return clipboardWrite(String(given.text ?? ""));
    case "get_launch_dir":
    case "workspace_current_dir":
      return null;
    case "get_launch_files":
    case "get_launch_folders":
      return [];
    case "open_settings_window":
      void import("sonner").then(({ toast }) =>
        toast.info("Settings open in Anbo on the computer for now."),
      );
      return null;
  }
  if (remoteDenied(cmd)) throw notOnDevice(cmd);
  return forward(cmd, given);
}

function transformCallback(callback?: Callback, once = false): number {
  const id = nextCallback++;
  callbacks.set(id, (payload) => {
    if (once) callbacks.delete(id);
    callback?.(payload);
  });
  return id;
}

function convertFileSrc(path: string): string {
  return `/api/file?path=${encodeURIComponent(path)}`;
}

const internals = {
  invoke,
  transformCallback,
  unregisterCallback: (id: number) => callbacks.delete(id),
  runCallback,
  callbacks,
  convertFileSrc,
  metadata: {
    currentWindow: { label: "main" },
    currentWebview: { label: "main", windowLabel: "main" },
  },
  plugins: {} as Record<string, unknown>,
};

const target = window as unknown as Record<string, unknown>;
target.__TAURI_INTERNALS__ = internals;
target.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener };

/** What the computer is, before the app reads it: its OS, its paths. */
export function adoptHost(info: {
  os?: Record<string, unknown>;
  path?: Record<string, unknown>;
}): void {
  if (info.os) target.__TAURI_OS_PLUGIN_INTERNALS__ = info.os;
  if (info.path) internals.plugins.path = info.path;
}

// A plain-HTTP page has no randomUUID; the components use it for ids only.
if (typeof crypto.randomUUID !== "function") {
  const uuid = () => {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  Object.defineProperty(crypto, "randomUUID", { value: uuid });
}

// Nor a clipboard API: copy buttons fall back to the old copy command.
if (!navigator.clipboard) {
  const writeText = async (text: string) => {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:-1000px;opacity:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("Copy is not allowed here");
  };
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText, readText: async () => "" },
  });
}
