import type { Tab } from "@/modules/tabs";
import { agentLabelFor } from "@/modules/tabs/lib/tabLabel";
import {
  clearAgentActivity,
  hasLeaf,
  leafIdForPty,
  ptyIdForLeaf,
  readTerminalScreen,
  setAgentActivity,
  subscribeTerminalInput,
} from "@/modules/terminal";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { warn } from "@tauri-apps/plugin-log";
import { useEffect, useRef } from "react";
import type { AgentCheckpointWatch } from "../lib/agentCheckpointWatch";
import {
  AGENT_BROWSER_WORKING_MS,
  AgentScreenObserver,
  type ObservedAgentSignal,
} from "../lib/agentScreenObserver";
import type { AgentUsageWatch } from "../lib/agentUsageWatch";
import { prepareAttentionSound } from "../lib/attentionSound";
import { BrowserTurnObserver } from "../lib/browserTurnObserver";
import { codexTurnEvidence } from "../lib/codexTurnEvidence";
import type { CodexTurnWatch } from "../lib/codexTurnWatch";
import { displayAgentInstance, formatAgentDuration } from "../lib/format";
import { USAGE_AGENTS } from "../lib/resume";
import { maybeTriggerManagedReview } from "../lib/review";
import { routeAgentNotification } from "../lib/route";
import { turnAlert } from "../lib/turnAlert";
import type { AgentSession, AgentSignal } from "../lib/types";
import { useKeepAwake } from "../lib/useKeepAwake";
import { useWindowFocus } from "../lib/useWindowFocus";
import { useAgentStore } from "../store/agentStore";
import { useManagedAgentsStore } from "../store/managedAgentsStore";
import { endAgentToast } from "./AgentToast";

/** A turn the status observer could not end as usual goes to Anbo's log. */
const noteAgentTurn = (message: string) => {
  if (isTauri()) void warn(`[agents] ${message}`).catch(() => {});
};

type Activate = (tabId: number, leafId: number) => void;
type Started = (leafId: number, agent: string, sessionId?: string) => void;
/** `turnStartedAt` only when a turn ended. */
type Settled = (leafId: number, agent: string, turnStartedAt?: number) => void;
type Working = (leafId: number) => void;
type Exit = (leafId: number) => void;
type AlertCtx = {
  tabs: Tab[];
  spaces: Array<{ id: string; name: string }>;
  activeId: number;
  focused: boolean;
  onActivate: Activate;
};
type Ctx = AlertCtx & {
  onStarted: Started;
  onWorking: Working;
  onSettled: Settled;
  onExit: Exit;
};

/** CLIs whose turns get a checkpoint. */
const CHECKPOINT_AGENTS: ReadonlySet<string> = new Set(["claude", "codex"]);

/** One of `agents` runs, or a restored leaf of one knows its session. */
const hasAgentOf = (agents: ReadonlySet<string>, tabs: Tab[]) =>
  Object.values(useAgentStore.getState().sessions).some((s) =>
    agents.has(s.agent),
  ) || tabs.some((tab) => hasResumeOf(agents, tab));

function hasResumeOf(agents: ReadonlySet<string>, tab: Tab): boolean {
  if (tab.kind !== "terminal" || tab.private) return false;
  const walk = (node: typeof tab.paneTree): boolean =>
    node.kind === "leaf"
      ? !!node.agentResume?.sessionId && agents.has(node.agentResume.agent)
      : node.children.some(walk);
  return walk(tab.paneTree);
}

function tabInfo(
  tabs: Tab[],
  leafId: number,
): {
  tabId: number;
  name: string;
  spaceId: string;
  cold: boolean;
} | null {
  for (const t of tabs) {
    if (t.kind === "terminal" && hasLeaf(t.paneTree, leafId)) {
      return {
        tabId: t.id,
        name: agentLabelFor(t),
        spaceId: t.spaceId,
        cold: t.cold === true,
      };
    }
  }
  return null;
}

