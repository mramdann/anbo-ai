import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { scrollSidewaysOnWheel } from "@/lib/wheelSideways";
import {
  isWindowPresentationBlocked,
  subscribeWindowPresentation,
} from "@/lib/windowPresentation";
import type { AgentLaunchRequest } from "@/modules/agents/lib/launcher";
import {
  ALL_LANGUAGES,
  EXPOSED_LANGUAGES,
} from "@/modules/editor/lib/languageDefinitions";
import { resolveDisplayName } from "@/modules/editor/lib/languageResolver";
import { fileIconUrl } from "@/modules/explorer/lib/iconResolver";
import {
  Cancel01Icon,
  FullScreenIcon,
  Globe02Icon,
  LayoutTwoColumnIcon,
  Minimize01Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  type DockviewApi,
  type DockviewGroupPanel,
  DockviewReact,
  type DockviewReadyEvent,
  type IDockviewGroupPanel,
  type IDockviewHeaderActionsProps,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type IWatermarkPanelProps,
} from "dockview-react";
import "dockview/dist/styles/dockview.css";
import { useAgentCallsign } from "@/modules/agents/lib/agentCallsign";
import { AgentIcon } from "@/modules/agents/lib/agentIcon";
import {
  browserTabEverDriven,
  getBrowserAutomationActivity,
  useBrowserAutomationActivity,
  useBrowserAutomationActor,
  useBrowserAutomationFocused,
  useBrowserAutomationState,
} from "@/modules/browser/automationActivity";
import { automationLabel } from "@/modules/browser/automationState";
import { BrowserAutomationIndicators } from "@/modules/browser/BrowserAutomationIndicators";
import { pointerTurnHeld } from "@/modules/browser/external/pointerTurn";
import { setNativeBrowserDragActive } from "@/modules/browser/nativeVisibility";
import {
  createContext,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  noteUserUsedBrowserTab,
  planBrowserTabShow,
  registerBrowserTabShow,
  subscribeUserUsedBrowserTab,
  usersPageAfterUse,
} from "./lib/browserTabShow";
import { BROWSER_PANEL_ATTRIBUTE } from "./lib/dockContentArea";
import { restoreDockviewLayout } from "./lib/dockviewRestore";
import { takeOpenBeside } from "./lib/openBeside";
import { labelFor } from "./lib/tabLabel";
import { countClippedTabs, formatClippedTabCount } from "./lib/tabOverflow";
import type { EditorTab, Tab } from "./lib/useTabs";
import {
  calculateLinearReorderGap,
  resolveWorkspaceDockviewEdgeZone,
  resolveWorkspaceDockviewHeaderTarget,
  type WorkspaceDockviewEdgeZone,
  workspaceDockviewEdgePreviewRect,
} from "./lib/workspaceDockviewDrag";
import {
  WORKSPACE_DOCKVIEW_COMPONENT,
  workspaceDockviewInsertionPosition,
  workspaceDockviewPanelId,
  workspaceTabsToDockviewLayout,
} from "./lib/workspaceDockviewLayout";
import {
  readWorkspaceDockviewLayout,
  registerWorkspaceLayoutFlusher,
  workspaceDockviewLayoutIdentities,
  writeWorkspaceDockviewLayout,
} from "./lib/workspaceDockviewPersistence";
import { workspaceLayoutStorage } from "./lib/workspaceLayoutStore";
import {
  BROWSER_PANEL_SHARE,
  browserPanelSide,
  isOnSide,
  keepsNeighborSpot,
  type PanelSide,
  pickBrowserGroup,
  type TidyGroup,
  tidyPlacement,
  WORKSPACE_LAYOUT_LABELS,
  WORKSPACE_LAYOUT_MODES,
  type WorkspaceLayoutMode,
} from "./lib/workspaceTidyLayout";
import { NewTabMenu } from "./NewTabMenu";
import { TabIcon } from "./TabIcon";
import "./WorkspaceDockview.css";
import { usePreferencesStore } from "@/modules/settings/preferences";

export type WorkspaceDockviewProps = {
  spaceId: string;
  tabs: Tab[];
  activeId: number;
  onSelect: (id: number) => void;
  onRevealTab: (id: number) => void;
  onTabVisibilityChange: (id: number, visible: boolean) => void;
  onNew: () => void;
  onNewBlock: () => void;
  onNewPrivate: () => void;
  onNewBrowser: () => void;
  onNewEditor: () => void;
  onNewGitGraph: () => void;
  onLaunchAgents: (request: AgentLaunchRequest) => void;
  onClose: (id: number) => void;
  onPin: (id: number) => void;
  onRename: (id: number, title: string) => void;
  onReorder: (fromId: number, toGapIndex: number) => void;
  onOverrideLanguage?: (id: number, lang: string | null) => void;
  hideTabs?: boolean;
  // A screen covers the whole area (the pause screen): nothing under it takes
  // focus or reaches a screen reader meanwhile.
  inert?: boolean;
  externalMoves?: readonly {
    tabId: number;
    targetTabId: number;
    placement: "before" | "after";
    spaceId: string;
    revision: number;
  }[];
  externalSplits?: readonly {
    tabId: number;
    referenceTabId: number;
    position: "right" | "bottom";
    spaceId: string;
    revision: number;
  }[];
  onLayoutSettled?: () => void;
  /** This workspace's layout: free, or browser tabs in one panel on a side. */
  layoutMode?: WorkspaceLayoutMode;
  onLayoutModeChange?: (mode: WorkspaceLayoutMode) => void;
  /** Browser tabs an agent opened, to bring to the front of the browser panel
   *  while another panel is the one in use. */
  revealRequests?: readonly {
    tabId: number;
    spaceId: string;
    revision: number;
  }[];
  /** Render one tab's content directly inside its dockview panel (flat model). */
  renderTab: (tab: Tab, visible: boolean) => ReactNode;
};

type WorkspaceDockviewContextValue = WorkspaceDockviewProps & {
  draggingTabId: number | null;
  /** The browser panel of a tidy layout, if it has one. */
  browserGroupId: string | null;
  closeBrowserPanel: () => void;
  onTabPointerDown: (
    event: ReactPointerEvent<HTMLElement>,
    panelId: string,
    tabId: number,
    label: string,
  ) => void;
};

type PointerDropTarget =
  | {
      kind: "header";
      group: DockviewGroupPanel;
      index: number;
      targetTabId: number | null;
      placement: "before" | "after";
    }
  | {
      kind: "edge";
      group: DockviewGroupPanel;
      zone: WorkspaceDockviewEdgeZone;
    };

type DropPreview = {
  kind: "header" | "edge";
  left: number;
  top: number;
  width: number;
  height: number;
};

type DragGhost = {
  label: string;
  width: number;
  height: number;
};

const POINTER_DRAG_THRESHOLD = 4;
const LAYOUT_WRITE_DEBOUNCE_MS = 200;

const WorkspaceDockviewContext =
  createContext<WorkspaceDockviewContextValue | null>(null);

const workspaceTheme = {
  name: "anbo-workspace",
  className: "dockview-theme-anbo-workspace",
};

const components = {
  [WORKSPACE_DOCKVIEW_COMPONENT]: WorkspacePanel,
};

function useWorkspaceDockviewContext(): WorkspaceDockviewContextValue {
  const value = useContext(WorkspaceDockviewContext);
  if (!value) throw new Error("WorkspaceDockview context is unavailable");
  return value;
}

function tabIdForParams(params: { tabId?: unknown }): number | null {
  return typeof params.tabId === "number" ? params.tabId : null;
}

function WorkspacePanel(props: IDockviewPanelProps<{ tabId: number }>) {
  const { onRevealTab, onTabVisibilityChange, renderTab, tabs } =
    useWorkspaceDockviewContext();
  const [visible, setVisible] = useState(props.api.isVisible);
  useLayoutEffect(() => {
    setVisible(props.api.isVisible);
    const d = props.api.onDidVisibilityChange((e) => setVisible(e.isVisible));
    return () => d.dispose();
  }, [props.api]);
  const tabId =
    typeof props.params.tabId === "number" ? props.params.tabId : null;
  const tab = tabId !== null ? tabs.find((t) => t.id === tabId) : undefined;
  useEffect(() => {
    if (visible && tabId !== null) onRevealTab(tabId);
  }, [onRevealTab, tabId, visible]);
  useLayoutEffect(() => {
    if (tabId === null) return;
    onTabVisibilityChange(tabId, visible);
    return () => onTabVisibilityChange(tabId, false);
  }, [onTabVisibilityChange, tabId, visible]);
  return (
    <div
      className="anbo-workspace-panel h-full"
      data-workspace-dockview-tab={props.params.tabId}
    >
      {tab ? renderTab(tab, visible) : null}
    </div>
  );
}

