import type { Chat, UIMessage } from "@ai-sdk/react";
import { create } from "zustand";
import {
  DEFAULT_MODEL_ID,
  getModel,
  isCompatModelId,
  providerNeedsKey,
  type ModelId,
  type ProviderId,
} from "../config";
import { useTodosStore } from "./todoStore";
import type { AgentUsage } from "../lib/agent";
import {
  EMPTY_PROVIDER_KEYS,
  type ProviderKeys,
  type CustomEndpointKeys,
} from "../lib/keyring";
import {
  deleteSessionData,
  deriveTitle,
  loadAll,
  loadMessages,
  newSessionId,
  saveActiveId,
  saveMessages,
  saveSessionsList,
  type SessionMeta,
} from "../lib/sessions";
import { countPendingAsks, holdsAsk } from "../lib/asks";
import type { Autonomy } from "../lib/autonomy";
import { pushRecentModel } from "../lib/modelPrefs";
import { releaseShellSessionsForChat } from "../lib/shellSessions";

export type Live = {
  getCwd: () => string | null;
  getTerminalContext: () => string | null;
  isActiveTerminalPrivate: () => boolean;
  injectIntoActivePty: (text: string) => boolean;
  sharedTerminalRequest: (
    method: import("@/modules/agents/lib/agentAutomationProtocol").TerminalAutomationMethod,
    params: Record<string, unknown>,
  ) => Promise<
    import("@/modules/agents/lib/agentAutomationProtocol").AgentAutomationResponse
  >;
  getWorkspaceRoot: () => string | null;
  getHome: () => string | null;
  getActiveFile: () => string | null;
  getActiveSpaceId: () => string;
  openBrowser: (url: string, spaceId?: string) => boolean;
  navigateBrowser: (url: string, spaceId?: string) => boolean;
  getActiveBrowserTabId: (spaceId?: string) => number | null;
  switchBrowserTab: (tabId: number, spaceId?: string) => boolean;
  closeBrowserTab: (tabId: number, spaceId?: string) => boolean;
  /** Brings the diff tab of a pending file ask in front; false with no such tab. */
  showAiDiffTab: (approvalId: string) => boolean;
  spawnManagedAgent: (
    prompt: string,
    sessionId: string,
  ) => { tabId: number; leafId: number } | null;
  readLeafBuffer: (leafId: number) => string | null;
};

export type AgentRunStatus =
  | "idle"
  | "thinking"
  | "streaming"
  | "awaiting-approval"
  | "error";

export type AgentMeta = {
  status: AgentRunStatus;
  step: string | null;
  approvalsPending: number;
  error: string | null;
  tokens: AgentUsage;
  lastInputTokens: number;
  lastCachedTokens: number;
  hitStepCap: boolean;
  compactionNotice: { droppedCount: number; at: number } | null;
  /**
   * Whole minutes the run has waited on its provider with no data, null
   * under a minute and whenever it does not wait on it (`lib/quiet.ts`).
   */
  quietMinutes: number | null;
  /** Kept in memory alone: every conversation starts at "ask" again. */
  autonomy: Autonomy;
};

const ZERO_USAGE: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

const IDLE_META: AgentMeta = {
  status: "idle",
  step: null,
  approvalsPending: 0,
  error: null,
  tokens: ZERO_USAGE,
  lastInputTokens: 0,
  lastCachedTokens: 0,
  hitStepCap: false,
  compactionNotice: null,
  quietMinutes: null,
  autonomy: "ask",
};

type PendingSelection = {
  id: string;
  text: string;
  source: "terminal" | "editor";
};

