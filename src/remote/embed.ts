import type { AwayTarget } from "@/modules/computers/away";

/**
 * This page in the frame of Anbo on another computer (round 217). Only Anbo's
 * own window may frame it (the server's frame-ancestors), so the window above
 * is that one; it says where to go, and hears when the page is there or has
 * to be let in again.
 */
export const framed = window.parent !== undefined && window.parent !== window;

function parentOrigin(): string | null {
  return window.location.ancestorOrigins?.[0] ?? null;
}

export function tellParent(type: "anbo:ready" | "anbo:enter"): void {
  const origin = framed ? parentOrigin() : null;
  if (origin) window.parent.postMessage({ type }, origin);
}

export function onParentOpens(open: (target: AwayTarget) => void): () => void {
  const hear = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== parentOrigin())
      return;
    const data = event.data as { type?: unknown; target?: AwayTarget } | null;
    if (data?.type === "anbo:open" && typeof data.target?.spaceId === "string")
      open(data.target);
  };
  window.addEventListener("message", hear);
  return () => window.removeEventListener("message", hear);
}

/** Spends the ticket the address came with, if there is one. */
export async function enterByTicket(): Promise<void> {
  const ticket = /(?:^|[#&])enter=([\w-]+)/.exec(window.location.hash)?.[1];
  if (!ticket) return;
  window.history.replaceState(null, "", window.location.pathname);
  await fetch("/api/computers/enter", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket }),
    credentials: "same-origin",
  });
  try {
    // The window above lists the agents; this page's own sidebar starts shut.
    if (localStorage.getItem("anbo.sidebar.collapsed") === null)
      localStorage.setItem("anbo.sidebar.collapsed", "1");
  } catch {
    // Storage refused: the sidebar starts open.
  }
}
