# Security model

This guide elaborates on `ANBO.md`. If anything here conflicts with `ANBO.md`, `ANBO.md` wins.

Anbo runs shells, reads and writes files, and sends data to AI providers. The security model is defense-in-depth: no single guard is enough, so every boundary validates input before acting on it.

## Boundaries

The main trust boundaries are:

1. **IPC boundary** - commands registered in `src-tauri/src/lib.rs`, gated by `src-tauri/capabilities/default.json`.
2. **File-system boundary** - AI tools go through `src/modules/ai/lib/security.ts`; PTY spawn goes through the workspace authorization registry.
3. **Network boundary** - AI HTTP proxy in `src-tauri/src/modules/net.rs` with SSRF and DNS-rebinding defenses.
4. **Secret-storage boundary** - keys live in the OS keychain, never on disk or in `localStorage`.
5. **Terminal escape-sequence boundary** - OSC sequences are parsed and acted on, but never blindly trusted to mutate state.
6. **MCP boundary** - the MCP endpoint listens on loopback and trusts agents on this computer. What a tunnel passes on is refused until the user turns outside access on, and then needs a revocable token with a fixed access level (`src-tauri/src/modules/browser_automation/outside/`).

## Secret-path deny-list

`src/modules/ai/lib/security.ts` refuses reads and writes of obvious secret paths. This applies **on both read and write** and must never be bypassed.

Blocked categories include:

- Files: `.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `known_hosts`, `credentials`, `service-account*.json`, and similar.
- Directories: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.config/gh`, `~/.git`, system dirs (`/etc`, `/proc`, `/sys`), and Windows credential stores.
- System write prefixes: `/etc/`, `/var/db/`, `/usr/bin/`, `/windows/`, `/program files/`, etc.

The comparison surface normalizes paths: backslashes to forward slashes, strips Windows drive letters, strips NTFS alternate data streams, strips trailing dots/spaces, lowercases, and collapses duplicate slashes. Protected directories are matched as exact path or descendant, not raw substring.

`checkReadableCanonical` and `checkWritableCanonical` also canonicalize the path and re-check the resolved form so a symlink at an innocent path pointing into `~/.ssh` is caught.

## Workspace authorization registry

`WorkspaceRegistry` (`src-tauri/src/modules/workspace.rs:20`) tracks directories that PTY spawn, git commands, and AI tools are allowed to operate in.

- `workspace_authorize` adds a directory.
- `authorize_spawn_cwd` rejects a spawn cwd outside an authorized root.
- `authorize_user_spawn_cwd` registers the user's chosen cwd as a new root instead of rejecting it.
- The registry is bootstrapped with the launch directory and the user's home directory (`workspace.rs:135`).

This is the allow side of the file-system boundary. Any new feature that spawns a shell or mutates files outside the current workspace must interact with this registry.

## AI tool approval flow

In `src/modules/ai/tools/tools.ts`:

- Read-only tools (`read_file`, `list_directory`, `grep`, `glob`) auto-execute after passing the deny-list.
- Mutating tools (`write_file`, `create_directory`, `edit`, `multi_edit`, `bash_run`, `bash_background`, the terminal tools that open, close, interrupt or type into a terminal, `spawn_coding_agent`, `send_to_agent` and `browser_close_tab`) are named in their builder's `approval` map; `buildTools` merges the maps and `runAgentStream` passes them as `toolApproval`, so the AI SDK pauses on the call and surfaces a `tool-approval-request` part rendered as a confirmation card.
- `edit` / `multi_edit` enforce a read-before-edit invariant: the model must have read the file earlier in the session.
- A call the deny-list will refuse (a protected path for a file tool, a refused line for `bash_run`, `bash_background` or `terminal_execute`) is not asked about, at any level: the tool refuses it by itself, and the conversation's row says failed. `terminal_insert` runs no such check of its own, so it always asks.

