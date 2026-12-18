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
import {
  EXTERNAL_BROWSERS_ENABLED,
  useExternalBrowsers,
} from "@/modules/browser/external/store";
import { openScheduledTasks } from "@/modules/schedule/scheduleBridge";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { type AgentViewMode, setAgentView } from "@/modules/settings/store";
import { useShortcutLabel } from "@/modules/shortcuts/lib/useShortcutLabel";
import { useLeafView } from "@/modules/terminal/lib/leafView";
import type { WorkspaceEnv } from "@/modules/workspace";
import {
  AiBrowserIcon,
  AiWebBrowsingIcon,
  ArrowDown01Icon,
  BubbleChatIcon,
  Calendar03Icon,
  CommandIcon,
  ComputerTerminal01Icon,
  GitBranchIcon,
  MoreHorizontalIcon,
  Notification01Icon,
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
  /** The workspace's git branch, or null outside a repository. */
  branch: string | null;
  changedCount: number;
  onOpenSourceControl: () => void;
  onLaunchAgents: (request: AgentLaunchRequest) => void;
};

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
          <HugeiconsIcon icon={AiBrowserIcon} size={14} strokeWidth={1.75} />
          Launch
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
 * Everything the title bar used to show as its own icon. An item runs once
 * the menu has closed and handed the focus back, so a palette or popover it
 * opens keeps the focus it takes.
 */
