import { homeRelative } from "@/lib/path";
import { Chip } from "@/modules/ai/components/Chip";
import { useGitBranch } from "@/modules/ai/hooks/useGitBranch";
import { useBlockController } from "@/modules/terminal/lib/blockController";
import {
  CommandLineIcon,
  Folder01Icon,
  GitBranchIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { OsIcon } from "./OsIcon";
import { useSystemInfo } from "./useSystemInfo";

const ShellInput = lazy(() => import("@/modules/terminal/block/ShellInput"));

type Props = {
  isBlockTab: boolean;
  activeLeafId: number | null;
  cwd: string | null;
  home: string | null;
};

/** The command input of a Blocks terminal, under the workspace. */
export function WorkspaceInputBar({
  isBlockTab,
  activeLeafId,
  cwd,
  home,
}: Props) {
  const { os, shell } = useSystemInfo();

  const controller = useBlockController(isBlockTab ? activeLeafId : null);
  const blockMode = controller?.blockMode ?? "prompt";

  // Re-resolve the branch chip when a command finishes (covers `git checkout`).
  const [promptNonce, setPromptNonce] = useState(0);
  const prevBlockMode = useRef(blockMode);
  useEffect(() => {
    if (prevBlockMode.current !== "prompt" && blockMode === "prompt") {
      setPromptNonce((n) => n + 1);
    }
    prevBlockMode.current = blockMode;
  }, [blockMode]);
  const branch = useGitBranch(isBlockTab ? cwd : null, promptNonce);

  // Mounted from the first Blocks tab on, so its closing can animate.
  const [mounted, setMounted] = useState(isBlockTab);
  useEffect(() => {
    if (isBlockTab) setMounted(true);
  }, [isBlockTab]);
  if (!mounted) return null;

  return (
    <div
      data-block-input-bar
      data-state={isBlockTab ? "open" : "closed"}
      className="anbo-reveal"
      aria-hidden={!isBlockTab}
    >
      <div>
        <div className="shrink-0 border-t border-border/60 bg-card px-3 py-2">
          <div className="flex flex-col gap-2 rounded-lg px-1 py-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {os && (
                <Chip tone="neutral" iconNode={<OsIcon os={os} />} title={os} />
              )}
              {cwd && (
                <Chip tone="blue" icon={Folder01Icon} title={cwd}>
                  {homeRelative(cwd, home)}
                </Chip>
              )}
              {branch && (
                <Chip
                  tone="violet"
                  icon={GitBranchIcon}
                  title={`Branch: ${branch}`}
                >
                  {branch}
                </Chip>
              )}
              {shell && (
                <Chip tone="emerald" icon={CommandLineIcon}>
                  {shell}
                </Chip>
              )}
            </div>
            {isBlockTab && controller && activeLeafId != null && (
              <Suspense fallback={null}>
                <ShellInput
                  leafId={activeLeafId}
                  mode={blockMode}
                  onSubmit={controller.submitCommand}
                  onInterrupt={controller.interrupt}
                  getCwd={controller.getCwd}
                />
              </Suspense>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
