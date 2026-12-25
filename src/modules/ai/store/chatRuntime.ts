import { Chat, type UIMessage } from "@ai-sdk/react";
import {
  type ChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
} from "ai";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { BUILTIN_AGENTS } from "../lib/agents";
import { useAgentsStore } from "./agentsStore";
import { usePlanStore } from "./planStore";
import { createContextAwareTransport } from "../lib/transport";
import { createRunToolContext } from "../lib/runContext";
import { noteRun } from "../lib/runs";
import { currentWorkspaceEnv, workspaceScopeKey } from "@/modules/workspace";
import { withAsksDenied, withCutCallsClosed } from "../lib/asks";
import {
  chats,
  hasKeyForModel,
  seedMessages,
  sessionMetaOf,
  touchChat,
  useChatStore,
} from "./chatStore";
import { BoundedMap } from "@/lib/boundedMap";

function makeChat(sessionId: string): Chat<UIMessage> {
  const readCaches = new BoundedMap<
    string,
    Map<string, { size: number; hash: number }>
  >(8);

  const transport = createContextAwareTransport({
    getKeys: () => useChatStore.getState().apiKeys,
    getToolContext: (snapshot, abortSignal) => {
      const cacheKey = workspaceScopeKey(snapshot.workspaceEnv);
      let readCache = readCaches.get(cacheKey);
      if (!readCache) {
        readCache = new BoundedMap(512);
        readCaches.set(cacheKey, readCache);
      }
      return {
        ...createRunToolContext(
          () => useChatStore.getState().live,
          snapshot,
          readCache,
          sessionId,
          abortSignal,
        ),
        // This conversation's own level, as it stands at each tool call.
        getAutonomy: () => sessionMetaOf(sessionId).autonomy,
        getHome: () => useChatStore.getState().live.getHome(),
      };
    },
    getModelId: () => useChatStore.getState().selectedModelId,
    getCustomInstructions: () =>
      usePreferencesStore.getState().customInstructions,
    getAgentPersona: () => {
      const { activeId, customAgents } = useAgentsStore.getState();
      const all = [...BUILTIN_AGENTS, ...customAgents];
      const a = all.find((x) => x.id === activeId) ?? BUILTIN_AGENTS[0];
      return { name: a.name, instructions: a.instructions };
    },
    getLive: () => {
      const live = useChatStore.getState().live;
      return {
        cwd: live.getCwd(),
        terminalPrivate: live.isActiveTerminalPrivate(),
        workspaceRoot: live.getWorkspaceRoot(),
        workspaceEnv: currentWorkspaceEnv(),
        activeFile: live.getActiveFile(),
        spaceId: live.getActiveSpaceId(),
      };
    },
    onRun: (live) => noteRun(sessionId, live),
    getPlanMode: () => usePlanStore.getState().active,
    getAutonomy: () => sessionMetaOf(sessionId).autonomy,
    getLmstudioBaseURL: () => usePreferencesStore.getState().lmstudioBaseURL,
    getLmstudioModelId: () => usePreferencesStore.getState().lmstudioModelId,
    getMlxBaseURL: () => usePreferencesStore.getState().mlxBaseURL,
    getMlxModelId: () => usePreferencesStore.getState().mlxModelId,
    getOllamaBaseURL: () => usePreferencesStore.getState().ollamaBaseURL,
    getOllamaModelId: () => usePreferencesStore.getState().ollamaModelId,
    getOpenaiCompatibleBaseURL: () =>
      usePreferencesStore.getState().openaiCompatibleBaseURL,
    getOpenaiCompatibleModelId: () =>
      usePreferencesStore.getState().openaiCompatibleModelId,
    getOpenaiCompatibleContextLimit: () =>
      usePreferencesStore.getState().openaiCompatibleContextLimit,
    getOpenrouterModelId: () =>
      usePreferencesStore.getState().openrouterModelId,
    getCustomEndpoints: () => usePreferencesStore.getState().customEndpoints,
    getCustomEndpointKeys: () => useChatStore.getState().customEndpointKeys,
    // Each conversation's own meta: a run goes on while another one is shown.
    onStep: (step) => {
      useChatStore.getState().patchSessionMeta(sessionId, { step });
    },
    onCompact: (info) => {
      useChatStore.getState().patchSessionMeta(sessionId, {
        compactionNotice: { droppedCount: info.droppedCount, at: Date.now() },
      });
    },
    onFinishMeta: (info) => {
      useChatStore
        .getState()
        .patchSessionMeta(sessionId, { hitStepCap: info.hitStepCap });
    },
    onUsage: (delta) => {
      const cur = sessionMetaOf(sessionId).tokens;
      useChatStore.getState().patchSessionMeta(sessionId, {
        tokens: {
          inputTokens: cur.inputTokens + delta.inputTokens,
          outputTokens: cur.outputTokens + delta.outputTokens,
          cachedInputTokens: cur.cachedInputTokens + delta.cachedInputTokens,
        },
        lastInputTokens: delta.lastInputTokens,
        lastCachedTokens: delta.lastCachedTokens,
      });
    },
  }) as unknown as ChatTransport<UIMessage>;

  const initialMessages = seedMessages.get(sessionId);
  seedMessages.delete(sessionId);

  const chat = new Chat<UIMessage>({
    id: sessionId,
    transport,
    messages: initialMessages,
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    onFinish: ({ isAbort, isError }) => {
      if (!isAbort && !isError) return;
      const kept = withCutCallsClosed(chat.messages);
      if (kept !== chat.messages) chat.messages = kept;
    },
    onError: (e) => {
      useChatStore.getState().patchSessionMeta(sessionId, {
        status: "error",
        error: e instanceof Error ? e.message : String(e),
      });
    },
  });
  return chat;
}

/**
 * How often a streaming answer reaches the screen. A model sends a piece every
 * few milliseconds, and each one re-parsed and repainted the whole answer.
 */
export const STREAM_RENDER_MS = 50;

export function getOrCreateChat(sessionId: string): Chat<UIMessage> {
  const existing = chats.get(sessionId);
  if (existing) {
    touchChat(sessionId, existing);
    return existing;
  }
  const c = makeChat(sessionId);
  touchChat(sessionId, c);
  return c;
}

type UserMessage = Parameters<Chat<UIMessage>["sendMessage"]>[0];

/**
 * Every user message goes out through here: asks still pending in the
 * conversation are denied first, so that none is left behind in its history.
 */
export function sendUserMessage(sessionId: string, message: UserMessage) {
  const c = getOrCreateChat(sessionId);
  const kept = withAsksDenied(c.messages);
  if (kept !== c.messages) c.messages = kept;
  return c.sendMessage(message);
}

export async function sendMessage(text: string): Promise<boolean> {
  const state = useChatStore.getState();
  const sessionId = state.activeSessionId;
  if (!sessionId) return false;
  if (!hasKeyForModel(state.selectedModelId)) return false;
  await sendUserMessage(sessionId, { text });
  return true;
}
