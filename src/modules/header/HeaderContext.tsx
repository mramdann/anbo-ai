import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { collectAgentResumeLeaves } from "@/modules/agents/lib/resume";
import {
  threadKey,
  threadTitle,
  useThreadMeta,
} from "@/modules/agents/lib/threadMeta";
import { LspStatusPill } from "@/modules/lsp";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { CwdBreadcrumb } from "@/modules/statusbar/CwdBreadcrumb";
import { DiagnosticsBadge } from "@/modules/statusbar/DiagnosticsBadge";
import { segmentsBelow } from "@/modules/statusbar/lib/pathUtils";
import { agentLabelFor } from "@/modules/tabs/lib/tabLabel";
import type { Tab } from "@/modules/tabs/lib/useTabs";
import { showsThread, useLeafView } from "@/modules/terminal/lib/leafView";
import { IncognitoIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

type Props = {
  tab: Tab | null;
  /** The workspace folder: a path inside it shows from below it on. */
  root: string | null;
  cwd: string | null;
  filePath: string | null;
  home: string | null;
  onCd: (path: string) => void;
};

/** The agent's thread, by name and title, when the tab shows as a thread. */
function ThreadContext({ tab }: { tab: Tab & { kind: "terminal" } }) {
  const leaf = collectAgentResumeLeaves(tab.paneTree).find(
    (candidate) => candidate.id === tab.activeLeafId,
  );
  const key = leaf
    ? threadKey(
        leaf.resume.agent,
        leaf.resume.sessionId ?? leaf.resume.pastSessionId,
        leaf.id,
      )
    : null;
  const title = useThreadMeta((s) =>
    key ? threadTitle(s.meta[key], s.autoTitles[key]) : null,
  );
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-chrome">
      <span className="shrink-0 font-medium text-foreground">
        {agentLabelFor(tab)}
      </span>
      {title ? (
        <span className="truncate text-muted-foreground">· {title}</span>
      ) : null}
    </span>
  );
}

/**
 * Where you are, after the workspace's name and its menu's chevron in the
 * title bar (round 183, the status bar's path moved here): the thread when the tab shows one, else the
 * folder or file below the workspace, which a click changes as before. The
 * language server's state, the file's problems and a private terminal's
 * notice come along.
 */
export function HeaderContext({ tab, root, cwd, filePath, home, onCd }: Props) {
  const mode = usePreferencesStore((s) => s.agentView);
  const inTerminal = useLeafView((s) =>
    tab?.kind === "terminal" ? !!s.terminalLeaves[tab.activeLeafId] : false,
  );
  const terminal = tab?.kind === "terminal" ? tab : null;
  const resume = terminal
    ? collectAgentResumeLeaves(terminal.paneTree).find(
        (leaf) => leaf.id === terminal.activeLeafId,
      )?.resume
    : undefined;
  const isPrivate = terminal?.private === true;

  if (terminal && showsThread(mode, resume, isPrivate, inTerminal)) {
    return (
      <div className="flex min-w-0 items-center pl-1" data-tauri-drag-region>
        <ThreadContext tab={terminal} />
      </div>
    );
  }

  // At the workspace folder itself the workspace's name says it all.
  const atRoot =
    !filePath &&
    !!cwd &&
    !!root &&
    segmentsBelow(cwd, root, home)?.length === 0;
  const path = (
    <CwdBreadcrumb
      cwd={cwd}
      filePath={filePath}
      home={home}
      onCd={onCd}
      root={root}
    />
  );
  return (
    <div className="flex min-w-0 items-center gap-1" data-tauri-drag-region>
      {(cwd || filePath) && !atRoot ? (
        <span className="flex min-w-0 items-center overflow-hidden">
          {path}
        </span>
      ) : null}
      {filePath ? (
        <>
          <LspStatusPill filePath={filePath} />
          <DiagnosticsBadge filePath={filePath} />
        </>
      ) : null}
      {isPrivate ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="flex shrink-0 cursor-default items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
              <HugeiconsIcon icon={IncognitoIcon} size={11} strokeWidth={2} />
              <span>Private</span>
            </span>
          </TooltipTrigger>
          <TooltipContent
            side="bottom"
            className="max-w-64 text-[11px] leading-relaxed"
          >
            Hidden from AI: AI can't see this terminal's output. Use it for
            secrets, SSH, or anything you don't want sent to the model.
          </TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}