/** Fills an empty group. The browser panel of a tidy layout says what it is
 *  for; any other empty group stays blank, as before, and so does the whole
 *  dock while the workspace welcome covers it. */
function WorkspaceDockviewWatermark(props: IWatermarkPanelProps) {
  const context = useWorkspaceDockviewContext();
  if (
    !props.group ||
    props.group.id !== context.browserGroupId ||
    context.tabs.length === 0
  ) {
    return null;
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-muted-foreground">
      <HugeiconsIcon
        icon={Globe02Icon}
        size={22}
        strokeWidth={1.6}
        aria-hidden
      />
      <p className="text-[12px]">
        Browser tabs open here, including the ones agents open.
      </p>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => context.onNewBrowser()}
        >
          New browser tab
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => context.closeBrowserPanel()}
        >
          Close panel
        </Button>
      </div>
    </div>
  );
}

function WorkspaceLayoutMenu() {
  const context = useWorkspaceDockviewContext();
  const onChange = context.onLayoutModeChange;
  if (!onChange) return null;
  const currentMode = context.layoutMode ?? "free";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Workspace layout"
          title="Workspace layout"
          className={cn(
            "size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
            currentMode !== "free" && "text-foreground",
          )}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <HugeiconsIcon
            icon={LayoutTwoColumnIcon}
            size={14}
            strokeWidth={1.8}
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-60 rounded-xl border border-border/40 bg-popover/95 p-1 shadow-lg backdrop-blur-md"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {WORKSPACE_LAYOUT_MODES.map((mode) => {
          const current = mode === currentMode;
          return (
            <DropdownMenuItem
              key={mode}
              aria-current={current ? "true" : undefined}
              onSelect={() => onChange(mode)}
              className={cn(
                "flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] focus:bg-accent focus:text-accent-foreground",
                current && "bg-accent/55 text-foreground",
              )}
            >
              <span className="flex-1">{WORKSPACE_LAYOUT_LABELS[mode]}</span>
              {current ? (
                <HugeiconsIcon
                  icon={Tick02Icon}
                  className="size-3.5 text-primary"
                />
              ) : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorkspaceDockviewActions(props: IDockviewHeaderActionsProps) {
  const context = useWorkspaceDockviewContext();
  const [maximized, setMaximized] = useState(props.api.isMaximized());
  const [overflowCount, setOverflowCount] = useState(0);

  useEffect(() => {
    setMaximized(props.api.isMaximized());
    const changed = props.containerApi.onDidMaximizedGroupChange(() => {
      setMaximized(props.api.isMaximized());
    });
    return () => changed.dispose();
  }, [props.api, props.containerApi]);

  const groupPanels = props.group.panels;

  const checkOverflow = useCallback(() => {
    const header =
      props.group.element.querySelector<HTMLElement>(".dv-tabs-container");
    if (!header) {
      setOverflowCount(0);
      return;
    }
    const container = header.getBoundingClientRect();
    const tabs = Array.from(
      header.querySelectorAll<HTMLElement>(".dv-tab"),
      (tab) => tab.getBoundingClientRect(),
    );
    setOverflowCount(countClippedTabs(container, tabs));
  }, [props.group.element]);

  useLayoutEffect(() => {
    checkOverflow();
    const header =
      props.group.element.querySelector<HTMLElement>(".dv-tabs-container");
    if (!header) return;

    const observer = new ResizeObserver(() => checkOverflow());
    const mutations = new MutationObserver(() => checkOverflow());
    observer.observe(header);
    observer.observe(props.group.element);
    mutations.observe(header, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    header.addEventListener("scroll", checkOverflow, { passive: true });
    const stopWheel = scrollSidewaysOnWheel(header);

    return () => {
      observer.disconnect();
      mutations.disconnect();
      header.removeEventListener("scroll", checkOverflow);
      stopWheel();
    };
  }, [props.group.element, checkOverflow]);

  return (
    <div
      className="anbo-workspace-dockview-actions"
      onPointerDownCapture={() => {
        if (props.containerApi.activeGroup !== props.group) {
          props.activePanel?.api.setActive();
        }
      }}
    >
      {overflowCount > 0 && groupPanels.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`List ${overflowCount} hidden tabs`}
              title={`${overflowCount} hidden tabs`}
              // Stays in view while the strip's other buttons wait for a
              // hover: it says that some tabs are out of sight.
              className="anbo-dockview-keep flex h-7 w-auto min-w-7 shrink-0 items-center justify-center gap-0.5 rounded-md px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <HugeiconsIcon
                icon={MoreHorizontalIcon}
                size={13}
                strokeWidth={1.8}
                aria-hidden
              />
              <span className="leading-none text-[9px] font-semibold tabular-nums">
                {formatClippedTabCount(overflowCount)}
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            side="bottom"
            sideOffset={6}
            className="max-h-75 w-56 overflow-y-auto rounded-xl border border-border/40 bg-popover/95 p-1 shadow-lg backdrop-blur-md"
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            {groupPanels.map((panel) => {
              const tabId = tabIdForParams(panel.params ?? {});
              const tab = context.tabs.find(
                (candidate) => candidate.id === tabId,
              );
              if (!tab) return null;
              const isActive = panel.api.isActive;
              return (
                <DropdownMenuItem
                  key={panel.id}
                  aria-current={isActive ? "page" : undefined}
                  onSelect={() => {
                    panel.api.setActive();
                    if (tabId !== null) context.onSelect(tabId);
                  }}
                  className={cn(
                    "flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] focus:bg-accent focus:text-accent-foreground",
                    isActive && "bg-accent/55 text-foreground",
                  )}
                >
                  <TabIcon tab={tab} size="sm" />
                  <span
                    className={cn(
                      "flex-1 truncate",
                      isActive && "font-medium text-foreground",
                    )}
                  >
                    {labelFor(tab)}
                  </span>
                  {isActive ? (
                    <HugeiconsIcon
                      icon={Tick02Icon}
                      className="size-3.5 text-primary"
                    />
                  ) : null}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <NewTabMenu
        onNew={context.onNew}
        onNewBlock={context.onNewBlock}
        onNewPrivate={context.onNewPrivate}
        onNewBrowser={context.onNewBrowser}
        onNewEditor={context.onNewEditor}
        onNewGitGraph={context.onNewGitGraph}
        onLaunchAgents={context.onLaunchAgents}
      />
      <WorkspaceLayoutMenu />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={maximized ? "Restore panel" : "Fullscreen panel"}
        title={maximized ? "Restore panel" : "Fullscreen panel"}
        className="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={(event) => {
          event.stopPropagation();
          if (props.api.isMaximized()) props.api.exitMaximized();
          else props.api.maximize();
        }}
      >
        <HugeiconsIcon
          icon={maximized ? Minimize01Icon : FullScreenIcon}
          size={14}
          strokeWidth={1.8}
        />
      </Button>
    </div>
  );
}

function BrowserAutomationTabIndicator({ tabId }: { tabId: number }) {
  const action = useBrowserAutomationActivity(tabId);
  const activity = useBrowserAutomationState(tabId);
  // Identity comes from its own store, not from the activity: browser_open is
  // untracked, so the tab is already on screen and being driven before any
  // activity with an actor exists. Reading it from the activity is what made a
  // freshly driven tab show the generic robot first and the real agent second.
  const actor = useBrowserAutomationActor(tabId);
  // One agent, one indicator. An agent can hold several tabs at once but only
  // ever works one of them at a time, so the badge lives on the tab it is in
  // right now and moves with it. Showing every held tab made the strip say
  // "an agent is somewhere in here" when the question worth answering is which
  // tab it is in.
  const focused = useBrowserAutomationFocused(tabId);
  // Whichever store knows a name wins over the one that only knows "some
  // remote client". A tab opened by something Anbo could not identify, then
  // driven by an agent it can, was showing the anonymous answer for the whole
  // session while the page overlay named the agent correctly.
  const identity =
    actor && actor.brand !== "remote" ? actor : (activity?.actor ?? actor);
  // The CLI names the tool, not the worker. Several agents of one CLI can hold
  // tabs at once, so a strip that said "Claude" three times answered the wrong
  // question; the callsign is resolved here, against the agents this window
  // knows, and the brand stays behind the icon.
  const callsign = useAgentCallsign(identity?.ptyId);
  if (!action || !focused || activity?.controlId) return null;
  const name = callsign ?? identity?.label;
  const title = activity
    ? `${name ?? activity.actor.label}: ${automationLabel(activity)}`
    : `${name ?? "Remote agent"}: ${action}`;
  // "held" is a live session with nothing in flight, "acting" is a call running
  // on this tab right now. When one agent holds several tabs this is the only
  // cue that says which of them to look at, so it drives the wave rather than
  // switching it off. An event without rich state is treated as acting, which
  // is how the indicator behaved before the session model existed.
  const held = activity?.phase === "done" || activity?.phase === "error";
  // "idle" is a held tab nobody has touched for a while: the sweep parked it,
  // so the wave slows to a crawl and the badge dims, but the name stays.
  const parked = activity?.phase === "idle";

  return (
    <span
      data-no-drag
      role="status"
      aria-label={title}
      title={title}
      className="anbo-browser-automation-indicator"
      data-phase={activity?.phase}
      data-state={parked ? "idle" : held ? "held" : "acting"}
    >
      <AgentIcon
        agent={identity?.brand ?? "robot"}
        size={12}
        className="anbo-browser-automation-robot"
      />
    </span>
  );
}

function WorkspaceDockviewTab(
  props: IDockviewPanelHeaderProps<{ tabId: number }>,
) {
  const context = useWorkspaceDockviewContext();
  const [editing, setEditing] = useState(false);
  const tabId = tabIdForParams(props.params);
  const tab = context.tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return null;

  const preview =
    (tab.kind === "editor" || tab.kind === "git-diff") && tab.preview;
  const tabContent = (
    // biome-ignore lint/a11y/noStaticElementInteractions: Dockview owns the keyboard-accessible tab wrapper.
    <div
      className={cn(
        "anbo-workspace-dockview-tab",
        context.draggingTabId === tab.id &&
          "anbo-workspace-dockview-tab-dragging",
      )}
      data-workspace-dockview-panel-id={props.api.id}
      data-workspace-dockview-tab-id={tab.id}
      data-workspace-dockview-tab-kind={tab.kind}
      onPointerDown={(event) => {
        // The user's own press on a page's tab: their choice for the panel.
        if (tab.kind === "browser" && event.button === 0) {
          noteUserUsedBrowserTab(tab.id);
        }
        context.onTabPointerDown(event, props.api.id, tab.id, labelFor(tab));
      }}
      onDoubleClick={() => {
        if (preview) context.onPin(tab.id);
      }}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        if ((event.target as HTMLElement).closest("[data-no-drag]")) return;
        event.preventDefault();
        event.stopPropagation();
        context.onClose(tab.id);
      }}
    >
      <span className="anbo-workspace-dockview-tab-main">
        {tab.kind === "editor" ? (
          <LanguageMenu tab={tab} />
        ) : (
          <TabIcon tab={tab} />
        )}
        {editing && tab.kind === "terminal" ? (
          <TabRenameInput
            initial={labelFor(tab)}
            onCommit={(value) => {
              context.onRename(tab.id, value);
              setEditing(false);
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <span className={cn("min-w-0 flex-1 truncate", preview && "italic")}>
            {labelFor(tab)}
          </span>
        )}
        {tab.kind === "browser" ? (
          <>
            <BrowserAutomationIndicators tabId={tab.id} />
            <BrowserAutomationTabIndicator tabId={tab.id} />
          </>
        ) : null}
        {tab.kind === "editor" && tab.dirty ? (
          <span
            title="Unsaved changes"
            className="anbo-workspace-dockview-dirty"
          />
        ) : null}
      </span>
      <button
        type="button"
        aria-label="Close tab"
        data-no-drag
        className="anbo-workspace-dockview-close"
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          context.onClose(tab.id);
        }}
      >
        <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} />
      </button>
    </div>
  );

  if (tab.kind !== "terminal") return tabContent;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{tabContent}</ContextMenuTrigger>
      <ContextMenuContent
        className="min-w-32 p-1"
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <ContextMenuItem
          className="gap-2 rounded-xl px-2.5 py-1.5 text-[13px]"
          onSelect={() => setEditing(true)}
        >
          <HugeiconsIcon icon={PencilEdit02Icon} size={13} strokeWidth={1.75} />
          <span className="flex-1">Rename</span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          className="gap-2 rounded-xl px-2.5 py-1.5 text-[13px]"
          onSelect={() => context.onClose(tab.id)}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.75} />
          <span className="flex-1">Close</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function LanguageMenu({ tab }: { tab: EditorTab }) {
  const { onOverrideLanguage } = useWorkspaceDockviewContext();
  const [showAllLanguages, setShowAllLanguages] = useState(false);

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) setShowAllLanguages(false);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Select editor language"
          data-no-drag
          className="anbo-workspace-dockview-language"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <TabIcon tab={tab} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={6}
        alignOffset={-4}
        className="max-h-75 w-48 overflow-y-auto rounded-xl border border-border/40 bg-popover/90 p-1 shadow-lg backdrop-blur-md"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <DropdownMenuItem
          onSelect={() => onOverrideLanguage?.(tab.id, null)}
          className="flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground"
        >
          <img
            src={fileIconUrl(tab.title)}
            className="size-3.5 shrink-0 object-contain"
            alt=""
          />
          <div className="flex flex-1 flex-col">
            <span>Auto Detect</span>
            <span className="text-[10px] italic text-muted-foreground">
              Mode: {resolveDisplayName(tab.title)}
            </span>
          </div>
          {!tab.overrideLanguage ? (
            <HugeiconsIcon
              icon={Tick02Icon}
              className="size-3.5 text-primary"
            />
          ) : null}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={(event) => {
            event.preventDefault();
            setShowAllLanguages((value) => !value);
          }}
          className="w-full cursor-default rounded-lg px-2.5 py-1.5 text-left text-xs text-primary/60 transition-colors hover:bg-accent hover:text-primary"
        >
          {showAllLanguages ? "Fewer languages" : "All languages"}
        </DropdownMenuItem>
        <DropdownMenuSeparator className="my-1 border-t border-border/30" />
        {(showAllLanguages ? ALL_LANGUAGES : EXPOSED_LANGUAGES).map(
          (language) => (
            <DropdownMenuItem
              key={language.ext}
              onSelect={() => onOverrideLanguage?.(tab.id, language.ext)}
              className="flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground"
            >
              <img
                src={fileIconUrl(`dummy.${language.ext}`)}
                className="size-3.5 shrink-0 object-contain"
                alt=""
              />
              <span className="flex-1">{language.name}</span>
              {tab.overrideLanguage === language.ext ? (
                <HugeiconsIcon
                  icon={Tick02Icon}
                  className="size-3.5 text-primary"
                />
              ) : null}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TabRenameInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const finish = (callback: () => void) => {
    if (done.current) return;
    done.current = true;
    callback();
  };
  const commit = (value: string, explicit: boolean) => {
    if (!explicit && value.trim() === initial.trim()) finish(onCancel);
    else finish(() => onCommit(value));
  };

  return (
    <input
      ref={inputRef}
      defaultValue={initial}
      aria-label="Rename tab"
      data-no-drag
      className="anbo-workspace-dockview-rename"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") commit(event.currentTarget.value, true);
        else if (event.key === "Escape") finish(onCancel);
      }}
      onBlur={(event) => {
        if (!document.hasFocus()) return;
        commit(event.currentTarget.value, false);
      }}
    />
  );
}

function sameDropPreview(a: DropPreview | null, b: DropPreview | null) {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.kind === b.kind &&
      a.left === b.left &&
      a.top === b.top &&
      a.width === b.width &&
      a.height === b.height)
  );
}

function setGroupHeadersHidden(api: DockviewApi, hidden: boolean): void {
  for (const group of api.groups) group.header.hidden = hidden;
}

function removeEmptyGroups(
  api: DockviewApi,
  keepGroupId: string | null = null,
): void {
  if (api.panels.length === 0) return;
  for (const group of [...api.groups]) {
    if (group.panels.length === 0 && group.id !== keepGroupId) {
      api.removeGroup(group);
    }
  }
}

/** Closes a panel in a tidy layout. The browser panel stays when its last tab
 *  goes, and closing a tab in a group that is not in use leaves the group in
 *  use, and the focus, where they are; otherwise an agent closing its tab
 *  there pulls the user out of the terminal. Mirrors Dockview's own
 *  removePanel, whose options the public api does not take. */
function closeTidyPanel(
  api: DockviewApi,
  panel: IDockviewPanel,
  browserGroupId: string | null,
): void {
  const group = panel.group;
  group.model.removePanel(panel, {
    skipSetActiveGroup: api.activeGroup !== group,
  });
  group.model.renderContainer.detatch(panel);
  panel.dispose();
  if (
    group.panels.length === 0 &&
    group.id !== browserGroupId &&
    api.groups.length > 1
  ) {
    api.removeGroup(group);
  }
}

function isBrowserPanel(panel: IDockviewPanel, tabs: readonly Tab[]): boolean {
  const tabId = tabIdForParams(panel.params ?? {});
  return tabs.some((tab) => tab.id === tabId && tab.kind === "browser");
}

/** The dock's groups as the tidy layout reads them. */
function tidyGroups(api: DockviewApi, tabs: readonly Tab[]): TidyGroup[] {
  return api.groups.map((group) => {
    const rect = group.element.getBoundingClientRect();
    return {
      id: group.id,
      browserOnly: group.panels.every((panel) => isBrowserPanel(panel, tabs)),
      left: rect.left,
      right: rect.right,
    };
  });
}

function groupById(
  api: DockviewApi,
  id: string,
): DockviewGroupPanel | undefined {
  return api.groups.find((group) => group.id === id);
}

/** A new group along one edge of the whole dock, left out of use so opening
 *  it does not take the focus from the group the user is in. */
function addEdgeGroup(api: DockviewApi, side: PanelSide): DockviewGroupPanel {
  return api.addGroup({ direction: side, skipSetActive: true });
}

function sizeBrowserPanel(api: DockviewApi, group: IDockviewGroupPanel): void {
  group.api.setSize({ width: Math.round(api.width * BROWSER_PANEL_SHARE) });
}

/** Marks the browser panel's element for the hidden hosts outside the dock,
 *  which give background browser tabs its size (lib/dockContentArea.ts). */
function markBrowserPanel(
  api: DockviewApi,
  browserGroupId: string | null,
): void {
  for (const group of api.groups) {
    group.element.toggleAttribute(
      BROWSER_PANEL_ATTRIBUTE,
      group.id === browserGroupId,
    );
  }
}

export function WorkspaceDockview({ ...props }: WorkspaceDockviewProps) {
  const [api, setApi] = useState<DockviewApi | null>(null);
  const [dragGhost, setDragGhost] = useState<DragGhost | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<number | null>(null);
  const [dropPreview, setDropPreview] = useState<DropPreview | null>(null);
  const [syncRevision, setSyncRevision] = useState(0);
  const applyingLayout = useRef(false);
  const latest = useRef(props);
  const apiRef = useRef<DockviewApi | null>(null);
  const dockviewElementRef = useRef<HTMLDivElement | null>(null);
  const ghostElRef = useRef<HTMLDivElement | null>(null);
  const ghostOffsetRef = useRef({ x: 0, y: 0 });
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const dropTargetRef = useRef<PointerDropTarget | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const handledExternalMoves = useRef(new Map<string, number>());
  const handledExternalSplits = useRef(new Map<string, number>());
  const loadedSpaceRef = useRef<string | null>(null);
  // The Dockview the space was loaded into. A new one starts empty.
  const loadedApiRef = useRef<DockviewApi | null>(null);
  const loadedTabsRef = useRef<readonly Tab[]>([]);
  // Tabs the workspace already had when its saved layout was applied; the
  // ones that layout could not place go beside their neighbours.
  const restoredTabIdsRef = useRef<ReadonlySet<number>>(new Set());
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const layoutSettledFrameRef = useRef(0);
  const [browserGroupId, setBrowserGroupId] = useState<string | null>(null);
  const browserGroupIdRef = useRef<string | null>(null);
  const lastWorkGroupIdRef = useRef<string | null>(null);
  // Where files a thread opens go: the group made beside the thread for the
  // first one, used again while it lasts.
  const threadFilesGroupIdRef = useRef<string | null>(null);
  // The layout each space was last arranged for. A space seen for the first
  // time keeps the layout it was saved with.
  const arrangedLayoutRef = useRef(new Map<string, WorkspaceLayoutMode>());
  const handledReveals = useRef(new Map<string, number>());
  // The page of their own the user last chose in each workspace's browser
  // panel (browserTabShow.ts): no agent's tab comes forward over it by
  // itself. Kept while the app runs, so it holds when a workspace is shown
  // again.
  const usersPageRef = useRef(new Map<string, number>());
  latest.current = props;
  useEffect(
    () =>
      subscribeUserUsedBrowserTab((tabId) => {
        const current = latest.current;
        const tab = current.tabs.find((candidate) => candidate.id === tabId);
        if (tab?.kind !== "browser") return;
        const page = usersPageAfterUse({
          id: tabId,
          everDriven: browserTabEverDriven(tabId),
        });
        if (page === null) usersPageRef.current.delete(current.spaceId);
        else usersPageRef.current.set(current.spaceId, page);
      }),
    [],
  );
  /** Whether `group` shows the page the user chose, with no agent on it. */
  const usersPageInFront = useCallback(
    (spaceId: string, group: DockviewGroupPanel | undefined): boolean => {
      const front = tabIdForParams(group?.activePanel?.params ?? {});
      return (
        front !== null &&
        usersPageRef.current.get(spaceId) === front &&
        getBrowserAutomationActivity(front) === null
      );
    },
    [],
  );
  const layoutKey = `${props.spaceId}:${props.tabs.map((tab) => tab.id).join(",")}`;
  const persistenceTabsKey = JSON.stringify([
    layoutKey,
    workspaceDockviewLayoutIdentities(props.tabs),
  ]);

  const persistLayout = useCallback(
    (currentApi: DockviewApi, spaceId: string) => {
      try {
        writeWorkspaceDockviewLayout(
          workspaceLayoutStorage,
          spaceId,
          currentApi.toJSON(),
          loadedTabsRef.current,
        );
      } catch {
        // Dockview may already be tearing down; persistence remains best-effort.
      }
    },
    [],
  );

  const flushPersistedLayout = useCallback(
    (spaceId = loadedSpaceRef.current, currentApi = apiRef.current) => {
      if (persistTimerRef.current !== null) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      if (spaceId !== null && currentApi) persistLayout(currentApi, spaceId);
    },
    [persistLayout],
  );

  const schedulePersistedLayout = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      const currentApi = apiRef.current;
      const spaceId = loadedSpaceRef.current;
      if (currentApi && spaceId !== null) persistLayout(currentApi, spaceId);
    }, LAYOUT_WRITE_DEBOUNCE_MS);
  }, [persistLayout]);

  const scheduleLayoutSettled = useCallback(() => {
    if (layoutSettledFrameRef.current) {
      cancelAnimationFrame(layoutSettledFrameRef.current);
    }
    layoutSettledFrameRef.current = requestAnimationFrame(() => {
      layoutSettledFrameRef.current = requestAnimationFrame(() => {
        layoutSettledFrameRef.current = 0;
        latest.current.onLayoutSettled?.();
      });
    });
  }, []);

  const rememberBrowserGroup = useCallback((id: string | null) => {
    browserGroupIdRef.current = id;
    setBrowserGroupId(id);
    if (apiRef.current) markBrowserPanel(apiRef.current, id);
  }, []);

  /** The browser panel of a tidy layout, found again from the dock. */
  const tidyBrowserGroup = useCallback(
    (currentApi: DockviewApi, side: PanelSide) => {
      const id = pickBrowserGroup(
        tidyGroups(currentApi, latest.current.tabs),
        side,
        browserGroupIdRef.current,
      );
      const group = id ? groupById(currentApi, id) : undefined;
      const nextId = group?.id ?? null;
      if (nextId !== browserGroupIdRef.current) rememberBrowserGroup(nextId);
      return group;
    },
    [rememberBrowserGroup],
  );

  /** Where a tab opened in a tidy workspace goes (see tidyPlacement). */
  const tidyPosition = useCallback(
    (currentApi: DockviewApi, tab: Tab, side: PanelSide) => {
      const browser = tab.kind === "browser";
      const browserGroup = tidyBrowserGroup(currentApi, side);
      const groupIds = [
        lastWorkGroupIdRef.current,
        ...currentApi.groups.map((group) => group.id),
      ].filter((id): id is string => id !== null && !!currentApi.getGroup(id));
      const placement = tidyPlacement({
        browser,
        side,
        browserGroupId: browserGroup?.id ?? null,
        activeGroupId: currentApi.activeGroup?.id ?? null,
        groupIds,
      });
      let group =
        "group" in placement
          ? groupById(currentApi, placement.group)
          : undefined;
      if (!group) {
        group = addEdgeGroup(
          currentApi,
          "newGroup" in placement ? placement.newGroup : side,
        );
        if (browser) {
          sizeBrowserPanel(currentApi, group);
          rememberBrowserGroup(group.id);
        } else if (browserGroup) {
          sizeBrowserPanel(currentApi, browserGroup);
        }
      }
      return group;
    },
    [rememberBrowserGroup, tidyBrowserGroup],
  );

  /** Moves every browser tab into one panel on `side`: a group there that
   *  holds only browsers, or a new one along that edge. */
  const arrangeTidy = useCallback(
    (currentApi: DockviewApi, side: PanelSide) => {
      const tabs = latest.current.tabs;
      const dock = dockviewElementRef.current?.getBoundingClientRect();
      const middle = dock ? dock.left + dock.width / 2 : 0;
      const onSide = tidyGroups(currentApi, tabs).filter((group) =>
        isOnSide(group, side, middle),
      );
      const keptId = pickBrowserGroup(onSide, side, browserGroupIdRef.current);
      const target =
        (keptId ? groupById(currentApi, keptId) : undefined) ??
        addEdgeGroup(currentApi, side);
      for (const panel of currentApi.panels) {
        if (isBrowserPanel(panel, tabs) && panel.api.group !== target) {
          panel.api.moveTo({ group: target, position: "center" });
        }
      }
      sizeBrowserPanel(currentApi, target);
      rememberBrowserGroup(target.id);
    },
    [rememberBrowserGroup],
  );

  const closeBrowserPanel = useCallback(() => {
    const currentApi = apiRef.current;
    const id = browserGroupIdRef.current;
    const group = id ? currentApi?.getGroup(id) : undefined;
    rememberBrowserGroup(null);
    if (currentApi && group && group.panels.length === 0) {
      currentApi.removeGroup(group);
    }
  }, [rememberBrowserGroup]);

  const placeGhost = useCallback((clientX: number, clientY: number) => {
    lastPointerRef.current = { x: clientX, y: clientY };
    const ghost = ghostElRef.current;
    if (!ghost) return;
    ghost.style.left = `${clientX - ghostOffsetRef.current.x}px`;
    ghost.style.top = `${clientY - ghostOffsetRef.current.y}px`;
  }, []);

  const ghostRef = useCallback(
    (element: HTMLDivElement | null) => {
      ghostElRef.current = element;
      if (element) {
        placeGhost(lastPointerRef.current.x, lastPointerRef.current.y);
      }
    },
    [placeGhost],
  );

  const updateDropTarget = useCallback(
    (sourcePanelId: string, clientX: number, clientY: number) => {
      const currentApi = apiRef.current;
      const sourcePanel = currentApi?.getPanel(sourcePanelId);
      const hit = document.elementFromPoint(clientX, clientY);
      const group =
        hit && currentApi
          ? currentApi.groups.find(
              (candidate) =>
                candidate.element === hit || candidate.element.contains(hit),
            )
          : undefined;

      const clearTarget = () => {
        dropTargetRef.current = null;
        setDropPreview((current) =>
          sameDropPreview(current, null) ? current : null,
        );
      };

      if (!currentApi || !sourcePanel || !hit || !group) {
        clearTarget();
        return;
      }

      const header = group.element.querySelector<HTMLElement>(
        ":scope > .dv-tabs-and-actions-container",
      );
      if (header?.contains(hit)) {
        const tabElements = Array.from(
          header.querySelectorAll<HTMLElement>(".dv-tabs-container .dv-tab"),
        ).filter(
          (element) =>
            element.closest(".dv-tabs-and-actions-container") === header,
        );
        const entries = tabElements
          .map((element) => {
            const panelId = element
              .querySelector<HTMLElement>("[data-workspace-dockview-panel-id]")
              ?.getAttribute("data-workspace-dockview-panel-id");
            const panel = panelId
              ? group.panels.find((candidate) => candidate.id === panelId)
              : undefined;
            return panel ? { element, panel } : null;
          })
          .filter((entry) => entry !== null);
        const directTab = hit.closest<HTMLElement>(".dv-tab");
        const directEntry = directTab
          ? entries.find((entry) => entry.element === directTab)
          : undefined;

        const headerTarget = resolveWorkspaceDockviewHeaderTarget(
          entries.map((entry) => ({
            tabId: tabIdForParams(entry.panel.params ?? {}) ?? Number.NaN,
            rect: entry.element.getBoundingClientRect(),
          })),
          clientX,
          directEntry ? tabIdForParams(directEntry.panel.params ?? {}) : null,
        );
        if (!headerTarget || Number.isNaN(headerTarget.tabId)) {
          clearTarget();
          return;
        }
        const gapIndex = headerTarget.gapIndex;

        const sourceIndex = group.panels.indexOf(sourcePanel);
        const insertionIndex =
          sourceIndex >= 0 && gapIndex > sourceIndex ? gapIndex - 1 : gapIndex;
        if (sourceIndex >= 0 && insertionIndex === sourceIndex) {
          clearTarget();
          return;
        }

        const targetTabId = headerTarget.tabId;
        const placement = headerTarget.placement;
        const boundaryEntry = entries.find(
          (entry) =>
            tabIdForParams(entry.panel.params ?? {}) === headerTarget.tabId,
        );
        const headerRect = header.getBoundingClientRect();
        const boundaryRect = boundaryEntry?.element.getBoundingClientRect();
        const boundaryX =
          placement === "before"
            ? (boundaryRect?.left ?? headerRect.left + 6)
            : (boundaryRect?.right ?? headerRect.right - 6);
        const preview: DropPreview = {
          kind: "header",
          left: boundaryX - 2,
          top: headerRect.top + 3,
          width: 4,
          height: Math.max(0, headerRect.height - 6),
        };

        dropTargetRef.current = {
          kind: "header",
          group,
          index: insertionIndex,
          targetTabId,
          placement,
        };
        setDropPreview((current) =>
          sameDropPreview(current, preview) ? current : preview,
        );
        return;
      }

      const content = group.element.querySelector<HTMLElement>(
        ":scope > .dv-content-container",
      );
      if (!content?.contains(hit)) {
        clearTarget();
        return;
      }
      const contentRect = content.getBoundingClientRect();
      const zone = resolveWorkspaceDockviewEdgeZone(
        contentRect,
        clientX,
        clientY,
      );
      if (
        !zone ||
        (sourcePanel.api.group === group && group.panels.length === 1)
      ) {
        clearTarget();
        return;
      }

      const groupRect = group.element.getBoundingClientRect();
      const preview = {
        kind: "edge" as const,
        ...workspaceDockviewEdgePreviewRect(groupRect, zone),
      };
      dropTargetRef.current = { kind: "edge", group, zone };
      setDropPreview((current) =>
        sameDropPreview(current, preview) ? current : preview,
      );
    },
    [],
  );

  const onTabPointerDown = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      sourcePanelId: string,
      sourceTabId: number,
      label: string,
    ) => {
      if (
        event.button !== 0 ||
        (event.target as HTMLElement).closest("[data-no-drag]")
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      cleanupDragRef.current?.();
      const pointerId = event.pointerId;
      const pointerTarget = event.currentTarget;
      pointerTarget.setPointerCapture(pointerId);
      const startX = event.clientX;
      const startY = event.clientY;
      const sourceTabRect = event.currentTarget
        .closest<HTMLElement>(".dv-tab")
        ?.getBoundingClientRect();
      const dragRect =
        sourceTabRect ?? event.currentTarget.getBoundingClientRect();
      ghostOffsetRef.current = {
        x: startX - dragRect.left,
        y: startY - dragRect.top,
      };
      let active = false;
      let finished = false;
      const previousUserSelect = document.body.style.userSelect;

      const detach = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", blur);
        document.removeEventListener("visibilitychange", visibilityChange);
      };
      const finish = (commit: boolean) => {
        if (finished) return;
        finished = true;
        detach();
        if (pointerTarget.hasPointerCapture(pointerId)) {
          pointerTarget.releasePointerCapture(pointerId);
        }
        cleanupDragRef.current = null;

        try {
          const target = dropTargetRef.current;
          const currentApi = apiRef.current;
          const sourcePanel = currentApi?.getPanel(sourcePanelId);
          let reorderGap: number | null = null;
          if (
            commit &&
            sourcePanel &&
            target?.kind === "header" &&
            currentApi?.groups.includes(target.group) &&
            target.targetTabId !== null
          ) {
            const current = latest.current;
            const sourceTab = current.tabs.find(
              (tab) => tab.id === sourceTabId,
            );
            const targetTab = current.tabs.find(
              (tab) => tab.id === target.targetTabId,
            );
            if (sourceTab && targetTab?.spaceId === sourceTab.spaceId) {
              reorderGap = calculateLinearReorderGap(
                current.tabs
                  .filter((tab) => tab.spaceId === sourceTab.spaceId)
                  .map((tab) => tab.id),
                sourceTabId,
                targetTab.id,
                target.placement,
              );
            }
          }

          if (
            commit &&
            sourcePanel &&
            target &&
            currentApi?.groups.includes(target.group)
          ) {
            applyingLayout.current = true;
            try {
              if (target.kind === "header") {
                sourcePanel.api.moveTo({
                  group: target.group,
                  position: "center",
                  index: target.index,
                });
              } else {
                sourcePanel.api.moveTo({
                  group: target.group,
                  position: target.zone,
                });
              }
            } finally {
              applyingLayout.current = false;
            }
            if (reorderGap !== null) {
              latest.current.onReorder(sourceTabId, reorderGap);
            }
          } else if (commit && !active && sourcePanel) {
            sourcePanel.api.setActive();
          }
        } finally {
          document.body.style.userSelect = previousUserSelect;
          if (active) {
            setNativeBrowserDragActive(false);
            suppressClickRef.current = true;
            setTimeout(() => {
              suppressClickRef.current = false;
            }, 0);
          }
          dropTargetRef.current = null;
          ghostElRef.current = null;
          setDragGhost(null);
          setDraggingTabId(null);
          setDropPreview(null);
        }
      };
      const move = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId !== pointerId) return;
        if (!active) {
          if (
            Math.hypot(
              pointerEvent.clientX - startX,
              pointerEvent.clientY - startY,
            ) < POINTER_DRAG_THRESHOLD
          ) {
            return;
          }
          active = true;
          setNativeBrowserDragActive(true);
          document.body.style.userSelect = "none";
          setDragGhost({
            label,
            width: dragRect.width,
            height: dragRect.height,
          });
          setDraggingTabId(sourceTabId);
        }
        pointerEvent.preventDefault();
        placeGhost(pointerEvent.clientX, pointerEvent.clientY);
        updateDropTarget(
          sourcePanelId,
          pointerEvent.clientX,
          pointerEvent.clientY,
        );
      };
      const up = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId !== pointerId) return;
        pointerEvent.preventDefault();
        pointerEvent.stopPropagation();
        if (active) {
          placeGhost(pointerEvent.clientX, pointerEvent.clientY);
          updateDropTarget(
            sourcePanelId,
            pointerEvent.clientX,
            pointerEvent.clientY,
          );
        }
        finish(true);
      };
      const cancel = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId === pointerId) finish(false);
      };
      const blur = () => finish(false);
      const visibilityChange = () => {
        if (document.visibilityState !== "visible") finish(false);
      };

      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", blur);
      document.addEventListener("visibilitychange", visibilityChange);
      cleanupDragRef.current = () => finish(false);
    },
    [placeGhost, updateDropTarget],
  );

  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  useEffect(
    () => () => {
      cleanupDragRef.current?.();
      if (layoutSettledFrameRef.current) {
        cancelAnimationFrame(layoutSettledFrameRef.current);
      }
    },
    [],
  );

  // Save the outgoing space before replacing Dockview's complete grid state.
  // A Dockview put up again under this component (a hot update recreates the
  // context its subtree hangs from) starts empty, so it loads the space anew;
  // the one before saved it on the way out.
  useLayoutEffect(() => {
    if (!api) return;
    const sameDockview = loadedApiRef.current === api;
    if (sameDockview && loadedSpaceRef.current === props.spaceId) return;

    cleanupDragRef.current?.();
    if (sameDockview && loadedSpaceRef.current !== null) {
      flushPersistedLayout(loadedSpaceRef.current, api);
    }
    loadedApiRef.current = api;
    loadedSpaceRef.current = props.spaceId;

    const current = latest.current;
    const tabIds = current.tabs.map((tab) => tab.id);
    loadedTabsRef.current = current.tabs;
    restoredTabIdsRef.current = new Set(tabIds);
    const fallback = workspaceTabsToDockviewLayout(
      tabIds,
      current.activeId,
      current.hideTabs ?? false,
    );
    const saved = readWorkspaceDockviewLayout(
      workspaceLayoutStorage,
      props.spaceId,
      current.tabs,
    );

    applyingLayout.current = true;
    try {
      let restored = false;
      if (saved) {
        try {
          restoreDockviewLayout(api, saved);
          restored = true;
        } catch {
          // Structurally corrupt layouts are replaced by a known-good grid.
        }
      }
      if (!restored) {
        try {
          restoreDockviewLayout(api, fallback);
        } catch {
          // Keep the workspace mounted even if Dockview rejects its fallback.
        }
      }
      setGroupHeadersHidden(api, current.hideTabs ?? false);
      const side = browserPanelSide(current.layoutMode);
      rememberBrowserGroup(
        side
          ? pickBrowserGroup(tidyGroups(api, current.tabs), side, null)
          : null,
      );
      arrangedLayoutRef.current.set(
        props.spaceId,
        current.layoutMode ?? "free",
      );
    } finally {
      applyingLayout.current = false;
    }
    scheduleLayoutSettled();
  }, [
    api,
    props.spaceId,
    flushPersistedLayout,
    rememberBrowserGroup,
    scheduleLayoutSettled,
  ]);

  useEffect(
    () => registerWorkspaceLayoutFlusher(() => flushPersistedLayout()),
    [flushPersistedLayout],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: persistenceTabsKey deliberately tracks ref-backed tab snapshots.
  useEffect(() => {
    const current = latest.current;
    if (!api || loadedSpaceRef.current !== current.spaceId) return;
    loadedTabsRef.current = current.tabs;
    schedulePersistedLayout();
  }, [api, persistenceTabsKey, schedulePersistedLayout]);

  useEffect(() => {
    if (!api) return;
    setGroupHeadersHidden(api, props.hideTabs ?? false);
    const addedGroup = api.onDidAddGroup((group) => {
      group.header.hidden = latest.current.hideTabs ?? false;
    });
    return () => addedGroup.dispose();
  }, [api, props.hideTabs]);

  useEffect(() => {
    if (!api) return;
    const element = dockviewElementRef.current;
    if (!element) return;
    let frame = 0;
    const layout = () => {
      frame = 0;
      if (isWindowPresentationBlocked()) return;
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width < 2 || height < 2) return;
      api.layout(width, height, true);
    };
    const schedule = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(layout);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    const unsubscribe = subscribeWindowPresentation((next) => {
      if (next === "ready") layout();
    });
    layout();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      unsubscribe();
    };
  }, [api]);

  useEffect(() => {
    if (!api) return;
    let disposed = false;
    let cleanupQueued = false;
    const cleanupEmptyGroups = () => {
      if (cleanupQueued) return;
      cleanupQueued = true;
      queueMicrotask(() => {
        cleanupQueued = false;
        if (disposed || applyingLayout.current) return;
        removeEmptyGroups(
          api,
          browserPanelSide(latest.current.layoutMode)
            ? browserGroupIdRef.current
            : null,
        );
      });
    };
    const changed = api.onDidLayoutChange(() => {
      schedulePersistedLayout();
      scheduleLayoutSettled();
      cleanupEmptyGroups();
    });
    cleanupEmptyGroups();
    return () => {
      disposed = true;
      changed.dispose();
    };
  }, [api, scheduleLayoutSettled, schedulePersistedLayout]);

  // The last save on unmount runs as a layout cleanup: those run before
  // Dockview's own passive cleanup disposes its panels, so the snapshot still
  // holds them. Saved from a passive cleanup, it came out empty.
  useLayoutEffect(() => {
    if (!api) return;
    return () => flushPersistedLayout(loadedSpaceRef.current, api);
  }, [api, flushPersistedLayout]);

  // Incremental model sync keeps group membership and split geometry intact.
  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutKey deliberately reruns ref-driven incremental sync.
  useLayoutEffect(() => {
    if (!api || loadedSpaceRef.current !== props.spaceId) return;
    applyingLayout.current = true;
    try {
      const current = latest.current;
      loadedTabsRef.current = current.tabs;
      const wantedPanelIds = new Set(
        current.tabs.map((tab) => workspaceDockviewPanelId(tab.id)),
      );
      const tidy = browserPanelSide(current.layoutMode) !== null;
      for (const panel of api.panels) {
        if (wantedPanelIds.has(panel.id)) continue;
        if (tidy) closeTidyPanel(api, panel, browserGroupIdRef.current);
        else panel.api.close();
      }

      for (const [tabIndex, tab] of current.tabs.entries()) {
        const id = workspaceDockviewPanelId(tab.id);
        const existing = api.getPanel(id);
        if (existing) {
          if (existing.api.title !== labelFor(tab)) {
            existing.api.setTitle(labelFor(tab));
          }
          continue;
        }

        let neighbor = null;
        let neighborIndex = 0;
        for (let index = tabIndex - 1; index >= 0; index -= 1) {
          const panel = api.getPanel(
            workspaceDockviewPanelId(current.tabs[index].id),
          );
          if (!panel) continue;
          neighbor = panel;
          neighborIndex = panel.api.group.panels.indexOf(panel) + 1;
          break;
        }
        if (!neighbor) {
          for (
            let index = tabIndex + 1;
            index < current.tabs.length;
            index += 1
          ) {
            const panel = api.getPanel(
              workspaceDockviewPanelId(current.tabs[index].id),
            );
            if (!panel) continue;
            neighbor = panel;
            neighborIndex = panel.api.group.panels.indexOf(panel);
            break;
          }
        }

        const side = browserPanelSide(current.layoutMode);
        const besideNeighbor =
          restoredTabIdsRef.current.has(tab.id) &&
          (!side ||
            keepsNeighborSpot({
              browser: tab.kind === "browser",
              neighborGroupId: neighbor?.api.group.id ?? null,
              browserGroupId: browserGroupIdRef.current,
            }));
        const tabPath = (tab as { path?: unknown }).path;
        // A file by its path; a terminal a thread opens by its tab id.
        const ask = restoredTabIdsRef.current.has(tab.id)
          ? null
          : takeOpenBeside(
              typeof tabPath === "string" ? tabPath : `tab:${tab.id}`,
            );
        // The asking thread's own group, found by its pane; the group in use
        // when that pane is not found.
        const askingPane =
          ask?.leaf != null
            ? document.querySelector(`[data-pane-leaf="${ask.leaf}"]`)
            : null;
        const threadGroup = ask
          ? (api.groups.find(
              (group) => !!askingPane && group.element.contains(askingPane),
            ) ?? api.activeGroup)
          : undefined;
        const keptFilesGroup = threadFilesGroupIdRef.current
          ? api.getGroup(threadFilesGroupIdRef.current)
          : undefined;
        const filesGroup =
          threadGroup &&
          keptFilesGroup &&
          keptFilesGroup.id !== threadGroup.id &&
          keptFilesGroup.id !== browserGroupIdRef.current
            ? keptFilesGroup
            : undefined;
        const tidyGroup =
          side && !besideNeighbor && !threadGroup
            ? tidyPosition(api, tab, side)
            : null;
        const added = api.addPanel({
          id,
          component: WORKSPACE_DOCKVIEW_COMPONENT,
          title: labelFor(tab),
          params: { tabId: tab.id },
          inactive: true,
          position: filesGroup
            ? { referenceGroup: filesGroup.id, index: filesGroup.panels.length }
            : threadGroup
              ? { referenceGroup: threadGroup.id, direction: "right" }
              : tidyGroup
                ? {
                    referenceGroup: tidyGroup.id,
                    index: tidyGroup.panels.length,
                  }
                : workspaceDockviewInsertionPosition(
                    api.activeGroup,
                    neighbor,
                    neighborIndex,
                    besideNeighbor,
                  ),
        });
        if (threadGroup) {
          threadFilesGroupIdRef.current = added.api.group.id;
          if (added.api.group.panels.length === 1) {
            added.api.group.model.openPanel(added, {
              skipSetGroupActive: true,
            });
          }
        }
        // A panel added inactive to an empty group leaves it showing nothing;
        // show it there without making that group the one in use.
        if (tidyGroup && tidyGroup.panels.length === 1) {
          tidyGroup.model.openPanel(added, { skipSetGroupActive: true });
        }
        added.api.group.header.hidden = current.hideTabs ?? false;
      }

      const rank = new Map(
        current.tabs.map((tab, index) => [
          workspaceDockviewPanelId(tab.id),
          index,
        ]),
      );
      for (const group of api.groups) {
        const desired = [...group.panels].sort(
          (left, right) =>
            (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
            (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER),
        );
        for (const [index, panel] of desired.entries()) {
          if (group.panels[index] === panel) continue;
          panel.api.moveTo({ group, position: "center", index });
        }
        group.header.hidden = current.hideTabs ?? false;
      }
      const activePanel = api.getPanel(
        workspaceDockviewPanelId(current.activeId),
      );
      if (activePanel && api.activePanel !== activePanel) {
        activePanel.api.setActive();
      }
    } finally {
      applyingLayout.current = false;
    }
    scheduleLayoutSettled();
  }, [api, layoutKey, scheduleLayoutSettled, syncRevision]);

  useEffect(() => {
    if (!api) return;
    const currentTabIds = new Set(props.tabs.map((tab) => tab.id));
    const handledRevision =
      handledExternalSplits.current.get(props.spaceId) ?? 0;
    const pending = (props.externalSplits ?? [])
      .filter(
        (split) =>
          split.spaceId === props.spaceId && split.revision > handledRevision,
      )
      .sort((left, right) => left.revision - right.revision);
    let moved = false;
    for (const split of pending) {
      handledExternalSplits.current.set(props.spaceId, split.revision);
      if (
        !currentTabIds.has(split.tabId) ||
        !currentTabIds.has(split.referenceTabId)
      ) {
        continue;
      }
      const panel = api.getPanel(workspaceDockviewPanelId(split.tabId));
      const reference = api.getPanel(
        workspaceDockviewPanelId(split.referenceTabId),
      );
      if (!panel || !reference || panel === reference) continue;

      applyingLayout.current = true;
      try {
        panel.api.moveTo({
          group: reference.api.group,
          position: split.position,
        });
        moved = true;
      } finally {
        applyingLayout.current = false;
      }
    }
    if (moved) {
      schedulePersistedLayout();
      scheduleLayoutSettled();
    }
  }, [
    api,
    props.externalSplits,
    props.spaceId,
    props.tabs,
    scheduleLayoutSettled,
    schedulePersistedLayout,
  ]);

  useEffect(() => {
    if (!api) return;
    const currentTabIds = new Set(props.tabs.map((tab) => tab.id));
    const handledRevision =
      handledExternalMoves.current.get(props.spaceId) ?? 0;
    const pending = (props.externalMoves ?? [])
      .filter(
        (move) =>
          move.spaceId === props.spaceId && move.revision > handledRevision,
      )
      .sort((left, right) => left.revision - right.revision);
    let moved = false;
    for (const move of pending) {
      handledExternalMoves.current.set(props.spaceId, move.revision);
      if (
        !currentTabIds.has(move.tabId) ||
        !currentTabIds.has(move.targetTabId)
      ) {
        continue;
      }
      const source = api.getPanel(workspaceDockviewPanelId(move.tabId));
      const target = api.getPanel(workspaceDockviewPanelId(move.targetTabId));
      if (!source || !target) continue;

      const group = target.api.group;
      const sourceIndex = group.panels.indexOf(source);
      const targetIndex = group.panels.indexOf(target);
      let index = targetIndex + (move.placement === "after" ? 1 : 0);
      if (sourceIndex >= 0 && index > sourceIndex) index -= 1;
      if (source.api.group === group && sourceIndex === index) continue;
      applyingLayout.current = true;
      try {
        source.api.moveTo({ group, position: "center", index });
        moved = true;
      } finally {
        applyingLayout.current = false;
      }
    }
    if (moved) {
      schedulePersistedLayout();
      scheduleLayoutSettled();
    }
  }, [
    api,
    props.externalMoves,
    props.spaceId,
    props.tabs,
    scheduleLayoutSettled,
    schedulePersistedLayout,
  ]);

  useEffect(() => {
    if (!api || loadedSpaceRef.current !== props.spaceId) return;
    const mode = props.layoutMode ?? "free";
    const arranged = arrangedLayoutRef.current.get(props.spaceId);
    arrangedLayoutRef.current.set(props.spaceId, mode);
    if (arranged === undefined || arranged === mode) return;
    const side = browserPanelSide(mode);
    applyingLayout.current = true;
    try {
      if (side) {
        arrangeTidy(api, side);
      } else {
        rememberBrowserGroup(null);
        removeEmptyGroups(api);
      }
      const active = api.getPanel(
        workspaceDockviewPanelId(latest.current.activeId),
      );
      if (active && api.activePanel !== active) active.api.setActive();
    } finally {
      applyingLayout.current = false;
    }
    schedulePersistedLayout();
    scheduleLayoutSettled();
  }, [
    api,
    arrangeTidy,
    props.layoutMode,
    props.spaceId,
    rememberBrowserGroup,
    scheduleLayoutSettled,
    schedulePersistedLayout,
  ]);

  // In Threads an empty browser panel gives its room to the threads; back
  // in Code it returns where the tidy layout keeps it. A panel the user
  // closed is left closed: only one Threads took away comes back.
  const agentView = usePreferencesStore((state) => state.agentView);
  const hiddenForThreads = useRef(new Set<string>());
  useEffect(() => {
    if (!api || loadedSpaceRef.current !== props.spaceId) return;
    const side = browserPanelSide(latest.current.layoutMode);
    if (!side) return;
    const id = browserGroupIdRef.current;
    const group = id ? api.getGroup(id) : undefined;
    const hidden = hiddenForThreads.current;
    let changed = false;
    applyingLayout.current = true;
    try {
      if (agentView === "threads") {
        if (group && group.panels.length === 0) {
          closeBrowserPanel();
          hidden.add(props.spaceId);
          changed = true;
        }
      } else if (hidden.delete(props.spaceId) && !group) {
        arrangeTidy(api, side);
        changed = true;
      }
    } finally {
      applyingLayout.current = false;
    }
    if (!changed) return;
    schedulePersistedLayout();
    scheduleLayoutSettled();
  }, [
    agentView,
    api,
    arrangeTidy,
    closeBrowserPanel,
    props.spaceId,
    scheduleLayoutSettled,
    schedulePersistedLayout,
  ]);

  useEffect(() => {
    if (!api) return;
    const handled = handledReveals.current.get(props.spaceId) ?? 0;
    const pending = (props.revealRequests ?? [])
      .filter(
        (request) =>
          request.spaceId === props.spaceId && request.revision > handled,
      )
      .sort((left, right) => left.revision - right.revision);
    for (const request of pending) {
      handledReveals.current.set(props.spaceId, request.revision);
      if (!browserPanelSide(latest.current.layoutMode)) continue;
      // Another agent's click is using the dock; this tab coming forward
      // would move that page out from under it.
      if (pointerTurnHeld()) continue;
      const panel = api.getPanel(workspaceDockviewPanelId(request.tabId));
      const group = panel?.api.group;
      if (
        !panel ||
        !group ||
        group.id !== browserGroupIdRef.current ||
        api.activeGroup === group ||
        group.activePanel === panel ||
        // The page the user chose there stays, also while they are in a
        // terminal: a workspace shown again puts the caret into one.
        usersPageInFront(props.spaceId, group)
      ) {
        continue;
      }
      applyingLayout.current = true;
      try {
        group.model.openPanel(panel, { skipSetGroupActive: true });
      } finally {
        applyingLayout.current = false;
      }
      usersPageRef.current.delete(props.spaceId);
    }
  }, [api, props.revealRequests, props.spaceId, usersPageInFront]);

  // An agent's click on a Chrome or Edge tab needs its page shown, in any
  // layout.
  useEffect(() => {
    if (!api) return;
    return registerBrowserTabShow(props.spaceId, (tabId) => {
      const panel = api.getPanel(workspaceDockviewPanelId(tabId));
      const group = panel?.api.group;
      const front = tabIdForParams(group?.activePanel?.params ?? {});
      const frontTab = latest.current.tabs.find((tab) => tab.id === front);
      const plan = planBrowserTabShow({
        found: Boolean(panel && group),
        front: Boolean(panel) && group?.activePanel === panel,
        groupInUse: Boolean(group) && api.activeGroup === group,
        inFront: usersPageInFront(props.spaceId, group)
          ? "users-page"
          : frontTab?.kind === "browser"
            ? "page"
            : "other",
      });
      if (plan.step !== "none") usersPageRef.current.delete(props.spaceId);
      if (plan.step === "select") latest.current.onSelect(tabId);
      if (plan.step === "reveal" && panel && group) {
        applyingLayout.current = true;
        try {
          group.model.openPanel(panel, { skipSetGroupActive: true });
        } finally {
          applyingLayout.current = false;
        }
      }
      return plan.outcome;
    });
  }, [api, props.spaceId, usersPageInFront]);

  useLayoutEffect(() => {
    if (!api) return;
    const panel = api.getPanel(workspaceDockviewPanelId(props.activeId));
    if (panel) {
      if (api.activePanel !== panel) panel.api.setActive();
      if (panel.group && api.activeGroup !== panel.group) {
        panel.group.focus();
      }
    }
  }, [api, props.activeId]);

  useEffect(() => {
    if (!api) return;
    let disposed = false;
    const pendingRemovals = new Set<string>();
    const activePanel = api.onDidActivePanelChange((panel) => {
      if (applyingLayout.current || !panel) return;
      const tabId = tabIdForParams(panel.params ?? {});
      const current = latest.current;
      if (tabId !== null && tabId !== current.activeId) current.onSelect(tabId);
    });
    const activeGroup = api.onDidActiveGroupChange((group) => {
      if (group && group.id !== browserGroupIdRef.current) {
        lastWorkGroupIdRef.current = group.id;
      }
    });
    const removedPanel = api.onDidRemovePanel((panel) => {
      if (applyingLayout.current || pendingRemovals.has(panel.id)) return;
      pendingRemovals.add(panel.id);
      queueMicrotask(() => {
        pendingRemovals.delete(panel.id);
        if (disposed || applyingLayout.current || api.getPanel(panel.id))
          return;
        const tabId = tabIdForParams(panel.params ?? {});
        if (
          tabId !== null &&
          latest.current.tabs.some((tab) => tab.id === tabId)
        ) {
          setSyncRevision((revision) => revision + 1);
        }
      });
    });
    return () => {
      disposed = true;
      activePanel.dispose();
      activeGroup.dispose();
      removedPanel.dispose();
    };
  }, [api]);

  const onReady = (event: DockviewReadyEvent) => {
    apiRef.current = event.api;
    setApi(event.api);
  };
  const contextValue: WorkspaceDockviewContextValue = {
    ...props,
    draggingTabId,
    browserGroupId,
    closeBrowserPanel,
    onTabPointerDown,
  };
  const draggedTab = props.tabs.find((tab) => tab.id === draggingTabId);

  return (
    <WorkspaceDockviewContext.Provider value={contextValue}>
      <div
        className="anbo-workspace-dockview"
        inert={props.inert}
        onClickCapture={onClickCapture}
      >
        <DockviewReact
          ref={dockviewElementRef}
          components={components}
          defaultTabComponent={WorkspaceDockviewTab}
          rightHeaderActionsComponent={WorkspaceDockviewActions}
          watermarkComponent={WorkspaceDockviewWatermark}
          disableDnd
          disableFloatingGroups
          disableAutoResizing
          noPanelsOverlay="emptyGroup"
          scrollbars="native"
          theme={workspaceTheme}
          onReady={onReady}
        />
        {(dropPreview || dragGhost) &&
          createPortal(
            <>
              {dropPreview ? (
                <div
                  aria-hidden
                  className={cn(
                    "anbo-workspace-dockview-drop-preview",
                    dropPreview.kind === "header" &&
                      "anbo-workspace-dockview-drop-preview-header",
                  )}
                  style={{
                    left: dropPreview.left,
                    top: dropPreview.top,
                    width: dropPreview.width,
                    height: dropPreview.height,
                  }}
                />
              ) : null}
              {dragGhost ? (
                <div
                  ref={ghostRef}
                  aria-hidden
                  className="anbo-workspace-dockview-drag-ghost"
                  style={{ width: dragGhost.width, height: dragGhost.height }}
                >
                  {draggedTab ? <TabIcon tab={draggedTab} /> : null}
                  <span>{dragGhost.label}</span>
                </div>
              ) : null}
            </>,
            document.body,
          )}
      </div>
    </WorkspaceDockviewContext.Provider>
  );
}
