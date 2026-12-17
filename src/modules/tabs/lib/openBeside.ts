/**
 * A file a thread opens goes beside the thread, as T3 opens one in a panel
 * next to its chat: the tab would otherwise open in the thread's own group
 * and cover the conversation. The thread asks just before the file opens;
 * the dock takes the ask when it places that file's new tab.
 */
type Ask = { path: string; leaf: number | null; at: number };

let pending: Ask | null = null;

const FRESH_MS = 3000;

/** `leaf`: the pane of the thread that asks, so the dock finds its group. */
export function openNextBeside(
  path: string,
  leaf: number | null,
  now = Date.now(),
) {
  pending = { path, leaf, at: now };
}

/** The ask for this file, once, while it is fresh. */
export function takeOpenBeside(
  path: string,
  now = Date.now(),
): { leaf: number | null } | null {
  if (!pending || pending.path !== path || now - pending.at > FRESH_MS) {
    return null;
  }
  const { leaf } = pending;
  pending = null;
  return { leaf };
}
