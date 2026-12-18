/**
 * The checks the remote host (round 180) puts on what a device asks of the
 * computer's agent threads, apart from the host so they can be tested
 * without Anbo's stores: a session id has to look like one and not be a
 * private tab's, an account folder has to be one Anbo knows, and text for an
 * agent is text. Commands a device runs are its own (round 185: a paired
 * device has the whole app, as in T3).
 */

const SESSION_ID = /^[A-Za-z0-9-]{8,80}$/;
/** Control characters but new line and tab. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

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
