import { createContext, useContext } from "react";

/**
 * Whether a thread's view does its work now. The threads of the other
 * workspaces stay mounted, so they come back as they were left, and one
 * nobody sees rests: it reads no terminal, ticks no clock and draws none of
 * what its transcript brings until it shows again. Eight agents at work in a
 * hidden workspace kept the page busy 63% of the time before (round 212).
 */
export const ThreadAwake = createContext(true);

export function useThreadAwake(): boolean {
  return useContext(ThreadAwake);
}
