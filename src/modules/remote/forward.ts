/**
 * On the remote page (round 180), the actions that type into an agent's
 * terminal run in Anbo's main window instead: their waits and key timing
 * belong next to the terminal, not a network away. The page sets this; in
 * Anbo's own window it stays null and the actions run where they are.
 */
export type RemoteForward = (
  method: string,
  args: unknown[],
) => Promise<unknown>;

/** On the remote page, "Show terminal": its read-only screen view opens
 *  instead. Detail: `{ leafId }`. */
export const REMOTE_SCREEN_EVENT = "anbo:remote-screen";

let forward: RemoteForward | null = null;

export function setRemoteForward(next: RemoteForward | null): void {
  forward = next;
}

export function remoteForward(): RemoteForward | null {
  return forward;
}