function MoreMenu({
  onOpenCommandPalette,
  onToggleSidebar,
  onOpenNotifications,
  onOpenBrowsers,
  voiceVisible,
  onToggleVoice,
  onOpenSettings,
}: {
  onOpenCommandPalette: () => void;
  onToggleSidebar: () => void;
  onOpenNotifications: () => void;
  onOpenBrowsers: (() => void) | null;
  voiceVisible: boolean;
  onToggleVoice: () => void;
  onOpenSettings: () => void;
}) {
  const pending = useRef<(() => void) | null>(null);
  const kPalette = useShortcutLabel("commandPalette.open", KEY_SEP);
  const kSidebar = useShortcutLabel("sidebar.toggle", KEY_SEP);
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
          <HugeiconsIcon icon={MoreHorizontalIcon} size={14} strokeWidth={2} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={8}
        className="min-w-56 [zoom:var(--app-zoom)]"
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
        <DropdownMenuItem onSelect={after(onToggleSidebar)}>
          <HugeiconsIcon icon={SidebarLeftIcon} size={14} strokeWidth={1.75} />
          Toggle sidebar
          <DropdownMenuShortcut>{kSidebar}</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={after(onOpenNotifications)}>
          <HugeiconsIcon
            icon={Notification01Icon}
            size={14}
            strokeWidth={1.75}
          />
          Agent notifications
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={after(() => openScheduledTasks())}>
          <HugeiconsIcon icon={Calendar03Icon} size={14} strokeWidth={1.75} />
          Scheduled tasks
        </DropdownMenuItem>
        {onOpenBrowsers ? (
          <DropdownMenuItem onSelect={after(onOpenBrowsers)}>
            <HugeiconsIcon
              icon={AiWebBrowsingIcon}
              size={14}
              strokeWidth={1.75}
            />
            Chrome and Edge
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={voiceVisible}
          onSelect={after(onToggleVoice)}
        >
          AnboVoice
        </DropdownMenuCheckboxItem>
        <DropdownMenuItem onSelect={after(onOpenSettings)}>
          <HugeiconsIcon icon={Settings01Icon} size={14} strokeWidth={1.75} />
          Settings
          <DropdownMenuShortcut>{kSettings}</DropdownMenuShortcut>
        </DropdownMenuItem>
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
    title: "Claude and Codex as chat threads",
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
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

const openBrowsers = EXTERNAL_BROWSERS_ENABLED
  ? () => useExternalBrowsers.getState().setMenuOpen(true)
  : null;

/**
 * The title bar (round 167's calm arrangement): where you are on the left
 * (workspace, branch, changed files), and on the right only search, the
 * agent launcher and one menu. The notification bell and the Chrome and
 * Edge menu show themselves while something waits; otherwise they open from
 * the menu.
 */
export function Header({
  onToggleSidebar,
  onOpenCommandPalette,
  onActivateAgent,
  onActivateLocalAgent,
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
  branch,
  changedCount,
  onOpenSourceControl,
  onLaunchAgents,
}: Props) {
  // The mark doubles as the one place the running version is a hover away.
  // Outside Tauri (tests, a plain browser) there is no version to ask for.
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    void getVersion()
      .then(setVersion)
      .catch(() => {});
  }, []);
  const [notificationsOpen, setNotificationsOpen] = useState(false);

  return (
    <div
      data-tauri-drag-region
      className={`flex h-9 shrink-0 items-center gap-2 border-b border-border/60 bg-background select-none ${
        IS_MAC ? "pr-2 pl-20" : "pr-0 pl-2"
      }`}
    >
      {/* Left: the mark, then where you are. The mark is part of the drag
          handle, so the corner still moves the window. */}
      <div className="flex min-w-0 items-center gap-1.5" data-tauri-drag-region>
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
        {spaceSwitcher}
        {branch ? (
          <button
            type="button"
            onClick={onOpenSourceControl}
            title="Source Control"
            className="flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-chrome text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon
              icon={GitBranchIcon}
              size={13}
              strokeWidth={1.75}
              className="shrink-0"
            />
            <span className="truncate">{branch}</span>
            {changedCount > 0 ? (
              <span className="shrink-0 tabular-nums text-muted-foreground/80">
                · {changedCount} changed
              </span>
            ) : null}
          </button>
        ) : null}
        {/* Nothing about an update is needed to draw the app, so it arrives
            after the first paint rather than in the startup bundle. */}
        <Suspense fallback={null}>
          <UpdateButton />
        </Suspense>
      </div>

      {/* Middle: how agents show, between two drag areas. */}
      <div data-tauri-drag-region className="h-full min-w-2 flex-1" />
      <AgentModeSwitch />
      <div data-tauri-drag-region className="h-full min-w-2 flex-1" />

      {/* Right: search (an icon until it is used), the launcher, and one
          menu for the rest. */}
      <div className="flex shrink-0 items-center gap-1" data-tauri-drag-region>
        <SearchInline
          ref={searchRef}
          target={searchTarget}
          source={searchSource}
          compact
        />
        <LaunchMenu onLaunch={onLaunchAgents} />
        {EXTERNAL_BROWSERS_ENABLED ? (
          <Suspense fallback={null}>
            <ExternalBrowserMenu
              quiet
              workspaceRoot={workspaceRoot}
              onShowTab={onShowBrowserTab}
              onCloseTab={onCloseBrowserTab}
              onNewTab={onNewBrowserTab}
            />
          </Suspense>
        ) : null}
        <NotificationBell
          quiet
          open={notificationsOpen}
          onOpenChange={setNotificationsOpen}
          onActivate={onActivateAgent}
          onActivateLocal={onActivateLocalAgent}
          workspaceRoot={workspaceRoot}
          workspace={workspace}
        />
        <MoreMenu
          onOpenCommandPalette={onOpenCommandPalette}
          onToggleSidebar={onToggleSidebar}
          onOpenNotifications={() => setNotificationsOpen(true)}
          onOpenBrowsers={openBrowsers}
          voiceVisible={voiceVisible}
          onToggleVoice={onToggleVoice}
          onOpenSettings={onOpenSettings}
        />
      </div>

      {USE_CUSTOM_WINDOW_CONTROLS && (
        <>
          <span className="h-4 w-px shrink-0 bg-border/60" />
          <WindowControls />
        </>
      )}
    </div>
  );
}
