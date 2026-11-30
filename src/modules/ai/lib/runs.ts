import { BoundedMap } from "@/lib/boundedMap";
import type { LiveSnapshot } from "./runContext";

// Kept apart from runContext.ts: the notices' bridge is in the startup bundle
// and needs no more of a run than this.
const runs = new BoundedMap<string, LiveSnapshot>(32);

/** The run a session sent last: where its tools work, whatever is in view. */
export function noteRun(sessionId: string, snapshot: LiveSnapshot): void {
  runs.set(sessionId, snapshot);
}

export function runSnapshot(sessionId: string | null): LiveSnapshot | null {
  return (sessionId ? runs.get(sessionId) : undefined) ?? null;
}
