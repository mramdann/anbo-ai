/**
 * The remote page's line to Anbo (round 180): one event stream for what
 * Anbo sends (state, screens, a Channel's messages, the events the page
 * listens to) and a POST per call.
 */

export type ServerMessage =
  | { type: "hello"; clientId: string; device: unknown }
  | { type: "state"; state: unknown }
  | {
      type: "screens";
      screens: Record<string, { text: string | null; ghost: string | null }>;
    }
  | { type: "channel"; id: number; data: unknown }
  | { type: "event"; id: number; event: string; payload: unknown }
  | { type: "pty"; id: number; data: unknown }
  | { type: "pty-size"; id: number; cols: number; rows: number };

type Listener = (message: ServerMessage) => void;

function randomId(): string {
  // getRandomValues works on a plain-HTTP page, randomUUID does not.
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `p${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const CLIENT_KEY = "anbo-remote-client";

function storedClient(next: string | null): string | null {
  try {
    const kept = sessionStorage.getItem(CLIENT_KEY);
    if (next === null) sessionStorage.removeItem(CLIENT_KEY);
    else sessionStorage.setItem(CLIENT_KEY, next);
    return kept;
  } catch {
    return null;
  }
}

/**
 * One id per browser tab, kept across reloads of it. It is stored only while
 * the page is away: a duplicated tab copies the storage of a page that is
 * open, and with the same id each of the two would end the other's stream
 * whenever its own came back (round 190).
 */
export const clientId: string = (() => {
  const kept = storedClient(null);
  const id = kept && /^[A-Za-z0-9-]{8,64}$/.test(kept) ? kept : randomId();
  addEventListener("pagehide", () => storedClient(id));
  addEventListener("pageshow", () => storedClient(null));
  return id;
})();

export class RemoteError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function call<T = unknown>(
  method: string,
  params?: unknown,
  timeoutMs?: number,
): Promise<T> {
  const response = await fetch("/api/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client: clientId, method, params, timeoutMs }),
    credentials: "same-origin",
  });
  const body = (await response.json().catch(() => ({}))) as {
    result?: T;
    error?: string;
    /** An answer long in coming names its failure's status here. */
    status?: number;
  };
  if (!response.ok || body.error !== undefined) {
    throw new RemoteError(
      body.error ?? `Anbo answered ${response.status}`,
      response.ok ? (body.status ?? response.status) : response.status,
    );
  }
  return body.result as T;
}

export async function upload(file: Blob, name: string): Promise<string> {
  const response = await fetch("/api/upload", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-name": encodeURIComponent(name),
    },
    body: file,
    credentials: "same-origin",
  });
  const body = (await response.json().catch(() => ({}))) as {
    path?: string;
    error?: string;
  };
  if (!response.ok || !body.path) {
    throw new Error(body.error ?? `Upload failed (${response.status})`);
  }
  return body.path;
}

export type Me = {
  paired: boolean;
  device: { id: string; label: string } | null;
  host: string | null;
  version: string | null;
};

export async function me(): Promise<Me> {
  const response = await fetch("/api/me", { credentials: "same-origin" });
  return (await response.json()) as Me;
}

export async function pair(code: string, label: string): Promise<void> {
  const response = await fetch("/api/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, label }),
    credentials: "same-origin",
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    throw new Error(body.error ?? `Pairing failed (${response.status})`);
  }
}

export async function logout(): Promise<void> {
  await fetch("/api/logout", {
    method: "POST",
    credentials: "same-origin",
  }).catch(() => {});
}

export type LinkState = "connecting" | "open" | "lost";

/**
 * The event stream: reconnects by itself (EventSource does), and tells the
 * page when it is up or down so it can say so and ask for state again.
 */
export function connect(
  onMessage: Listener,
  onState: (state: LinkState) => void,
): () => void {
  let source: EventSource | null = null;
  let closed = false;
  let retry: number | undefined;
  const open = () => {
    if (closed) return;
    onState("connecting");
    source = new EventSource(
      `/api/events?client=${encodeURIComponent(clientId)}`,
    );
    source.onopen = () => onState("open");
    source.onmessage = (event) => {
      try {
        onMessage(JSON.parse(event.data) as ServerMessage);
      } catch {
        // A message this page does not know: an older page, a newer Anbo.
      }
    };
    source.onerror = () => {
      onState("lost");
      // A closed stream (Anbo quit, remote turned off) does not come back
      // by itself: open a new one a little later.
      if (source?.readyState === EventSource.CLOSED) {
        source = null;
        retry = window.setTimeout(open, 3000);
      }
    };
  };
  // Seen again, or the network is back: not after the next wait, now.
  const again = () => {
    if (closed || source?.readyState === EventSource.OPEN) return;
    window.clearTimeout(retry);
    source?.close();
    open();
  };
  const shown = () => {
    if (document.visibilityState === "visible") again();
  };
  window.addEventListener("online", again);
  document.addEventListener("visibilitychange", shown);
  open();
  return () => {
    closed = true;
    window.removeEventListener("online", again);
    document.removeEventListener("visibilitychange", shown);
    window.clearTimeout(retry);
    source?.close();
  };
}