function route(
  session: AgentSession,
  kind: "attention" | "finished",
  ctx: AlertCtx,
  durationMs: number | null = null,
): void {
  const info = tabInfo(ctx.tabs, session.leafId);
  const name = displayAgentInstance(session.agent, info?.name ?? session.name);
  const workspace = info
    ? ctx.spaces.find((space) => space.id === info.spaceId)?.name
    : undefined;
  const tabId = info?.tabId ?? session.tabId;
  const took =
    durationMs !== null && durationMs >= 1_000
      ? ` in ${formatAgentDuration(durationMs)}`
      : "";
  const heading =
    kind === "attention"
      ? `${name} needs your input`
      : `${name} finished${took}`;

  routeAgentNotification({
    source: "terminal",
    agent: session.agent,
    name,
    kind,
    title: heading,
    workspace,
    focused: ctx.focused,
    visible: ctx.activeId === tabId,
    allowToast: true,
    tabId,
    leafId: session.leafId,
    durationMs,
    onActivate: () => ctx.onActivate(tabId, session.leafId),
  });
}

function applyObserved(sig: ObservedAgentSignal, ctx: Ctx): void {
  const store = useAgentStore.getState();
  const detail = {
    turnStartedAt: sig.turnStartedAt,
    background: sig.background,
  };
  switch (sig.kind) {
    case "working":
      store.setStatus(sig.leafId, "working", "working", detail);
      setAgentActivity(sig.ptyId, sig.agent, "working");
      ctx.onWorking(sig.leafId);
      return;
    case "ready":
      store.setStatus(sig.leafId, "waiting", "finished", detail);
      setAgentActivity(sig.ptyId, sig.agent, "idle");
      return;
    case "attention": {
      store.setStatus(sig.leafId, "waiting", "attention", detail);
      setAgentActivity(sig.ptyId, sig.agent, "attention");
      const session = store.sessions[sig.leafId];
      if (session) route(session, "attention", ctx);
      return;
    }
    case "finished": {
      store.setStatus(sig.leafId, "waiting", "finished", {
        ...detail,
        turnStartedAt: null,
      });
      setAgentActivity(sig.ptyId, sig.agent, "finished");
      const session = store.sessions[sig.leafId];
      if (session) route(session, "finished", ctx, sig.durationMs);
      maybeTriggerManagedReview(sig.leafId);
      ctx.onSettled(
        sig.leafId,
        sig.agent,
        sig.durationMs == null ? undefined : Date.now() - sig.durationMs,
      );
    }
  }
}

function handleLifecycleSignal(
  sig: AgentSignal,
  ctx: Ctx,
  observer: AgentScreenObserver,
  browser: BrowserTurnObserver,
): void {
  const leafId = leafIdForPty(sig.id);
  if (leafId === null) return;
  const store = useAgentStore.getState();

  switch (sig.kind) {
    case "started": {
      const info = tabInfo(ctx.tabs, leafId);
      if (!info) return;
      const agent = sig.agent ?? "agent";
      browser.start(leafId, sig.id, agent);
      store.start(
        leafId,
        info.tabId,
        agent,
        displayAgentInstance(agent, info.name),
      );
      if (!observer.has(leafId)) {
        applyObserved(observer.start(leafId, sig.id, agent), ctx);
      }
      ctx.onStarted(leafId, agent, sig.sessionId);
      return;
    }
    case "exited":
      browser.stop(leafId);
      observer.stop(leafId);
      clearAgentActivity(sig.id);
      store.finish(leafId);
      useManagedAgentsStore.getState().remove(leafId);
      ctx.onExit(leafId);
      return;
    default:
      // An OSC 9 or 777 notification is not a status: the rendered screen and
      // exact native turn evidence decide that.
      return;
  }
}

