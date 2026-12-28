const UpdateButton = lazy(() =>
  import("@/modules/updater/UpdateButton").then((m) => ({
    default: m.UpdateButton,
  })),
);
const ExternalBrowserMenu = lazy(
  () => import("@/modules/browser/external/ExternalBrowserMenu"),
);

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { WindowControls } from "@/components/WindowControls";
import { IS_MAC, KEY_SEP, USE_CUSTOM_WINDOW_CONTROLS } from "@/lib/platform";
import { NotificationBell } from "@/modules/agents";
import { AgentLauncherPanel } from "@/modules/agents/components/AgentLauncherPanel";
import type { AgentLaunchRequest } from "@/modules/agents/lib/launcher";
import { useChatStore } from "@/modules/ai";
import { AiOpenButton } from "@/modules/ai/components/AiOpenButton";
import { EXTERNAL_BROWSERS_ENABLED } from "@/modules/browser/external/store";
import { openScheduledTasks } from "@/modules/schedule/scheduleBridge";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { type AgentViewMode, setAgentView } from "@/modules/settings/store";
import { useShortcutLabel } from "@/modules/shortcuts/lib/useShortcutLabel";
import { useLeafView } from "@/modules/terminal/lib/leafView";
import type { WorkspaceEnv } from "@/modules/workspace";
import {
  Activity01Icon,
  ArrowDown01Icon,
  BubbleChatIcon,
  Calendar03Icon,
  CommandIcon,
  ComputerTerminal01Icon,
  DashboardSpeed01Icon,
  Mic01Icon,
  MoreHorizontalIcon,
  Rocket01Icon,
  Settings01Icon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { getVersion } from "@tauri-apps/api/app";
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  SearchInline,
  type SearchInlineHandle,
  type SearchSource,
  type SearchTarget,
} from "./SearchInline";

type Props = {
  onToggleSidebar: () => void;
  onOpenCommandPalette: () => void;
  onActivateAgent: (tabId: number, leafId: number) => void;
  onActivateLocalAgent: () => void;
  onOpenAgentUsage: () => void;
  onOpenTaskManager: () => void;
  onOpenSettings: () => void;
  voiceVisible: boolean;
  onToggleVoice: () => void;
  spaceSwitcher: ReactNode;
  searchTarget: SearchTarget;
  searchSource: SearchSource;
  searchRef: RefObject<SearchInlineHandle | null>;
  workspaceRoot: string | null;
  workspace: WorkspaceEnv;
  onShowBrowserTab: (tabId: number) => void;
  onCloseBrowserTab: (tabId: number) => void;
  onNewBrowserTab: () => number;
  onLaunchAgents: (request: AgentLaunchRequest) => void;
  /** The sidebar shows: its button reads as pressed. */
  sidebarOpen: boolean;
  /** Another computer's Anbo shows, with its own switch, search and launch. */
  away?: boolean;
  /** Where you are after the workspace: the thread, or the folder or file. */
  context: ReactNode;
  /** Opens or closes the built-in AI agent's panel. */
  onToggleAi: () => void;
};

/** Inside another Anbo's window, whose mark is on the screen already. */
const FRAMED = __ANBO_REMOTE__ && window.parent !== window;

const ICON_BUTTON =
  "size-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground";

