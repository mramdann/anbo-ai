import { markWorkspaceRestored } from "@/lib/nativeWorkOrder";
import { native } from "@/modules/ai/lib/native";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { Tab } from "@/modules/tabs";
import { DEFAULT_SPACE_ID } from "@/modules/tabs/lib/useTabs";
import { loadWorkspaceLayouts } from "@/modules/tabs/lib/workspaceLayoutStore";
import {
  closeUnclaimed,
  leafOutlivedPage,
  pageRecovered,
} from "@/modules/terminal/lib/livePtys";
import { isLeaf, leafIds, type PaneNode } from "@/modules/terminal/lib/panes";
import { parseWorkspaceScopeKey, type WorkspaceEnv } from "@/modules/workspace";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import {
  activeSpaceEnv,
  freshTabCwd,
  shouldCreateFreshTerminal,
} from "./activeSpace";
import { wakeOutlivedTabs } from "./liveTabs";
import { spacesToAsk } from "./resumeGate";
import { useResumeGate } from "./resumeGateStore";
import { freshTerminalTab, hydrateTabs } from "./serialize";
import { loadAll, type SpaceMeta, saveActiveId, saveSpacesList } from "./store";
import { useSpaces } from "./useSpaces";

type Params = {
  ready: boolean;
  launchCwd: string | null;
  home: string | null;
  hasExplicitLaunchDir: boolean;
  allocId: () => number;
  replaceTabs: (tabs: Tab[], activeId: number) => void;
  markBooted: () => void;
  setActiveSpaceForNewTabs: (id: string) => void;
  adoptWorkspaceEnv: (env: WorkspaceEnv) => Promise<string | null>;
};

function uniqueCwds(tabs: Tab[]): string[] {
  const set = new Set<string>();
  const walk = (n: PaneNode) => {
    if (isLeaf(n)) {
      if (n.cwd) set.add(n.cwd);
      return;
    }
    for (const c of n.children) walk(c);
  };
  for (const t of tabs) if (t.kind === "terminal") walk(t.paneTree);
  return [...set];
}

export function useSpacesBoot({
  ready,
  launchCwd,
  home,
  hasExplicitLaunchDir,
  allocId,
  replaceTabs,
  markBooted,
  setActiveSpaceForNewTabs,
  adoptWorkspaceEnv,
}: Params) {
  const done = useRef(false);

  useEffect(() => {
    if (!ready || done.current) return;
    done.current = true;

    void (async () => {
      let landed = false;
      let kept: number[] = [];
      try {
        // A workspace reads its saved layout synchronously when it loads, so
        // the layouts arrive before any workspace shows.
        const [{ spaces, activeId, states }] = await Promise.all([
          loadAll(),
          loadWorkspaceLayouts(),
        ]);

        if (spaces.length === 0) {
          if (!hasExplicitLaunchDir) {
            // Cold open tanpa folder pilihan → tampilkan landing page.
            // Jangan bikin space/terminal & jangan markBooted → tab eager tetap
            // `cold` → selectLiveTerminals abaikan → tak ada PTY spawn di home.
            useSpaces.getState().hydrate([], null);
            landed = true;
            return;
          }
          const root = launchCwd ?? home ?? null;
          // Hydrate prefs before reading the saved workspace env.
          await usePreferencesStore
            .getState()
            .init()
            .catch(() => {});
          const meta: SpaceMeta = {
            id: DEFAULT_SPACE_ID,
            name: "Default",
            root,
            env: parseWorkspaceScopeKey(
              usePreferencesStore.getState().defaultWorkspaceEnv,
            ),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          await saveSpacesList([meta]);
          await saveActiveId(DEFAULT_SPACE_ID);
          setActiveSpaceForNewTabs(DEFAULT_SPACE_ID);
          useSpaces.getState().hydrate([meta], DEFAULT_SPACE_ID);
          return;
        }

        let restored: Tab[] = [];
        for (const space of spaces) {
          const st = states.get(space.id);
          if (!st) continue;
          restored.push(...hydrateTabs(st.tabs, space.id, allocId));
        }

        // After a page that died, what ran in its terminals still runs.
        restored = wakeOutlivedTabs(restored, leafOutlivedPage);

        // Every workspace that comes back with tabs waits for the user's word
        // (resumeGate.ts); a shell made below for `anbo <dir>` is no saved tab.
        await usePreferencesStore
          .getState()
          .init()
          .catch(() => {});
        if (usePreferencesStore.getState().askBeforeResume) {
          useResumeGate.getState().ask(spacesToAsk(restored));
        }

        const active =
          activeId && spaces.some((s) => s.id === activeId)
            ? activeId
            : spaces[0].id;
        setActiveSpaceForNewTabs(active);

        // Apply the space's env+home before the fresh-tab fallback and spawns
        // below; env is set synchronously so cwd resolution picks WSL vs local.
        const env = activeSpaceEnv(spaces, active);
        const restoredHome = await adoptWorkspaceEnv(env);

        const activeSpace = spaces.find((space) => space.id === active);
        // A workspace with nothing open shows its launch deck; nothing is
        // spawned on its behalf. The one exception is a folder asked for on
        // the command line, which is a request for a shell there.
        const hasRestoredActiveTab = restored.some(
          (tab) => tab.spaceId === active,
        );
        if (
          shouldCreateFreshTerminal(
            activeSpace?.root ?? null,
            hasRestoredActiveTab,
            hasExplicitLaunchDir,
          ) &&
          activeSpace?.root
        ) {
          const cwd = freshTabCwd(
            env,
            restoredHome,
            launchCwd,
            home,
            activeSpace.root,
          );
          restored.push(freshTerminalTab(active, cwd, allocId));
        }

        await Promise.allSettled([
          ...spaces.flatMap((space) =>
            space.root
              ? [native.workspaceAuthorize(space.root, space.env)]
              : [],
          ),
          ...uniqueCwds(restored).map((cwd) => native.workspaceAuthorize(cwd)),
        ]);

        const initialActiveIndex: Record<string, number> = {};
        for (const [id, st] of states)
          initialActiveIndex[id] = st.activeTabIndex;
        useSpaces.getState().hydrate(spaces, active, initialActiveIndex);

        kept = restored.flatMap((tab) =>
          tab.kind === "terminal" ? leafIds(tab.paneTree) : [],
        );
        const inActive = restored.filter((t) => t.spaceId === active);
        const idx = states.get(active)?.activeTabIndex ?? 0;
        const activeTab = inActive[idx] ?? inActive[0];
        replaceTabs(restored, activeTab?.id ?? -1);
      } catch (e) {
        console.error("[anbo] spaces boot failed:", e);
      } finally {
        closeUnclaimed(kept);
        if (!landed) markBooted();
        if (pageRecovered()) {
          toast.warning("Anbo's window stopped and came back", {
            description:
              "Terminals and agents kept running. A file you had not saved is as it was last saved.",
            duration: 15_000,
          });
        }
        // Native work that can wait starts behind the pages this restore puts up.
        markWorkspaceRestored();
      }
    })();
  }, [
    ready,
    launchCwd,
    home,
    hasExplicitLaunchDir,
    allocId,
    replaceTabs,
    markBooted,
    setActiveSpaceForNewTabs,
    adoptWorkspaceEnv,
  ]);
}
