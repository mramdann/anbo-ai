# AI subsystem

This guide elaborates on `ANBO.md`. If anything here conflicts with `ANBO.md`, `ANBO.md` wins.

## Overview

The AI subsystem is BYOK (bring your own key). It supports cloud providers via `@ai-sdk/*` and local / offline providers via OpenAI-compatible endpoints. The agent layer is built on Vercel AI SDK v6 chat semantics: `streamText`, tool definitions, and `stopWhen` step limits.

Main entry point: `runAgentStream` in `src/modules/ai/lib/agent.ts`.

## Providers

Cloud providers are defined in `src/modules/ai/config.ts`:

- OpenAI, Anthropic, Google, xAI, Cerebras, Groq, DeepSeek, Mistral, OpenRouter
- `openai-compatible` for any custom base URL
- Local: LM Studio, MLX, Ollama

`buildLanguageModel` in `src/modules/ai/lib/agent.ts:76` branches on `provider` to construct the correct AI SDK provider instance. Local providers use `createOpenAICompatible` with a `localProxyFetch` that allows private-network access, while cloud providers use their dedicated SDK constructors.

Model metadata (context limits, costs, reasoning behavior) lives in the model registry in `config.ts`. `resolveModel` maps a model id to its provider and defaults.

### Adding a new provider

1. Add a `ProviderInfo` entry to `PROVIDERS` in `src/modules/ai/config.ts`.
2. Add model ids and metadata to the model registry in the same file.
3. Add a branch in `buildLanguageModel` (`src/modules/ai/lib/agent.ts:99`) that constructs the provider instance. For OpenAI-compatible APIs you can often reuse `createOpenAICompatible`.
4. If the provider requires an API key, update `providerNeedsKey` in `config.ts` and the keyring service mapping.
5. If it needs a dedicated `@ai-sdk/*` package, add it to `package.json` and justify the bundle cost (see `CONTRIBUTING.md`).
6. New built-ins must justify unique value beyond `openai-compatible` and OpenRouter; `CONTRIBUTING.md` calls this out explicitly.

Keys are never persisted outside the OS keychain / Linux secrets file.

## Agent run loop

`runAgentStream` (`agent.ts:391`):

1. Resolves the model via `buildConfiguredLanguageModel`.
2. Builds a stable system prompt from `selectSystemPrompt(modelId)` plus optional persona, custom instructions, and `ANBO.md` project memory.
3. Converts UI messages to model messages, prunes reasoning content if the model does not keep it, and compacts old messages if the context limit is exceeded.
4. Streams via `streamText` with the tool set and approval map from `buildTools(ctx)` (`tools`, `toolApproval`) and `stopWhen: isStepCount(MAX_AGENT_STEPS)`.
5. Emits step labels, usage deltas, and finish metadata.

The tool set is assembled in `src/modules/ai/tools/tools.ts` from `fs`, `edit`, `search`, `shell`, `subagent`, `terminal`, `todo`, and `managedAgent` builders.

## Sub-agents

`src/modules/ai/agents/registry.ts` defines read-only sub-agents: `explore`, `code-review`, `security`, and `general`. Each has a whitelist of tools and its own system prompt. `run_subagent` cannot recurse (the subagent tool set excludes `run_subagent` itself).

## Sessions

Conversations are organized into sessions. Persistence lives in `anbo-ai-sessions.json` via `tauri-plugin-store` (`src/modules/ai/lib/sessions.ts`):

- `sessions` key: list of session metadata
- `activeId` key: active session id
- `messages:<id>` keys: per-session messages, loaded lazily

`AgentRunBridge` mirrors active-session messages to disk on every change and auto-derives titles from the first user message.

## Composer

`AiComposerProvider` (`src/modules/ai/lib/composer.tsx`) is a React context that holds shared input state (text, attachments, voice) for the docked input bar and any other surface. Attachments can be images, text files, or `selection` chips from the terminal or editor. Selections are wrapped as `<selection source="terminal|editor">…</selection>` blocks at submit time and are not pasted into the textarea.

The composer derives `isBusy` from `agentMeta.status` so it can mount safely before sessions hydrate.

## Tools and approval

Tool definitions live under `src/modules/ai/tools/`:

- Read-only tools (`read_file`, `list_directory`, `grep`, `glob`) auto-execute after passing the security deny-list.
- Mutating tools (`write_file`, `create_directory`, `edit`, `multi_edit`, `bash_run`, `bash_background`, the terminal tools that open, close, interrupt or type into a terminal, `spawn_coding_agent`, `send_to_agent` and `browser_close_tab`) are named in their builder's `approval` map; `buildTools` merges the maps and `runAgentStream` passes them as `toolApproval`, so the AI SDK pauses on the call and surfaces a `tool-approval-request` part rendered as a confirmation card.
- A conversation's autonomy (`lib/autonomy.ts`, chosen in the panel's approvals menu and kept in memory alone, so every conversation and every start begins at Ask) lets some of those calls run with no ask: at **Auto** a write, an edit or a new folder that lands inside the run's workspace folder, at **Yolo** every tool. The level is read at each call. The [security model](security-model.md) says what still asks.
- `edit` / `multi_edit` enforce a read-before-edit invariant: the model must have read the file earlier in the session.
- In plan mode, mutating tools queue edits for batch review instead of applying them immediately. The queue holds one change a file: a queued file reads back as queued, a later edit builds on it, and apply writes each file once and keeps what it could not write, with the reason. The review comes up over the panel once the conversation shown rests, never over a run or a waiting approval card. It can be left for the chat with the changes kept; the strip under the header opens it again.
- A run that waits on its provider and has heard nothing for a minute says so under the conversation, in the header and in the status pill (`lib/quiet.ts`). Time a tool call of the run takes on our side is not counted, and nothing is ended automatically.