/** The agent launcher, behind one labelled button. */
function LaunchMenu({
  onLaunch,
}: {
  onLaunch: (request: AgentLaunchRequest) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          className="h-6 shrink-0 gap-1 rounded-md px-2 text-chrome font-normal text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
          title="Launch agents"
        >
          <HugeiconsIcon icon={Rocket01Icon} size={14} strokeWidth={1.75} />
          <span className="max-sm:hidden">Launch</span>
          <HugeiconsIcon icon={ArrowDown01Icon} size={12} strokeWidth={2} />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[340px] gap-0 overflow-hidden rounded-2xl p-1.5 [zoom:var(--app-zoom)]"
      >
        <AgentLauncherPanel
          onLaunch={(request) => {
            setOpen(false);
            onLaunch(request);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * What has no button of its own on screen (round 217): nothing here repeats
 * the title bar, and the places at the sidebar's foot are listed only while
 * the sidebar is hidden. An item runs once the menu has closed and handed the
 * focus back, so a palette it opens keeps the focus it takes.
 */
function MoreMenu({
  onOpenCommandPalette,
  voiceVisible,
  onToggleVoice,
  footHidden,
  onOpenAgentUsage,
  onOpenTaskManager,
  onOpenSettings,
  version,
}: {
  onOpenCommandPalette: () => void;
  voiceVisible: boolean;
  onToggleVoice: () => void;
  /** The sidebar is hidden, and the buttons at its foot with it. */
  footHidden: boolean;
  onOpenAgentUsage: () => void;
  onOpenTaskManager: () => void;
  onOpenSettings: () => void;
  version: string | null;
}) {
  const pending = useRef<(() => void) | null>(null);
  const kPalette = useShortcutLabel("commandPalette.open", KEY_SEP);
  const kUsage = useShortcutLabel("usage.open", KEY_SEP);
  const kSettings = useShortcutLabel("settings.open", KEY_SEP);
  const after = (run: () => void) => () => {
    pending.current = run;
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={`${ICON_BUTTON} data-[state=open]:bg-accent data-[state=open]:text-foreground`}
          title="More"
          aria-label="More"
        >
          <HugeiconsIcon
            icon={MoreHorizontalIcon}
            size={15}
            strokeWidth={2}
            className="size-[15px]"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={8}
        className="min-w-64 whitespace-nowrap [zoom:var(--app-zoom)]"
        onCloseAutoFocus={(event) => {
          const run = pending.current;
          if (!run) return;
          pending.current = null;
          event.preventDefault();
          requestAnimationFrame(run);
        }}
      >
        <DropdownMenuItem onSelect={after(onOpenCommandPalette)}>
          <HugeiconsIcon icon={CommandIcon} size={14} strokeWidth={1.75} />
          Command palette
          <DropdownMenuShortcut>{kPalette}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuCheckboxItem
          checked={voiceVisible}
          onSelect={after(onToggleVoice)}
        >
          <HugeiconsIcon icon={Mic01Icon} size={14} strokeWidth={1.75} />
          AnboVoice
        </DropdownMenuCheckboxItem>
        {footHidden ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={after(() => openScheduledTasks())}>
              <HugeiconsIcon
                icon={Calendar03Icon}
                size={14}
                strokeWidth={1.75}
              />
              Scheduled tasks
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={after(onOpenAgentUsage)}>
              <HugeiconsIcon
                icon={DashboardSpeed01Icon}
                size={14}
                strokeWidth={1.75}
              />
              Agent usage
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={after(onOpenTaskManager)}>
              <HugeiconsIcon
                icon={Activity01Icon}
                size={14}
                strokeWidth={1.75}
              />
              Task Manager
              <DropdownMenuShortcut>{kUsage}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={after(onOpenSettings)}>
              <HugeiconsIcon
                icon={Settings01Icon}
                size={14}
                strokeWidth={1.75}
              />
              Settings
              <DropdownMenuShortcut>{kSettings}</DropdownMenuShortcut>
            </DropdownMenuItem>
          </>
        ) : null}
        {version ? (
          <DropdownMenuLabel className="pt-1.5 pb-1 text-[11px] font-normal text-muted-foreground">
            Anbo v{version}
          </DropdownMenuLabel>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const AGENT_MODES: {
  mode: AgentViewMode;
  label: string;
  title: string;
  icon: typeof BubbleChatIcon;
}[] = [
  {
    mode: "code",
    label: "Code",
    title: "Agents in their terminal",
    icon: ComputerTerminal01Icon,
  },
  {
    mode: "threads",
    label: "Threads",
    title: "Agents as chat threads",
    icon: BubbleChatIcon,
  },
];

/**
 * Code or Threads, for every agent at once: Threads shows each Claude and
 * Codex whose conversation Anbo can read as a chat over its terminal. The
 * choice is a preference, so it holds across restarts.
 */
function AgentModeSwitch() {
  const mode = usePreferencesStore((s) => s.agentView);
  const pick = (next: AgentViewMode) => {
    if (next === mode) return;
    usePreferencesStore.setState({ agentView: next });
    useLeafView.getState().clear();
    void setAgentView(next).catch(() => {
      usePreferencesStore.setState({ agentView: mode });
    });
  };
  return (
    <fieldset
      aria-label="Agent view"
      className="flex h-6 shrink-0 items-center gap-px rounded-md border border-border/60 bg-muted/40 p-px"
    >
      {AGENT_MODES.map((option) => (
        <button
          key={option.mode}
          type="button"
          aria-pressed={mode === option.mode}
          title={option.title}
          onClick={() => pick(option.mode)}
          className={`flex h-5 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-chrome transition-colors ${
            mode === option.mode
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <HugeiconsIcon icon={option.icon} size={13} strokeWidth={1.75} />
          <span className="max-sm:hidden">{option.label}</span>
        </button>
      ))}
    </fieldset>
  );
}

/**
 * The title bar (round 183, as T3): the mark, the sidebar's button, then where you are
 * (workspace, then the thread or the folder and file). On the right: the
 * search, the agent launcher, Chrome and Edge, the built-in AI agent, the
 * notifications and one menu. Each always shows (the user's word, round 217:
 * the bell never hides), and nothing is there twice: Settings, the tasks and
 * the usage sit at the sidebar's foot.
 */
export function Header({
  onToggleSidebar,
  onOpenCommandPalette,
  onActivateAgent,
  onActivateLocalAgent,
  onOpenAgentUsage,
  onOpenTaskManager,
  onOpenSettings,
  voiceVisible,
  onToggleVoice,
  spaceSwitcher,
  searchTarget,
  searchSource,
  searchRef,
  workspaceRoot,
  workspace,
  onShowBrowserTab,
  onCloseBrowserTab,
  onNewBrowserTab,
  onLaunchAgents,
  sidebarOpen,
  away = false,
  context,
  onToggleAi,
}: Props) {
  // The menu's foot names the running version. Outside Tauri (tests, a
  // plain browser) there is no version to ask for.
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    void getVersion()
      .then(setVersion)
      .catch(() => {});
  }, []);
  const aiOpen = useChatStore((s) => s.panelOpen);
  const kSidebar = useShortcutLabel("sidebar.toggle", KEY_SEP);

  return (
    <div
      data-tauri-drag-region
      className={`grid h-9 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)] items-center gap-2 border-b border-border/60 bg-background select-none ${
        IS_MAC ? "pr-2 pl-20" : "px-2"
      }`}
    >
      {/* Left: the mark, the sidebar's button, then where you are. The
          mark is part of the drag handle, so the corner still moves the
          window. */}
      <div
        className="flex h-full min-w-0 items-center gap-1 overflow-hidden"
        data-tauri-drag-region
      >
        {FRAMED ? null : (
          <span
            data-tauri-drag-region
            title={version ? `Anbo v${version}` : "Anbo"}
            className="flex size-6 shrink-0 items-center justify-center"
          >
            <img
              src="/logo.svg"
              alt="Anbo"
              draggable={false}
              className="pointer-events-none size-[18px] rounded-[5px]"
            />
          </span>
        )}
        <Button
          variant="ghost"
          size="icon"
          className={`${ICON_BUTTON} aria-pressed:text-foreground`}
          onClick={onToggleSidebar}
          aria-label="Toggle sidebar"
          aria-pressed={sidebarOpen}
          title={kSidebar ? `Toggle sidebar · ${kSidebar}` : "Toggle sidebar"}
        >
          <HugeiconsIcon icon={SidebarLeftIcon} size={15} strokeWidth={1.75} />
        </Button>
        {spaceSwitcher}
        {context}
        {/* Nothing about an update is needed to draw the app, so it arrives
            after the first paint rather than in the startup bundle. */}
        <Suspense fallback={null}>
          <UpdateButton />
        </Suspense>
      </div>

      {/* Middle: how agents show. The two sides are columns of one width,
          so the switch stays in the middle while where you are changes on
          the left or search opens on the right; only a window too narrow
          for the right side's buttons moves it. */}
      {away ? <span /> : <AgentModeSwitch />}

      {/* Right: search (an icon until it is used), the launcher, then the
          icons, and one menu for the rest. */}
      <div
        className="flex h-full items-center justify-end gap-1"
        data-tauri-drag-region
      >
        {away ? null : (
          <>
            <SearchInline
              ref={searchRef}
              target={searchTarget}
              source={searchSource}
              compact
            />
            <LaunchMenu onLaunch={onLaunchAgents} />
          </>
        )}
        {EXTERNAL_BROWSERS_ENABLED && !away ? (
          <Suspense fallback={null}>
            <ExternalBrowserMenu
              workspaceRoot={workspaceRoot}
              onShowTab={onShowBrowserTab}
              onCloseTab={onCloseBrowserTab}
              onNewTab={onNewBrowserTab}
            />
          </Suspense>
        ) : null}
        <AiOpenButton open={aiOpen} onToggle={onToggleAi} />
        <NotificationBell
          onActivate={onActivateAgent}
          onActivateLocal={onActivateLocalAgent}
          workspaceRoot={workspaceRoot}
          workspace={workspace}
        />
        <MoreMenu
          onOpenCommandPalette={onOpenCommandPalette}
          voiceVisible={voiceVisible}
          onToggleVoice={onToggleVoice}
          footHidden={!sidebarOpen}
          onOpenAgentUsage={onOpenAgentUsage}
          onOpenTaskManager={onOpenTaskManager}
          onOpenSettings={onOpenSettings}
          version={version}
        />
        {USE_CUSTOM_WINDOW_CONTROLS && (
          <div className="-mr-2 ml-1 flex h-full shrink-0 items-center gap-2">
            <span className="h-4 w-px shrink-0 bg-border/60" />
            <WindowControls />
          </div>
        )}
      </div>
    </div>
  );
}