type StoreState = {
  live: Live;
  setLive: (live: Live) => void;

  /** Answers a pending ask in the conversation that holds it, shown or not. */
  respondToApproval: (approvalId: string, approved: boolean) => void;

  apiKeys: ProviderKeys;
  setApiKeys: (keys: ProviderKeys) => void;
  setApiKey: (provider: ProviderId, key: string | null) => void;

  customEndpointKeys: CustomEndpointKeys;
  setCustomEndpointKeys: (keys: CustomEndpointKeys) => void;

  selectedModelId: string;
  setSelectedModelId: (id: string) => void;

  panelOpen: boolean;
  openPanel: () => void;
  closePanel: () => void;

  focusSignal: number;
  /** A focus asked for before the composer was on screen to take it. */
  focusPending: boolean;
  takeFocus: () => boolean;
  pendingPrefill: string | null;
  focusInput: (prefill?: string | null) => void;
  consumePrefill: () => string | null;

  pendingSelections: PendingSelection[];
  attachSelection: (text: string, source: "terminal" | "editor") => void;
  consumeSelections: () => PendingSelection[];

  /** The meta of the conversation shown; every conversation keeps its own. */
  agentMeta: AgentMeta;
  patchAgentMeta: (patch: Partial<AgentMeta>) => void;
  patchSessionMeta: (id: string, patch: Partial<AgentMeta>) => void;
  /** The status of each conversation that is not idle, by its id. */
  sessionStatus: Record<string, AgentRunStatus>;

  // Sessions
  sessionsHydrated: boolean;
  sessions: SessionMeta[];
  activeSessionId: string | null;
  hydrateSessions: () => Promise<void>;
  newSession: () => string;
  switchSession: (id: string) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  /** Persist messages of a session and bump its updatedAt + auto-title. */
  persistMessages: (id: string, messages: UIMessage[]) => void;
};

const NOOP_LIVE: Live = {
  getCwd: () => null,
  getTerminalContext: () => null,
  isActiveTerminalPrivate: () => false,
  injectIntoActivePty: () => false,
  sharedTerminalRequest: async () => ({
    error: {
      code: "terminal_unavailable",
      message: "shared terminal service is not ready",
    },
  }),
  getWorkspaceRoot: () => null,
  getHome: () => null,
  getActiveFile: () => null,
  getActiveSpaceId: () => "default",
  openBrowser: () => false,
  navigateBrowser: () => false,
  getActiveBrowserTabId: () => null,
  switchBrowserTab: () => false,
  closeBrowserTab: () => false,
  showAiDiffTab: () => false,
  spawnManagedAgent: () => null,
  readLeafBuffer: () => null,
};

const CHATS_LRU_CAP = 8;
export const chats = new Map<string, Chat<UIMessage>>();

// Several conversations can be at work at once: each keeps a meta of its own,
// and `agentMeta` in the store is the one of the conversation shown.
const sessionMetas = new Map<string, AgentMeta>();

export function sessionMetaOf(id: string | null): AgentMeta {
  return (id ? sessionMetas.get(id) : undefined) ?? IDLE_META;
}

const atWork = (chat: Chat<UIMessage>) =>
  chat.status === "submitted" ||
  chat.status === "streaming" ||
  countPendingAsks(chat.messages.slice(-2)) > 0;

export function touchChat(id: string, c: Chat<UIMessage>) {
  if (chats.has(id)) chats.delete(id);
  chats.set(id, c);
  if (chats.size <= CHATS_LRU_CAP) return;
  const shown = useChatStore.getState().activeSessionId;
  for (const [old, chat] of chats) {
    if (chats.size <= CHATS_LRU_CAP) break;
    // A ninth conversation once stopped the oldest one in the middle of its
    // run (round 144): one at work or waiting stays, over the limit too.
    if (old === id || old === shown || atWork(chat)) continue;
    flushPersistEntry(old);
    void chat.stop();
    chats.delete(old);
    releaseShellSessionsForChat(old);
  }
}
// Initial messages for a session, populated at hydration time and consumed
// when the matching Chat is constructed.
export const seedMessages = new Map<string, UIMessage[]>();

// Trailing debounce for per-token message persistence. Streaming fires
// `persistMessages` on every token; without this we'd JSON-serialize the
// full message array and round-trip to the store plugin per token, which
// stalls the UI. Flush on idle (status transition) via `flushPersist`.
const PERSIST_DEBOUNCE_MS = 300;
const pendingPersist = new Map<
  string,
  { latest: UIMessage[]; timer: ReturnType<typeof setTimeout> }
>();
let sessionSwitchGeneration = 0;

function flushPersistEntry(id: string) {
  const entry = pendingPersist.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingPersist.delete(id);
  void saveMessages(id, entry.latest);
}

export function flushPersist(id?: string): void {
  if (id) {
    flushPersistEntry(id);
    return;
  }
  for (const key of Array.from(pendingPersist.keys())) flushPersistEntry(key);
}

