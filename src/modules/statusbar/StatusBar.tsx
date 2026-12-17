import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useChatStore } from "@/modules/ai";
import { AgentStatusPill } from "@/modules/ai/components/AgentStatusPill";
import { AiOpenButton } from "@/modules/ai/components/AiOpenButton";
import { LspStatusPill } from "@/modules/lsp";
import { useShortcutLabel } from "@/modules/shortcuts";
import type { WorkspaceEnv } from "@/modules/workspace";
import { Activity01Icon, IncognitoIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { AgentUsageMeter } from "./AgentUsageMeter";
import { CwdBreadcrumb } from "./CwdBreadcrumb";
import { DiagnosticsBadge } from "./DiagnosticsBadge";
import { WorkspaceEnvSelector } from "./WorkspaceEnvSelector";

type Props = {
  cwd: string | null;
  filePath?: string | null;
  home: string | null;
  onCd: (path: string) => void;
  onWorkspaceChange: (env: WorkspaceEnv) => void;
  /** Opens or closes the AI panel, or opens Settings > Models with no key loaded. */
  onToggleAi: () => void;
  privateActive: boolean;
  /** Opens the usage view (memory and CPU by workspace). */
  onOpenUsage: () => void;
  /** The focused terminal pane, whose agent's usage the meter shows. */
  agentLeafId: number | null;
  /** Opens the agent usage history (tokens and cost by day). */
  onOpenAgentUsage: () => void;
};

/** The Task Manager's button. It reads nothing itself: the view reads while open. */
function UsageButton({ onOpen }: { onOpen: () => void }) {
  const shortcut = useShortcutLabel("usage.open");
  return (
    <button
      type="button"
      onClick={onOpen}
      title={
        shortcut
          ? `Memory and CPU by workspace · ${shortcut}`
          : "Memory and CPU by workspace"
      }
      className="flex h-5 items-center gap-1.5 rounded-md border border-border/60 bg-card px-2 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground"
    >
      <HugeiconsIcon icon={Activity01Icon} size={13} strokeWidth={1.75} />
      <span>Task Manager</span>
    </button>
  );
}

export function StatusBar({
  cwd,
  filePath,
  home,
  onCd,
  onWorkspaceChange,
  onToggleAi,
  privateActive,
  onOpenUsage,
  agentLeafId,
  onOpenAgentUsage,
}: Props) {
  const panelOpen = useChatStore((s) => s.panelOpen);
  const openPanel = useChatStore((s) => s.openPanel);

  return (
    <footer className="flex h-[26px] shrink-0 items-center justify-between gap-3 border-t border-border/60 bg-card pl-3 pr-4 text-[11px]">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <WorkspaceEnvSelector onSelect={onWorkspaceChange} />
        <CwdBreadcrumb cwd={cwd} filePath={filePath} home={home} onCd={onCd} />
        <LspStatusPill filePath={filePath ?? null} />
        <DiagnosticsBadge filePath={filePath ?? null} />
        {privateActive ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex shrink-0 cursor-default items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
                <HugeiconsIcon icon={IncognitoIcon} size={11} strokeWidth={2} />
                <span>Private: hidden from AI</span>
              </span>
            </TooltipTrigger>
            <TooltipContent
              side="top"
              className="max-w-64 text-[11px] leading-relaxed"
            >
              AI can't see this terminal's output. Use it for secrets, SSH, or
              anything you don't want sent to the model.
            </TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <AgentUsageMeter leafId={agentLeafId} onOpen={onOpenAgentUsage} />
        <AgentStatusPill onClick={openPanel} />
        <UsageButton onOpen={onOpenUsage} />
        <AiOpenButton open={panelOpen} onToggle={onToggleAi} />
      </div>
    </footer>
  );
}
