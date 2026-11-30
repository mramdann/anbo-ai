import { routeAgentNotification } from "@/modules/agents/lib/route";
import type { AgentStatus } from "@/modules/agents/lib/types";
import { useWindowFocus } from "@/modules/agents/lib/useWindowFocus";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { useEffect, useRef } from "react";
import { runSnapshot } from "../lib/runs";
import { useChatStore } from "../store/chatStore";

const AGENT = "Anbo";

type RunStatus =
  | "idle"
  | "thinking"
  | "streaming"
  | "awaiting-approval"
  | "error";

function isBusy(s: RunStatus): boolean {
  return s === "thinking" || s === "streaming" || s === "awaiting-approval";
}

function liveStatus(s: RunStatus): AgentStatus | null {
  if (s === "awaiting-approval") return "waiting";
  if (s === "thinking" || s === "streaming") return "working";
  return null;
}

/** The name of the workspace the active session's run works in, if known. */
function runWorkspaceName(
  nameOf: ((spaceId: string) => string | undefined) | undefined,
): string | undefined {
  const run = runSnapshot(useChatStore.getState().activeSessionId);
  return run ? nameOf?.(run.spaceId) : undefined;
}

export function LocalAgentNotificationsBridge({
  workspaceName,
  workspaceNameOf,
}: {
  /** The workspace in view. */
  workspaceName?: string;
  /** A workspace's name by its id: a notice names the one the run works in. */
  workspaceNameOf?: (spaceId: string) => string | undefined;
}) {
  const status = useChatStore((s) => s.agentMeta.status) as RunStatus;
  const error = useChatStore((s) => s.agentMeta.error);
  const visible = useChatStore((s) => s.panelOpen);
  const focused = useWindowFocus();

  const nameOfRef = useRef(workspaceNameOf);
  nameOfRef.current = workspaceNameOf;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const prev = useRef<RunStatus>(status);

  useEffect(() => {
    const currentStatus = liveStatus(status);
    useAgentStore
      .getState()
      .setLocalAgent(
        currentStatus ? { agent: AGENT, status: currentStatus } : null,
      );

    const was = prev.current;
    prev.current = status;
    if (was === status) return;

    const fire = (
      kind: "attention" | "finished" | "error",
      title: string,
      body?: string,
    ) =>
      routeAgentNotification({
        source: "local",
        agent: AGENT,
        kind,
        title,
        body,
        workspace: runWorkspaceName(nameOfRef.current) ?? workspaceName,
        focused: focusedRef.current,
        visible: visibleRef.current,
        allowToast: true,
        onActivate: () => useChatStore.getState().openPanel(),
      });

    if (status === "awaiting-approval") {
      fire(
        "attention",
        "Anbo needs your approval",
        "Approve a tool to continue",
      );
    } else if (status === "error") {
      fire("error", "Anbo run failed", error ?? undefined);
    } else if (status === "idle" && isBusy(was)) {
      fire("finished", "Anbo finished", "Your task is ready");
    }
  }, [status, error, workspaceName]);

  return null;
}
