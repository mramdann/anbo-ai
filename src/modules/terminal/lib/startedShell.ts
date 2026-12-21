/**
 * Waits for a terminal's shell to run (round 190). One that could not start
 * is started again first: until then only Enter in that terminal did it, and
 * a resume waited 15 seconds beside a shell nobody started, then gave up
 * without a word.
 */
export type ShellStart = {
  state: () => {
    ready: boolean;
    spawnFailed?: boolean;
    spawnError?: string | null;
  } | null;
  /** Starts again a shell that could not start. */
  retry: () => void;
  timeoutMs: number;
};

const LOOK_EVERY_MS = 100;

/** Rejects with the reason when the shell cannot start. A shell that has not
 *  answered by the timeout resolves: the caller looks at it itself. */
export async function startedShell(start: ShellStart): Promise<void> {
  start.retry();
  for (let waited = 0; waited < start.timeoutMs; waited += LOOK_EVERY_MS) {
    const state = start.state();
    if (state?.ready) return;
    if (state?.spawnFailed) {
      throw new Error(state.spawnError ?? "The shell could not start");
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
}