export const useChatStore = create<StoreState>((set, get) => ({
  live: NOOP_LIVE,
  setLive: (live) => set({ live }),

  respondToApproval: (approvalId, approved) => {
    for (const chat of chats.values()) {
      if (!holdsAsk(chat.messages, approvalId)) continue;
      void chat.addToolApprovalResponse({ id: approvalId, approved });
      return;
    }
  },

  apiKeys: { ...EMPTY_PROVIDER_KEYS },
  setApiKeys: (keys) => set({ apiKeys: keys }),
  setApiKey: (provider, key) => {
    set({ apiKeys: { ...get().apiKeys, [provider]: key } });
  },

  customEndpointKeys: {},
  setCustomEndpointKeys: (keys) => set({ customEndpointKeys: keys }),

  selectedModelId: DEFAULT_MODEL_ID,
  setSelectedModelId: (id) => {
    set({ selectedModelId: id });
    void pushRecentModel(id);
  },

  panelOpen: false,
  openPanel: () => set({ panelOpen: true }),
  closePanel: () => set({ panelOpen: false, focusPending: false }),

  focusSignal: 0,
  focusPending: false,
  takeFocus: () => {
    const pending = get().focusPending;
    if (pending) set({ focusPending: false });
    return pending;
  },
  pendingPrefill: null,
  focusInput: (prefill = null) =>
    set((s) => ({
      panelOpen: true,
      focusSignal: s.focusSignal + 1,
      focusPending: true,
      pendingPrefill: prefill ?? null,
    })),
  consumePrefill: () => {
    const v = get().pendingPrefill;
    if (v != null) set({ pendingPrefill: null });
    return v;
  },

  pendingSelections: [],
  attachSelection: (text, source) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const id = `sel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((s) => ({
      panelOpen: true,
      focusSignal: s.focusSignal + 1,
      focusPending: true,
      pendingSelections: [
        ...s.pendingSelections,
        { id, text: trimmed, source },
      ],
    }));
  },
  consumeSelections: () => {
    const v = get().pendingSelections;
    if (v.length > 0) set({ pendingSelections: [] });
    return v;
  },

  agentMeta: IDLE_META,
  patchAgentMeta: (patch) => {
    const id = get().activeSessionId;
    if (id) get().patchSessionMeta(id, patch);
    else set((s) => ({ agentMeta: { ...s.agentMeta, ...patch } }));
  },
  patchSessionMeta: (id, patch) => {
    const meta = { ...sessionMetaOf(id), ...patch };
    sessionMetas.set(id, meta);
    const state = get();
    const next: Partial<StoreState> = {};
    if (state.activeSessionId === id) next.agentMeta = meta;
    if ((state.sessionStatus[id] ?? "idle") !== meta.status) {
      const sessionStatus = { ...state.sessionStatus };
      if (meta.status === "idle") delete sessionStatus[id];
      else sessionStatus[id] = meta.status;
      next.sessionStatus = sessionStatus;
    }
    if (next.agentMeta || next.sessionStatus) set(next);
  },
  sessionStatus: {},

  sessionsHydrated: false,
  sessions: [],
  activeSessionId: null,

  hydrateSessions: async () => {
    if (get().sessionsHydrated) return;
    const { sessions } = await loadAll();

    // Reuse the most recent untitled "New chat" session if one exists from
    // the previous run — no point stacking empty placeholder sessions every
    // launch. Otherwise prepend a fresh one.
    const reusable = sessions[0]?.title === "New chat" ? sessions[0] : null;
    let nextSessions: SessionMeta[];
    let freshId: string;
    if (reusable) {
      nextSessions = sessions;
      freshId = reusable.id;
    } else {
      freshId = newSessionId();
      const fresh: SessionMeta = {
        id: freshId,
        title: "New chat",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      nextSessions = [fresh, ...sessions];
      void saveSessionsList(nextSessions);
    }
    void saveActiveId(freshId);

    set({
      sessions: nextSessions,
      activeSessionId: freshId,
      sessionsHydrated: true,
    });
  },

  newSession: () => {
    sessionSwitchGeneration += 1;
    const id = newSessionId();
    const meta: SessionMeta = {
      id,
      title: "New chat",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const next = [meta, ...get().sessions];
    set({ sessions: next, activeSessionId: id, agentMeta: IDLE_META });
    void saveSessionsList(next);
    void saveActiveId(id);
    return id;
  },

  switchSession: (id) => {
    if (get().activeSessionId === id) return;
    if (!get().sessions.some((s) => s.id === id)) return;

    const generation = ++sessionSwitchGeneration;
    // Lazily seed the chat with persisted messages the first time we open
    // this session. Subsequent switches reuse the cached Chat instance.
    const flip = () => {
      set({ activeSessionId: id, agentMeta: sessionMetaOf(id) });
      void saveActiveId(id);
    };
    if (chats.has(id) || seedMessages.has(id)) {
      flip();
      return;
    }
    void loadMessages(id).then((m) => {
      if (generation !== sessionSwitchGeneration) return;
      if (!get().sessions.some((session) => session.id === id)) return;
      if (m && m.length > 0 && !chats.has(id)) seedMessages.set(id, m);
      flip();
    });
  },

  deleteSession: (id) => {
    sessionSwitchGeneration += 1;
    const remaining = get().sessions.filter((s) => s.id !== id);
    chats.get(id)?.stop();
    chats.delete(id);
    releaseShellSessionsForChat(id);
    seedMessages.delete(id);
    const pend = pendingPersist.get(id);
    if (pend) {
      clearTimeout(pend.timer);
      pendingPersist.delete(id);
    }
    void deleteSessionData(id);
    void useTodosStore.getState().clearSession(id);
    sessionMetas.delete(id);
    const sessionStatus = { ...get().sessionStatus };
    delete sessionStatus[id];

    if (remaining.length === 0) {
      const fresh: SessionMeta = {
        id: newSessionId(),
        title: "New chat",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      set({
        sessions: [fresh],
        activeSessionId: fresh.id,
        agentMeta: IDLE_META,
        sessionStatus,
      });
      void saveSessionsList([fresh]);
      void saveActiveId(fresh.id);
      return;
    }

    const wasActive = get().activeSessionId === id;
    const nextActive = wasActive ? remaining[0].id : get().activeSessionId;
    set({
      sessions: remaining,
      activeSessionId: nextActive,
      agentMeta: sessionMetaOf(nextActive),
      sessionStatus,
    });
    void saveSessionsList(remaining);
    if (wasActive) void saveActiveId(nextActive);
  },

  renameSession: (id, title) => {
    const next = get().sessions.map((s) =>
      s.id === id ? { ...s, title, updatedAt: Date.now() } : s,
    );
    set({ sessions: next });
    void saveSessionsList(next);
  },

  persistMessages: (id, messages) => {
    // A bridge that goes with its deleted conversation must not write it back.
    if (!get().sessions.some((s) => s.id === id)) return;
    // Debounce the message-blob write so streaming doesn't pound the store.
    const existing = pendingPersist.get(id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const entry = pendingPersist.get(id);
      if (!entry) return;
      pendingPersist.delete(id);
      void saveMessages(id, entry.latest);
    }, PERSIST_DEBOUNCE_MS);
    pendingPersist.set(id, { latest: messages, timer });

    // Update zustand session list only when the derived title actually
    // changes — otherwise we'd rewrite the sessions array (and trigger
    // re-renders + a store write) on every token.
    const sessions = get().sessions;
    const meta = sessions.find((s) => s.id === id);
    if (!meta) return;
    const isUntitled = !meta.title || meta.title === "New chat";
    if (!isUntitled) return;
    const nextTitle = deriveTitle(messages);
    if (nextTitle === meta.title) return;
    const next = sessions.map((s) =>
      s.id === id ? { ...s, title: nextTitle, updatedAt: Date.now() } : s,
    );
    set({ sessions: next });
    void saveSessionsList(next);
  },
}));

export function hasKeyForModel(modelId: string): boolean {
  const { apiKeys } = useChatStore.getState();
  if (isCompatModelId(modelId)) {
    return true;
  }
  const provider = getModel(modelId as ModelId).provider;
  return providerNeedsKey(provider) ? !!apiKeys[provider] : true;
}

export function getChat(sessionId?: string): Chat<UIMessage> | undefined {
  if (sessionId) return chats.get(sessionId);
  const id = useChatStore.getState().activeSessionId;
  return id ? chats.get(id) : undefined;
}