Auto-send after approval uses `lastAssistantMessageIsCompleteWithApprovalResponses`.

## Edit diffs

AI-proposed file edits open in an `ai-diff` tab. The user accepts or rejects per hunk. Only after acceptance does the `write_file` or `edit` tool actually run. This keeps the approval UI decoupled from the tool execution.

A diff tab comes in front of the tab in view only while the user is with the agent or nowhere. While they type in a terminal, an editor or a field it opens behind that tab (`diffTabMayComeForward` in `lib/diffTabPlan.ts`, the `behind` of `applyTabOpen` in the tabs hook), and the card's "review in the diff tab" button brings it forward through `live.showAiDiffTab`. The focus alone does not tell where the user is: a terminal takes it by itself as its tab comes into view. So `watchOwnInput` notes where each key and press of the user's own lands (the AI panel and a diff tab, `data-ai-diff`, are the agent's), and the focus in a typing place counts only when the last of them went into such a place. A web page is a document of its own, so nothing of it reaches that watch: the pane that shows the page says when the user goes into it (`noteUserInPage(tabId)`). `BrowserPane` says it when the embedded page takes the focus while shown, which is WebView2's word, and `useBrowserDock` when Windows' foreground goes onto the page of a docked Chrome or Edge, which is the foreground watch's `page`. An agent's click or fill says neither. Until their next key or press in the shell's own document, or until the page is none to be in (`noteUserLeftPage`: its pane out of view, the dock not showing it, the user in another program), the diff tab opens behind when pages share the panel with the other tabs, where it took the page's place and the keys went on into a page out of sight. With pages in a panel of their own (`pagesApart`, from the workspace's layout) it opens beside the page as before. The docked pane learns that its page is shown from the dock's events and one status answer (`followDock` in `browser/external/docking.ts`); an answer that an event overtook is dropped, as it took a page in full view back to "measuring" for good.

An answer leaves the keyboard where the user types. The card's two answers, its link and the diff tab's own Accept and Reject do not take the focus on a press, and the watch leaves a press in the card's row of answers (`data-ai-answer`) out: an Approve in passing from a terminal is not the user going over to the agent. An answer pressed with the mouse from a web page gives the keyboard back to the page: the press on the card's row or on the diff tab's Accept and Reject (`data-ai-diff-answer`) keeps the page noted, and when the button is let go `returnKeyboardToPage` has the pane that shows it take the keyboard (the command `browser_embed_focus` for an embedded page; the dock's `focus` action for a docked one, only while the user is in Anbo's own window and the dock shows the page). A page that did not take it is none the user is in, and an answer by a key counts as a key in the shell. When a diff tab closes while in view, the tab under it comes into view unasked (`tabShownUnasked` in `terminal/lib/focusGuard.ts`, called by the tabs hook). Until the user's next shortcut, or key or press outside the agent's places, a terminal shown does not take the focus out of a field the user types in (`shownTerminalMayTakeFocus`): what they went on writing to the agent landed in the shell. The same holds for any tab in view that another hand closes (`closeTabUnasked` in the tabs hook): an agent's close of its page or its terminal, a spawn given up, a shell that ended, the built-in agent's close of a page. A tab the user asks for takes the focus as ever, since a press on a tab's head leaves the focus where it was, and so does the terminal that follows the user's own close.

The tab that comes back is the one the diff tab took the view from (`noteCameOver` and `takeReturnTab` in the tabs hook), not the diff tab's neighbour in the strip.

## Live context bridge

`App.tsx` calls `setLive({ getCwd, getTerminalContext, … })` so tools can read the currently active terminal's cwd and the last 300 lines of buffer. It is lazy by design - tools call for it only when needed rather than pre-snapshotting every turn.

## Invariants

- Keep the Vercel AI SDK v6 chat shape (`streamText`, tools, step limits); the rest of the UI depends on it.
- Keys only via `secrets_*` commands; never disk, settings store, or `localStorage`.
- New providers must justify their bundle cost and unique value.
- Mutating tools require approval unless the conversation's autonomy lets them run; the deny-list holds at every level, for read-only tools too.

## See also

- [`ANBO.md`](../../ANBO.md) - the architecture source of truth
- [`docs/README.md`](../README.md) - index of contributor guides
- [Two-process model](two-process-model.md) - IPC boundary and command catalog
- [Security model](security-model.md) - the boundaries every tool must respect
