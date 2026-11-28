import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";

/** The HTTP MCP endpoint as the backend reports it (`http::McpStatus`). */
export type McpStatus = {
  state: "off" | "starting" | "listening" | "failed";
  /** Where agents reach Anbo: the port it listens on, else the usual one. */
  url: string;
  usualUrl: string;
  /** Why the usual port could not be taken, also when another one could. */
  error: string | null;
  inUse: boolean;
  holder: { pid: number; name: string | null } | null;
};

const STATUS_EVENT = "anbo://mcp-status";
const TOAST_ID = "anbo-mcp-port";

function portOf(url: string): string {
  try {
    return new URL(url).port || url;
  } catch {
    return url;
  }
}

function holderOf(status: McpStatus): string {
  return status.holder
    ? `${status.holder.name ?? "another app"} (PID ${status.holder.pid})`
    : "another app";
}

export function describeMcpFailure(status: McpStatus): string {
  const port = portOf(status.usualUrl);
  if (!status.inUse) {
    const reason = status.error ? ` (${status.error})` : "";
    return `Anbo could not open port ${port} for its browser tools${reason}.`;
  }
  return `Port ${port} is in use by ${holderOf(status)}, so agents cannot reach Anbo's browser. Close it, then retry.`;
}

/** What to say while the endpoint listens on another port than its usual one. */
export function describeMcpMove(status: McpStatus): string {
  const port = portOf(status.usualUrl);
  let why = "";
  if (status.inUse) {
    why = `Port ${port} is in use by ${holderOf(status)}. `;
  } else if (status.error) {
    why = `Anbo could not open port ${port} (${status.error}). `;
  }
  return `${why}Agents started from Anbo use the new port automatically; one you set up by hand needs ${status.url}.`;
}

function movedTo(status: McpStatus): string | null {
  return status.state === "listening" && status.url !== status.usualUrl
    ? status.url
    : null;
}

/**
 * The agents Anbo starts are set up with the endpoint's URL at their launch,
 * so one that moved to another port (some other app holds the usual one) only
 * needs saying: an agent the user set up by hand still looks at the usual
 * port. An endpoint that found no port at all is warned about until one is
 * free again, with a retry for after the user closed what held them.
 * A healthy endpoint costs one status read at start and nothing after.
 */
export function watchMcpPort(): () => void {
  let disposed = false;
  let failing = false;
  let saidMovedTo: string | null = null;
  let unlisten: (() => void) | undefined;

  const show = (status: McpStatus) => {
    if (disposed) return;
    if (status.state === "failed") {
      failing = true;
      saidMovedTo = null;
      toast.warning("Browser tools are offline", {
        id: TOAST_ID,
        description: describeMcpFailure(status),
        duration: Number.POSITIVE_INFINITY,
        action: {
          label: "Retry",
          // Keep the warning up while retrying: sonner closes a toast on an
          // action click, and the answer would land on a closing toast.
          onClick: (event) => {
            event.preventDefault();
            void retry();
          },
        },
      });
      return;
    }
    if (status.state === "starting") return;
    const moved = movedTo(status);
    if (moved) {
      // The read at start and the event of the same bind both arrive.
      if (moved === saidMovedTo && !failing) return;
      failing = false;
      saidMovedTo = moved;
      // Same id as the warning, so sonner merges into it: drop its Retry and
      // its endless duration explicitly.
      toast.info(`Browser tools are on port ${portOf(moved)}`, {
        id: TOAST_ID,
        description: describeMcpMove(status),
        duration: 12_000,
        action: undefined,
      });
      return;
    }
    saidMovedTo = null;
    if (!failing) return;
    failing = false;
    if (status.state === "listening") {
      toast.success("Browser tools are back", {
        id: TOAST_ID,
        description: `Agents can reach ${status.url} again.`,
        duration: 4_000,
        action: undefined,
      });
    } else {
      toast.dismiss(TOAST_ID);
    }
  };

  const retry = async () => {
    try {
      show(await invoke<McpStatus>("browser_mcp_retry"));
    } catch (error) {
      console.error("could not retry the MCP endpoint", error);
    }
  };

  void (async () => {
    try {
      // Listen before reading: a failure after the read arrives as an event,
      // one before it is in the read.
      const stop = await listen<McpStatus>(STATUS_EVENT, (event) =>
        show(event.payload),
      );
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
      show(await invoke<McpStatus>("browser_mcp_status"));
    } catch (error) {
      console.error("could not read the MCP endpoint status", error);
    }
  })();

  return () => {
    disposed = true;
    unlisten?.();
  };
}
