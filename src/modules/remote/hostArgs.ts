/**
 * The checks the remote host (round 180) puts on what a device sends,
 * apart from the host so they can be tested without Anbo's stores. A
 * command's folder has to be one the page lists, a terminal has to be one
 * of its threads, a session id has to look like one and not be a private
 * tab's, and an account folder has to be one Anbo knows.
 */

const SESSION_ID = /^[A-Za-z0-9-]{8,80}$/;
/** Control characters but new line and tab. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const PATH_MAX = 2_048;

export type ArgContext = {
  clientId: string;
  /** The workspaces' folders and the listed agents' folders. */
  roots: readonly string[];
  /** Where a device's uploads and exports go. */
  attachments: string | null;
  ptyIds: ReadonlySet<number>;
  privateSessions: ReadonlySet<string>;
  accountDirs: readonly string[];
};

/** A path as compared here: forward slashes, no trailing one, and on a
 *  Windows drive without regard to case. */
function comparablePath(path: string): string {
  const slashed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:\//.test(`${slashed}/`) ? slashed.toLowerCase() : slashed;
}

/** `path` is `root` or inside it, with no `.` or `..` step on the way, and,
 *  with `noHidden`, no hidden file or folder below the root. */
export function isUnder(
  path: string,
  roots: readonly string[],
  noHidden = false,
): boolean {
  const target = comparablePath(path);
  const steps = target.split("/");
  if (steps.some((step) => step === "." || step === "..")) return false;
  return roots.some((root) => {
    const base = comparablePath(root);
    if (!base) return false;
    if (target === base) return !noHidden;
    if (!target.startsWith(`${base}/`)) return false;
    if (!noHidden) return true;
    return !target
      .slice(base.length + 1)
      .split("/")
      .some((step) => step.startsWith("."));
  });
}

function folderArg(value: unknown, roots: readonly string[]): string {
  if (typeof value !== "string" || value.length > PATH_MAX) {
    throw new Error("That is not a folder");
  }
  if (!isUnder(value, roots)) {
    throw new Error("That folder is not one Anbo shares with this device");
  }
  return value;
}

export function sessionArg(
  value: unknown,
  privateSessions: ReadonlySet<string> = new Set(),
): string {
  if (typeof value !== "string" || !SESSION_ID.test(value)) {
    throw new Error("That is not a session id");
  }
  if (privateSessions.has(value)) {
    throw new Error("That session belongs to a private tab");
  }
  return value;
}

export function accountArg(
  value: unknown,
  accountDirs: readonly string[],
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && accountDirs.includes(value)) return value;
  throw new Error("Unknown account folder");
}

/**
 * A command's arguments as the device sent them, checked and made safe:
 * folders inside what the page lists, terminals of its threads, sessions
 * not a private tab's, hidden files left out, and a side chat's key the
 * device's own. Arguments this does not name pass as they are.
 */
export function checkCommandArgs(
  cmd: string,
  args: Record<string, unknown>,
  context: ArgContext,
): Record<string, unknown> {
  const given = { ...args };
  for (const name of ["cwd", "root"]) {
    if (name in given) given[name] = folderArg(given[name], context.roots);
  }
  if ("path" in given) {
    const path = given.path;
    const fileRoots = context.attachments
      ? [...context.roots, context.attachments]
      : context.roots;
    if (
      typeof path !== "string" ||
      path.length > PATH_MAX ||
      !isUnder(path, fileRoots, true)
    ) {
      throw new Error("That file is not one Anbo shares with this device");
    }
  }
  for (const name of ["sessionId", "parentSessionId"]) {
    if (name in given) {
      given[name] = sessionArg(given[name], context.privateSessions);
    }
  }
  if (given.sideSessionId !== undefined && given.sideSessionId !== null) {
    given.sideSessionId = sessionArg(
      given.sideSessionId,
      context.privateSessions,
    );
  }
  if ("accountDir" in given) {
    given.accountDir = accountArg(given.accountDir, context.accountDirs);
  }
  if ("accountDirs" in given) {
    const dirs = Array.isArray(given.accountDirs) ? given.accountDirs : [];
    given.accountDirs = dirs.map((dir) => accountArg(dir, context.accountDirs));
  }
  for (const name of ["id", "ptyId"]) {
    if (!(name in given)) continue;
    const id = given[name];
    if (typeof id !== "number" || !context.ptyIds.has(id)) {
      throw new Error("That terminal is not one of Anbo's agent threads");
    }
  }
  // Local folders only, as the page lists them, and never hidden files.
  delete given.workspace;
  if ("showHidden" in given) given.showHidden = false;
  if (cmd === "anbo_side_chat_run" || cmd === "anbo_side_chat_stop") {
    if (typeof given.key !== "string") throw new Error("No key");
    given.key = `remote:${context.clientId}:${given.key}`;
  }
  return given;
}

/** A list of sessions, or one session hit, without a private tab's. */
export function dropPrivate(
  value: unknown,
  privateSessions: ReadonlySet<string>,
): unknown {
  const isPrivate = (item: unknown) =>
    typeof item === "object" &&
    item !== null &&
    privateSessions.has(String((item as { sessionId?: unknown }).sessionId));
  if (Array.isArray(value)) return value.filter((item) => !isPrivate(item));
  return isPrivate(value) ? undefined : value;
}

/** Thread names and marks, without those of a private tab's session or of a
 *  terminal the page does not list. */
export function visibleThreadRecords<T>(
  record: Record<string, T>,
  privateSessions: ReadonlySet<string>,
  leaves: ReadonlySet<number>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => {
      if (key.startsWith("leaf:")) return leaves.has(Number(key.slice(5)));
      const session = key.slice(key.indexOf(":") + 1);
      return !privateSessions.has(session);
    }),
  );
}

/**
 * What a device asks an agent, as text only: the control characters a
 * terminal acts on go (an end-of-paste mark would let the rest run as
 * keys); new lines and tabs stay.
 */
export function plainText(value: unknown): string {
  return String(value ?? "").replace(CONTROL, "");
}
