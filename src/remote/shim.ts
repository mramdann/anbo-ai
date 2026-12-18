/**
 * Tauri's page-side internals for the remote page (round 180), so the same
 * components the Threads view is made of run in a phone's browser.
 *
 * A command Anbo lets remote pages run goes to Anbo; a Channel passed to it
 * is answered through the event stream. Every other call is answered here:
 * the stores the components keep on disk are empty and write nowhere, there
 * are no windows to move and no events to hear. Nothing else reaches Anbo.
 */
import { remoteRuns } from "@/modules/remote/commands";
import { call, upload } from "./connection";

type Callback = (payload: unknown) => void;

const callbacks = new Map<number, Callback>();
let nextCallback = 1;
let nextResource = 1;

/** A Channel's batch from Anbo, in the order Anbo numbered them. */
export function deliverChannel(id: number, data: unknown): void {
  callbacks.get(id)?.(data);
}

function local(cmd: string, args: Record<string, unknown>): unknown {
  const [plugin, command] = cmd.startsWith("plugin:")
    ? cmd.slice("plugin:".length).split("|")
    : ["", cmd];
  switch (plugin) {
    case "event":
      return command === "listen" ? nextCallback++ : null;
    case "store":
      switch (command) {
        case "load":
        case "get_store":
          return nextResource++;
        case "get":
          return [null, false];
        case "has":
          return false;
        case "keys":
        case "values":
        case "entries":
          return [];
        case "length":
          return 0;
        default:
          return null;
      }
    case "path":
      if (command === "join") {
        return (args.paths as string[] | undefined)?.join("/") ?? "";
      }
      return "/remote";
    case "os":
      return "";
    case "window":
    case "webview":
    case "app":
    case "notification":
    case "opener":
      return null;
    default:
      throw new Error(`${cmd} works in Anbo on the computer only`);
  }
}

async function invoke(
  cmd: string,
  args: unknown = {},
  options?: { headers?: Record<string, string> },
): Promise<unknown> {
  if (cmd === "anbo_chat_save_attachment" && args instanceof Uint8Array) {
    const name = decodeURIComponent(options?.headers?.["x-name"] ?? "file");
    return upload(new Blob([args.slice()]), name);
  }
  if (remoteRuns(cmd)) {
    // JSON turns a Channel into "__CHANNEL__:<id>", which Anbo answers.
    const plain = JSON.parse(JSON.stringify(args ?? {}));
    return call("invoke", { cmd, args: plain }, 60_000);
  }
  return local(cmd, (args ?? {}) as Record<string, unknown>);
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
  runCallback: (id: number, payload: unknown) => callbacks.get(id)?.(payload),
  callbacks,
  convertFileSrc,
  metadata: {
    currentWindow: { label: "remote" },
    currentWebview: { label: "remote", windowLabel: "remote" },
  },
  plugins: {},
};

const target = window as unknown as Record<string, unknown>;
target.__TAURI_INTERNALS__ = internals;
target.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };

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
