import { create } from "zustand";

/**
 * The thread the user last wrote in (round 178): where a selection added from
 * a terminal or a file goes, and a window snapshot taken from elsewhere. Its
 * inbox holds files for a thread whose message box is not on screen yet.
 */
export type ThreadTarget = { leafId: number; spaceId: string; name: string };

type Delivered = { path: string; name: string; image: boolean };

export const useThreadTarget = create<{
  last: ThreadTarget | null;
  inbox: Record<number, Delivered[]>;
  set: (target: ThreadTarget) => void;
  deliver: (leafId: number, files: Delivered[]) => void;
  take: (leafId: number) => Delivered[];
}>((set, get) => ({
  last: null,
  inbox: {},
  set: (target) => {
    const last = get().last;
    if (
      last?.leafId === target.leafId &&
      last.spaceId === target.spaceId &&
      last.name === target.name
    )
      return;
    set({ last: target });
  },
  deliver: (leafId, files) =>
    set((s) => ({
      inbox: { ...s.inbox, [leafId]: [...(s.inbox[leafId] ?? []), ...files] },
    })),
  take: (leafId) => {
    const files = get().inbox[leafId] ?? [];
    if (files.length) {
      const { [leafId]: _, ...rest } = get().inbox;
      set({ inbox: rest });
    }
    return files;
  },
}));