/** An agent that works again, or that the user came to see, needs no alert. */
function useAgentToastEnds(focused: boolean, activeId: number): void {
  useEffect(() => {
    const end = () => {
      for (const s of Object.values(useAgentStore.getState().sessions)) {
        if (s.phase === "working" || (focused && s.tabId === activeId)) {
          endAgentToast(s.leafId);
        }
      }
    };
    end();
    return useAgentStore.subscribe(end);
  }, [focused, activeId]);
}

/**
 * The alerts of a paired device's page. Anbo's window watches the agents and
 * sends what it saw; the page only says when one finished or asks.
 */
export function MirroredAgentAlerts(props: Omit<AlertCtx, "focused">) {
  const ctx = { ...props, focused: useWindowFocus() };
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  useAgentToastEnds(ctx.focused, ctx.activeId);
  useEffect(() => prepareAttentionSound(), []);
  useEffect(
    () =>
      useAgentStore.subscribe(({ sessions }, { sessions: before }) => {
        if (sessions === before) return;
        for (const session of Object.values(sessions)) {
          const alert = turnAlert(before[session.leafId], session);
          if (alert)
            route(session, alert.kind, ctxRef.current, alert.durationMs);
        }
      }),
    [],
  );
  return null;
}

export function AgentNotificationsBridge({
  tabs,
  spaces,
  activeId,
  onActivate,
  onStarted,
  onWorking,
  onSettled,
  onExit,
}: {
  tabs: Tab[];
  spaces: Array<{ id: string; name: string }>;
  activeId: number;
  onActivate: Activate;
  onStarted: Started;
  onWorking: Working;
  onSettled: Settled;
  onExit: Exit;
}) {
  useKeepAwake();
  const focused = useWindowFocus();
  useAgentToastEnds(focused, activeId);
  const observerRef = useRef(new AgentScreenObserver({ note: noteAgentTurn }));
  const browserRef = useRef(new BrowserTurnObserver());
  const codexRef = useRef<CodexTurnWatch | null>(null);
  const usageRef = useRef<AgentUsageWatch | null>(null);
  const checkpointRef = useRef<AgentCheckpointWatch | null>(null);
  const ctxRef = useRef<Ctx>({
    tabs,
    spaces,
    activeId,
    focused,
    onActivate,
    onStarted,
    onWorking,
    onSettled,
    onExit,
  });
  ctxRef.current = {
    tabs,
    spaces,
    activeId,
    focused,
    onActivate,
    onStarted,
    onWorking,
    onSettled,
    onExit,
  };

  useEffect(() => prepareAttentionSound(), []);

  useEffect(() => {
    let alive = true;
    if (codexRef.current) codexRef.current.sync(tabs);
    else if (
      isTauri() &&
      Object.values(useAgentStore.getState().sessions).some(
        (s) => s.agent === "codex",
      )
    ) {
      void import("../lib/codexTurnWatch").then(({ CodexTurnWatch }) => {
        if (!alive) return;
        codexRef.current ??= new CodexTurnWatch();
        codexRef.current.sync(ctxRef.current.tabs);
      });
    }
    return () => {
      alive = false;
    };
  }, [tabs]);
  // Usage: one watch per leaf whose CLI Anbo can read and whose session is
  // known; turn checkpoints for Claude and Codex. Each module loads with the
  // first agent it is for.
  useEffect(() => {
    let alive = true;
    checkpointRef.current?.sync(tabs);
    if (usageRef.current) usageRef.current.sync(tabs);
    else if (isTauri() && hasAgentOf(USAGE_AGENTS, tabs)) {
      void import("../lib/agentUsageWatch").then(({ AgentUsageWatch }) => {
        if (!alive) return;
        usageRef.current ??= new AgentUsageWatch();
        usageRef.current.sync(ctxRef.current.tabs);
      });
    }
    if (
      !checkpointRef.current &&
      isTauri() &&
      hasAgentOf(CHECKPOINT_AGENTS, tabs)
    ) {
      void import("../lib/agentCheckpointWatch").then(
        ({ AgentCheckpointWatch }) => {
          if (!alive) return;
          checkpointRef.current ??= new AgentCheckpointWatch();
          checkpointRef.current.sync(ctxRef.current.tabs);
        },
      );
    }
    return () => {
      alive = false;
    };
  }, [tabs]);
  useEffect(
    () => () => {
      usageRef.current?.dispose();
      checkpointRef.current?.dispose();
      codexRef.current?.dispose();
      codexTurnEvidence.clear();
    },
    [],
  );

  useEffect(() => {
    browserRef.current.retainTabs(new Set(tabs.map((tab) => tab.id)));
    const store = useAgentStore.getState();
    for (const session of Object.values(store.sessions)) {
      const info = tabInfo(tabs, session.leafId);
      // A cold tab runs nothing: its space was paused, and the CLI ended with
      // its shell, whose exit no longer reaches a session to report it.
      if (!info || info.cold) {
        codexTurnEvidence.stop(session.leafId);
        browserRef.current.stop(session.leafId);
        observerRef.current.stop(session.leafId);
        store.finish(session.leafId);
        continue;
      }
      store.setName(session.leafId, info.name);
      if (!observerRef.current.has(session.leafId)) {
        const ptyId = ptyIdForLeaf(session.leafId);
        if (ptyId !== null) {
          browserRef.current.start(session.leafId, ptyId, session.agent);
          applyObserved(
            observerRef.current.start(session.leafId, ptyId, session.agent),
            ctxRef.current,
          );
        }
      }
    }
  }, [tabs]);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    listen<AgentSignal>("anbo:agent-signal", (e) => {
      if (e.payload.kind === "exited") {
        const leaf = leafIdForPty(e.payload.id);
        if (leaf !== null) {
          codexRef.current?.stop(leaf);
          codexTurnEvidence.stop(leaf);
        }
      }
      handleLifecycleSignal(
        e.payload,
        ctxRef.current,
        observerRef.current,
        browserRef.current,
      );
    })
      .then((u) => {
        if (alive) unlisten = u;
        else u();
      })
      .catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void listen("browser-automation-activity", (event) => {
      const leafId = browserRef.current.receive(event.payload);
      // The same call that moves the cursor on the tab also has to move the
      // agent out of "waiting". Without this the strip showed a live agent
      // while the notification centre called it idle -- and worse, announced
      // the turn finished in the gap between two tool calls.
      if (leafId === null) return;
      const signal = observerRef.current.activity(
        leafId,
        Date.now(),
        AGENT_BROWSER_WORKING_MS,
      );
      if (signal) applyObserved(signal, ctxRef.current);
    })
      .then((remove) => {
        if (alive) unlisten = remove;
        else remove();
      })
      .catch(() => {});
    const unsubscribeInput = subscribeTerminalInput((leafId, data) => {
      const session = useAgentStore.getState().sessions[leafId];
      if (
        session?.agent === "codex" &&
        codexTurnEvidence.input(leafId, data, session.phase === "attention")
      ) {
        // Codex may create its rollout only after the initial discovery timeout.
        ctxRef.current.onSettled(leafId, session.agent);
      }
      browserRef.current.input(leafId, data);
      const signal = observerRef.current.input(leafId, data);
      if (signal) applyObserved(signal, ctxRef.current);
    });
    const timer = window.setInterval(() => {
      const screens = new Map<number, string | null>();
      const read = (leafId: number) => {
        if (!screens.has(leafId))
          screens.set(leafId, readTerminalScreen(leafId));
        return screens.get(leafId) ?? null;
      };
      const signals = observerRef.current.poll(read);
      for (const signal of signals) applyObserved(signal, ctxRef.current);
      for (const target of browserRef.current.poll(read)) {
        void invoke("browser_automation_finish_turn", { target }).catch(
          () => {},
        );
      }
    }, 200);
    return () => {
      alive = false;
      unlisten?.();
      unsubscribeInput();
      window.clearInterval(timer);
    };
  }, []);

  return null;
}
