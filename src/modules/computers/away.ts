import { create } from "zustand";

/** Where on another computer the user wants to be. */
export type AwayTarget = { spaceId: string; tabId?: number; leafId?: number };

/** The computer whose Anbo covers the workspace (round 217). */
export type Away = {
  id: string;
  name: string;
  target: AwayTarget | null;
  /** Counts the asks, so the same place can be asked for again. */
  ask: number;
};

export const useAway = create<{ away: Away | null }>(() => ({ away: null }));

export function goAway(id: string, name: string, target: AwayTarget | null) {
  useAway.setState(({ away }) => ({
    away: { id, name, target, ask: (away?.ask ?? 0) + 1 },
  }));
}

export function comeBack(): void {
  if (useAway.getState().away) useAway.setState({ away: null });
}