Auto-send after approval uses `lastAssistantMessageIsCompleteWithApprovalResponses`.

### Autonomy levels

A conversation can run some or all mutating calls without an ask (`src/modules/ai/lib/autonomy.ts`). The level is the user's choice for one conversation, in the panel's approvals menu. It lives in memory only: a new conversation and every start of the app begin at Ask. It is read at each tool call, so a change takes hold at the next call, and a card that already waits stays for the user to answer.

- **Ask** (default): every mutating call asks.
- **Auto**: `write_file`, `edit`, `multi_edit` and `create_directory` run unasked when the target lands inside the run's workspace folder. That is decided on the canonical path: the nearest existing folder on the way to the target, links followed, has to be the workspace root or below it. The call still asks, and its card says why, when the path still climbs with `..`, when a folder on the way exists and may not be read, when a name below the root starts with a dot (`.claude`, `.vscode`, `.github` and the like hold what other tools run by themselves), and when the workspace root is the user's home folder or above it (a workspace with no folder of its own falls back to the home folder). Shell, terminal, agent and tab-closing tools ask as before.
- **Yolo**: every tool runs unasked. Under plan mode, what cannot be staged (shell, terminals, agents, closing a tab) still asks.

The level changes who is asked, not what is allowed: the deny-list in `lib/security.ts` and its native counterpart refuse the same paths and commands, the workspace registry still bounds every native file call, a run ends at `MAX_AGENT_STEPS`, and Stop aborts it. A strip under the panel's header shows the level for as long as it is not Ask. At a level where calls run unasked the request carries a note that tells the model so, since its standing prompt calls the approval card the confirmation.

## SSRF and DNS rebinding defense

`src-tauri/src/modules/net.rs` proxies AI provider requests and local-model pings. Before connecting:

1. Resolve the hostname once (`resolve_and_classify`).
2. Classify every resolved IP as public, private, loopback, or blocked metadata.
3. Block cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, AWS IPv6 metadata, etc.).
4. Pin reqwest to the resolved IPs so a second DNS lookup cannot return a different address (DNS rebinding).

Local LLM endpoints are explicitly allowed because the user opted in by pointing Anbo at them, but they are still classified and logged.

## Secret storage

API keys are stored via `secrets_*` commands (`src-tauri/src/modules/secrets.rs`):

- macOS: Keychain via `keyring`
- Windows: Credential Manager via `keyring`
- Linux: a JSON file in the app's local data dir with mode `0600` (atomic write to `.tmp` then rename)

Service constant: `anbo-ai`. Keys never touch disk outside the keychain/Linux secrets file, never go in `localStorage`, and never appear in logs.

## OSC trust gating

The terminal parses OSC sequences from the PTY byte stream:

- **OSC 7** updates the tab cwd.
- **OSC 133 A/B/C/D** marks prompt/command boundaries.
- **OSC 9 / OSC 777** notifications count only as generic attention in the agent detector; agent status comes from the rendered screen.

The agent detector (`src-tauri/src/modules/pty/agent_detect.rs`) is armed by `OSC 133;C;<cmd>` or by a self-armed marker and emits `anbo:agent-signal` events. It is driven **only by OSC sequences**, never by raw output, so a repainting TUI never flaps.

## Invariants

- The deny-list in `security.ts` applies on both read and write. Never bypass it.
- New file-system-touching commands must respect the workspace authorization registry.
- New network-facing commands must go through the `net.rs` proxy or reimplement the same classification and DNS pinning.
- New plugin APIs must be added to `src-tauri/capabilities/default.json`.
- Keys, tokens, and credentials stay in the keychain / Linux secrets file.

## See also

- [`ANBO.md`](../../ANBO.md) - the architecture source of truth
- [`docs/README.md`](../README.md) - index of contributor guides
- [Two-process model](two-process-model.md) - IPC boundary and command catalog
- [AI subsystem](ai-subsystem.md) - tools, approval flow, and provider handling
