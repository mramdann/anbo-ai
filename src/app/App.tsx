import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  consumeLaunchFiles,
  consumeLaunchFolders,
  getLaunchDir,
  hasExplicitLaunchDir,
} from "@/lib/launchDir";
import { IS_WINDOWS } from "@/lib/platform";
import { quoteShellArg } from "@/lib/shellQuote";
import { replyToAnbo } from "@/lib/uiReply";
import { usePresence } from "@/lib/usePresence";
import { useStableCallback } from "@/lib/useStableCallback";
import { useZoom } from "@/lib/useZoom";
import { isMarkdownPath } from "@/lib/utils";
import {
  AgentExitResumeGuard,
  type AgentLaunchRequest,
  AgentNotificationsBridge,
  AgentsPanel,
  AgentsWaitingBadge,
  agentMcpExtras,
  agentMcpFlavour,
  buildAgentForkCommand,
  buildAgentLaunchCommand,
  buildAgentRestoreCommand,
  buildAgentResumeCommand,
  canLaunchAgentRequest,
  collectAgentResumeLeaves,
  configuredAgentLaunchRequest,
  createAgentResumeStates,
  createManualAgentResumeState,
  findAgentLauncher,
  isUnverifiedAgentResume,
  type LeafThread,
  launcherResumeAgent,
  MAX_PARALLEL_OPENCODE_AGENTS,
  MirroredAgentAlerts,
  nextAttentionTarget,
  type PastSessionRef,
  pollCodexSession,
  registerThreadActions,
  resumeMcpFlavour,
  sameAgentFamily,
  sessionBindingOf,
  shouldWarmAgentTabOnReopen,
  spawnedAgentCommand,
  validateAgentLaunchCommand,
  withAgentAccount,
  withAgentMcpRuntime,
} from "@/modules/agents";
import { setAgentRequestHandler } from "@/modules/agents/lib/agentAutomationBridge";
import {
  type AgentAutomationRequest,
  type AgentAutomationResponse,
  lateRequest,
  pastDeadline,
  type TerminalAutomationMethod,
} from "@/modules/agents/lib/agentAutomationProtocol";
import { agentIdFor } from "@/modules/agents/lib/agentIdentity";
import { allocateAgentTabNames } from "@/modules/agents/lib/agentTabName";
import {
  type AgentWorktree,
  createAgentWorktree,
} from "@/modules/agents/lib/agentWorktree";
import { admitAgentResume } from "@/modules/agents/lib/resumeAdmission";
import { AgentSessionDiscoveryQueue } from "@/modules/agents/lib/sessionDiscoveryQueue";
import { useThreadMeta } from "@/modules/agents/lib/threadMeta";
import { useThreadTarget } from "@/modules/agents/lib/threadTarget";
import { useWorktreeTabs } from "@/modules/agents/lib/useWorktreeTabs";
import { useAgentResumeStatus } from "@/modules/agents/store/agentResumeStatus";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import {
  AgentRunBridge,
  AiPanelDock,
  LocalAgentNotificationsBridge,
  PANEL_SCREEN_WIDTH,
  SelectionAskAi,
  useAiBootstrap,
  useAiLiveBridge,
  useChatStore,
  useSelectionAskAi,
} from "@/modules/ai";
import { AiComposerProvider } from "@/modules/ai/lib/composer";
import { native } from "@/modules/ai/lib/native";
import {
  type BrowserPaneHandle,
  BrowserStack,
  type BrowserTabMetadata,
  beginBrowserSession,
  browserEmbedClose,
  browserEmbedReconcile,
  browserEmbedSuspend,
  browserPopupAfter,
  clearBrowserAutomationActivity,
  faviconUrlForPage,
  filePathToBrowserUrl,
  getBrowserAutomationActivity,
  markBrowserAutomationActivity,
  resolveBrowserCloseTarget,
  resolveBrowserOpenSpace,
  resolveBrowserPopupSpace,
  selectBackgroundBrowserTabs,
} from "@/modules/browser";
import {
  setBrowserCloseRequestHandler,
  setBrowserOpenRequestHandler,
  setBrowserPopupRequestHandler,
  setBrowserShowRequestHandler,
  setBrowserTabsRequestHandler,
  setBrowserWakeRequestHandler,
} from "@/modules/browser/automationOpenBridge";
import { BUILT_IN_BROWSER } from "@/modules/browser/external/model";
import {
  EXTERNAL_BROWSERS_ENABLED,
  externalPageGone,
} from "@/modules/browser/external/store";
import { saveBrowserHistory } from "@/modules/browser/history";
import { watchMcpPort } from "@/modules/browser/mcpPortNotice";
import {
  listenForForwardedLinks,
  setInAppLinkOpener,
} from "@/modules/browser/openLink";
import { CommandPalette, createCommandItems } from "@/modules/command-palette";
import { comeBack, useAway } from "@/modules/computers/away";
import {
  type EditorPaneHandle,
  NewEditorDialog,
  useApplyEditorFontSize,
  useEditorFileSync,
} from "@/modules/editor";
import { FileExplorer, type FileExplorerHandle } from "@/modules/explorer";
import {
  assertRenameHasNoUnsavedEditors,
  renamedDocumentPatch,
} from "@/modules/explorer/lib/rename";
import type { GitHistorySearchHandle } from "@/modules/git-history";
import {
  Header,
  type SearchInlineHandle,
  type SearchTarget,
} from "@/modules/header";
import { HeaderContext } from "@/modules/header/HeaderContext";
import { setLspNavigator } from "@/modules/lsp";
import {
  registerRemoteApp,
  remoteAppChanged,
  type SpaceOpenWork,
} from "@/modules/remote/appHooks";
import { remoteForward } from "@/modules/remote/forward";
import { ScheduleHost } from "@/modules/schedule/ScheduleHost";
import {
  openScheduledTasks,
  registerScheduleActions,
} from "@/modules/schedule/scheduleBridge";
import { openSettingsWindow } from "@/modules/settings/openSettingsWindow";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  type ShortcutHandlers,
  type ShortcutId,
  shouldDisablePaneSwapShortcut,
  useGlobalShortcuts,
} from "@/modules/shortcuts";
import {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SidebarFooter,
  SidebarPanel,
  SidebarTabs,
  useSidebarPanel,
} from "@/modules/sidebar";
import {
  SourceControlPanel,
  useSourceControlContext,
} from "@/modules/source-control";
import {
  authorizeWorkspaceRoot,
  flushSpacePersistenceNow,
  newSpaceDefaults,
  ResumeGate,
  resumeGateShown,
  resumeSummary,
  SleepingTab,
  SpaceSwitcher,
  sleepingTabIds,
  staysAsleep,
  useResumeGate,
  useResumePending,
  useSpacePersistence,
  useSpaces,
  useSpacesBoot,
} from "@/modules/spaces";
import {
  newlyColdBrowserTabs,
  newlyColdLeaves,
  type SpacePauseWork,
  spacePauseWorkLines,
  warmBrowserTabIds,
  warmTerminalLeaves,
} from "@/modules/spaces/lib/pauseSpace";
import { isSerializableTab } from "@/modules/spaces/lib/serialize";
import { WorkspaceEnvSelector } from "@/modules/statusbar";
import {
  flushWorkspaceLayoutNow,
  labelFor,
  saveWorkspaceLayouts,
  TabSwitcherHud,
  useTabSwitcher,
  useTabs,
  useWindowTitle,
  useWorkspaceCwd,
  WorkspaceDockview,
} from "@/modules/tabs";
import { createAutomationTabSelection } from "@/modules/tabs/lib/automationTabPlacement";
import { bringBrowserTabForward } from "@/modules/tabs/lib/browserTabShow";
import {
  DOCK_TAB_STRIP_PX,
  dockAreaStyle,
  groupContentStyle,
  useDockContentArea,
} from "@/modules/tabs/lib/dockContentArea";
import { openNextBeside } from "@/modules/tabs/lib/openBeside";
import { runtimeTabIdAllocator } from "@/modules/tabs/lib/runtimeId";
import { savedBackgroundAreas } from "@/modules/tabs/lib/savedDockArea";
import {
  DEFAULT_SPACE_ID,
  occupiedNamesInSpace,
} from "@/modules/tabs/lib/useTabs";
import { readWorkspaceDockviewLayout } from "@/modules/tabs/lib/workspaceDockviewPersistence";
import { workspaceLayoutStorage } from "@/modules/tabs/lib/workspaceLayoutStore";
import {
  browserPanelSide,
  type WorkspaceLayoutMode,
} from "@/modules/tabs/lib/workspaceTidyLayout";
import {
  clearFocusedTerminal,
  collectRetainedTerminalLeafIds,
  disposeSession,
  disposeSessionsOutside,
  findLeafCwd,
  focusLeafInput,
  getTerminalSessionState,
  hasLeaf,
  leafForegroundProcesses,
  leafHasForegroundProcess,
  leafIds,
  makeRoomToType,
  navigateFocusedBlocks,
  type PaneBounds,
  prepareTerminalAutomationSession,
  ptyIdForLeaf,
  readTerminalBuffer,
  readTerminalLayout,
  readTerminalScreen,
  refitVisibleTerminalSlots,
  retryShellStart,
  searchAddonForLeaf,
  selectBackgroundTerminalTabs,
  setTerminalAutomationHandler,
  subscribeTerminalInput,
  type TerminalPaneHandle,
  TerminalStack,
  terminalAutomationRefusal,
  terminalHasLiveBuffer,
  useAgentActivityStore,
  useTerminalFileDrop,
  writeToReadySession,
  writeToSession,
} from "@/modules/terminal";
import { threadAgent } from "@/modules/terminal/lib/leafView";
import { takeKeptAgent } from "@/modules/terminal/lib/livePtys";
import { startedShell } from "@/modules/terminal/lib/startedShell";
import { ThemeProvider, useThemeFileEditing } from "@/modules/theme";
import { UsageDialog } from "@/modules/usage";
import {
  AnboVoice,
  captureDomVoiceTarget,
  failedVoiceInsert,
  GlobalVoiceBridge,
  successfulVoiceInsert,
  useVoiceVisibility,
  type VoiceTarget,
  WhisperRuntimeBridge,
} from "@/modules/voice";
import { useVoiceConfigured } from "@/modules/voice/lib/useVoiceConfigured";
import {
  useWorkspaceEnvStore,
  type WorkspaceEnv,
  workspaceScopeKey,
} from "@/modules/workspace";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { warn } from "@tauri-apps/plugin-log";
import type { SearchAddon } from "@xterm/addon-search";
import {
  type CSSProperties,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { CloseDialogs } from "./components/CloseDialogs";
import {
  PauseSpaceDialog,
  type PendingSpacePause,
} from "./components/PauseSpaceDialog";
import { WorkspaceInputBar } from "./components/WorkspaceInputBar";
import { WorkspaceSurface } from "./components/WorkspaceSurface";
import {
  createSearchSource,
  gitHistoryHandleCallback,
  searchObjectKey,
} from "./lib/searchSource";

// The launch deck and the landing page are what an empty workspace or a first
// run shows. A workspace with tabs never needs either, so they stay out of the
// startup bundle and arrive the moment a screen actually calls for them.
const ComputerFrame = __ANBO_REMOTE__
  ? null
  : lazy(() => import("@/modules/computers/ComputerFrame"));
const AwayTitle = lazy(() => import("@/modules/computers/AwayTitle"));
const LandingPage = lazy(() =>
  import("./components/LandingPage").then((m) => ({ default: m.LandingPage })),
);
const AgentUsageHistoryDialog = lazy(
  () => import("@/modules/agents/components/AgentUsageHistoryDialog"),
);
const WorkspaceWelcome = lazy(() =>
  import("./components/WorkspaceWelcome").then((m) => ({
    default: m.WorkspaceWelcome,
  })),
);

import { useAppCloseGuard } from "./hooks/useAppCloseGuard";
import { useTabCloseGuards } from "./hooks/useTabCloseGuards";
import { useTerminalCapacityNotice } from "./hooks/useTerminalCapacityNotice";
import { useWorkspaceSwitcher } from "./hooks/useWorkspaceSwitcher";

async function discoverAgentSession({
  agent,
  cwd,
  sinceTs,
  claimed,
  workspace,
  ptyId,
  accountDir,
  isCurrent,
}: {
  agent: string;
  cwd: string;
  sinceTs: number;
  /** The sessions other tabs have, read anew for every look. */
  claimed: () => ReadonlySet<string>;
  workspace: WorkspaceEnv;
  ptyId: number;
  accountDir: string | undefined;
  isCurrent: () => boolean;
}): Promise<string | null> {
  return pollCodexSession(
    () =>
      invoke<string | null>("anbo_find_agent_session", {
        agent,
        cwd,
        sinceTs,
        claimed: [...claimed()],
        workspace,
        ptyId,
        accountDir: accountDir ?? null,
      }),
    { isCurrent },
  );
}

type AgentLaunchTarget = {
  spaceId: string;
  root: string | null;
  cwd: string | undefined;
  workspace: WorkspaceEnv;
  activate: boolean | "if-empty";
};

// Toasts stand at the workspace's corner, clear of the AI panel's input.
const TOAST_OFFSET = { right: `calc(${PANEL_SCREEN_WIDTH} + 24px)` };

const spaceNameOf = (spaceId: string) =>
  useSpaces.getState().spaces.find((space) => space.id === spaceId)?.name;

/** How long a resumed agent's CLI may take to show before its thread says
 *  that Anbo cannot see it. */
const RESUME_START_MS = 120_000;

export default function App() {
  useEffect(() => {
    void beginBrowserSession().catch(() => {});
  }, []);

  const {
    tabs,
    setTabs,
    activeId,
    setActiveId,
    warmTab,
    pauseSpaceTabs,
    resumeSpaceTabs,
    allocId,
    replaceTabs,
    moveTabToSpace,
    reorderTab,
    reorderTabByGap,
    newTabInSpace,
    removeTabsForSpace,
    resetSpace,
    markBooted,
    setActiveSpaceForNewTabs,
    newTab,
    newBlockTab,
    newAgentTab,
    newAgentTabs,
    pinAgentResumeSession,
    deactivateAgentResume,
    armAgentResume,
    setAgentEnded,
    rearmAgentResume,
    adoptAgentResume,
    replaceAgentResume,
    adoptAgentIdentity,
    newPrivateTab,
    openFileTab,
    pinTab,
    newBrowserTab,
    activeBrowserTabIds,
    setActiveBrowserTabId,
    newMarkdownTab,
    setMarkdownView,
    setOverrideLanguage,
    openAiDiffTab,
    showAiDiffTab,
    closeAiDiffTab,
    openGitDiffTab,
    openCommitHistoryTab,
    openCommitFileDiffTab,
    closeTab,
    closeTabUnasked,
    updateTab,
    selectByIndex,
    setLeafCwd,
    focusPane,
    focusNextPaneInTab,
    swapActivePaneInDirection,
    closePaneByLeaf,
    clearTabs,
  } = useTabs(getLaunchDir() ? { cwd: getLaunchDir() } : undefined);

  // Mirror `tabs` into a ref so callbacks scheduled with `setTimeout`
  // (e.g. cdInNewTab) read the latest pane state instead of a stale closure.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // Read with `tabs`: a tab takes its id and joins them in one step, so every
  // id up to here is in this render. An id read later, in the effect below, also
  // covers a tab that has not joined yet, and the embed reconcile closed a new
  // tab of an agent as a stray (round 82).
  const highestRenderedTabIdRef = useRef(0);
  highestRenderedTabIdRef.current = runtimeTabIdAllocator().current - 1;
  const externalSyncRef = useRef<
    ((currentTabs: typeof tabs) => void) | undefined
  >(undefined);
  useEffect(() => {
    if (!EXTERNAL_BROWSERS_ENABLED) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void import("@/modules/browser/external/sync")
      .then(async (service) => {
        if (disposed) return;
        const close = await service.startExternalBrowserSync({
          tabs: () => tabsRef.current,
          spaces: () => useSpaces.getState().spaces,
          create: newBrowserTab,
          update: updateTab,
          warm: warmTab,
          activate: setActiveId,
          // Its page was closed in the browser: closed here as the user's close.
          close: closeTab,
        });
        if (disposed) close();
        else {
          stop = close;
          externalSyncRef.current = service.reconcileExternalBrowserTabs;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
      externalSyncRef.current = undefined;
    };
  }, [newBrowserTab, updateTab, warmTab, setActiveId, closeTab]);
  useEffect(() => {
    externalSyncRef.current?.(tabs);
  }, [tabs]);

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const [automationTabSelection] = useState(createAutomationTabSelection);
  useEffect(() => {
    automationTabSelection.reconcile(tabs);
  }, [automationTabSelection, tabs]);
  const customCliAgents = usePreferencesStore((s) => s.customCliAgents);
  const agentMcpEnabled = usePreferencesStore((s) => s.agentMcpEnabled);
  const globalVoiceEnabled = usePreferencesStore(
    (state) => state.globalVoiceEnabled,
  );
  // Both orbs stay away until voice can actually transcribe.
  const voiceConfigured = useVoiceConfigured();

  const activeTerminalTab = useMemo(() => {
    const t = tabs.find((x) => x.id === activeId);
    return t && t.kind === "terminal" ? t : null;
  }, [tabs, activeId]);
  const activeLeafId = activeTerminalTab?.activeLeafId ?? null;

  // The header search's objects by key only (searchObjectKey): a terminal's
  // addon stays in the renderer pool and the handles in the ref maps, out of
  // App's render scope.
  const [activeSearchAddonKey, setActiveSearchAddonKey] = useState<
    number | null
  >(null);
  const searchInlineRef = useRef<SearchInlineHandle | null>(null);
  const terminalRefs = useRef<Map<number, TerminalPaneHandle>>(new Map());
  const pendingAgentTargetRef = useRef<{
    spaceId: string;
    tabId: number;
    leafId: number;
  } | null>(null);
  const focusAgentTerminal = useCallback((leafId: number) => {
    let attempts = 0;
    const focus = () => {
      const terminal = terminalRefs.current.get(leafId);
      if (terminal) {
        terminal.focus();
        return;
      }
      attempts += 1;
      if (attempts < 16) requestAnimationFrame(focus);
    };
    setTimeout(() => requestAnimationFrame(focus), 0);
  }, []);
  const editorRefs = useRef<Map<number, EditorPaneHandle>>(new Map());
  const browserRefs = useRef<Map<number, BrowserPaneHandle>>(new Map());
  // The tab each page of Anbo's browser opened last, so the next goes after it.
  const browserPopupOpenedRef = useRef<Map<number, number>>(new Map());
  const [activeEditorHandleKey, setActiveEditorHandleKey] = useState<
    number | null
  >(null);
  const [gitHistoryHandleKey, setGitHistoryHandleKey] = useState<number | null>(
    null,
  );
  const gitHistoryHandles = useRef(new Map<number, GitHistorySearchHandle>());
  const gitHistoryHandleCallbacks = useRef(
    new Map<number, (handle: GitHistorySearchHandle | null) => void>(),
  );
  const getGitHistoryHandleCallback = (tabId: number) => {
    let callback = gitHistoryHandleCallbacks.current.get(tabId);
    if (!callback) {
      callback = gitHistoryHandleCallback(
        tabId,
        gitHistoryHandles.current,
        activeIdRef,
        setGitHistoryHandleKey,
      );
      gitHistoryHandleCallbacks.current.set(tabId, callback);
    }
    return callback;
  };
  const [searchSource] = useState(() =>
    createSearchSource({
      terminalSearch: searchAddonForLeaf,
      terminals: terminalRefs,
      editors: editorRefs,
      gitHistory: gitHistoryHandles,
    }),
  );
  useEffect(() => {
    setGitHistoryHandleKey(
      searchObjectKey(gitHistoryHandles.current.get(activeId)),
    );
  }, [activeId]);
  const { zoomIn, zoomOut, zoomReset } = useZoom();
  useApplyEditorFontSize();
  const terminalPathDropTarget = useTerminalFileDrop();
  const explorerRef = useRef<FileExplorerHandle>(null);

  // Drives session disposal off the pane tree, not React lifecycles —
  // split/unsplit re-mount components but the leaf is still live.
  const liveLeavesRef = useRef<Set<number>>(new Set());
  const liveBrowserIdsRef = useRef<Set<number>>(new Set());
  const lastReconcileKeyRef = useRef<string | null>(null);

  const workspaceEnv = useWorkspaceEnvStore((s) => s.env);
  const setWorkspaceEnv = useWorkspaceEnvStore((s) => s.setEnv);
  const { home, launchCwd, launchCwdResolved, adoptWorkspaceEnv } =
    useWorkspaceSwitcher({
      workspaceEnv,
      setWorkspaceEnv,
    });

  const activeSpaceId = useSpaces((s) => s.activeId);
  const spacesHydrated = useSpaces((s) => s.hydrated);
  const spacesCount = useSpaces((s) => s.spaces.length);
  const spaceEnvironments = useSpaces((s) => s.spaces);
  const showLanding = spacesHydrated && spacesCount === 0;
  const activeSpaceRoot = useSpaces(
    (s) => s.spaces.find((p) => p.id === s.activeId)?.root ?? null,
  );
  const activeSpaceName = useSpaces(
    (s) => s.spaces.find((p) => p.id === s.activeId)?.name ?? null,
  );
  const activeSpaceLayout: WorkspaceLayoutMode = useSpaces(
    (s) => s.spaces.find((p) => p.id === s.activeId)?.layout ?? "free",
  );
  const setActiveSpaceLayout = useStableCallback(
    (mode: WorkspaceLayoutMode) => {
      if (activeSpaceId) useSpaces.getState().setLayout(activeSpaceId, mode);
    },
  );
  const workspaceForSpace = useCallback(
    (spaceId: string) =>
      spaceEnvironments.find((space) => space.id === spaceId)?.env ??
      workspaceEnv,
    [spaceEnvironments, workspaceEnv],
  );
  // Agents' worktrees: the leaf map, and the offer to remove one (r176).
  useWorktreeTabs(tabs, workspaceForSpace);
  const browserWorkspaceContext = useCallback(
    (spaceId: string) => {
      const space = spaceEnvironments.find(
        (candidate) => candidate.id === spaceId,
      );
      return {
        root: space?.root ?? null,
        workspace: space?.env ?? workspaceEnv,
      };
    },
    [spaceEnvironments, workspaceEnv],
  );
  const cleanedAgentHookRootsRef = useRef(new Set<string>());
  useEffect(() => {
    if (__ANBO_REMOTE__ || !spacesHydrated) return;
    for (const space of spaceEnvironments) {
      if (!space.root || cleanedAgentHookRootsRef.current.has(space.root)) {
        continue;
      }
      cleanedAgentHookRootsRef.current.add(space.root);
      void (async () => {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          try {
            const removed = await invoke<number>("agent_cleanup_hooks", {
              workspaceRoot: space.root,
              workspace: space.env,
            });
            if (removed > 0) {
              console.info(
                `[anbo] removed ${removed} project agent hook integration(s) from ${space.root}`,
              );
            }
            return;
          } catch (error) {
            if (attempt === 9) {
              cleanedAgentHookRootsRef.current.delete(space.root ?? "");
              console.warn(
                "[anbo] could not remove project agent hooks:",
                error,
              );
              return;
            }
            await new Promise((resolve) => window.setTimeout(resolve, 300));
          }
        }
      })();
    }
  }, [spaceEnvironments, spacesHydrated]);
  // Welcome when the ACTIVE space has no tabs (not total tabs — other spaces may
  // have tabs). Closing the last terminal in a space → welcome for that space.
  const showWorkspaceWelcome =
    !showLanding &&
    !tabs.some((t) => t.spaceId === (activeSpaceId ?? DEFAULT_SPACE_ID));

  const handleWorkspaceChange = useStableCallback(async (env: WorkspaceEnv) => {
    const spaceId = useSpaces.getState().activeId;
    if (!spaceId) return;
    const affected = tabsRef.current.filter((tab) => tab.spaceId === spaceId);
    if (affected.some((tab) => tab.kind === "editor" && tab.dirty)) {
      window.alert(
        "Save or close unsaved editor tabs before switching workspace environment.",
      );
      return;
    }
    const leafIdsToCheck = affected.flatMap((tab) =>
      tab.kind === "terminal" ? leafIds(tab.paneTree) : [],
    );
    const busy = (
      await Promise.all(leafIdsToCheck.map(leafHasForegroundProcess))
    ).filter(Boolean).length;
    if (
      busy > 0 &&
      !window.confirm(
        `Switch environment? ${busy} running terminal process(es) in this workspace will be closed. Other workspaces will keep running.`,
      )
    ) {
      return;
    }
    if (useSpaces.getState().activeId !== spaceId) return;
    const nextHome = await adoptWorkspaceEnv(env);
    if (nextHome === null || useSpaces.getState().activeId !== spaceId) return;

    for (const tab of affected) {
      gitHistoryHandles.current.delete(tab.id);
      gitHistoryHandleCallbacks.current.delete(tab.id);
      if (tab.kind === "terminal") {
        for (const leafId of leafIds(tab.paneTree)) {
          liveLeavesRef.current.delete(leafId);
          terminalRefs.current.delete(leafId);
        }
      } else if (tab.kind === "browser") {
        liveBrowserIdsRef.current.delete(tab.id);
        clearBrowserAutomationActivity(tab.id);
        await browserEmbedClose(tab.id).catch(() => {});
        browserRefs.current.delete(tab.id);
      } else if (tab.kind === "editor") {
        editorRefs.current.delete(tab.id);
      }
    }
    useSpaces.getState().setEnv(spaceId, env);
    resetSpace(spaceId, nextHome);
  });

  useSpacesBoot({
    ready: launchCwdResolved,
    launchCwd,
    home,
    hasExplicitLaunchDir: hasExplicitLaunchDir(),
    allocId,
    replaceTabs,
    markBooted,
    setActiveSpaceForNewTabs,
    adoptWorkspaceEnv,
  });

  useSpacePersistence({
    tabs,
    activeId,
    activeSpaceId: activeSpaceId ?? DEFAULT_SPACE_ID,
    enabled: spacesHydrated && spacesCount > 0,
  });

  // The tab each space last showed, so coming back to a space shows it again
  // instead of the space's last tab. A space not yet shown in this launch
  // starts from the index saved on disk.
  const lastActiveBySpaceRef = useRef(new Map<string, number>());
  const restoredActiveSpacesRef = useRef(new Set<string>());
  useEffect(() => {
    const tab = tabsRef.current.find((candidate) => candidate.id === activeId);
    if (tab) lastActiveBySpaceRef.current.set(tab.spaceId, tab.id);
  }, [activeId]);

  const prevSpaceRef = useRef(activeSpaceId);
  useEffect(() => {
    if (!spacesHydrated || !activeSpaceId) return;
    setActiveSpaceForNewTabs(activeSpaceId);
    const prev = prevSpaceRef.current;
    prevSpaceRef.current = activeSpaceId;
    if (prev === null || prev === activeSpaceId) return;
    const meta = useSpaces
      .getState()
      .spaces.find((space) => space.id === activeSpaceId);
    if (meta) void adoptWorkspaceEnv(meta.env);
    const pendingAgentTarget = pendingAgentTargetRef.current;
    if (pendingAgentTarget?.spaceId === activeSpaceId) {
      pendingAgentTargetRef.current = null;
      warmTab(pendingAgentTarget.tabId);
      focusPane(pendingAgentTarget.tabId, pendingAgentTarget.leafId);
      setActiveId(pendingAgentTarget.tabId);
      focusAgentTerminal(pendingAgentTarget.leafId);
      return;
    }
    const inSpace = tabsRef.current.filter((t) => t.spaceId === activeSpaceId);
    if (inSpace.length === 0) {
      setActiveId(-1);
      return;
    }
    // Keep the active tab if it already belongs to the newly active space (a
    // cross-space jump set it explicitly); else show the one it last showed.
    if (inSpace.some((t) => t.id === activeId)) return;
    const remembered = lastActiveBySpaceRef.current.get(activeSpaceId);
    let next = inSpace.find((t) => t.id === remembered);
    if (!next && !restoredActiveSpacesRef.current.has(activeSpaceId)) {
      const saved = useSpaces.getState().initialActiveIndex[activeSpaceId];
      next =
        saved === undefined
          ? undefined
          : inSpace.filter(isSerializableTab)[saved];
    }
    restoredActiveSpacesRef.current.add(activeSpaceId);
    setActiveId((next ?? inSpace[inSpace.length - 1]).id);
  }, [
    activeSpaceId,
    activeId,
    spacesHydrated,
    setActiveSpaceForNewTabs,
    setActiveId,
    warmTab,
    focusPane,
    focusAgentTerminal,
    adoptWorkspaceEnv,
  ]);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const dockviewMoveRevision = useRef(0);
  const dockviewSplitRevision = useRef(0);
  const [dockviewExternalMoves, setDockviewExternalMoves] = useState<
    Array<{
      tabId: number;
      targetTabId: number;
      placement: "before" | "after";
      spaceId: string;
      revision: number;
    }>
  >([]);
  const [dockviewExternalSplits, setDockviewExternalSplits] = useState<
    Array<{
      tabId: number;
      referenceTabId: number;
      position: "right" | "bottom";
      spaceId: string;
      revision: number;
    }>
  >([]);

  const spaceTabs = useMemo(
    () => tabs.filter((t) => t.spaceId === (activeSpaceId ?? DEFAULT_SPACE_ID)),
    [tabs, activeSpaceId],
  );
  const [visibleDockviewTabIds, setVisibleDockviewTabIds] = useState<
    ReadonlySet<number>
  >(() => new Set());
  const handleDockviewTabVisibility = useCallback(
    (id: number, visible: boolean) => {
      setVisibleDockviewTabIds((current) => {
        if (current.has(id) === visible) return current;
        const next = new Set(current);
        if (visible) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    [],
  );
  const resumePending = useResumePending();
  // Another computer's Anbo covers the workspace: as before an unanswered
  // resume, no page or terminal of this one is on screen.
  const away = useAway((s) => s.away);
  const resumeGateOpen =
    spacesHydrated &&
    resumeGateShown(
      resumePending,
      tabs,
      activeSpaceId ?? DEFAULT_SPACE_ID,
      activeId,
    );
  const workspaceCovered = resumeGateOpen || away !== null;
  const resumeGateSummary = useMemo(
    () =>
      resumeGateOpen
        ? resumeSummary(tabs, activeSpaceId ?? DEFAULT_SPACE_ID)
        : null,
    [resumeGateOpen, tabs, activeSpaceId],
  );
  const previousSpaceName = useSpaces((s) =>
    s.previousId && s.previousId !== s.activeId
      ? (s.spaces.find((p) => p.id === s.previousId)?.name ?? null)
      : null,
  );
  // The layout reveals the tabs in view of its own accord; a workspace that
  // still waits keeps them asleep. A new function per answer, so the panels in
  // view reveal their tabs again once the user says resume.
  const revealTab = useCallback(
    (id: number) => {
      const tab = tabsRef.current.find((candidate) => candidate.id === id);
      if (!staysAsleep(resumePending, tab)) warmTab(id);
    },
    [resumePending, warmTab],
  );
  const backgroundBrowserTabs = useMemo(
    () => selectBackgroundBrowserTabs(tabs, visibleDockviewTabIds),
    [tabs, visibleDockviewTabIds],
  );
  const backgroundTerminalTabs = useMemo(
    () => selectBackgroundTerminalTabs(tabs, activeSpaceId ?? DEFAULT_SPACE_ID),
    [tabs, activeSpaceId],
  );

  const {
    sidebarRef,
    sidebarInitialSize,
    sidebarView,
    sidebarCollapsed,
    syncSidebarCollapsed,
    persistSidebarCollapsed,
    toggleSidebar,
    cycleSidebarView,
    showSidebarView,
    persistSidebarWidth,
    toggleExplorerFocus,
  } = useSidebarPanel(explorerRef);
  // The tabs of the workspace on show, for the agents list and its badge.
  const spaceTabIds = useMemo<ReadonlySet<number>>(
    () => new Set(spaceTabs.map((tab) => tab.id)),
    [spaceTabs],
  );

  const [newEditorOpen, setNewEditorOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  // Loaded on first opening; stays mounted after so it closes with its motion.
  const [agentUsageOpen, setAgentUsageOpen] = useState<boolean | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [paletteInitialMode, setPaletteInitialMode] = useState<
    "commands" | "content"
  >("commands");
  const openCommandPalette = useCallback(
    (mode: "commands" | "content" = "commands") => {
      setPaletteInitialMode(mode);
      setCommandPaletteOpen(true);
    },
    [],
  );
  const focusInput = useChatStore((s) => s.focusInput);
  const openPanel = useChatStore((s) => s.openPanel);
  const panelOpen = useChatStore((s) => s.panelOpen);
  const setLive = useChatStore((s) => s.setLive);
  const respondToApproval = useChatStore((s) => s.respondToApproval);

  const { hasComposer } = useAiBootstrap();
  const voiceVisibility = useVoiceVisibility();
  // Before voice is set up there is no orb to show, so the toggle says why
  // and points at the one place that fixes it instead of flipping a switch
  // nobody can see.
  const toggleVoiceOrb = useStableCallback(() => {
    if (!voiceConfigured) {
      toast.info("Set up voice input first", {
        description:
          "AnboVoice needs a speech-to-text provider before it can listen.",
        action: {
          label: "Open Settings",
          onClick: () => void openSettingsWindow("models"),
        },
      });
      return;
    }
    voiceVisibility.toggle();
  });

  const activeTab = tabs.find((t) => t.id === activeId);
  const isTerminalTab = activeTab?.kind === "terminal";
  const isBlockTab = activeTerminalTab?.blocks === true;
  const isEditorTab = activeTab?.kind === "editor";
  const isGitHistoryTab = activeTab?.kind === "git-history";

  useEditorFileSync({ tabs, tabsRef, editorRefs, workspaceForSpace });
  useThemeFileEditing({ tabsRef, openFileTab });

  const { explorerRoot, inheritedCwdForNewTab } =
    useWorkspaceCwd(activeSpaceRoot);

  // Only a tab of the shown space names the window: right after a switch to
  // an empty space the active tab is still the last space's for one render.
  useWindowTitle(
    activeTab?.spaceId === (activeSpaceId ?? DEFAULT_SPACE_ID)
      ? activeTab
      : undefined,
    explorerRoot,
  );

  useEffect(() => {
    setActiveSearchAddonKey(
      activeLeafId !== null
        ? searchObjectKey(searchAddonForLeaf(activeLeafId))
        : null,
    );
    setActiveEditorHandleKey(searchObjectKey(editorRefs.current.get(activeId)));
  }, [activeId, activeLeafId]);

  const handleSearchReady = useStableCallback(
    (leafId: number, addon: SearchAddon) => {
      if (leafId === activeLeafId) {
        setActiveSearchAddonKey(searchObjectKey(addon));
      }
    },
  );

  const disposeTab = useStableCallback((id: number) => {
    // The terminal-leaf-keyed map (terminalRefs) is pruned by the effect
    // below as the pane tree changes; only the tab-id-keyed handles need
    // explicit cleanup here.
    editorRefs.current.delete(id);
    browserRefs.current.delete(id);
    closeTab(id);
  });

  const resumeActiveSpace = useStableCallback(() => {
    useResumeGate.getState().release(activeSpaceId ?? DEFAULT_SPACE_ID);
  });
  const startActiveSpaceFresh = useStableCallback(() => {
    const spaceId = activeSpaceId ?? DEFAULT_SPACE_ID;
    for (const id of sleepingTabIds(tabsRef.current, spaceId)) disposeTab(id);
    useResumeGate.getState().release(spaceId);
  });
  const backToPreviousSpace = useStableCallback(() => {
    const { previousId, setActive } = useSpaces.getState();
    if (previousId) setActive(previousId);
  });

  const {
    pendingCloseTab,
    pendingTerminalCloseTab,
    pendingTerminalCloseLeaf,
    pendingDeleteTabs,
    handleClose,
    handleClosePane,
    confirmClose,
    cancelClose,
    confirmTerminalClose,
    cancelTerminalClose,
    confirmDeleteClose,
    cancelDeleteClose,
    handlePathDeleted,
  } = useTabCloseGuards({ tabs, disposeTab, disposePane: closePaneByLeaf });
  const { pendingIdleAgents, confirmIdleAgentClose, cancelIdleAgentClose } =
    useTerminalCapacityNotice({ tabsRef, disposeTab });

  const flushPersistenceBeforeClose = useCallback(async () => {
    flushWorkspaceLayoutNow();
    await Promise.all([
      saveWorkspaceLayouts(),
      saveBrowserHistory(),
      flushSpacePersistenceNow(),
    ]);
  }, []);
  const { pendingAppClose, confirmAppClose, cancelAppClose } = useAppCloseGuard(
    tabsRef,
    flushPersistenceBeforeClose,
  );

  useEffect(() => {
    const live = collectRetainedTerminalLeafIds(tabs);
    disposeSessionsOutside(live);
    for (const id of liveLeavesRef.current) {
      if (!live.has(id)) disposeSession(id);
    }
    liveLeavesRef.current = live;
    for (const k of [...terminalRefs.current.keys()])
      if (!live.has(k)) terminalRefs.current.delete(k);
    const liveTabIds = new Set(tabs.map((tab) => tab.id));
    for (const map of [
      gitHistoryHandleCallbacks.current,
      gitHistoryHandles.current,
    ]) {
      for (const id of [...map.keys()]) if (!liveTabIds.has(id)) map.delete(id);
    }

    // `tabs` spans every space, so this is the authoritative browser tab set:
    // inactive spaces, background-hosted and cold tabs included.
    const liveBrowsers = new Set(
      tabs.filter((tab) => tab.kind === "browser").map((tab) => tab.id),
    );
    for (const id of liveBrowserIdsRef.current) {
      if (!liveBrowsers.has(id)) {
        clearBrowserAutomationActivity(id);
        void browserEmbedClose(id).catch(() => {});
      }
    }
    liveBrowserIdsRef.current = liveBrowsers;
    // A close only queues the destroy and forgets the label, so one that never
    // reached the event loop would strand a live child forever. Reconcile from
    // the pass that already knows every live tab: no timer, no polling. Only
    // when the set of browser tabs changed: a title or a loading flag, which
    // pages send constantly, cannot strand anything.
    const reconcileKey = [...liveBrowsers].sort((a, b) => a - b).join(",");
    if (reconcileKey !== lastReconcileKeyRef.current) {
      lastReconcileKeyRef.current = reconcileKey;
      void browserEmbedReconcile(
        [...liveBrowsers],
        highestRenderedTabIdRef.current,
      ).catch(() => {});
    }
  }, [tabs]);

  useEffect(() => {
    const tab = tabsRef.current.find((t) => t.id === activeId);
    if (tab?.kind !== "terminal") return;
    const ptyIds = leafIds(tab.paneTree).flatMap((leafId) => {
      const ptyId = ptyIdForLeaf(leafId);
      return ptyId === null ? [] : [ptyId];
    });
    useAgentActivityStore.getState().acknowledgeAttention(ptyIds);
  }, [activeId]);

  // Most-recently-used tab ids, most recent first, pruned to live tabs. Drives
  // the Ctrl+Tab quick switcher so it cycles by recency, not strip order.
  const mruRef = useRef<number[]>([activeId]);
  useEffect(() => {
    mruRef.current = [
      activeId,
      ...mruRef.current.filter((id) => id !== activeId),
    ];
  }, [activeId]);
  useEffect(() => {
    const live = new Set(tabs.map((t) => t.id));
    mruRef.current = mruRef.current.filter((id) => live.has(id));
  }, [tabs]);

  const getSwitcherOrder = useStableCallback(() => {
    const space = activeSpaceId ?? DEFAULT_SPACE_ID;
    const inSpace = tabsRef.current
      .filter((t) => t.spaceId === space)
      .map((t) => t.id);
    const present = new Set(inSpace);
    const ordered = mruRef.current.filter((id) => present.has(id));
    for (const id of inSpace) if (!ordered.includes(id)) ordered.push(id);
    return [activeId, ...ordered.filter((id) => id !== activeId)];
  });

  const { state: switcherState, step: stepSwitcher } = useTabSwitcher({
    getOrder: getSwitcherOrder,
    onCommit: (id) => {
      if (tabsRef.current.some((t) => t.id === id)) setActiveId(id);
    },
  });

  const cycleSpace = useCallback((delta: 1 | -1) => {
    const { spaces, activeId: sid, setActive } = useSpaces.getState();
    if (spaces.length < 2) return;
    const idx = spaces.findIndex((s) => s.id === sid);
    const next = (idx + delta + spaces.length) % spaces.length;
    setActive(spaces[next].id);
  }, []);

  const captureActiveSelection = useStableCallback((): string | null => {
    const t = tabs.find((x) => x.id === activeId);
    if (!t) return null;
    if (t.kind === "terminal") {
      const lid = t.activeLeafId;
      return terminalRefs.current.get(lid)?.getSelection() ?? null;
    }
    if (t.kind === "editor") {
      return editorRefs.current.get(activeId)?.getSelection() ?? null;
    }
    return null;
  });

  const togglePanelAndFocus = useStableCallback(() => {
    if (!hasComposer) {
      void openSettingsWindow("models");
      return;
    }
    if (panelOpen) {
      useChatStore.getState().closePanel();
    } else {
      openPanel();
      focusInput(null);
    }
  });

  // In a Blocks terminal: from its command input to the AI panel's, and back.
  const toggleShellAiFocus = useStableCallback(() => {
    const focused = document.activeElement;
    if (focused instanceof Element && focused.closest("[data-ai-panel]")) {
      if (activeLeafId !== null) focusLeafInput(activeLeafId);
      return;
    }
    if (!hasComposer) {
      void openSettingsWindow("models");
      return;
    }
    focusInput(null);
  });

  const attachSelection = useChatStore((s) => s.attachSelection);

  const handleAttachFileToAgent = useStableCallback((path: string) => {
    if (!hasComposer) {
      void openSettingsWindow("models");
      return;
    }
    // Dispatch a window event the composer listens for. Same pattern as
    // selections — keeps file-explorer decoupled from the AI module.
    window.dispatchEvent(
      new CustomEvent<string>("anbo:ai-attach-file", { detail: path }),
    );
    openPanel();
    focusInput(null);
  });

  const askFromSelection = useStableCallback(() => {
    if (!hasComposer) {
      void openSettingsWindow("models");
      return;
    }
    const selection = captureActiveSelection();
    if (!selection || !selection.trim()) {
      focusInput(null);
      return;
    }
    const source: "terminal" | "editor" =
      activeTab?.kind === "editor" ? "editor" : "terminal";
    attachSelection(selection, source);
  });

  // A selection in a terminal or a file goes to the thread written in last,
  // as a chip in its message box (round 178).
  const lastThread = useThreadTarget((s) => s.last);
  const selectionThread =
    lastThread &&
    lastThread.spaceId === activeSpaceId &&
    tabs.some(
      (tab) =>
        tab.kind === "terminal" &&
        leafIds(tab.paneTree).includes(lastThread.leafId),
    )
      ? lastThread
      : null;
  const addSelectionToThread = useStableCallback(() => {
    const target = selectionThread;
    const t = tabs.find((x) => x.id === activeId);
    if (!target || !t) return;
    let chip: {
      kind: "terminal" | "file";
      path: string;
      span: string;
    } | null = null;
    let text: string | null = null;
    if (t.kind === "terminal") {
      text = terminalRefs.current.get(t.activeLeafId)?.getSelection() ?? null;
      chip = { kind: "terminal", path: t.customTitle ?? t.title, span: "" };
    } else if (t.kind === "editor") {
      const handle = editorRefs.current.get(activeId);
      text = handle?.getSelection() ?? null;
      const lines = handle?.getSelectionLines?.() ?? null;
      const root = activeSpaceRoot?.replace(/[\\/]+$/, "");
      const inRoot =
        root &&
        t.path.toLowerCase().startsWith(`${root.toLowerCase()}`) &&
        /[\\/]/.test(t.path.charAt(root.length));
      chip = {
        kind: "file",
        path: inRoot ? t.path.slice(root.length + 1) : t.path,
        span: lines
          ? lines.from === lines.to
            ? `${lines.from}`
            : `${lines.from}-${lines.to}`
          : "",
      };
    }
    if (!chip || !text?.trim()) return;
    // Long selections are cut: the agent can read the rest itself.
    const excerpt = text
      .split(/\r?\n/)
      .slice(0, 400)
      .join("\n")
      .slice(0, 40_000);
    const found = { ...chip, side: "new" as const, excerpt, comment: "" };
    void import("@/modules/agents/chat/reviewComments").then((module) => {
      module.useReviewComments.getState().add(target.leafId, found);
      toast.success(`Added to ${target.name}'s message`);
    });
    setAskPopup(null);
  });

  const { askPopup, setAskPopup, onAskFromSelection } = useSelectionAskAi({
    captureActiveSelection,
    askFromSelection,
  });
  const askPresence = usePresence(Boolean(askPopup), 120);

  const openNewTab = useStableCallback(() => {
    newTab(inheritedCwdForNewTab());
  });

  const openNewPrivateTab = useStableCallback(() => {
    newPrivateTab(inheritedCwdForNewTab());
  });

  const openNewBlockTab = useStableCallback(() => {
    newBlockTab(inheritedCwdForNewTab());
  });

  const resumedAgentLeavesRef = useRef(new Set<number>());
  const warnedUnverifiedResumeRef = useRef(false);
  const agentDiscoveryQueueRef = useRef(new AgentSessionDiscoveryQueue());
  const agentDiscoveryGenerationRef = useRef(new Map<number, number>());
  // Sessions given to a tab since the last render, which `tabs` lacks yet.
  const justPinnedSessionsRef = useRef(new Set<string>());
  const agentExitResumeGuardRef = useRef(new AgentExitResumeGuard());
  const [agentDiscoveryRetry, setAgentDiscoveryRetry] = useState(0);
  useEffect(() => {
    const dispose = () => {
      agentExitResumeGuardRef.current.dispose();
    };
    window.addEventListener("pagehide", dispose);
    return () => {
      window.removeEventListener("pagehide", dispose);
      dispose();
    };
  }, []);
  // A paused space's tabs went cold. Their shells and pages end once the panes
  // that showed them are gone, and its agents drop whatever would keep them
  // from resuming: an exit about to turn their resume off, a resume already
  // sent, a session search under way.
  const warmTerminalLeavesRef = useRef(new Map<number, number[]>());
  const warmBrowserTabsRef = useRef(new Set<number>());
  // How often each leaf was paused: a resume still waiting for memory when its
  // space paused gives up, or it would type into the shell of the next resume.
  const leafPausesRef = useRef(new Map<number, number>());
  // How often each leaf's agent was brought back (RESUME_START_MS).
  const leafResumesRef = useRef(new Map<number, number>());
  useEffect(() => {
    for (const leafId of newlyColdLeaves(warmTerminalLeavesRef.current, tabs)) {
      leafPausesRef.current.set(
        leafId,
        (leafPausesRef.current.get(leafId) ?? 0) + 1,
      );
      disposeSession(leafId);
      terminalRefs.current.delete(leafId);
      resumedAgentLeavesRef.current.delete(leafId);
      agentExitResumeGuardRef.current.cancel(leafId);
      agentDiscoveryQueueRef.current.cancel(leafId);
      agentDiscoveryGenerationRef.current.set(
        leafId,
        (agentDiscoveryGenerationRef.current.get(leafId) ?? 0) + 1,
      );
      useAgentResumeStatus.getState().clear(leafId);
    }
    warmTerminalLeavesRef.current = warmTerminalLeaves(tabs);
    for (const tabId of newlyColdBrowserTabs(
      warmBrowserTabsRef.current,
      tabs,
    )) {
      clearBrowserAutomationActivity(tabId);
      browserRefs.current.delete(tabId);
      void browserEmbedSuspend(tabId).catch(() => {});
    }
    warmBrowserTabsRef.current = warmBrowserTabIds(tabs);
  }, [tabs]);
  const handleAgentStarted = useStableCallback(
    (leafId: number, agent: string, sessionId?: string) => {
      agentExitResumeGuardRef.current.cancel(leafId);
      // It is back. A tab icon says so too, but none is drawn for a workspace
      // behind the shown one (round 190).
      useAgentResumeStatus.getState().clear(leafId);
      const target = tabsRef.current.find(
        (tab) =>
          tab.kind === "terminal" &&
          !tab.private &&
          hasLeaf(tab.paneTree, leafId),
      );
      if (target?.kind !== "terminal") return;
      if (target.agent && sameAgentFamily(target.agent, agent)) {
        setAgentEnded(leafId, false);
      }
      const existing = tabsRef.current
        .filter((tab) => tab.kind === "terminal")
        .flatMap((tab) => collectAgentResumeLeaves(tab.paneTree))
        .find((leaf) => leaf.id === leafId);
      // The agent that outlived a dead page goes on in the session it had.
      if (takeKeptAgent(leafId) && existing?.resume.sessionId) {
        resumedAgentLeavesRef.current.add(leafId);
      }
      const discoveryStartedAt = Math.max(0, Date.now() - 2_000);
      const manualResume = createManualAgentResumeState(
        agent,
        discoveryStartedAt,
      );
      if (!manualResume) return;
      const changesAgentFamily =
        (existing !== undefined && existing.resume.agent !== agent) ||
        (target.agent !== undefined && !sameAgentFamily(target.agent, agent));
      if (changesAgentFamily) {
        resumedAgentLeavesRef.current.delete(leafId);
        agentDiscoveryQueueRef.current.cancel(leafId);
      }
      if (manualResume) {
        const launcher = findAgentLauncher(manualResume.agent);
        if (launcher) {
          adoptAgentIdentity(leafId, {
            launcherId: launcher.id,
            icon: launcher.icon,
            label: launcher.label,
          });
        }
      }
      const restoringFreshAgent =
        resumedAgentLeavesRef.current.has(leafId) &&
        existing?.resume.sessionId === undefined;
      if (resumedAgentLeavesRef.current.has(leafId) && !restoringFreshAgent) {
        return;
      }
      if (restoringFreshAgent) {
        resumedAgentLeavesRef.current.delete(leafId);
      }
      const generation =
        (agentDiscoveryGenerationRef.current.get(leafId) ?? 0) + 1;
      agentDiscoveryGenerationRef.current.set(leafId, generation);
      if (existing?.resume.agent === agent) {
        rearmAgentResume(leafId, agent, discoveryStartedAt);
      } else if (changesAgentFamily) {
        replaceAgentResume(leafId, manualResume);
      } else {
        adoptAgentResume(leafId, manualResume);
      }
      if (sessionId) {
        pinAgentResumeSession(
          leafId,
          sessionId,
          agent === "antigravity" ? "explicit" : undefined,
        );
        agentDiscoveryQueueRef.current.cancel(leafId);
        return;
      }
      agentDiscoveryQueueRef.current.request(leafId);
      setAgentDiscoveryRetry((value) => value + 1);
    },
  );
  // A CLI writes its session with the first message, and the search that begins
  // with the CLI gives up after 30 seconds. A first message later than that left
  // the thread empty until its turn ended, however long it worked (round 204).
  const handleAgentWorking = useStableCallback((leafId: number) => {
    const resume = tabsRef.current
      .filter((tab) => tab.kind === "terminal")
      .flatMap((tab) => collectAgentResumeLeaves(tab.paneTree))
      .find((leaf) => leaf.id === leafId)?.resume;
    if (!resume || resume.sessionId) return;
    agentDiscoveryQueueRef.current.request(leafId);
    setAgentDiscoveryRetry((value) => value + 1);
  });
  const handleAgentSettled = useStableCallback(
    (leafId: number, _agent?: string, turnStartedAt?: number) => {
      agentDiscoveryQueueRef.current.request(leafId);
      setAgentDiscoveryRetry((value) => value + 1);
      if (turnStartedAt) void followMovedSession(leafId, turnStartedAt);
    },
  );
  const handleAgentExited = useStableCallback((leafId: number) => {
    const running = useAgentStore.getState().sessions;
    setAgentEnded(leafId, true, (other) => running[other] !== undefined);
    resumedAgentLeavesRef.current.delete(leafId);
    useAgentResumeStatus.getState().clear(leafId);
    agentDiscoveryQueueRef.current.cancel(leafId);
    agentDiscoveryGenerationRef.current.set(
      leafId,
      (agentDiscoveryGenerationRef.current.get(leafId) ?? 0) + 1,
    );
    agentExitResumeGuardRef.current.schedule(
      leafId,
      () => useAgentStore.getState().sessions[leafId] !== undefined,
      () => deactivateAgentResume(leafId),
    );
  });
  useEffect(() => {
    // Anbo's window starts and follows the agents; a device's page shows them.
    if (__ANBO_REMOTE__) return;
    const mcpPromises = new Map<string, Promise<boolean>>();
    let resumeDelay = 0;
    for (const tab of tabs) {
      if (tab.kind !== "terminal") continue;
      const agentLeaves = collectAgentResumeLeaves(tab.paneTree);
      if (!agentLeaves.some(({ resume }) => resume.resumeOnStart)) continue;
      if (tab.cold) {
        // Lazy resume on reopen (see shouldWarmAgentTabOnReopen): only the
        // workspace the user is looking at brings its agents back; background
        // workspaces stay cold until opened, so a full restore no longer floods
        // the Windows resource guard (which is what left some workspaces —
        // especially the active one — as a bare shell). Warming happens once the
        // user opens that workspace; a warmed agent then keeps running across
        // workspace switches (tabs never re-cold, background PTYs are retained).
        if (
          !staysAsleep(resumePending, tab) &&
          shouldWarmAgentTabOnReopen(tab, activeSpaceId)
        ) {
          warmTab(tab.id);
        }
        continue;
      }
      const space = spaceEnvironments.find(
        (candidate) => candidate.id === tab.spaceId,
      );
      if (!space) continue;
      const targetRoot = space.root;
      const targetWorkspace = space.env;
      for (const leaf of agentLeaves) {
        if (
          !leaf.resume.resumeOnStart ||
          resumedAgentLeavesRef.current.has(leaf.id) ||
          // Its agent just exited. Resume stays on through the grace period so
          // quitting Anbo keeps it for the next start, but any tab change in
          // that window would otherwise start the agent the user just ended.
          agentExitResumeGuardRef.current.isPending(leaf.id)
        ) {
          continue;
        }
        if (
          leaf.resume.agent === "opencode" &&
          targetWorkspace.kind !== "local"
        ) {
          continue;
        }
        const baseResumeCommand = buildAgentRestoreCommand(leaf.resume);
        if (!baseResumeCommand) {
          if (
            isUnverifiedAgentResume(leaf.resume) &&
            !warnedUnverifiedResumeRef.current
          ) {
            warnedUnverifiedResumeRef.current = true;
            toast.warning("Antigravity resume paused", {
              description:
                "Saved session matching could not be verified. Resume the intended conversation explicitly from its terminal. Your conversation history is unchanged.",
            });
          }
          continue;
        }
        let mcpReady = Promise.resolve(false);
        const mcp = resumeMcpFlavour(
          tab.agent?.launcherId,
          leaf.resume.agent,
          agentMcpEnabled,
          customCliAgents,
        );
        if (mcp && targetRoot) {
          const key = `${tab.spaceId}:${mcp.agent}:${mcp.enabled}`;
          const existing = mcpPromises.get(key);
          if (existing) {
            mcpReady = existing;
          } else {
            const enabled = mcp.enabled;
            mcpReady = invoke("agent_configure_mcp", {
              agent: mcp.agent,
              workspaceRoot: targetRoot,
              workspace: targetWorkspace,
              enabled,
            })
              .then(() => enabled)
              .catch((error) => {
                console.warn(
                  `[anbo] could not configure ${leaf.resume.agent} MCP before resume:`,
                  error,
                );
                toast.error("Anbo MCP setup failed", {
                  description: `${leaf.resume.agent}: ${String(error)}`,
                });
                return false;
              });
            mcpPromises.set(key, mcpReady);
          }
        }
        resumedAgentLeavesRef.current.add(leaf.id);
        useAgentResumeStatus.getState().setStatus(leaf.id, "resuming");
        const resumes = (leafResumesRef.current.get(leaf.id) ?? 0) + 1;
        leafResumesRef.current.set(leaf.id, resumes);
        const delay = resumeDelay;
        resumeDelay += 4_000;
        const pausesBefore = leafPausesRef.current.get(leaf.id) ?? 0;
        const pausedSince = () =>
          (leafPausesRef.current.get(leaf.id) ?? 0) !== pausesBefore;
        void (async () => {
          if (delay > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
          const mcpConfigured = await mcpReady;
          const pauseToast = `agent-resume-${leaf.id}`;
          const admission = await admitAgentResume({
            // The shell first: an agent admitted beside a shell the guard
            // refused would hold the very memory that shell waits for.
            admit: async () => {
              await startedShell({
                state: () => getTerminalSessionState(leaf.id),
                retry: () => retryShellStart(leaf.id),
                timeoutMs: 15_000,
              });
              await invoke("resource_admit_agent", {
                agent: leaf.resume.agent,
                count: 1,
              });
            },
            abandoned: () =>
              pausedSince() ||
              useAgentStore.getState().sessions[leaf.id] !== undefined ||
              !tabsRef.current.some(
                (tab) =>
                  tab.kind === "terminal" &&
                  collectAgentResumeLeaves(tab.paneTree).some(
                    (candidate) => candidate.id === leaf.id,
                  ),
              ),
            onPaused: (error, attempt) => {
              if (attempt === 1) {
                console.warn(
                  `[anbo] agent resume for terminal ${leaf.id} paused:`,
                  error,
                );
              }
              toast.warning("Agent resume paused", {
                id: pauseToast,
                description: `${error} Anbo retries on its own for a few minutes.`,
              });
            },
          });
          if (admission.kind === "abandoned") {
            toast.dismiss(pauseToast);
            if (!pausedSince()) useAgentResumeStatus.getState().clear(leaf.id);
            return;
          }
          if (admission.kind === "refused") {
            console.error(
              `[anbo] agent resume for terminal ${leaf.id} gave up after ${admission.attempts} attempts:`,
              admission.error,
            );
            toast.error("Agent resume skipped", {
              id: pauseToast,
              description: `${admission.error} Start ${leaf.resume.agent} again from that terminal once memory is free.`,
            });
            useAgentResumeStatus.getState().setStatus(leaf.id, "failed");
            return;
          }
          if (admission.attempts > 1) toast.dismiss(pauseToast);
          const accountDir =
            targetWorkspace.kind === "local"
              ? leaf.resume.accountDir
              : undefined;
          const extras =
            mcpConfigured && targetRoot && targetWorkspace.kind === "local"
              ? await agentMcpExtras(
                  leaf.resume.agent,
                  baseResumeCommand,
                  targetRoot,
                  accountDir,
                )
              : undefined;
          const resumeCommand = withAgentAccount(
            leaf.resume.agent,
            mcpConfigured
              ? withAgentMcpRuntime(
                  leaf.resume.agent,
                  baseResumeCommand,
                  targetRoot ?? "",
                  targetWorkspace.kind === "local",
                  extras,
                )
              : baseResumeCommand,
            accountDir,
            IS_WINDOWS,
          );
          if (pausedSince()) return;
          if (!(await writeToReadySession(leaf.id, `${resumeCommand}\r`))) {
            if (pausedSince()) return;
            resumedAgentLeavesRef.current.delete(leaf.id);
            useAgentResumeStatus.getState().clear(leaf.id);
            console.error(
              `[anbo] agent terminal ${leaf.id} closed before resume`,
            );
            return;
          }
          // Its start clears this (handleAgentStarted). A shell that does not
          // say what runs in it, such as Command Prompt, never tells of one.
          setTimeout(() => {
            if (leafResumesRef.current.get(leaf.id) !== resumes) return;
            const status = useAgentResumeStatus.getState();
            if (!pausedSince() && status.status[leaf.id] === "resuming")
              status.setStatus(leaf.id, "unconfirmed");
          }, RESUME_START_MS);
        })();
      }
    }
  }, [
    activeSpaceId,
    agentMcpEnabled,
    customCliAgents,
    resumePending,
    spaceEnvironments,
    tabs,
    warmTab,
  ]);

  useEffect(() => {
    if (__ANBO_REMOTE__) return;
    justPinnedSessionsRef.current.clear();
    const queue = agentDiscoveryQueueRef.current;
    const pending = tabs
      .flatMap((tab) => {
        if (tab.kind !== "terminal" || tab.cold) return [];
        const space = spaceEnvironments.find(
          (candidate) => candidate.id === tab.spaceId,
        );
        if (!space?.root || space.env.kind !== "local") return [];
        return collectAgentResumeLeaves(tab.paneTree).map((leaf) => ({
          leaf,
          root: space.root as string,
          workspace: space.env,
          generation: agentDiscoveryGenerationRef.current.get(leaf.id) ?? 0,
        }));
      })
      .filter(
        ({ leaf }) => !leaf.resume.sessionId && leaf.resume.armed === false,
      );
    queue.retain(new Set(pending.map(({ leaf }) => leaf.id)));
    const recoverable = pending.filter(
      ({ leaf }) => leaf.resume.discoveryStartedAt !== undefined,
    );
    for (const { leaf, root, workspace, generation } of recoverable) {
      const ptyId = ptyIdForLeaf(leaf.id);
      if (ptyId === null || !queue.begin(leaf.id, leaf.resume.agent)) continue;
      const isCurrent = () =>
        ptyIdForLeaf(leaf.id) === ptyId &&
        (agentDiscoveryGenerationRef.current.get(leaf.id) ?? 0) === generation;
      void (async () => {
        try {
          const claimed = () => {
            const sessions = new Set(justPinnedSessionsRef.current);
            for (const tab of tabsRef.current) {
              if (tab.kind !== "terminal") continue;
              for (const other of collectAgentResumeLeaves(tab.paneTree)) {
                if (
                  other.resume.sessionId &&
                  other.resume.agent === leaf.resume.agent
                )
                  sessions.add(other.resume.sessionId);
              }
            }
            return sessions;
          };
          const sessionId = await discoverAgentSession({
            agent: leaf.resume.agent,
            cwd: leaf.cwd ?? root,
            sinceTs: leaf.resume.discoveryStartedAt ?? 0,
            claimed,
            workspace,
            ptyId,
            accountDir: leaf.resume.accountDir,
            isCurrent,
          });
          if (sessionId && isCurrent()) {
            if (claimed().has(sessionId)) {
              // Another tab's search came back with it first: look again.
              queue.request(leaf.id);
            } else {
              justPinnedSessionsRef.current.add(sessionId);
              pinAgentResumeSession(
                leaf.id,
                sessionId,
                sessionBindingOf(leaf.resume.agent),
              );
              queue.cancel(leaf.id);
            }
          }
        } catch (error) {
          console.warn(
            `[anbo] could not recover ${leaf.resume.agent} session for terminal ${leaf.id} on attempt ${agentDiscoveryRetry + 1}:`,
            error,
          );
        } finally {
          queue.finish(leaf.id);
          setAgentDiscoveryRetry((value) => value + 1);
        }
      })();
    }
  }, [agentDiscoveryRetry, pinAgentResumeSession, spaceEnvironments, tabs]);

  const launchAgentGroupAt = useStableCallback(
    async (request: AgentLaunchRequest, target: AgentLaunchTarget) => {
      const command = validateAgentLaunchCommand(request.command);
      if (!command.ok) return null;
      const launcher = findAgentLauncher(request.agent, customCliAgents);
      if (!launcher) return null;
      const runningAgents = Object.values(
        useAgentActivityStore.getState().agents,
      );
      if (!canLaunchAgentRequest(request, runningAgents)) {
        const description = `Anbo limits OpenCode to ${MAX_PARALLEL_OPENCODE_AGENTS} concurrent instances to prevent WebView out-of-memory crashes. Close one before starting another.`;
        toast.error("OpenCode launch blocked", { description });
        throw new Error(description);
      }
      try {
        await invoke("resource_admit_agent", {
          agent: request.agent,
          count: request.instances,
        });
      } catch (error) {
        toast.error("Agent launch paused", { description: String(error) });
        throw error;
      }
      const agentCwd = target.cwd;
      // "New worktree": each agent gets its own branch and folder, named
      // after it, made before its tab so it starts there (round 176).
      let names: string[] | undefined;
      let worktrees: AgentWorktree[] | undefined;
      if (request.worktree) {
        const from = target.cwd ?? target.root;
        if (target.workspace.kind !== "local" || !from) {
          const description =
            "A worktree per agent needs a local folder in a Git repository.";
          toast.error("No worktree", { description });
          throw new Error(description);
        }
        names = allocateAgentTabNames(
          {
            launcherId: launcher.id,
            icon: launcher.icon,
            label: launcher.label,
          },
          request.instances,
          occupiedNamesInSpace(tabsRef.current, target.spaceId),
        );
        const made: AgentWorktree[] = [];
        try {
          for (const name of names) {
            const { copied: _copied, ...worktree } = await createAgentWorktree(
              from,
              name,
              target.workspace,
            );
            made.push(worktree);
          }
        } catch (error) {
          const description = `${String(error)}${made.length ? ` (made already: ${made.map((w) => w.branch).join(", ")})` : ""}`;
          toast.error("Could not make a worktree", { description });
          throw new Error(`Could not make a worktree: ${description}`);
        }
        worktrees = made;
      }
      // A custom launcher resumes as the CLI its icon names, with its own
      // command, so its flags (another account's settings, say) come back too.
      const resumeAgent = launcherResumeAgent(launcher);
      // Another account of the same CLI, kept in its own folder (local only).
      const accountDir =
        target.workspace.kind === "local"
          ? customCliAgents.find((agent) => agent.id === request.agent)
              ?.accountDir
          : undefined;
      const resumeSessionId =
        (resumeAgent === "claude" || resumeAgent === "codex") &&
        request.resumeSessionId
          ? request.resumeSessionId
          : undefined;
      const forkedFrom =
        (resumeAgent === "claude" || resumeAgent === "codex") &&
        !resumeSessionId &&
        request.forkSessionId
          ? request.forkSessionId
          : undefined;
      const agentResumes = (
        resumeAgent === "opencode" && target.workspace.kind !== "local"
          ? Array.from({ length: request.instances }, () => undefined)
          : createAgentResumeStates(
              resumeAgent,
              command.command,
              request.instances,
              accountDir,
            )
      ).map((state) =>
        // An earlier session opened again keeps its id from the start, as a
        // resume on reopen does, so no search guesses another one.
        state && resumeSessionId
          ? {
              agent: state.agent,
              command: state.command,
              armed: true,
              sessionId: resumeSessionId,
              relaunchOnRestore: true,
              ...(state.accountDir && { accountDir: state.accountDir }),
            }
          : state && forkedFrom
            ? { ...state, forkedFrom }
            : state,
      );
      const placement =
        target.activate === "if-empty"
          ? automationTabSelection.placement(
              target.spaceId,
              useSpaces.getState().activeId,
              tabsRef.current,
            )
          : null;
      const activated =
        target.activate === true || placement === "visible-first-tab";
      const { tabIds, leafIds: agentLeafIds } = newAgentTabs(
        agentCwd,
        {
          launcherId: launcher.id,
          icon: launcher.icon,
          label: launcher.label,
        },
        request.instances,
        agentResumes,
        {
          spaceId: target.spaceId,
          activate: activated,
          names,
          cwds: worktrees?.map((worktree) => worktree.path),
          worktrees,
        },
      );
      if (placement)
        automationTabSelection.created(target.spaceId, tabIds[0], placement);
      const targetWorkspace = target.workspace;
      // A custom launcher is usually one of the known CLIs behind a different
      // command, so it says which flavour of MCP wiring it wants instead of
      // being left without any.
      const mcpFlavour = agentMcpFlavour(
        request.agent,
        agentMcpEnabled,
        customCliAgents,
      );
      const mcpEnabled = mcpFlavour !== null;
      // A CLI reads Anbo's MCP file from its own project folder: an agent in
      // a worktree has its folder wired, the others share the workspace's.
      const mcpRootFor = (index: number) =>
        worktrees?.[index]?.path ?? target.root;
      const mcpReadyByRoot = new Map<string, Promise<boolean>>();
      const mcpReady = (root: string | null | undefined): Promise<boolean> => {
        if (!mcpFlavour || !root) return Promise.resolve(false);
        let ready = mcpReadyByRoot.get(root);
        if (!ready) {
          ready = invoke("agent_configure_mcp", {
            agent: mcpFlavour,
            workspaceRoot: root,
            workspace: targetWorkspace,
            enabled: mcpEnabled,
          })
            .then(() => mcpEnabled)
            .catch((error) => {
              console.warn(
                `[anbo] could not configure ${mcpFlavour} MCP:`,
                error,
              );
              toast.error("Anbo MCP setup failed", {
                description: `${mcpFlavour}: ${String(error)}`,
              });
              return false;
            });
          mcpReadyByRoot.set(root, ready);
        }
        return ready;
      };
      for (let index = 0; index < request.instances; index++) {
        void mcpReady(mcpRootFor(index));
      }

      const launch = async () => {
        const launchOne = async (leafId: number, index: number) => {
          const root = mcpRootFor(index);
          const mcpConfigured = await mcpReady(root);
          const resume = agentResumes[index];
          const threadCli =
            resumeAgent === "claude" || resumeAgent === "codex"
              ? resumeAgent
              : null;
          if (resume?.sessionId) resumedAgentLeavesRef.current.add(leafId);
          const baseLaunchCommand =
            (resume?.sessionId && buildAgentResumeCommand(resume)) ||
            (threadCli && request.forkSessionId
              ? buildAgentForkCommand(
                  threadCli,
                  command.command,
                  request.forkSessionId,
                )
              : null) ||
            buildAgentLaunchCommand(resume, command.command);
          const extras =
            mcpConfigured &&
            mcpFlavour &&
            root &&
            targetWorkspace.kind === "local"
              ? await agentMcpExtras(
                  mcpFlavour,
                  baseLaunchCommand,
                  root,
                  accountDir,
                )
              : undefined;
          const launchCommand = withAgentAccount(
            resumeAgent,
            mcpConfigured && mcpFlavour && root
              ? withAgentMcpRuntime(
                  mcpFlavour,
                  baseLaunchCommand,
                  root,
                  targetWorkspace.kind === "local",
                  extras,
                )
              : baseLaunchCommand,
            accountDir,
            IS_WINDOWS,
          );
          if (!(await writeToReadySession(leafId, `${launchCommand}\r`))) {
            console.error(
              `[anbo] agent terminal ${leafId} closed before launch`,
            );
          }
        };

        await Promise.all(
          agentLeafIds.map((leafId, index) => launchOne(leafId, index)),
        );
      };
      void launch().catch((error) => {
        toast.error("Agent launch failed", { description: String(error) });
      });
      return { tabIds, leafIds: agentLeafIds, activated, worktrees };
    },
  );

  const launchAgentGroup = useStableCallback((request: AgentLaunchRequest) => {
    void launchAgentGroupAt(request, {
      spaceId: activeSpaceId ?? DEFAULT_SPACE_ID,
      root: activeSpaceRoot,
      cwd: inheritedCwdForNewTab(),
      workspace: workspaceForSpace(activeSpaceId ?? DEFAULT_SPACE_ID),
      activate: true,
    }).catch(() => {}); // The launch path already displays the actionable error.
  });

  const launchAgentGroupAtRef = useRef(launchAgentGroupAt);
  launchAgentGroupAtRef.current = launchAgentGroupAt;
  // warmTab waits for boot; the automation services outlive that first render.
  const warmTabRef = useRef(warmTab);
  warmTabRef.current = warmTab;

  const sendCd = useStableCallback((path: string) => {
    if (activeLeafId === null) return;
    const term = terminalRefs.current.get(activeLeafId);
    if (!term) return;
    term.write(`cd ${quoteShellArg(path)}\r`);
    term.focus();
  });

  const cdInNewTab = useStableCallback((path: string) => {
    const tabId = newTab(path);
    setTimeout(() => {
      const tab = tabsRef.current.find((x) => x.id === tabId);
      if (!tab || tab.kind !== "terminal") return;
      const t = terminalRefs.current.get(tab.activeLeafId);
      if (!t) return;
      t.write(`cd ${quoteShellArg(path)}\r`);
      t.focus();
    }, 80);
  });

  const handleOpenFile = useStableCallback((path: string, pin?: boolean) => {
    // Markdown opens in its rendered view by default; a per-tab toggle flips
    // it to the raw editor. Other files default to preview (pin=false);
    // explicit actions like context-menu "Open" pass pin=true to persist.
    if (isMarkdownPath(path)) newMarkdownTab(path);
    else openFileTab(path, pin ?? false);
  });

  // "Open With" files arrive via the event (warm start) and get_launch_files
  // (cold start, before this listener attaches). Backend already authorized
  // each parent; openFileTab dedupes by path, so both paths can't double-open.
  // Both wait for the spaces boot: its restore replaces every tab, so a file
  // opened before it was gone again once the saved workspace came back.
  useEffect(() => {
    if (!spacesHydrated) return;
    let unlisten: (() => void) | undefined;
    const openAll = (paths: string[]) => {
      for (const path of paths) handleOpenFile(path, true);
    };
    (async () => {
      unlisten = await listen<string[]>("anbo:open-file", (e) => {
        openAll(e.payload);
      });
      openAll(await consumeLaunchFiles());
    })();
    return () => unlisten?.();
  }, [handleOpenFile, spacesHydrated]);

  // A folder from another launch, which the single-instance plugin hands to
  // this window, is a request for a shell there, as on a cold start. Rust
  // authorized it and keeps it in a queue: one handed over while the window
  // still booted came before this listener, so the queue is read once the
  // spaces are back, and again each time the event says another arrived.
  // Each read takes what it finds, so no folder opens twice.
  useEffect(() => {
    if (!spacesHydrated) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const openWaiting = async () => {
      if (disposed) return;
      for (const dir of await consumeLaunchFolders()) cdInNewTab(dir);
    };
    (async () => {
      const stop = await listen<string>("anbo:open-folder", () => {
        void openWaiting();
      });
      if (disposed) stop();
      else unlisten = stop;
      await openWaiting();
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [cdInNewTab, spacesHydrated]);

  // Another app holding the MCP port leaves every agent here talking to that
  // app; say so, and offer a retry, instead of leaving it to the log.
  useEffect(() => watchMcpPort(), []);

  const handleBeforePathRename = useStableCallback((path: string) => {
    const scope = workspaceScopeKey(workspaceEnv);
    const scopedTabs = tabsRef.current.filter(
      (tab) => workspaceScopeKey(workspaceForSpace(tab.spaceId)) === scope,
    );
    assertRenameHasNoUnsavedEditors(path, scopedTabs, "renaming or moving");
  });

  const handleBeforePathDelete = useStableCallback((path: string) => {
    const scope = workspaceScopeKey(workspaceEnv);
    const scopedTabs = tabsRef.current.filter(
      (tab) => workspaceScopeKey(workspaceForSpace(tab.spaceId)) === scope,
    );
    assertRenameHasNoUnsavedEditors(path, scopedTabs, "moving to trash");
  });

  const handlePathRenamed = useStableCallback((from: string, to: string) => {
    const scope = workspaceScopeKey(workspaceEnv);
    for (const t of tabsRef.current) {
      if (workspaceScopeKey(workspaceForSpace(t.spaceId)) !== scope) continue;
      const patch = renamedDocumentPatch(t, from, to);
      if (patch) updateTab(t.id, patch);
    }
  });

  const activeTerminalLeafCwd =
    activeTab?.kind === "terminal"
      ? (findLeafCwd(activeTab.paneTree, activeTab.activeLeafId) ??
        activeTab.cwd ??
        null)
      : null;

  const activeFilePath = (() => {
    if (activeTab?.kind === "editor") return activeTab.path;
    if (activeTab?.kind === "git-diff") {
      if (/^([A-Za-z]:|\/|\\)/.test(activeTab.path)) return activeTab.path;
      const root = activeTab.repoRoot.replace(/[\\/]+$/, "");
      const rel = activeTab.path.replace(/^[\\/]+/, "");
      return `${root}/${rel}`;
    }
    if (activeTab?.kind === "git-commit-file") {
      const root = activeTab.repoRoot.replace(/[\\/]+$/, "");
      const rel = activeTab.path.replace(/^[\\/]+/, "");
      return `${root}/${rel}`;
    }
    return null;
  })();
  const explorerActiveFilePath =
    activeTab?.kind === "editor" || activeTab?.kind === "markdown"
      ? activeTab.path
      : null;
  const { sourceControl, toggleSourceControl, openGitGraphFromContext } =
    useSourceControlContext({
      explorerRoot,
      agentWorktree:
        activeTab?.kind === "terminal" ? activeTab.worktree?.path : null,
      cycleSidebarView,
      openCommitHistoryTab,
    });
  const explorerGitDecorations = usePreferencesStore(
    (s) => s.explorerGitDecorations,
  );

  const openBrowserTab = useStableCallback(
    (url: string, activate = true, spaceId?: string) => {
      const id = newBrowserTab(url, activate, spaceId);
      // Focus the address bar if the URL is empty so the user can type.
      if (activate && !url) {
        setTimeout(() => browserRefs.current.get(id)?.focusAddressBar(), 0);
      }
      return id;
    },
  );

  const newBlankBrowserTab = useStableCallback(() => openBrowserTab(""));

  const openFileInAnboBrowser = useStableCallback((path: string) => {
    const url = filePathToBrowserUrl(path);
    if (url) openBrowserTab(url);
  });

  // Content links, and every other link a click can reach, land in a tab here.
  // Windows that own no tabs forward theirs to this one.
  useEffect(() => {
    const open = (url: string) => {
      openBrowserTab(url);
    };
    setInAppLinkOpener(open);
    let dispose: (() => void) | undefined;
    let disposed = false;
    void listenForForwardedLinks(open).then((stop) => {
      if (disposed) stop();
      else dispose = stop;
    });
    return () => {
      disposed = true;
      setInAppLinkOpener(null);
      dispose?.();
    };
  }, [openBrowserTab]);

  useEffect(() => {
    setBrowserOpenRequestHandler(async (payload) => {
      const reply = (response: unknown) =>
        void replyToAnbo(payload.requestId, response);
      let protocol: string;
      try {
        protocol = new URL(payload.url).protocol;
      } catch {
        protocol = "";
      }
      if (protocol !== "http:" && protocol !== "https:") {
        reply({ error: "only HTTP(S) URLs are allowed" });
        return;
      }
      const { spaces, activeId: currentSpaceId } = useSpaces.getState();
      const resolved = resolveBrowserOpenSpace(spaces, payload.workspace);
      if (!resolved.ok) {
        reply({ error: resolved.error });
        return;
      }
      const spaceId = resolved.space.id;
      let placement = automationTabSelection.placement(
        spaceId,
        currentSpaceId,
        tabsRef.current,
      );
      let externalTabId: number | null = null;
      try {
        if (payload.profile === BUILT_IN_BROWSER) {
          // The agent chose Anbo's own browser over an approved profile.
        } else if (EXTERNAL_BROWSERS_ENABLED && resolved.space.root) {
          const service = await import("@/modules/browser/external/sync");
          externalTabId = await service.openExternalBrowser(
            payload.url,
            resolved.space.root,
            tabsRef.current,
            spaceId,
            payload.holdDock === true,
            payload.profile ?? undefined,
            payload.deadline ?? undefined,
          );
        } else if (payload.profile) {
          // Opening Anbo's browser instead would switch logins without saying so.
          throw new Error(
            "Chrome/Edge profiles are not available for this workspace; leave profile out to open the page in Anbo's browser.",
          );
        }
      } catch (cause) {
        reply({ error: String(cause) });
        return;
      }
      // The agent stopped waiting for this open and would never learn of the
      // tab. Closing it closes the page Anbo opened in the browser too.
      if (
        externalTabId !== null &&
        payload.deadline != null &&
        Date.now() > payload.deadline
      ) {
        closeTabUnasked(externalTabId);
        reply({
          error:
            "The page opened after Anbo stopped waiting for it, so its tab was closed again. Try again.",
        });
        return;
      }
      const tabId =
        externalTabId ??
        openBrowserTab(payload.url, placement === "visible-first-tab", spaceId);
      if (externalTabId !== null) {
        placement = automationTabSelection.placement(
          spaceId,
          useSpaces.getState().activeId,
          tabsRef.current.filter((tab) => tab.id !== tabId),
        );
        if (placement === "visible-first-tab") setActiveId(tabId);
      }
      automationTabSelection.created(spaceId, tabId, placement);
      markBrowserAutomationActivity(tabId, "open", payload.actor ?? undefined);
      setActiveBrowserTabId(spaceId, tabId);
      reply({
        tabId,
        spaceId,
        workspace: resolved.space.root,
        placement,
      });
    });
  }, [
    automationTabSelection,
    closeTabUnasked,
    openBrowserTab,
    setActiveBrowserTabId,
    setActiveId,
  ]);

  useEffect(() => {
    setBrowserCloseRequestHandler(async (payload) => {
      const reply = (response: unknown) =>
        void replyToAnbo(payload.requestId, response);
      const { spaces } = useSpaces.getState();
      const resolved = resolveBrowserCloseTarget(
        tabsRef.current,
        spaces,
        payload.tabId,
        payload.workspace,
      );
      if (!resolved.ok) {
        reply({ error: resolved.error });
        return;
      }
      const target = tabsRef.current.find((tab) => tab.id === payload.tabId);
      if (target?.kind === "browser" && target.external?.connected) {
        // Closed on purpose: the page closes in its browser too.
        try {
          await invoke("browser_external_unbind", {
            tabId: payload.tabId,
            connectionId: target.external.connectionId,
            selectionId: target.external.selectionId,
            close: true,
          });
        } catch (cause) {
          reply({ error: String(cause) });
          return;
        }
      }
      closeTabUnasked(payload.tabId);
      automationTabSelection.closed(payload.tabId);
      reply({
        ok: true,
        tabId: payload.tabId,
        spaceId: resolved.space.id,
        workspace: resolved.space.root,
      });
    });
  }, [automationTabSelection, closeTabUnasked]);

  useEffect(() => {
    setBrowserPopupRequestHandler((payload) => {
      let protocol: string;
      try {
        protocol = new URL(payload.url).protocol;
      } catch {
        protocol = "";
      }
      if (protocol !== "http:" && protocol !== "https:") return;
      const { spaces } = useSpaces.getState();
      const resolved = resolveBrowserPopupSpace(
        tabsRef.current,
        spaces,
        payload.sourceTabId,
      );
      if (!resolved.ok) return;
      const opened = browserPopupOpenedRef.current;
      const id = newBrowserTab(
        payload.url,
        // The user's own plain click shows it at once, as a browser does.
        payload.background === false,
        resolved.space.id,
        undefined,
        browserPopupAfter(
          tabsRef.current,
          payload.sourceTabId,
          opened.get(payload.sourceTabId),
        ),
      );
      for (const opener of opened.keys()) {
        if (!tabsRef.current.some((tab) => tab.id === opener))
          opened.delete(opener);
      }
      opened.set(payload.sourceTabId, id);
      // A tab an agent's click opened is the agent's (browser_tabs yours),
      // and the click's answer names it. The user's own plain click is
      // neither.
      void invoke("browser_note_opened_from", {
        sourceTabId: payload.sourceTabId,
        tabId: id,
        url: payload.url,
        user: payload.background === false,
      }).catch(() => {});
    });
  }, [newBrowserTab]);

  useEffect(() => {
    setBrowserShowRequestHandler((payload) => {
      const tab = tabsRef.current.find(
        (candidate) => candidate.id === payload.tabId,
      );
      const outcome =
        tab?.kind !== "browser"
          ? "missing"
          : tab.spaceId !== (useSpaces.getState().activeId ?? DEFAULT_SPACE_ID)
            ? "workspace"
            : bringBrowserTabForward(tab.spaceId, tab.id);
      void replyToAnbo(payload.requestId, {
        shown: outcome === "shown",
        reason: outcome === "shown" ? null : outcome,
      });
    });
  }, []);

  useEffect(() => {
    // A tool named a tab of Anbo's browser whose page is not loaded: restored
    // from the last session, or of a paused space. It loads as on showing.
    setBrowserWakeRequestHandler(({ requestId, tabId }) => {
      const tab = tabsRef.current.find((candidate) => candidate.id === tabId);
      const woken =
        tab?.kind === "browser" && tab.cold === true && !tab.external;
      if (woken) warmTabRef.current(tabId);
      void replyToAnbo(requestId, { woken });
    });
  }, []);

  // A driven tab should name the agent holding it, not the CLI it happens to
  // run. Only this side mints a callsign, and only the browser side knows which
  // terminal a caller speaks from, so the pairing is published whenever the
  // roster changes.
  useEffect(() => {
    // The store also moves on every activity tick, and the roster rarely does,
    // so only a real change is worth an IPC call.
    let published = "";
    const publish = () => {
      const sessions = useAgentStore.getState().sessions;
      const callsigns: Record<number, string> = {};
      for (const session of Object.values(sessions)) {
        const ptyId = ptyIdForLeaf(session.leafId);
        if (ptyId !== null && session.name) callsigns[ptyId] = session.name;
      }
      const key = Object.entries(callsigns)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([pty, name]) => `${pty}:${name}`)
        .join("|");
      if (key === published) return;
      published = key;
      void invoke("browser_set_agent_callsigns", { callsigns }).catch(() => {});
    };
    publish();
    return useAgentStore.subscribe(publish);
  }, []);

  useEffect(() => {
    setBrowserTabsRequestHandler(({ requestId }) => {
      const { spaces, activeId: currentSpaceId } = useSpaces.getState();
      const activeBrowserId =
        tabsRef.current.find(
          (tab) => tab.id === activeIdRef.current && tab.kind === "browser",
        )?.id ?? null;
      const metadata = tabsRef.current.flatMap((tab): BrowserTabMetadata[] => {
        if (tab.kind !== "browser") return [];
        const space = spaces.find((candidate) => candidate.id === tab.spaceId);
        const automationMethod = getBrowserAutomationActivity(tab.id);
        return [
          {
            tabId: tab.id,
            title: tab.title,
            url: tab.url,
            spaceId: tab.spaceId,
            workspace: space?.root ?? null,
            active: activeBrowserId === tab.id,
            spaceActive: currentSpaceId === tab.spaceId,
            automationTarget: activeBrowserTabIds[tab.spaceId] === tab.id,
            automationActive: automationMethod !== null,
            automationMethod,
            loading: tab.loading === true,
            pendingUrl: null,
            ...(externalPageGone(tab, space?.root ?? null) && {
              pageGone: true,
            }),
            // Restored and not loaded yet: listed, so an agent can see and
            // close it (round 60: such tabs came into the list one per close).
            ...(tab.cold === true && { cold: true }),
          },
        ];
      });
      // Terminal, editor and agent tabs decide whether a newly opened browser
      // tab lands in front of the user or behind them, and they are invisible
      // to every browser tool -- so the placement looked arbitrary from the
      // outside. Report how many of them the active space holds.
      const otherTabs = tabsRef.current.filter(
        (tab) => tab.kind !== "browser" && tab.spaceId === currentSpaceId,
      ).length;
      void replyToAnbo(requestId, {
        activeTabId: activeBrowserId,
        activeSpaceId: currentSpaceId,
        otherTabs,
        tabs: metadata,
      });
    });
  }, [activeBrowserTabIds]);

  useEffect(() => {
    let servicePromise:
      | Promise<{
          handle: (
            request: AgentAutomationRequest,
          ) => Promise<AgentAutomationResponse>;
          dispose: () => void;
        }>
      | undefined;
    const getService = () => {
      servicePromise ??= Promise.all([
        import("@/modules/agents/lib/agentAutomation"),
        import("@/modules/terminal/lib/terminalAutomation"),
      ]).then(
        ([
          { createAgentAutomationService },
          { createTerminalAutomationService },
        ]) => {
          const shared = {
            getTabs: () => tabsRef.current,
            getSpaces: () => useSpaces.getState().spaces,
            getSessions: () => useAgentStore.getState().sessions,
            getActiveTabId: () => activeIdRef.current,
            getBuffer: (leafId: number) => readTerminalBuffer(leafId, 400),
            getHistory: (leafId: number) => readTerminalBuffer(leafId, 10_000),
            getScreen: (leafId: number) => readTerminalScreen(leafId),
            write: writeToSession,
          };
          // A terminal agent_spawn made is the spawner's to close once its CLI
          // has ended, as a terminal_open one is.
          const openedTerminals = new Set<string>();
          // Until its agent has ended, an agent_spawn terminal is that agent's.
          const spawnedTerminals = new Map<string, boolean>();
          const agentService = createAgentAutomationService({
            ...shared,
            openedTerminals,
            spawnedTerminals,
            getShellState: getTerminalSessionState,
            discardSpawn: (tabId) => closeTabUnasked(tabId),
            lastReply: (session) =>
              invoke<string | null>("anbo_agent_last_reply", session),
            makeRoom: makeRoomToType,
            prepare: prepareTerminalAutomationSession,
            unpreparedReason: terminalAutomationRefusal,
            subscribeInput: subscribeTerminalInput,
            warm: (tabId) => warmTabRef.current(tabId),
            getResumeStatus: () => useAgentResumeStatus.getState().status,
            spawn: async (workspace, agent, options) => {
              const space = useSpaces
                .getState()
                .spaces.find(
                  (candidate) =>
                    candidate.id === workspace.id &&
                    candidate.root === workspace.root,
                );
              if (!space?.root) return null;
              const preferences = usePreferencesStore.getState();
              const request = configuredAgentLaunchRequest(
                agent,
                preferences.agentLaunchCommands,
                preferences.customCliAgents,
              );
              if (!request) return null;
              // A spawned Codex starts without its update question (R66-1).
              const launched = await launchAgentGroupAtRef.current(
                {
                  ...request,
                  command: spawnedAgentCommand(request.command),
                  ...(options?.worktree && { worktree: true }),
                },
                {
                  spaceId: space.id,
                  root: space.root,
                  cwd: space.root,
                  workspace: space.env,
                  activate: "if-empty",
                },
              );
              if (!launched) return null;
              const tabId = launched.tabIds[0];
              const leafId = launched.leafIds[0];
              return {
                agentId: agentIdFor(request.agent, request.agent, tabId),
                cli: request.agent,
                tabId,
                leafId,
                spaceId: space.id,
                workspace: space.root,
                activated: launched.activated,
                ...(launched.worktrees?.[0] && {
                  worktree: {
                    path: launched.worktrees[0].path,
                    branch: launched.worktrees[0].branch,
                  },
                }),
              };
            },
            subscribeSessions: (listener) =>
              useAgentStore.subscribe((state, previous) =>
                listener(state.sessions, previous.sessions),
              ),
          });
          const terminalService = createTerminalAutomationService({
            ...shared,
            openedTerminals,
            spawnedTerminals,
            getLayout: readTerminalLayout,
            getSessionState: getTerminalSessionState,
            hasForegroundProcess: leafHasForegroundProcess,
            foregroundProcesses: leafForegroundProcesses,
            prepare: prepareTerminalAutomationSession,
            unpreparedReason: terminalAutomationRefusal,
            hasLiveBuffer: terminalHasLiveBuffer,
            warm: (tabId) => warmTabRef.current(tabId),
            retryStart: retryShellStart,
            logWarning: (message) => {
              void warn(message).catch(() => {});
            },
            open: (workspace, title) => {
              const placement = automationTabSelection.placement(
                workspace.id,
                useSpaces.getState().activeId,
                tabsRef.current,
              );
              const opened = newTabInSpace(workspace.id, workspace.root, {
                title,
                warm: true,
              });
              automationTabSelection.created(
                workspace.id,
                opened.tabId,
                placement,
              );
              const activated = placement === "visible-first-tab";
              if (activated) setActiveId(opened.tabId);
              return { ...opened, activated };
            },
            close: (tabId, leafId, endingAgent = false) => {
              const tab = tabsRef.current.find(
                (candidate) => candidate.id === tabId,
              );
              // An agent CLI started in a terminal_open terminal makes it an
              // agent tab, which its opener may close once the CLI has ended,
              // or by force while an agent_spawn one runs (R66-1).
              if (
                tab?.kind !== "terminal" ||
                tab.private ||
                (!endingAgent &&
                  useAgentStore.getState().sessions[leafId] !== undefined) ||
                tab.activeLeafId !== leafId ||
                leafIds(tab.paneTree).length !== 1
              ) {
                return false;
              }
              closeTabUnasked(tabId);
              automationTabSelection.closed(tabId);
              return true;
            },
          });
          return {
            handle: (request) =>
              request.method.startsWith("schedule_")
                ? import("@/modules/schedule/scheduleAutomation").then(
                    (module) => module.handleScheduleRequest(request),
                  )
                : request.method.startsWith("terminal_")
                  ? terminalService.handle(
                      request.method as TerminalAutomationMethod,
                      request.params,
                      request.deadline,
                    )
                  : agentService.handle(request),
            dispose: () => agentService.dispose(),
          };
        },
      );
      return servicePromise;
    };
    setAgentRequestHandler((payload) => {
      void getService()
        // The caller stopped waiting before Anbo got to the request.
        .then((service) =>
          pastDeadline(payload.deadline)
            ? lateRequest("start it")
            : service.handle(payload),
        )
        .then((response) => replyToAnbo(payload.requestId, response))
        .catch((caught: unknown) =>
          replyToAnbo(payload.requestId, {
            error: {
              code: "internal",
              message:
                caught instanceof Error
                  ? caught.message
                  : "agent request failed unexpectedly",
            },
          }),
        );
    });
    setTerminalAutomationHandler((method, params) =>
      getService().then((service) =>
        service.handle({
          requestId: `panel-${Date.now()}`,
          method,
          params,
        }),
      ),
    );
    return () => {
      setTerminalAutomationHandler(null);
      void servicePromise?.then((service) => service.dispose());
    };
  }, [automationTabSelection, closeTabUnasked, newTabInSpace, setActiveId]);

  const splitActiveTabInDockview = useStableCallback(
    (position: "right" | "bottom") => {
      const source = tabsRef.current.find(
        (tab) => tab.id === activeIdRef.current,
      );
      if (source?.kind !== "terminal") return;
      const tabId = newTab(inheritedCwdForNewTab());
      setDockviewExternalSplits((splits) => [
        ...splits.slice(-99),
        {
          tabId,
          referenceTabId: source.id,
          position,
          spaceId: source.spaceId,
          revision: ++dockviewSplitRevision.current,
        },
      ]);
    },
  );

  const livePaneBounds = useCallback((tabId: number): PaneBounds[] => {
    const tab = document.querySelector<HTMLElement>(
      `[data-terminal-tab="${tabId}"]`,
    );
    if (!tab) return [];
    return [...tab.querySelectorAll<HTMLElement>("[data-pane-leaf]")].flatMap(
      (element) => {
        const id = Number(element.dataset.paneLeaf);
        if (!Number.isFinite(id)) return [];
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return [{ id, left, right, top, bottom }];
      },
    );
  }, []);

  const swapActivePane = useStableCallback(
    (direction: "left" | "right" | "up" | "down") => {
      swapActivePaneInDirection(activeId, direction, livePaneBounds(activeId));
    },
  );

  const handleCloseTabOrPane = useStableCallback(() => {
    const t = tabsRef.current.find((x) => x.id === activeId);
    if (t?.kind === "terminal" && leafIds(t.paneTree).length > 1) {
      void handleClosePane(activeId, t.activeLeafId);
      return;
    }
    void handleClose(activeId);
  });

  const [zenMode, setZenMode] = useState(false);
  // Tabs not visible in the dock render over the content box of the group
  // they come forward in (the active group, or a tidy layout's browser panel
  // for browser tabs), at the size they will have once shown, so nothing
  // resizes as one comes forward.
  const {
    area: backgroundArea,
    browserArea: backgroundBrowserArea,
    containerRef: dockAreaRef,
    remeasure: measureBackgroundArea,
  } = useDockContentArea();
  // The workspace the hidden host was last measured for. A dock loading
  // another workspace still hands the host the box of the one shown before,
  // so until it settles the workspace in view takes its saved boxes too.
  const [hostSpaceId, setHostSpaceId] = useState<string | null>(null);
  // A hidden browser tab of a workspace not in view comes forward in that
  // workspace's own dock, so it lays its page out at the box the workspace's
  // saved layout gives it, not at the box of the workspace in view.
  const backgroundPaneStyles = useMemo(() => {
    const shown = activeSpaceId ?? DEFAULT_SPACE_ID;
    const styles = new Map<number, CSSProperties>();
    const areas = savedBackgroundAreas({
      hidden: backgroundBrowserTabs,
      tabs,
      followingSpaceId: hostSpaceId === shown ? shown : null,
      sideOf: (spaceId) =>
        browserPanelSide(
          spaceEnvironments.find((space) => space.id === spaceId)?.layout,
        ),
      layoutOf: (spaceId, spaceTabs) =>
        readWorkspaceDockviewLayout(workspaceLayoutStorage, spaceId, spaceTabs),
    });
    const strip = zenMode ? 0 : DOCK_TAB_STRIP_PX;
    for (const [id, area] of areas) {
      styles.set(id, groupContentStyle(area, backgroundBrowserArea, strip));
    }
    return styles;
  }, [
    backgroundBrowserTabs,
    tabs,
    activeSpaceId,
    hostSpaceId,
    spaceEnvironments,
    backgroundBrowserArea,
    zenMode,
  ]);
  const handleDockLayoutSettled = useStableCallback(() => {
    refitVisibleTerminalSlots();
    measureBackgroundArea();
    setHostSpaceId(useSpaces.getState().activeId ?? DEFAULT_SPACE_ID);
  });

  // Focus an agent's tab, switching to its space first so the header and tab
  // strip don't end up showing a different space than the focused pane.
  const activateAgentTarget = useStableCallback(
    (tabId: number, leafId: number) => {
      const tab = tabsRef.current.find((candidate) => candidate.id === tabId);
      if (tab?.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
        return;
      }
      const currentSpaceId = useSpaces.getState().activeId;
      warmTab(tabId);
      focusPane(tabId, leafId);
      setActiveId(tabId);
      if (tab.spaceId !== currentSpaceId) {
        pendingAgentTargetRef.current = {
          spaceId: tab.spaceId,
          tabId,
          leafId,
        };
        useSpaces.getState().setActive(tab.spaceId);
        return;
      }
      focusAgentTerminal(leafId);
    },
  );

  // This page in the window of Anbo on another computer (round 217): that
  // window's sidebar says which workspace or agent to show.
  useEffect(() => {
    if (!__ANBO_REMOTE__ || !spacesHydrated) return;
    let stop: (() => void) | undefined;
    let live = true;
    void import("@/remote/embed").then((embed) => {
      if (!live || !embed.framed) return;
      stop = embed.onParentOpens(({ spaceId, tabId, leafId }) => {
        if (tabId !== undefined && leafId !== undefined)
          activateAgentTarget(tabId, leafId);
        else if (useSpaces.getState().spaces.some((s) => s.id === spaceId))
          useSpaces.getState().setActive(spaceId);
      });
      embed.tellParent("anbo:ready");
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [spacesHydrated, activateAgentTarget]);

  // Thread actions (round 174): open an earlier session, fork, restart,
  // archive. Each goes through the CLI's own resume or fork, wired as a launch
  // from the launcher is (MCP, statusline, account folder).
  const threadLeaf = useStableCallback((leafId: number) => {
    for (const tab of tabsRef.current) {
      if (tab.kind !== "terminal") continue;
      const leaf = collectAgentResumeLeaves(tab.paneTree).find(
        (candidate) => candidate.id === leafId,
      );
      if (!leaf) continue;
      if (!threadAgent(leaf.resume)) return null;
      const { agent } = leaf.resume;
      const sessionId = leaf.resume.sessionId ?? leaf.resume.pastSessionId;
      return { tab, leaf, agent, sessionId } as const;
    }
    return null;
  });
  const resumeThreadLeaf = useStableCallback((leafId: number) => {
    const found = threadLeaf(leafId);
    if (!found?.sessionId) return false;
    agentExitResumeGuardRef.current.cancel(leafId);
    resumedAgentLeavesRef.current.delete(leafId);
    armAgentResume(leafId, found.sessionId);
    return true;
  });
  const openThreadSession = useStableCallback(
    (session: PastSessionRef, options?: { fork?: boolean }) => {
      if (!options?.fork) {
        // Already open: go to it; open but its CLI quit: resume it there.
        for (const tab of tabsRef.current) {
          if (tab.kind !== "terminal") continue;
          for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
            if (leaf.resume.agent !== session.agent) continue;
            if (leaf.resume.sessionId === session.sessionId) {
              activateAgentTarget(tab.id, leaf.id);
              return;
            }
            if (
              leaf.resume.pastSessionId === session.sessionId &&
              !useAgentStore.getState().sessions[leaf.id]
            ) {
              activateAgentTarget(tab.id, leaf.id);
              resumeThreadLeaf(leaf.id);
              return;
            }
          }
        }
      }
      const preferences = usePreferencesStore.getState();
      // A session kept in another account's folder opens with the launcher
      // of that account.
      const launcherId = session.accountDir
        ? preferences.customCliAgents.find(
            (agent) =>
              agent.accountDir === session.accountDir &&
              launcherResumeAgent(agent) === session.agent,
          )?.id
        : session.agent;
      const request = launcherId
        ? configuredAgentLaunchRequest(
            launcherId,
            preferences.agentLaunchCommands,
            preferences.customCliAgents,
          )
        : null;
      if (!request) {
        toast.error("No launcher for this session", {
          description: session.accountDir
            ? "Add a launcher for that account folder in Settings first."
            : `Anbo has no ${session.agent} launcher.`,
        });
        return;
      }
      const spaceId = activeSpaceId ?? DEFAULT_SPACE_ID;
      void launchAgentGroupAt(
        {
          ...request,
          instances: 1,
          ...(options?.fork
            ? { forkSessionId: session.sessionId }
            : { resumeSessionId: session.sessionId }),
        },
        {
          spaceId,
          root: activeSpaceRoot,
          cwd: activeSpaceRoot ?? inheritedCwdForNewTab(),
          workspace: workspaceForSpace(spaceId),
          activate: true,
        },
      ).catch(() => {});
    },
  );
  const forkThread = useStableCallback(
    async (leafId: number, options?: { before?: string; skip?: number }) => {
      const found = threadLeaf(leafId);
      // A fork that has not written its own session yet forks its origin.
      const sessionId = found?.sessionId ?? found?.leaf.resume.forkedFrom;
      if (!found || !sessionId) {
        toast.error("Nothing to fork yet", {
          description: "This thread has no saved conversation yet.",
        });
        return;
      }
      const { tab, leaf } = found;
      const spaceId = tab.spaceId ?? DEFAULT_SPACE_ID;
      const space = spaceEnvironments.find(
        (candidate) => candidate.id === spaceId,
      );
      const launched = await launchAgentGroupAt(
        {
          agent: tab.agent?.launcherId ?? found.agent,
          command: leaf.resume.command,
          instances: 1,
          forkSessionId: sessionId,
        },
        {
          spaceId,
          root: space?.root ?? null,
          cwd: leaf.cwd ?? tab.cwd ?? space?.root ?? undefined,
          workspace: workspaceForSpace(spaceId),
          activate: true,
        },
      ).catch(() => null);
      const forkLeaf = launched?.leafIds[0];
      if (
        !options?.before ||
        found.agent !== "claude" ||
        forkLeaf === undefined
      )
        return;
      // Fork from an earlier answer: once the fork's Claude waits for input,
      // its own /rewind takes it back to before the prompt after that answer.
      const { inputIsEmpty, rewindClaude } = await import(
        "@/modules/agents/chat/claudeRewind"
      );
      const readyBy = Date.now() + 45_000;
      while (Date.now() < readyBy) {
        const session = useAgentStore.getState().sessions[forkLeaf];
        if (session && session.status !== "working" && inputIsEmpty(forkLeaf))
          break;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      const rewoundAt = Date.now();
      const result = await rewindClaude(forkLeaf, options.before, {
        skip: options.skip ?? 0,
      });
      if (result === "ok") {
        // The rewind writes the fork's own session: look for it now, among
        // files written since, before another new pane in this folder can.
        rearmAgentResume(forkLeaf, "claude", rewoundAt - 1_000);
        handleAgentSettled(forkLeaf);
      } else {
        toast.error("The fork holds the whole conversation", {
          description:
            "Claude's /rewind did not reach that answer. Use /rewind in the fork's terminal to go back.",
        });
      }
    },
  );
  // Looks once for the session the pane's agent went on in after `before`, and
  // gives it to the pane. False: not yet; the pane still has `before`.
  const takeSessionAfter = useStableCallback(
    async (
      leafId: number,
      before: string,
      command: "anbo_find_agent_session" | "anbo_moved_agent_session",
      sinceTs: number,
    ): Promise<boolean> => {
      const found = threadLeaf(leafId);
      const ptyId = ptyIdForLeaf(leafId);
      if (!found || ptyId === null || found.leaf.resume.sessionId !== before)
        return true;
      const { tab, leaf, agent } = found;
      const spaceId = tab.spaceId ?? DEFAULT_SPACE_ID;
      const cwd =
        leaf.cwd ??
        tab.cwd ??
        spaceEnvironments.find((space) => space.id === spaceId)?.root;
      if (!cwd) return true;
      const claimed = new Set<string>([before]);
      for (const other of tabsRef.current) {
        if (other.kind !== "terminal") continue;
        for (const each of collectAgentResumeLeaves(other.paneTree)) {
          if (each.resume.agent === agent && each.resume.sessionId)
            claimed.add(each.resume.sessionId);
        }
      }
      const sessionId = await invoke<string | null>(command, {
        agent,
        cwd,
        current: before,
        sinceTs,
        claimed: [...claimed],
        workspace: workspaceForSpace(spaceId),
        ptyId,
        accountDir: leaf.resume.accountDir ?? null,
      }).catch(() => null);
      if (threadLeaf(leafId)?.leaf.resume.sessionId !== before) return true;
      if (!sessionId) return false;
      pinAgentResumeSession(leafId, sessionId, sessionBindingOf(agent));
      // Its thread may be out of sight: the session before stays above.
      void import("@/modules/agents/chat/freshSession").then((module) =>
        module.useFreshSessions.getState().moved(leafId, before),
      );
      return true;
    },
  );
  // After /clear (Codex: /new) the CLI writes a new session file in the same
  // folder: the pane takes it, never the one it had nor one another pane holds.
  const followFreshSession = useStableCallback(
    async (leafId: number, since: number) => {
      const before = threadLeaf(leafId)?.leaf.resume.sessionId;
      if (!before) return;
      // Codex writes its new session only with the first message after /new.
      const until = Date.now() + 45_000;
      while (
        !(await takeSessionAfter(
          leafId,
          before,
          "anbo_find_agent_session",
          Math.max(0, since - 1_000),
        )) &&
        Date.now() < until
      )
        await new Promise((resolve) => setTimeout(resolve, 1_000));
    },
  );
  // The same typed straight into the agent's terminal: seen as a turn ends.
  // OpenCode names a session only after its first answer, so it is asked twice.
  const followMovedSession = useStableCallback(
    async (leafId: number, turnStartedAt: number) => {
      const found = threadLeaf(leafId);
      const before = found?.leaf.resume.sessionId;
      if (!before) return;
      const take = () =>
        takeSessionAfter(
          leafId,
          before,
          "anbo_moved_agent_session",
          turnStartedAt,
        );
      if ((await take()) || found.agent !== "opencode") return;
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      await take();
    },
  );
  const sendToModels = useStableCallback(
    async (leafId: number, message: string, models: string[]) => {
      const found = threadLeaf(leafId);
      if (found?.agent !== "claude") return;
      const { tab, leaf } = found;
      const spaceId = tab.spaceId ?? DEFAULT_SPACE_ID;
      const space = spaceEnvironments.find(
        (candidate) => candidate.id === spaceId,
      );
      const base = leaf.resume.command.replace(/\s--model\s+\S+/g, "");
      const { inputIsEmpty } = await import(
        "@/modules/agents/chat/claudeRewind"
      );
      const { sendThreadMessage } = await import(
        "@/modules/agents/chat/threadInput"
      );
      for (const model of models.filter((value) => /^[\w.-]+$/.test(value))) {
        const launched = await launchAgentGroupAt(
          {
            agent: tab.agent?.launcherId ?? "claude",
            command: `${base} --model ${model}`,
            instances: 1,
            worktree: true,
          },
          {
            spaceId,
            root: space?.root ?? null,
            cwd: leaf.cwd ?? tab.cwd ?? space?.root ?? undefined,
            workspace: workspaceForSpace(spaceId),
            activate: false,
          },
        ).catch(() => null);
        const newLeaf = launched?.leafIds[0];
        if (newLeaf === undefined) {
          toast.error(`Could not start Claude on ${model}`);
          continue;
        }
        void (async () => {
          let readyBy = Date.now() + 90_000;
          while (Date.now() < readyBy) {
            const session = useAgentStore.getState().sessions[newLeaf];
            // A new worktree is a folder Claude may ask to trust first.
            if (session?.phase === "attention") readyBy = Date.now() + 90_000;
            if (
              session &&
              session.status !== "working" &&
              inputIsEmpty(newLeaf)
            )
              break;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          try {
            await sendThreadMessage(spaceId, newLeaf, message);
            const name =
              useAgentStore.getState().sessions[newLeaf]?.name ?? model;
            toast.success(`Sent to ${name} on ${model}`, {
              description: launched?.worktrees?.[0]
                ? `In worktree ${launched.worktrees[0].branch}`
                : undefined,
            });
          } catch (error) {
            toast.error(`The message did not reach Claude on ${model}`, {
              description: String(error),
            });
          }
        })();
      }
    },
  );
  const restartThread = useStableCallback(async (leafId: number) => {
    const found = threadLeaf(leafId);
    if (!found?.sessionId) {
      toast.error("Nothing to restart yet", {
        description: "This thread has no saved conversation yet.",
      });
      return;
    }
    const cli = found.agent === "codex" ? "Codex" : "Claude";
    const running = useAgentStore.getState().sessions[leafId];
    if (running) {
      // Loaded here: the thread's input helpers stay out of the first bundle.
      const { interruptAgent, sendThreadMessage } = await import(
        "@/modules/agents/chat/threadInput"
      );
      if (running.status === "working") {
        interruptAgent(leafId);
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      try {
        await sendThreadMessage(
          found.tab.spaceId ?? DEFAULT_SPACE_ID,
          leafId,
          found.agent === "codex" ? "/quit" : "/exit",
        );
      } catch (error) {
        toast.error(`Could not ask ${cli} to quit`, {
          description: String(error),
        });
        return;
      }
      const quitBy = Date.now() + 15_000;
      while (useAgentStore.getState().sessions[leafId]) {
        if (Date.now() > quitBy) {
          toast.error(`${cli} did not quit`, {
            description:
              "Stop it in its terminal, then choose Restart session again.",
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      // The shell prints its prompt again before the resume is typed.
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    resumeThreadLeaf(leafId);
  });
  // An archived thread is marked once its tab is really gone: a close the
  // user called off leaves it as it was.
  const archivingRef = useRef(
    new Map<number, { session: PastSessionRef; at: number }>(),
  );
  const archiveThread = useStableCallback((leafId: number) => {
    const found = threadLeaf(leafId);
    if (!found) return;
    // A fork with no session of its own has nothing to list: it just closes.
    if (!found.sessionId) {
      handleClose(found.tab.id);
      return;
    }
    archivingRef.current.set(found.tab.id, {
      session: {
        agent: found.agent,
        sessionId: found.sessionId,
        accountDir: found.leaf.resume.accountDir ?? null,
      },
      at: Date.now(),
    });
    handleClose(found.tab.id);
  });
  useEffect(() => {
    const live = new Set(tabs.map((tab) => tab.id));
    for (const [tabId, entry] of archivingRef.current) {
      if (live.has(tabId)) {
        if (Date.now() - entry.at > 120_000) archivingRef.current.delete(tabId);
        continue;
      }
      archivingRef.current.delete(tabId);
      const { session } = entry;
      const key = `${session.agent}:${session.sessionId}`;
      useThreadMeta.getState().setArchived(key, true);
      toast("Thread archived", {
        description: "It lists under Past sessions in the Agents view.",
        action: {
          label: "Undo",
          onClick: () => {
            useThreadMeta.getState().setArchived(key, false);
            openThreadSession(session);
          },
        },
      });
    }
  }, [tabs, openThreadSession]);
  useEffect(() => {
    registerThreadActions({
      openSession: openThreadSession,
      forkThread: (leafId, options) => void forkThread(leafId, options),
      // A device's own page asks Anbo's window, which holds the pane's session.
      restartThread: (leafId) =>
        void (__ANBO_REMOTE__
          ? remoteForward()?.("actions.restartThread", [leafId])
          : restartThread(leafId)),
      archiveThread,
      sendToModels: (leafId, message, models) =>
        void sendToModels(leafId, message, models),
      followFreshSession: (leafId, since) =>
        void (__ANBO_REMOTE__
          ? remoteForward()?.("actions.followFreshSession", [leafId, since])
          : followFreshSession(leafId, since)),
    });
    return () => registerThreadActions(null);
  }, [
    openThreadSession,
    forkThread,
    restartThread,
    archiveThread,
    sendToModels,
    followFreshSession,
  ]);
  // Remote access (round 180): what a paired device's page reads and starts.
  // The host that answers it loads only once a device connects or asks. A
  // device's own page (round 185) is no host.
  const spaceWorkRef = useRef({
    pause: (_: string): Promise<SpacePauseWork> => Promise.reject(),
    open: (_: string): Promise<SpaceOpenWork> => Promise.reject(),
  });
  useEffect(() => {
    if (__ANBO_REMOTE__) return;
    registerRemoteApp({
      tabs: () => tabsRef.current,
      warmTab,
      setTabs: (next) => {
        tabsRef.current = next;
        setTabs(next);
      },
      closeTab: closeTabUnasked,
      pauseSpace: pauseSpaceTabs,
      resumeSpace: resumeSpaceTabs,
      pauseWork: (id) => spaceWorkRef.current.pause(id),
      openWork: (id) => spaceWorkRef.current.open(id),
      removeSpace: (id) => {
        const next = useSpaces.getState().remove(id);
        if (next) removeTabsForSpace(id, next);
        else clearTabs();
      },
      launchGroup: (request, target) =>
        launchAgentGroupAtRef.current(request, target),
    });
    let host: Promise<typeof import("@/modules/remote/host")> | null = null;
    const load = () => {
      host ??= import("@/modules/remote/host");
      return host;
    };
    const stops = [
      listen<import("@/modules/remote/host").RemoteRequest>(
        "anbo://remote-request",
        (event) => void load().then((h) => h.handleRequest(event.payload)),
      ),
      listen<{ clients: Array<{ clientId: string }> }>(
        "anbo://remote-clients",
        (event) => void load().then((h) => h.clientsChanged(event.payload)),
      ),
      listen<{ deviceId: string }>(
        "anbo://remote-device-gone",
        (event) =>
          void load().then((h) => h.forgetDevice(event.payload.deviceId)),
      ),
      listen<{ count: number }>(
        "anbo://remote-watchers",
        (event) =>
          void import("@/modules/computers/publish").then((p) =>
            p.watchersChanged(event.payload.count),
          ),
      ),
    ];
    // The web server was up first: it names the pages that came before this
    // window listened, and passes on what they asked meanwhile.
    void Promise.all(stops)
      .then(() => invoke("remote_window_ready"))
      .catch(() => {});
    return () => {
      registerRemoteApp(null);
      for (const stop of stops) void stop.then((unlisten) => unlisten());
    };
  }, [
    removeTabsForSpace,
    clearTabs,
    setTabs,
    warmTab,
    closeTabUnasked,
    pauseSpaceTabs,
    resumeSpaceTabs,
  ]);
  // A connected page gets the tabs again when they change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tabs is the trigger
  useEffect(() => {
    remoteAppChanged();
  }, [tabs]);
  // Scheduled tasks (round 179): what the scheduler asks of the shell.
  useEffect(() => {
    const leafOf = (leafId: number) => {
      for (const tab of tabsRef.current) {
        if (tab.kind !== "terminal") continue;
        const leaf = collectAgentResumeLeaves(tab.paneTree).find(
          (candidate) => candidate.id === leafId,
        );
        if (leaf) return { tab, leaf };
      }
      return null;
    };
    registerScheduleActions({
      launch: async (task, { command, resumeSessionId }) => {
        const space = useSpaces
          .getState()
          .spaces.find((candidate) => candidate.id === task.spaceId);
        if (!space?.root) return null;
        if (resumeSessionId) {
          // Its pane is still open with the CLI ended, or restored and not
          // shown yet: bring the session back there, not in a second tab.
          for (const tab of tabsRef.current) {
            if (tab.kind !== "terminal") continue;
            for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
              if (
                leaf.resume.sessionId !== resumeSessionId &&
                leaf.resume.pastSessionId !== resumeSessionId
              ) {
                continue;
              }
              warmTab(tab.id);
              if (leaf.resume.sessionId !== resumeSessionId) {
                resumeThreadLeaf(leaf.id);
              }
              return { leafId: leaf.id, tabId: tab.id, spaceId: tab.spaceId };
            }
          }
        }
        const preferences = usePreferencesStore.getState();
        const request = configuredAgentLaunchRequest(
          task.agent,
          preferences.agentLaunchCommands,
          preferences.customCliAgents,
        );
        if (!request) return null;
        const launched = await launchAgentGroupAt(
          {
            ...request,
            command,
            instances: 1,
            ...(resumeSessionId
              ? { resumeSessionId }
              : { worktree: task.checkout === "worktree" }),
          },
          {
            spaceId: space.id,
            root: space.root,
            cwd: space.root,
            workspace: workspaceForSpace(space.id),
            activate: false,
          },
        ).catch(() => null);
        const leafId = launched?.leafIds[0];
        const tabId = launched?.tabIds[0];
        if (leafId === undefined || tabId === undefined) return null;
        return {
          leafId,
          tabId,
          spaceId: space.id,
          worktree: launched?.worktrees?.[0],
        };
      },
      findLeaf: (agent, sessionId) => {
        const sessions = useAgentStore.getState().sessions;
        for (const tab of tabsRef.current) {
          if (tab.kind !== "terminal") continue;
          for (const leaf of collectAgentResumeLeaves(tab.paneTree)) {
            if (
              leaf.resume.agent === agent &&
              leaf.resume.sessionId === sessionId &&
              sessions[leaf.id]
            ) {
              return leaf.id;
            }
          }
        }
        return null;
      },
      leafSession: (leafId) => {
        const found = leafOf(leafId);
        if (!found) return null;
        const { tab, leaf } = found;
        const space = useSpaces
          .getState()
          .spaces.find((candidate) => candidate.id === tab.spaceId);
        return {
          agent: leaf.resume.agent,
          launcher: tab.agent?.launcherId ?? null,
          name:
            tab.agent?.name ??
            useAgentStore.getState().sessions[leafId]?.name ??
            leaf.resume.agent,
          sessionId: leaf.resume.sessionId ?? null,
          cwd: tab.worktree?.path ?? leaf.cwd ?? space?.root ?? null,
          accountDir: leaf.resume.accountDir ?? null,
          spaceId: tab.spaceId,
        };
      },
      focus: (leafId) => {
        const found = leafOf(leafId);
        if (found) activateAgentTarget(found.tab.id, leafId);
      },
      space: (spaceId) => {
        const space = useSpaces
          .getState()
          .spaces.find((candidate) => candidate.id === spaceId);
        return space?.root
          ? { id: space.id, root: space.root, name: space.name }
          : null;
      },
      launcher: (agent) => {
        const preferences = usePreferencesStore.getState();
        const launcher = findAgentLauncher(agent, preferences.customCliAgents);
        const request = configuredAgentLaunchRequest(
          agent,
          preferences.agentLaunchCommands,
          preferences.customCliAgents,
        );
        if (!launcher || !request) return null;
        const family = launcherResumeAgent(launcher);
        return {
          command: request.command,
          kind:
            family === "claude"
              ? "claude"
              : family === "codex"
                ? "codex"
                : "other",
          label: launcher.label,
        };
      },
    });
    return () => registerScheduleActions(null);
  }, [
    launchAgentGroupAt,
    resumeThreadLeaf,
    activateAgentTarget,
    warmTab,
    workspaceForSpace,
  ]);
  const spaceThreads = useMemo<LeafThread[]>(
    () =>
      spaceTabs.flatMap((tab) => {
        if (tab.kind !== "terminal" || tab.private) return [];
        return collectAgentResumeLeaves(tab.paneTree).flatMap((leaf) => {
          if (!threadAgent(leaf.resume)) return [];
          const { agent } = leaf.resume;
          return [
            {
              leafId: leaf.id,
              tabId: tab.id,
              agent,
              name: tab.customTitle ?? tab.agent?.name ?? agent,
              sessionId:
                leaf.resume.sessionId ?? leaf.resume.pastSessionId ?? null,
              accountDir: leaf.resume.accountDir ?? null,
            },
          ];
        });
      }),
    [spaceTabs],
  );
  const threadAccountDirs = useMemo(
    () =>
      customCliAgents.flatMap((agent) =>
        agent.accountDir ? [agent.accountDir] : [],
      ),
    [customCliAgents],
  );
  const threadRoot =
    activeSpaceRoot &&
    workspaceForSpace(activeSpaceId ?? DEFAULT_SPACE_ID).kind === "local"
      ? activeSpaceRoot
      : null;

  // Alt+Enter in a thread: after sending, the next agent of this workspace
  // that waits for the user, else the one after it.
  useEffect(() => {
    const next = (event: Event) => {
      const from = (event as CustomEvent<{ leafId: number }>).detail?.leafId;
      const spaceId = useSpaces.getState().activeId;
      const tabIds = new Set(
        tabsRef.current
          .filter((tab) => tab.spaceId === spaceId)
          .map((tab) => tab.id),
      );
      const mine = Object.values(useAgentStore.getState().sessions)
        .filter((session) => tabIds.has(session.tabId))
        .sort((a, b) => a.startedAt - b.startedAt || a.leafId - b.leafId);
      const at = mine.findIndex((session) => session.leafId === from);
      const waiting = mine.find(
        (session) => session.leafId !== from && session.phase === "attention",
      );
      const target =
        waiting ?? (mine.length > 1 ? mine[(at + 1) % mine.length] : undefined);
      if (target && target.leafId !== from)
        activateAgentTarget(target.tabId, target.leafId);
    };
    window.addEventListener("anbo:thread-next", next);
    return () => window.removeEventListener("anbo:thread-next", next);
  }, [activateAgentTarget]);

  // Show a browser tab from the header's browser menu, switching to its space
  // first. The space switch keeps an active tab that already belongs to it.
  const showBrowserTab = useStableCallback((tabId: number) => {
    const tab = tabsRef.current.find((candidate) => candidate.id === tabId);
    if (tab?.kind !== "browser") return;
    warmTab(tabId);
    setActiveId(tabId);
    if (tab.spaceId !== useSpaces.getState().activeId)
      useSpaces.getState().setActive(tab.spaceId);
  });

  const shortcutHandlers = useMemo<ShortcutHandlers>(
    () => ({
      "commandPalette.open": () => openCommandPalette("commands"),
      "commandPalette.content": () => openCommandPalette("content"),
      "tab.new": openNewTab,
      "tab.newBlock": openNewBlockTab,
      "tab.newPrivate": openNewPrivateTab,
      "tab.newBrowser": () => openBrowserTab(""),
      "tab.newEditor": () => setNewEditorOpen(true),
      "tab.close": handleCloseTabOrPane,
      "tab.next": () => stepSwitcher(1),
      "tab.prev": () => stepSwitcher(-1),
      "tab.selectByIndex": (e) =>
        selectByIndex(
          parseInt(e.key, 10) - 1,
          activeSpaceId ?? DEFAULT_SPACE_ID,
        ),
      "space.next": () => cycleSpace(1),
      "space.prev": () => cycleSpace(-1),
      "space.overview": () => setSwitcherOpen(true),
      "usage.open": () => setUsageOpen(true),
      "pane.splitRight": () => splitActiveTabInDockview("right"),
      "pane.splitDown": () => splitActiveTabInDockview("bottom"),
      "pane.focusNext": () => focusNextPaneInTab(activeId, 1),
      "pane.focusPrev": () => focusNextPaneInTab(activeId, -1),
      "pane.swapLeft": () => swapActivePane("left"),
      "pane.swapRight": () => swapActivePane("right"),
      "pane.swapUp": () => swapActivePane("up"),
      "pane.swapDown": () => swapActivePane("down"),
      "pane.source": toggleSourceControl,
      "terminal.clear": () => {
        clearFocusedTerminal();
      },
      "terminal.toggleInput": toggleShellAiFocus,
      "blocks.prev": () => navigateFocusedBlocks(-1),
      "blocks.next": () => navigateFocusedBlocks(1),
      "search.focus": () => {
        // In an agent's thread, Ctrl+F finds in the thread, as in T3.
        const thread = document.activeElement?.closest("[data-agent-thread]");
        if (thread) {
          thread.dispatchEvent(new CustomEvent("anbo:thread-find"));
          return;
        }
        const editor = editorRefs.current.get(activeId);
        if (editor) editor.openSearch();
        else searchInlineRef.current?.focus();
      },
      "ai.toggle": togglePanelAndFocus,
      "ai.askSelection": askFromSelection,
      "agent.focusAttention": () => {
        const t = nextAttentionTarget();
        if (t) activateAgentTarget(t.tabId, t.leafId);
      },
      "settings.open": () => void openSettingsWindow(),
      "sidebar.toggle": toggleSidebar,
      "explorer.focus": toggleExplorerFocus,
      "view.zoomIn": zoomIn,
      "view.zoomOut": zoomOut,
      "view.zoomReset": zoomReset,
      "view.zenMode": () => setZenMode((v) => !v),
      "editor.undo": () => editorRefs.current.get(activeId)?.undo(),
      "editor.redo": () => editorRefs.current.get(activeId)?.redo(),
      "editor.aiComplete": () =>
        editorRefs.current.get(activeId)?.triggerAiComplete(),
      "editor.codeComplete": () =>
        editorRefs.current.get(activeId)?.triggerCodeComplete(),
    }),
    [
      activeId,
      openCommandPalette,
      stepSwitcher,
      cycleSpace,
      handleCloseTabOrPane,
      openNewTab,
      openNewBlockTab,
      openNewPrivateTab,
      openBrowserTab,
      activeSpaceId,
      selectByIndex,
      splitActiveTabInDockview,
      focusNextPaneInTab,
      swapActivePane,
      toggleSourceControl,
      togglePanelAndFocus,
      toggleShellAiFocus,
      askFromSelection,
      toggleSidebar,
      toggleExplorerFocus,
      zoomIn,
      zoomOut,
      zoomReset,
      activateAgentTarget,
    ],
  );

  const shortcutsDisabled = useStableCallback(
    (id: ShortcutId, e: KeyboardEvent) => {
      const terminalPaneCount =
        activeTab?.kind === "terminal"
          ? leafIds(activeTab.paneTree).length
          : null;
      if (shouldDisablePaneSwapShortcut(id, terminalPaneCount)) return true;
      // In an agent's thread these keys belong to the thread, as in T3:
      // Ctrl+1..9 picks a model while its menu is open, Ctrl+Shift+A opens
      // the permission menu.
      if (id === "tab.selectByIndex" || id === "agent.focusAttention") {
        const target =
          (e.target as HTMLElement | null) ?? document.activeElement;
        const thread = target?.closest?.("[data-agent-thread]");
        if (thread && id === "agent.focusAttention") return true;
        if (thread && target?.closest?.("[data-model-picker]")) return true;
      }
      if (
        id === "editor.undo" ||
        id === "editor.redo" ||
        id === "editor.aiComplete" ||
        id === "editor.codeComplete"
      ) {
        return activeTab?.kind !== "editor";
      }
      if (id === "ai.askSelection") {
        const target =
          (e.target as HTMLElement | null) ?? document.activeElement;
        const inTerminal = !!(target as HTMLElement | null)?.closest?.(
          ".xterm",
        );
        if (!inTerminal) return false;
        const sel = captureActiveSelection();
        return !sel || !sel.trim();
      }
      if (id === "terminal.clear") {
        // Only intercept ⌘K while a terminal is focused; elsewhere let the key
        // fall through (we never preventDefault when disabled).
        const target =
          (e.target as HTMLElement | null) ?? document.activeElement;
        return !(target as HTMLElement | null)?.closest?.(".xterm");
      }
      if (
        id === "terminal.toggleInput" ||
        id === "blocks.prev" ||
        id === "blocks.next"
      ) {
        return !(activeTab?.kind === "terminal" && activeTab.blocks === true);
      }
      if (id === "sidebar.toggle") {
        // Ctrl+B is also Claude Code's "run in background" key. While a terminal
        // is focused, let Ctrl+B reach the shell/Claude instead of toggling the
        // sidebar. Ctrl+Shift+B (second binding) still toggles it from anywhere.
        const target =
          (e.target as HTMLElement | null) ?? document.activeElement;
        const inTerminal = !!(target as HTMLElement | null)?.closest?.(
          ".xterm",
        );
        // Only defer the plain (no-shift) Ctrl/⌘+B binding; the Shift variant
        // is the always-on toggle and is never claimed by the terminal.
        return inTerminal && !e.shiftKey;
      }
      return false;
    },
  );

  useGlobalShortcuts(shortcutHandlers, { isDisabled: shortcutsDisabled });

  const registerTerminalHandle = useCallback(
    (leafId: number, h: TerminalPaneHandle | null) => {
      if (h) terminalRefs.current.set(leafId, h);
      else terminalRefs.current.delete(leafId);
    },
    [],
  );

  const registerEditorHandle = useStableCallback(
    (id: number, h: EditorPaneHandle | null) => {
      if (h) {
        editorRefs.current.set(id, h);
        const line = pendingGotoLine.current.get(id);
        if (line != null) {
          pendingGotoLine.current.delete(id);
          h.gotoLine(line);
        }
      } else {
        editorRefs.current.delete(id);
      }
      if (id === activeId) setActiveEditorHandleKey(searchObjectKey(h));
    },
  );

  const registerBrowserHandle = useCallback(
    (
      id: number,
      h: BrowserPaneHandle | null,
      previous?: BrowserPaneHandle | null,
    ) => {
      if (h) browserRefs.current.set(id, h);
      else if (!previous || browserRefs.current.get(id) === previous) {
        browserRefs.current.delete(id);
      }
    },
    [],
  );

  const handleBrowserUrl = useStableCallback((id: number, url: string) =>
    updateTab(id, { url, favicon: faviconUrlForPage(url) }),
  );

  const handleBrowserTitle = useStableCallback((id: number, title: string) =>
    updateTab(id, { title }),
  );

  const handleBrowserLoading = useStableCallback(
    (id: number, loading: boolean) => updateTab(id, { loading }),
  );

  const authorizedCwds = useRef(new Set<string>());
  const handleTerminalCwd = useStableCallback((leafId: number, cwd: string) => {
    setLeafCwd(leafId, cwd);
    if (cwd && !authorizedCwds.current.has(cwd)) {
      authorizedCwds.current.add(cwd);
      native.workspaceAuthorize(cwd).catch(() => {
        authorizedCwds.current.delete(cwd);
      });
    }
  });

  const handleFocusLeaf = useStableCallback((tabId: number, leafId: number) =>
    focusPane(tabId, leafId),
  );

  const onActivateAgent = useStableCallback((tabId: number, leafId: number) => {
    comeBack();
    activateAgentTarget(tabId, leafId);
  });

  const onActivateLocalAgent = useStableCallback(() => {
    openPanel();
    focusInput(null);
  });

  const handleLeafExit = useStableCallback((leafId: number, _code: number) => {
    const all = tabsRef.current;
    const tab = all.find(
      (t) => t.kind === "terminal" && hasLeaf(t.paneTree, leafId),
    );
    if (!tab || tab.kind !== "terminal") return;
    if (leafIds(tab.paneTree).length === 1) {
      if (all.length === 1) clearTabs();
      else closeTabUnasked(tab.id);
    } else {
      closePaneByLeaf(leafId);
    }
  });

  const handleEditorDirty = useStableCallback((id: number, dirty: boolean) =>
    updateTab(id, { dirty }),
  );

  const handleRenameTab = useStableCallback((id: number, title: string) =>
    updateTab(id, { customTitle: title.trim() }),
  );

  const searchTarget = useMemo<SearchTarget>(() => {
    if (isTerminalTab && activeLeafId !== null && activeSearchAddonKey !== null)
      return {
        kind: "terminal",
        leafId: activeLeafId,
        objectKey: activeSearchAddonKey,
      };
    if (isEditorTab && activeEditorHandleKey !== null)
      return {
        kind: "editor",
        tabId: activeId,
        objectKey: activeEditorHandleKey,
      };
    if (isGitHistoryTab && gitHistoryHandleKey !== null)
      return {
        kind: "git-history",
        tabId: activeId,
        objectKey: gitHistoryHandleKey,
      };
    return null;
  }, [
    isTerminalTab,
    isEditorTab,
    isGitHistoryTab,
    activeId,
    activeLeafId,
    activeSearchAddonKey,
    activeEditorHandleKey,
    gitHistoryHandleKey,
  ]);

  const activeCwd = activeTerminalLeafCwd ?? explorerRoot;

  const handleNewSpace = useStableCallback(() => {
    const { spaces, create, setActive } = useSpaces.getState();
    const meta = create(newSpaceDefaults(spaces.length + 1, workspaceEnv));
    setActiveSpaceForNewTabs(meta.id);
    setActive(meta.id);
    setSwitcherOpen(false);
    return meta.id;
  });

  const handlePickFolder = useStableCallback(
    async (dir: string, name: string) => {
      try {
        await authorizeWorkspaceRoot({
          path: dir,
          workspace: workspaceEnv,
          authorize: native.workspaceAuthorize,
          commit: (authorizedRoot) => {
            const { create, setActive } = useSpaces.getState();
            const meta = create({
              name,
              root: authorizedRoot,
              env: workspaceEnv,
            });
            setActiveSpaceForNewTabs(meta.id);
            setActive(meta.id);
            clearTabs();
            markBooted();
          },
        });
      } catch (error) {
        console.error("[anbo] workspace authorization failed:", error);
        toast.error("Could not open workspace", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  const handleUseHome = useStableCallback(() => {
    if (!home) return;
    const defaultName = home.replace(/\/+$/, "").split("/").pop() || "Home";
    void handlePickFolder(home, defaultName);
  });

  const handleConfigureActiveSpace = useCallback(
    async (dir: string, name: string) => {
      const { activeId, spaces, setRoot } = useSpaces.getState();
      if (!activeId) return;
      const target = spaces.find((space) => space.id === activeId);
      if (!target) return;
      try {
        await authorizeWorkspaceRoot({
          path: dir,
          workspace: target.env,
          authorize: native.workspaceAuthorize,
          commit: (authorizedRoot) => setRoot(activeId, authorizedRoot, name),
        });
      } catch (error) {
        console.error("[anbo] workspace authorization failed:", error);
        toast.error("Could not open workspace", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [],
  );

  const handleUseHomeForActiveSpace = useStableCallback(() => {
    if (!home) return;
    const defaultName = home.replace(/\/+$/, "").split("/").pop() || "Home";
    void handleConfigureActiveSpace(home, defaultName);
  });

  const spaceOpenWork = useCallback(
    async (id: string): Promise<SpaceOpenWork> => {
      const look = () => {
        const tabs = tabsRef.current.filter((tab) => tab.spaceId === id);
        const leaves = tabs.flatMap((tab) =>
          tab.kind === "terminal" ? leafIds(tab.paneTree) : [],
        );
        return { tabs, leaves, key: `${tabs.map((tab) => tab.id)}|${leaves}` };
      };
      const before = look();
      const busy = await Promise.all(
        before.leaves.map(leafHasForegroundProcess),
      );
      const now = look();
      return {
        busy: busy.filter(Boolean).length,
        unsaved: now.tabs.filter((tab) => tab.kind === "editor" && tab.dirty)
          .length,
        changed: now.key !== before.key,
      };
    },
    [],
  );

  const handleDeleteSpace = useStableCallback(async (id: string) => {
    const work = await spaceOpenWork(id);
    try {
      if (__ANBO_REMOTE__) {
        // Most of its terminals run on the computer alone (round 190).
        const there = (await remoteForward()?.("spaces.openWork", [
          id,
        ])) as SpaceOpenWork;
        work.busy = there.busy;
        work.unsaved += there.unsaved;
        work.changed ||= there.changed;
      }
      if (
        (work.unsaved > 0 || work.busy > 0 || work.changed) &&
        !window.confirm(
          `Delete this space? ${work.unsaved} unsaved editor(s) and ${work.busy} detected running terminal process(es) will be closed.`,
        )
      ) {
        return;
      }
      if (__ANBO_REMOTE__) await remoteForward()?.("spaces.remove", [id]);
    } catch (error) {
      toast.error("The workspace was not deleted", {
        description: String(error),
      });
      return;
    }
    const nextSpaceId = useSpaces.getState().remove(id);
    if (nextSpaceId) {
      removeTabsForSpace(id, nextSpaceId);
    } else {
      // That was the last workspace. There is nothing to fall back to, so
      // every tab goes and the landing page takes the window.
      clearTabs();
    }
  });

  const [pendingSpacePause, setPendingSpacePause] =
    useState<PendingSpacePause | null>(null);

  const collectSpacePauseWork = useCallback(
    async (spaceId: string): Promise<SpacePauseWork> => {
      if (__ANBO_REMOTE__) {
        return (await remoteForward()?.("spaces.pauseWork", [
          spaceId,
        ])) as SpacePauseWork;
      }
      const sessions = useAgentStore.getState().sessions;
      const agents: string[] = [];
      const shells: Array<{ tab: string; leafId: number }> = [];
      const pages: string[] = [];
      for (const tab of tabsRef.current) {
        if (tab.spaceId !== spaceId || tab.cold) continue;
        if (tab.kind === "terminal") {
          for (const leafId of leafIds(tab.paneTree)) {
            const session = sessions[leafId];
            if (!session) shells.push({ tab: labelFor(tab), leafId });
            else if (session.status === "working") agents.push(labelFor(tab));
          }
        } else if (
          tab.kind === "browser" &&
          !tab.external &&
          getBrowserAutomationActivity(tab.id) !== null
        ) {
          pages.push(labelFor(tab));
        }
      }
      const programs = (
        await Promise.all(
          shells.map(async ({ tab, leafId }) => {
            const running = await leafForegroundProcesses(leafId);
            const names = [
              ...new Set(
                running.map(({ name }) => name.replace(/\.exe$/i, "")),
              ),
            ];
            return names.length > 0 ? { tab, names } : null;
          }),
        )
      ).filter((entry) => entry !== null);
      return { agents, programs, pages };
    },
    [],
  );

  spaceWorkRef.current = { pause: collectSpacePauseWork, open: spaceOpenWork };

  const notPaused = (error: unknown) =>
    toast.error("The workspace was not paused", { description: String(error) });

  // The space in view keeps running: its tabs would only wake one by one.
  const pauseSpaceNow = useStableCallback((spaceId: string) => {
    if ((useSpaces.getState().activeId ?? DEFAULT_SPACE_ID) === spaceId) {
      return;
    }
    if (__ANBO_REMOTE__) {
      void remoteForward()?.("spaces.pause", [spaceId]).catch(notPaused);
      return;
    }
    pauseSpaceTabs(spaceId);
  });

  const handlePauseSpace = useStableCallback(async (spaceId: string) => {
    if ((useSpaces.getState().activeId ?? DEFAULT_SPACE_ID) === spaceId) {
      return;
    }
    let lines: string[];
    try {
      lines = spacePauseWorkLines(await collectSpacePauseWork(spaceId));
    } catch (error) {
      notPaused(error);
      return;
    }
    if (lines.length === 0) {
      pauseSpaceNow(spaceId);
      return;
    }
    const name =
      useSpaces.getState().spaces.find((space) => space.id === spaceId)?.name ??
      "this space";
    setSwitcherOpen(false);
    setPendingSpacePause({ spaceId, name, lines });
  });

  const handleResumeSpace = useStableCallback((spaceId: string) => {
    if (__ANBO_REMOTE__) {
      void remoteForward()?.("spaces.resume", [spaceId, true]).catch((error) =>
        toast.error("The workspace was not resumed", {
          description: String(error),
        }),
      );
      return;
    }
    resumeSpaceTabs(spaceId);
  });

  const confirmSpacePause = useStableCallback(() => {
    setPendingSpacePause(null);
    if (pendingSpacePause) pauseSpaceNow(pendingSpacePause.spaceId);
  });

  const handleMoveTab = useStableCallback(
    (tabId: number, targetSpaceId: string) => {
      if (moveTabToSpace(tabId, targetSpaceId)) {
        useSpaces.getState().setActive(targetSpaceId);
      }
    },
  );

  const handleReorderTab = useStableCallback(
    (tabId: number, targetTabId: number, edge: "top" | "bottom") => {
      const target = tabsRef.current.find((tab) => tab.id === targetTabId);
      if (!target) return;
      const followTargetSpace = reorderTab(tabId, targetTabId, edge);
      setDockviewExternalMoves((moves) => [
        ...moves.slice(-99),
        {
          tabId,
          targetTabId,
          placement: edge === "top" ? "before" : "after",
          spaceId: target.spaceId,
          revision: ++dockviewMoveRevision.current,
        },
      ]);
      if (followTargetSpace) {
        useSpaces.getState().setActive(target.spaceId);
      }
    },
  );

  const handleNewTabInSpace = useStableCallback((spaceId: string) => {
    const root = useSpaces
      .getState()
      .spaces.find((s) => s.id === spaceId)?.root;
    newTabInSpace(spaceId, root ?? undefined);
  });

  // A browser page took focus. Make its tab the active one so the group it
  // sits in is marked as the one being used; nothing else about the layout
  // changes.
  const handleBrowserActivate = useStableCallback((tabId: number) => {
    if (activeIdRef.current === tabId) return;
    setActiveId(tabId);
  });

  const jumpToTab = useStableCallback((tabId: number) => {
    const t = tabsRef.current.find((x) => x.id === tabId);
    if (!t) return;
    setActiveId(tabId);
    useSpaces.getState().setActive(t.spaceId);
    setSwitcherOpen(false);
  });

  const showUsageTarget = useStableCallback(
    (tabId: number, leafId?: number) => {
      setUsageOpen(false);
      if (leafId !== undefined) activateAgentTarget(tabId, leafId);
      else jumpToTab(tabId);
    },
  );

  const spaceSwitcher = (
    <SpaceSwitcher
      open={switcherOpen}
      onOpenChange={setSwitcherOpen}
      tabs={tabs}
      onNewSpace={() => void handleNewSpace()}
      onDeleteSpace={handleDeleteSpace}
      onNewTabInSpace={handleNewTabInSpace}
      onJumpTab={jumpToTab}
      onCloseTab={handleClose}
      onMoveTabToSpace={handleMoveTab}
      onReorderTab={handleReorderTab}
      onReorderSpaces={(ids) => useSpaces.getState().reorder(ids)}
      footer={<WorkspaceEnvSelector onSelect={handleWorkspaceChange} />}
    />
  );

  const commandPaletteItems = useMemo(
    () =>
      commandPaletteOpen
        ? createCommandItems({
            tabs,
            activeId,
            searchTarget,
            explorerRoot,
            home,
            openNewTab,
            openNewBlock: openNewBlockTab,
            openNewPrivate: openNewPrivateTab,
            openNewEditor: () => setNewEditorOpen(true),
            openNewBrowser: () => openBrowserTab(""),
            openGitGraph: openGitGraphFromContext,
            toggleSourceControl,
            closeActiveTabOrPane: handleCloseTabOrPane,
            splitPaneRight: () => splitActiveTabInDockview("right"),
            splitPaneDown: () => splitActiveTabInDockview("bottom"),
            focusSearch: () => searchInlineRef.current?.focus(),
            focusExplorerSearch: () => explorerRef.current?.focusSearch(),
            toggleSidebar,
            toggleAi: togglePanelAndFocus,
            askAiSelection: askFromSelection,
            openSettings: () => void openSettingsWindow(),
            openKeyboardShortcuts: () => void openSettingsWindow("shortcuts"),
            spaces: useSpaces.getState().spaces,
            activeSpaceId,
            openSpacesOverview: () => setSwitcherOpen(true),
            openUsage: () => setUsageOpen(true),
            openAgentUsage: () => setAgentUsageOpen(true),
            openScheduledTasks: () => openScheduledTasks(),
            newSpace: () => void handleNewSpace(),
            switchSpace: (id) => useSpaces.getState().setActive(id),
            layoutMode: activeSpaceLayout,
            setLayoutMode: setActiveSpaceLayout,
          })
        : [],
    [
      commandPaletteOpen,
      tabs,
      activeId,
      searchTarget,
      explorerRoot,
      home,
      openNewTab,
      openNewBlockTab,
      openNewPrivateTab,
      openBrowserTab,
      openGitGraphFromContext,
      toggleSourceControl,
      handleCloseTabOrPane,
      splitActiveTabInDockview,
      toggleSidebar,
      togglePanelAndFocus,
      askFromSelection,
      activeSpaceId,
      handleNewSpace,
      activeSpaceLayout,
      setActiveSpaceLayout,
    ],
  );

  const pendingGotoLine = useRef<Map<number, number>>(new Map());
  const openContentHit = useStableCallback((path: string, line: number) => {
    const id = openFileTab(path, true);
    if (id == null) return;
    const h = editorRefs.current.get(id);
    if (h) h.gotoLine(line);
    else pendingGotoLine.current.set(id, line);
  });

  // A file a thread names opens beside the thread, at its line when the
  // reply named one ("src/app.ts:42").
  useEffect(() => {
    if (!spacesHydrated) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ path: string; line: number | null; leaf: number | null }>(
      "anbo:open-thread-file",
      (e) => {
        const { path, line, leaf } = e.payload;
        if (typeof path !== "string" || !path) return;
        openNextBeside(path, typeof leaf === "number" ? leaf : null);
        if (typeof line === "number" && Number.isInteger(line) && line > 0) {
          openContentHit(path, line);
        } else {
          handleOpenFile(path, true);
        }
      },
    ).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleOpenFile, openContentHit, spacesHydrated]);

  // Ctrl+Alt+Shift+S: on while the setting is (round 178); the window in
  // front goes to the message of the thread written in last.
  const snapshotShortcut = usePreferencesStore((s) => s.snapshotShortcut);
  useEffect(() => {
    if (__ANBO_REMOTE__ || !spacesHydrated) return;
    void invoke("anbo_snapshot_shortcut", { enabled: snapshotShortcut }).catch(
      (error) => console.warn("snapshot shortcut:", error),
    );
  }, [snapshotShortcut, spacesHydrated]);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ id: number; title: string; app: string }>(
      "anbo:snapshot-window",
      (e) => {
        const target = useThreadTarget.getState().last;
        if (!target) {
          toast(
            "Open a thread and write in it first: the snapshot goes to its message.",
          );
          return;
        }
        const shown = e.payload.title || e.payload.app;
        void import("@/modules/agents/chat/windowSnapshot")
          .then((module) => module.snapshotWindow(e.payload))
          .then(
            (files) => {
              useThreadTarget.getState().deliver(target.leafId, files);
              toast.success(
                `Snapshot of ${shown} added to ${target.name}'s message`,
              );
            },
            (error) => toast.error(`Snapshot failed: ${String(error)}`),
          );
      },
    ).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Run on a command in a thread's reply: a new terminal beside the thread,
  // in its folder (round 178).
  useEffect(() => {
    if (!spacesHydrated) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ command: string; cwd: string | null; leaf: number | null }>(
      "anbo:run-in-terminal",
      (e) => {
        const { command, cwd, leaf } = e.payload;
        if (typeof command !== "string" || !command.trim()) return;
        const tabId = newTab(typeof cwd === "string" && cwd ? cwd : undefined);
        openNextBeside(`tab:${tabId}`, typeof leaf === "number" ? leaf : null);
        void (async () => {
          for (let tries = 0; tries < 40; tries++) {
            const tab = tabsRef.current.find((t) => t.id === tabId);
            if (tab?.kind === "terminal") {
              const lines = command.replace(/\r?\n$/, "").split(/\r?\n/);
              await writeToReadySession(
                tab.activeLeafId,
                `${lines.join("\r")}\r`,
              );
              return;
            }
            await new Promise((done) => setTimeout(done, 50));
          }
        })();
      },
    ).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [newTab, spacesHydrated]);

  useEffect(() => {
    setLspNavigator({ openFile: openContentHit });
    return () => setLspNavigator(null);
  }, [openContentHit]);

  const insertHistoryCommand = useMemo(
    () =>
      isTerminalTab && activeLeafId !== null
        ? (cmd: string) => {
            writeToSession(activeLeafId, cmd, "user");
            terminalRefs.current.get(activeLeafId)?.focus();
          }
        : null,
    [isTerminalTab, activeLeafId],
  );

  const captureVoiceTarget = useCallback((): VoiceTarget | null => {
    const domTarget = captureDomVoiceTarget();
    if (domTarget) return domTarget;

    const tab = tabsRef.current.find(
      (candidate) => candidate.id === activeIdRef.current,
    );
    if (!tab) return null;

    if (tab.kind === "terminal") {
      const leafId = tab.activeLeafId;
      const handle = terminalRefs.current.get(leafId);
      if (!handle) return null;
      const session = useAgentStore.getState().sessions[leafId];
      const label = session?.name || tab.agent?.name || tab.title || "Terminal";
      return {
        kind: "terminal",
        label,
        insert: (text) => {
          const current = tabsRef.current.find(
            (candidate) => candidate.id === activeIdRef.current,
          );
          if (
            current?.kind !== "terminal" ||
            current.id !== tab.id ||
            current.activeLeafId !== leafId
          ) {
            return failedVoiceInsert(
              "The active terminal changed while AnboVoice was listening.",
            );
          }
          const currentAgent = useAgentStore.getState().sessions[leafId];
          if (currentAgent?.status === "working") {
            return failedVoiceInsert(
              `${currentAgent.name} is still working. Wait for its input prompt before inserting voice text.`,
            );
          }
          if (!currentAgent && !current.agent) {
            const state = getTerminalSessionState(leafId);
            if (!state?.ready || state.shellExited || state.commandRunning) {
              return failedVoiceInsert(
                "The terminal is busy or no longer ready for input.",
              );
            }
          }
          if (!writeToSession(leafId, text, "user")) {
            return failedVoiceInsert("The terminal is no longer available.");
          }
          terminalRefs.current.get(leafId)?.focus();
          return successfulVoiceInsert();
        },
      };
    }

    if (tab.kind === "editor") {
      const insertion = editorRefs.current.get(tab.id)?.captureVoiceInsertion();
      if (!insertion) return null;
      return {
        kind: "editor",
        label: tab.title,
        insert: (text) => {
          if (activeIdRef.current !== tab.id) {
            return failedVoiceInsert(
              "The active editor changed while AnboVoice was listening.",
            );
          }
          return insertion(text)
            ? successfulVoiceInsert()
            : failedVoiceInsert(
                "The document changed while AnboVoice was listening.",
              );
        },
      };
    }

    if (tab.kind === "browser" && tab.url) {
      const handle = browserRefs.current.get(tab.id);
      if (!handle) return null;
      return {
        kind: "browser",
        label: tab.title || "Browser",
        insert: async (text) => {
          if (activeIdRef.current !== tab.id) {
            return failedVoiceInsert(
              "The active browser changed while AnboVoice was listening.",
            );
          }
          try {
            return (await handle.insertText(text))
              ? successfulVoiceInsert()
              : failedVoiceInsert(
                  "The browser no longer has an editable field selected.",
                );
          } catch (error) {
            return failedVoiceInsert(
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      };
    }

    return null;
  }, []);

  useAiLiveBridge({
    setLive,
    activeId,
    tabs,
    explorerRoot,
    launchCwd,
    home,
    openBrowserTab,
    closeTab: closeTabUnasked,
    showAiDiffTab,
    activeSpaceId: activeSpaceId ?? DEFAULT_SPACE_ID,
    activeBrowserTabIds,
    setActiveBrowserTabId,
    browserRefs,
    newAgentTab,
    terminalRefs,
    workspace: workspaceForSpace(activeSpaceId ?? DEFAULT_SPACE_ID),
  });

  const shell = (
    <ThemeProvider>
      <TooltipProvider>
        <div className="anbo-app-shell relative flex h-full flex-col overflow-hidden bg-background text-foreground">
          {showLanding ? (
            // The same zoom wrapper <main> carries, so the first-run page
            // follows the UI zoom setting like everything after it does.
            <div className="zoom-content flex min-h-0 flex-1 flex-col">
              <Suspense fallback={null}>
                <LandingPage
                  onPick={handlePickFolder}
                  onUseHome={handleUseHome}
                  home={home}
                  showWindowControls
                />
              </Suspense>
            </div>
          ) : (
            <>
              {!zenMode && (
                <Header
                  onToggleSidebar={toggleSidebar}
                  onOpenCommandPalette={() => openCommandPalette("commands")}
                  onActivateAgent={onActivateAgent}
                  onActivateLocalAgent={onActivateLocalAgent}
                  onOpenAgentUsage={() => setAgentUsageOpen(true)}
                  onOpenTaskManager={() => setUsageOpen(true)}
                  onOpenSettings={() => void openSettingsWindow()}
                  voiceVisible={voiceVisibility.visible}
                  onToggleVoice={toggleVoiceOrb}
                  spaceSwitcher={
                    away ? (
                      <Suspense fallback={null}>
                        <AwayTitle name={away.name} />
                      </Suspense>
                    ) : (
                      spaceSwitcher
                    )
                  }
                  away={away !== null}
                  searchTarget={searchTarget}
                  searchSource={searchSource}
                  searchRef={searchInlineRef}
                  workspaceRoot={activeSpaceRoot}
                  workspace={workspaceForSpace(
                    activeSpaceId ?? DEFAULT_SPACE_ID,
                  )}
                  onShowBrowserTab={showBrowserTab}
                  onCloseBrowserTab={closeTab}
                  onNewBrowserTab={newBlankBrowserTab}
                  onLaunchAgents={launchAgentGroup}
                  sidebarOpen={!sidebarCollapsed}
                  context={
                    away ? null : (
                      <HeaderContext
                        tab={activeTab ?? null}
                        root={activeSpaceRoot}
                        cwd={activeCwd}
                        filePath={activeFilePath ?? null}
                        home={home}
                        onCd={sendCd}
                      />
                    )
                  }
                  onToggleAi={togglePanelAndFocus}
                />
              )}

              <main className="zoom-content flex min-h-0 flex-1">
                <ResizablePanelGroup
                  orientation="horizontal"
                  className="min-h-0 min-w-0 flex-1"
                  onLayoutChanged={(_, { isUserInteraction }) => {
                    const width = sidebarRef.current?.getSize().inPixels ?? 0;
                    persistSidebarWidth(width, isUserInteraction);
                    const collapsed =
                      sidebarRef.current?.isCollapsed() ?? false;
                    persistSidebarCollapsed(collapsed, isUserInteraction);
                    syncSidebarCollapsed(collapsed);
                  }}
                >
                  <SidebarPanel
                    id="sidebar"
                    panelRef={sidebarRef}
                    groupResizeBehavior="preserve-pixel-size"
                    initialSize={sidebarInitialSize}
                    minSize={`${SIDEBAR_MIN_WIDTH}px`}
                    maxSize={`${SIDEBAR_MAX_WIDTH}px`}
                    collapsible
                    collapsedSize={0}
                  >
                    <div className="flex h-full min-h-0 flex-col border-r border-border/60 bg-card">
                      <SidebarTabs
                        activeView={sidebarView}
                        onSelectView={showSidebarView}
                        changedCount={sourceControl.changedCount}
                        agentsBadge={
                          <AgentsWaitingBadge tabIds={spaceTabIds} />
                        }
                      />
                      <div
                        key={sidebarView}
                        className="min-h-0 flex-1 anbo-panel-in"
                      >
                        {sidebarView === "agents" ? (
                          <AgentsPanel
                            tabIds={spaceTabIds}
                            threads={spaceThreads}
                            root={threadRoot}
                            accountDirs={threadAccountDirs}
                            activeLeafId={
                              activeTab?.kind === "terminal"
                                ? activeTab.activeLeafId
                                : null
                            }
                            visible={!sidebarCollapsed}
                            onActivate={onActivateAgent}
                            onLaunch={launchAgentGroup}
                          />
                        ) : sidebarView === "explorer" ? (
                          <FileExplorer
                            ref={explorerRef}
                            rootPath={explorerRoot}
                            gitStatus={
                              explorerGitDecorations
                                ? sourceControl.status
                                : null
                            }
                            activeFilePath={explorerActiveFilePath}
                            onOpenFile={handleOpenFile}
                            onOpenInBrowser={openFileInAnboBrowser}
                            onPathRenamed={handlePathRenamed}
                            onBeforePathRename={handleBeforePathRename}
                            onBeforePathDelete={handleBeforePathDelete}
                            onPathDeleted={handlePathDeleted}
                            onRevealInTerminal={cdInNewTab}
                            onAttachToAgent={handleAttachFileToAgent}
                            pathDropTarget={terminalPathDropTarget}
                          />
                        ) : (
                          <SourceControlPanel
                            open
                            sourceControl={sourceControl}
                            onOpenDiff={openGitDiffTab}
                            onOpenGitGraph={openGitGraphFromContext}
                            onOpenFile={handleOpenFile}
                            onNavigateToPath={cdInNewTab}
                          />
                        )}
                      </div>
                      <SidebarFooter
                        branch={sourceControl.status?.branch ?? null}
                        changedCount={sourceControl.changedCount}
                        onOpenChanges={() => showSidebarView("source-control")}
                        onOpenScheduledTasks={() => openScheduledTasks()}
                        onOpenAgentUsage={() => setAgentUsageOpen(true)}
                        onOpenTaskManager={() => setUsageOpen(true)}
                        onOpenSettings={() => void openSettingsWindow()}
                      />
                    </div>
                  </SidebarPanel>
                  <ResizableHandle withHandle />
                  {/* No default size here: this panel takes what the sidebar
                      leaves. With one of its own (it had 78%) the two did not
                      add up to the group, the panels library scaled both to
                      fill it, and a stored 304 px sidebar came up 324 px wide
                      in a 1920 px window. */}
                  <ResizablePanel id="workspace" minSize="30%">
                    <div className="flex h-full min-h-0 flex-col">
                      <div
                        ref={dockAreaRef}
                        className="relative min-h-0 flex-1"
                      >
                        {spacesHydrated ? (
                          <WorkspaceDockview
                            spaceId={activeSpaceId ?? DEFAULT_SPACE_ID}
                            tabs={spaceTabs}
                            activeId={activeId}
                            hideTabs={zenMode}
                            inert={workspaceCovered}
                            externalMoves={dockviewExternalMoves}
                            externalSplits={dockviewExternalSplits}
                            onLayoutSettled={handleDockLayoutSettled}
                            layoutMode={activeSpaceLayout}
                            onLayoutModeChange={setActiveSpaceLayout}
                            onSelect={setActiveId}
                            onRevealTab={revealTab}
                            onTabVisibilityChange={handleDockviewTabVisibility}
                            onNew={openNewTab}
                            onNewBlock={openNewBlockTab}
                            onNewPrivate={openNewPrivateTab}
                            onNewBrowser={() => openBrowserTab("")}
                            onNewEditor={() => setNewEditorOpen(true)}
                            onNewGitGraph={openGitGraphFromContext}
                            onLaunchAgents={launchAgentGroup}
                            onClose={handleClose}
                            onPin={pinTab}
                            onRename={handleRenameTab}
                            onReorder={reorderTabByGap}
                            onOverrideLanguage={setOverrideLanguage}
                            renderTab={(tab, visible) =>
                              staysAsleep(resumePending, tab) ? (
                                <SleepingTab
                                  title={labelFor(tab)}
                                  onOpen={() => setActiveId(tab.id)}
                                />
                              ) : (
                                <WorkspaceSurface
                                  tabs={[tab]}
                                  workspace={workspaceForSpace(tab.spaceId)}
                                  activeId={
                                    visible && !workspaceCovered ? tab.id : -1
                                  }
                                  activeTab={
                                    visible && !workspaceCovered
                                      ? tab
                                      : undefined
                                  }
                                  registerTerminalHandle={
                                    registerTerminalHandle
                                  }
                                  onSearchReady={handleSearchReady}
                                  onCwd={handleTerminalCwd}
                                  onExit={handleLeafExit}
                                  onFocusLeaf={handleFocusLeaf}
                                  registerEditorHandle={registerEditorHandle}
                                  onEditorDirtyChange={handleEditorDirty}
                                  onEditorCloseTab={handleClose}
                                  registerBrowserHandle={registerBrowserHandle}
                                  onBrowserUrlChange={handleBrowserUrl}
                                  onBrowserTitleChange={handleBrowserTitle}
                                  onBrowserLoadingChange={handleBrowserLoading}
                                  onBrowserActivate={handleBrowserActivate}
                                  getBrowserWorkspaceContext={
                                    browserWorkspaceContext
                                  }
                                  onAiDiffAccept={(id) =>
                                    respondToApproval(id, true)
                                  }
                                  onAiDiffReject={(id) =>
                                    respondToApproval(id, false)
                                  }
                                  onOpenCommitFile={openCommitFileDiffTab}
                                  onGitHistorySearchHandle={getGitHistoryHandleCallback(
                                    tab.id,
                                  )}
                                  onSetMarkdownView={setMarkdownView}
                                />
                              )
                            }
                          />
                        ) : null}
                        {spacesHydrated && backgroundBrowserTabs.length > 0 ? (
                          <div
                            className="invisible pointer-events-none absolute"
                            style={dockAreaStyle(backgroundBrowserArea)}
                            aria-hidden
                          >
                            <BrowserStack
                              tabs={backgroundBrowserTabs}
                              activeId={-1}
                              followSpaceId={activeSpaceId ?? DEFAULT_SPACE_ID}
                              paneStyles={backgroundPaneStyles}
                              registerHandle={registerBrowserHandle}
                              onUrlChange={handleBrowserUrl}
                              onTitleChange={handleBrowserTitle}
                              onLoadingChange={handleBrowserLoading}
                              getWorkspaceContext={browserWorkspaceContext}
                            />
                          </div>
                        ) : null}
                        {spacesHydrated && backgroundTerminalTabs.length > 0 ? (
                          <div
                            className="invisible pointer-events-none absolute"
                            style={dockAreaStyle(backgroundArea)}
                            aria-hidden
                          >
                            <TerminalStack
                              tabs={backgroundTerminalTabs}
                              activeId={-1}
                              registerHandle={registerTerminalHandle}
                              onSearchReady={handleSearchReady}
                              onCwd={handleTerminalCwd}
                              onExit={handleLeafExit}
                              onFocusLeaf={handleFocusLeaf}
                            />
                          </div>
                        ) : null}
                        {spacesHydrated && showWorkspaceWelcome ? (
                          <div className="absolute inset-0 z-10 bg-background">
                            <Suspense fallback={null}>
                              {activeSpaceRoot ? (
                                <WorkspaceWelcome
                                  name={activeSpaceName}
                                  folder={activeSpaceRoot}
                                  branch={sourceControl.status?.branch ?? null}
                                  ahead={sourceControl.ahead}
                                  behind={sourceControl.behind}
                                  changedCount={sourceControl.changedCount}
                                  onNew={() => newTab(activeSpaceRoot)}
                                  onNewBlock={() =>
                                    newBlockTab(activeSpaceRoot)
                                  }
                                  onNewPrivate={() =>
                                    newPrivateTab(activeSpaceRoot)
                                  }
                                  onNewBrowser={() => openBrowserTab("")}
                                  onNewEditor={() => setNewEditorOpen(true)}
                                  onNewGitGraph={openGitGraphFromContext}
                                  onLaunchAgents={launchAgentGroup}
                                />
                              ) : (
                                <LandingPage
                                  title={activeSpaceName ?? "New workspace"}
                                  description="Choose a folder for this workspace before opening tabs."
                                  onPick={handleConfigureActiveSpace}
                                  onUseHome={handleUseHomeForActiveSpace}
                                  home={home}
                                />
                              )}
                            </Suspense>
                          </div>
                        ) : null}
                        {resumeGateOpen && resumeGateSummary ? (
                          <div className="absolute inset-0 z-10 bg-background">
                            <ResumeGate
                              key={activeSpaceId ?? DEFAULT_SPACE_ID}
                              name={activeSpaceName ?? "this workspace"}
                              summary={resumeGateSummary}
                              backTo={previousSpaceName}
                              onResume={resumeActiveSpace}
                              onStartFresh={startActiveSpaceFresh}
                              onBack={backToPreviousSpace}
                            />
                          </div>
                        ) : null}
                        {ComputerFrame && away ? (
                          <Suspense fallback={null}>
                            <ComputerFrame key={away.id} away={away} />
                          </Suspense>
                        ) : null}
                      </div>

                      {showWorkspaceWelcome || workspaceCovered ? null : (
                        <WorkspaceInputBar
                          isBlockTab={isBlockTab}
                          activeLeafId={activeLeafId}
                          cwd={activeCwd}
                          home={home}
                        />
                      )}
                    </div>
                  </ResizablePanel>
                </ResizablePanelGroup>
                {/* Beside the group, not a panel of it: the group then sees
                    only its own width change, as at a window resize, and the
                    sidebar keeps its pixels. */}
                {panelOpen ? (
                  <AiPanelDock
                    cwd={isTerminalTab ? activeCwd : null}
                    home={home}
                    hasComposer={hasComposer}
                    onConnect={() => void openSettingsWindow("models")}
                  />
                ) : null}
              </main>

              {__ANBO_REMOTE__ ? (
                <MirroredAgentAlerts
                  tabs={tabs}
                  spaces={spaceEnvironments}
                  activeId={activeId}
                  onActivate={onActivateAgent}
                />
              ) : (
                <AgentNotificationsBridge
                  tabs={tabs}
                  spaces={spaceEnvironments}
                  activeId={activeId}
                  onActivate={onActivateAgent}
                  onStarted={handleAgentStarted}
                  onWorking={handleAgentWorking}
                  onSettled={handleAgentSettled}
                  onExit={handleAgentExited}
                />
              )}
              {__ANBO_REMOTE__ ? null : (
                <>
                  <WhisperRuntimeBridge />
                  <GlobalVoiceBridge configured={voiceConfigured} />
                </>
              )}
              <Toaster position="bottom-right" offset={TOAST_OFFSET} />
              <AnboVoice
                visible={voiceVisibility.visible && voiceConfigured}
                superseded={globalVoiceEnabled}
                onHide={() => voiceVisibility.setVisible(false)}
                captureTarget={captureVoiceTarget}
              />

              {hasComposer ? (
                <>
                  <AgentRunBridge
                    spaceId={activeSpaceId ?? DEFAULT_SPACE_ID}
                    pagesApart={browserPanelSide(activeSpaceLayout) !== null}
                    openAiDiffTab={openAiDiffTab}
                    closeAiDiffTab={closeAiDiffTab}
                  />
                  <LocalAgentNotificationsBridge
                    workspaceName={activeSpaceName ?? undefined}
                    workspaceNameOf={spaceNameOf}
                  />
                </>
              ) : null}

              {askPresence.mounted ? (
                <SelectionAskAi
                  state={askPresence.state}
                  x={askPopup?.x ?? 0}
                  y={askPopup?.y ?? 0}
                  onAsk={onAskFromSelection}
                  onDismiss={() => setAskPopup(null)}
                  threadName={selectionThread?.name}
                  onAddToThread={addSelectionToThread}
                />
              ) : null}

              {switcherState && (
                <TabSwitcherHud tabs={spaceTabs} state={switcherState} />
              )}

              <CommandPalette
                open={commandPaletteOpen}
                onOpenChange={setCommandPaletteOpen}
                initialMode={paletteInitialMode}
                commandItems={commandPaletteItems}
                workspaceRoot={explorerRoot}
                onOpenContentHit={openContentHit}
                insertCommand={insertHistoryCommand}
              />

              <NewEditorDialog
                open={newEditorOpen}
                onOpenChange={setNewEditorOpen}
                rootPath={explorerRoot ?? home}
                onCreated={(path) => openFileTab(path)}
              />

              <CloseDialogs
                tabs={tabs}
                pendingCloseTab={pendingCloseTab}
                onCancelClose={cancelClose}
                onConfirmClose={confirmClose}
                pendingTerminalCloseTab={pendingTerminalCloseTab}
                pendingTerminalCloseLeaf={pendingTerminalCloseLeaf}
                onCancelTerminalClose={cancelTerminalClose}
                onConfirmTerminalClose={confirmTerminalClose}
                pendingDeleteTabs={pendingDeleteTabs}
                onCancelDeleteClose={cancelDeleteClose}
                onConfirmDeleteClose={confirmDeleteClose}
                pendingIdleAgents={pendingIdleAgents}
                onCancelIdleAgentClose={cancelIdleAgentClose}
                onConfirmIdleAgentClose={confirmIdleAgentClose}
                pendingAppClose={pendingAppClose}
                onCancelAppClose={cancelAppClose}
                onConfirmAppClose={confirmAppClose}
              />
              {agentUsageOpen !== null ? (
                <Suspense fallback={null}>
                  <AgentUsageHistoryDialog
                    open={agentUsageOpen}
                    onOpenChange={setAgentUsageOpen}
                  />
                </Suspense>
              ) : null}
              <ScheduleHost />
              <UsageDialog
                open={usageOpen}
                onOpenChange={setUsageOpen}
                tabs={tabs}
                onShowTab={showUsageTarget}
                onPauseSpace={(id) => void handlePauseSpace(id)}
                onResumeSpace={handleResumeSpace}
              />
              <PauseSpaceDialog
                pending={pendingSpacePause}
                onCancel={() => setPendingSpacePause(null)}
                onConfirm={confirmSpacePause}
              />
            </>
          )}
        </div>
      </TooltipProvider>
    </ThemeProvider>
  );

  return <AiComposerProvider>{shell}</AiComposerProvider>;
}
