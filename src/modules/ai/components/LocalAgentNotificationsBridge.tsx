import { routeAgentNotification } from "@/modules/agents/lib/route";
import { useWindowFocus } from "@/modules/agents/lib/useWindowFocus";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { useEffect, useRef } from "react";
import { runSnapshot } from "../lib/runs";
import {
  localAgentStatus,
  runNotices,
  type RunNotice,
  type SessionStatuses,
} from "../lib/sessionRuns";
import { sessionMetaOf, useChatStore } from "../store/chatStore";

const AGENT = "Anbo";

const TEXT: Record<RunNotice["kind"], [title: string, body?: string]> = {
  attention: ["Anbo needs your approval", "Approve a tool to continue"],
  error: ["Anbo run failed"],
  finished: ["Anbo finished", "Your task is ready"],
};

/**
 * Tells the user of every conversation's own change: one that asks, fails or
 * ends while another conversation is shown is named by its title, and its
 * notice shows that conversation when it is activated.
 */
export function LocalAgentNotificationsBridge({
  workspaceName,
  workspaceNameOf,
}: {
  /** The workspace in view. */
  workspaceName?: string;
  /** A workspace's name by its id: a notice names the one the run works in. */
  workspaceNameOf?: (spaceId: string) => string | undefined;
}) {
  const statuses = useChatStore((s) => s.sessionStatus);
  const focused = useWindowFocus();

  const nameOfRef = useRef(workspaceNameOf);
  nameOfRef.current = workspaceNameOf;
  const viewRef = useRef(workspaceName);
  viewRef.current = workspaceName;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const before = useRef<SessionStatuses>(statuses);

  useEffect(() => {
    const status = localAgentStatus(statuses);
    useAgentStore
      .getState()
      .setLocalAgent(status ? { agent: AGENT, status } : null);

    const notices = runNotices(before.current, statuses);
    before.current = statuses;
    const state = useChatStore.getState();
    for (const { id, kind } of notices) {
      const session = state.sessions.find((s) => s.id === id);
      // A deleted conversation leaves the statuses too: it did not finish.
      if (!session) continue;
      const shown = id === state.activeSessionId;
      const [title, text] = TEXT[kind];
      const detail = kind === "error" ? sessionMetaOf(id).error : text;
      const run = runSnapshot(id);
      routeAgentNotification({
        source: "local",
        agent: AGENT,
        kind,
        title,
        body: shown
          ? (detail ?? undefined)
          : [session.title, kind === "error" ? detail : null]
              .filter(Boolean)
              .join(": "),
        workspace:
          (run ? nameOfRef.current?.(run.spaceId) : undefined) ??
          (shown ? viewRef.current : undefined),
        focused: focusedRef.current,
        visible: shown && state.panelOpen,
        allowToast: true,
        onActivate: () => {
          const store = useChatStore.getState();
          store.switchSession(id);
          store.openPanel();
        },
      });
    }
  }, [statuses]);

  return null;
}
