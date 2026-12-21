/**
 * On a paired device's page (round 180), the actions that type into an
 * agent's terminal run in Anbo's main window instead: their waits and key
 * timing belong next to the terminal, not a network away. The page sets this
 * (device.ts); in Anbo's own window it stays null and the actions run where
 * they are.
 */
export type RemoteForward = (
  method: string,
  args: unknown[],
) => Promise<unknown>;

let forward: RemoteForward | null = null;

export function setRemoteForward(next: RemoteForward | null): void {
  forward = next;
}

export function remoteForward(): RemoteForward | null {
  return forward;
}

let hostPtyIds: Record<number, number | null> = {};

/** Anbo's terminals by pane. A device's page has a terminal of its own only
 *  for the panes it shows. */
export function setHostPtyIds(ids: Record<number, number | null>): void {
  hostPtyIds = ids;
}

export function hostPtyId(leafId: number): number | null {
  return hostPtyIds[leafId] ?? null;
}
