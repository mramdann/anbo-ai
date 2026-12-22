<div align="center">
  <img src="public/logo.svg" width="144" height="144" alt="Anbo" />
  <h1>Anbo</h1>

  <p><strong>A lightweight, terminal-first workspace for AI coding agents.</strong></p>

  <p>
    <img src="https://img.shields.io/github/v/release/mramdann/anbo-ai?label=version&color=blue" alt="version" />
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license: Apache-2.0" />
    <img src="https://img.shields.io/badge/installers-Windows%20x64-lightgrey" alt="installers: Windows x64" />
  </p>

  <p>
    <a href="https://github.com/mramdann/anbo-ai/releases/latest">Releases</a>
    ·
    <a href="https://github.com/mramdann/anbo-ai/issues">Issues</a>
    &middot;
    <a href="PRIVACY.md">Privacy</a>
    &middot;
    <a href="CODE_SIGNING_POLICY.md">Code signing</a>
    ·
    <a href="https://github.com/crynta/terax-ai">Upstream: Terax</a>
  </p>
</div>

---

Anbo is an open-source desktop workspace where AI coding agents work next to you. Run Claude Code, Codex and other agent CLIs side by side in real terminal tabs, give them a browser, shared terminals and each other through a local MCP server, and see at a glance which one is working and which one needs you. Around them sit a code editor, file explorer, source control with a git graph, a built-in AI panel that runs on your own keys or fully local models, and AnboVoice, which types what you say into any app.

It is built on Tauri 2, Rust and React 19, with a native PTY backend and a WebGL terminal renderer. On Windows the installer is about 6 MB and the app about 13 MB on disk, using the WebView2 runtime that ships with Windows. No telemetry. No account.

> **Built on [Terax](https://github.com/crynta/terax-ai).** Anbo started in August 2026 as a fork of Terax by [crynta](https://github.com/crynta) and is now maintained as its own project with its own releases. The terminal, code editor, file explorer, source control, themes and the AI side panel come from Terax, and the credit for them goes to its maintainers. The agent workspace, the local MCP server with its browser, terminal and agent tools, the Chrome and Edge connection, and AnboVoice were built in Anbo. Upstream changes are reviewed and ported by hand. If you are looking for the original project, visit [Terax](https://github.com/crynta/terax-ai).

## Screenshots

<p align="center">
  <img src="docs/screenshots/agents.png" alt="Claude Code and Codex side by side in one Anbo workspace, with a GitHub page open in Anbo's browser" />
  <br/><sub>Claude Code and Codex side by side. Claude read this repository's page in Anbo's built-in browser through Anbo's MCP tools.</sub>
</p>

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/launch.png" alt="A workspace's start page with a row of agent CLIs to launch" /><br/><sub>Launch any agent CLI into a workspace</sub></td>
    <td align="center"><img src="docs/screenshots/editor-git.png" alt="The code editor next to the git history" /><br/><sub>Code editor and git history</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/screenshots/ai-approval.png" alt="The AI panel asking to approve an edit, with the diff open beside it" /><br/><sub>The built-in AI panel asks before it edits: review the diff, then approve or deny</sub></td>
  </tr>
</table>

## Features

### Terminal

- xterm.js with WebGL renderer, multi-tab with background streaming
- GPU-accelerated block-based terminal with editor-like command input
- Native PTY backend via `portable-pty` (zsh, bash, pwsh, fish, cmd)
- Split panels (horizontal and vertical)
- Inline search, link detection, true-color
- Per-tab workspace environments on Windows (Local, or any installed WSL distro)

### Code editor

- CodeMirror 6 (supports all popular languages - TS/JS, Rust, Python, Go, C/C++, Java, HTML/CSS, JSON, Markdown, etc.)
- Inline AI autocomplete with local model support
- AI edit diffs, accept or reject hunk by hunk
- Vim mode
- Ten built-in editor themes: Atom One, Aura, Copilot, GitHub Dark / Light, Gruvbox Dark, Nord, Tokyo Night, Xcode Dark / Light

### Source control

- Stage / unstage hunks, commit (Cmd+Enter / Ctrl+Enter), push with upstream awareness
- Branch display including detached HEAD state
- Git history pane with a real commit graph (lane rendering for merges and branches)
- Commit search and filter, click through to the remote commit page

### File explorer

- Catppuccin icon theme
- Fuzzy search, keyboard navigation, inline rename, context actions
- Attach files and selections directly to the AI side-panel

### Browser

- Built-in native browser tab: navigate any HTTP/HTTPS URL, including external sites, with back / forward / reload / stop
- Curated dev-server port presets and a sandboxed iframe fallback
- A tidy layout that keeps a workspace's browser tabs in their own side panel
- **Connect Chrome or Edge:** drive your own browser profiles through the Anbo extension; their tabs dock inside Anbo
- **Design mode:** mark up a page with boxes, arrows, sketches and picked elements, then send the numbered notes and an annotated capture to an agent
- **Agent automation over MCP:** more than 30 `browser_*` tools that work on background tabs without taking focus. Open with an initial read, find by role, label, text or test id, act through refs with `waitFor` postconditions, fill forms, drag, hover, emulate devices, take full-page screenshots, and read console logs and network requests. Plus an `anbo-browser` CLI / MCP sidecar

### CLI agents

- Launch Claude Code, Codex, Antigravity, Pi, OpenCode, Kimi and Grok in independent workspace-scoped terminal tabs, or add your own launchers
- Resume supported CLI sessions while preserving tab identity and multi-pane layouts
- Assign readable per-workspace callsigns such as `spica-codex:21`
- See whether each agent is working or waiting, with an alert when one needs you
- Coordinate agents through local MCP tools: `agent_spawn`, `agent_list`, `agent_status`, `agent_read`, `agent_send`, and `agent_wait`
- Give agents shared terminals through `terminal_open`, `terminal_execute`, `terminal_wait`, and `terminal_read`, separate from the terminals they type in
- Run background agents without activating their workspace or stealing the user's current tab focus

### AnboVoice

- System-wide voice typing: a movable orb types what you say into the focused app
- Hold a key you choose (such as Win) to talk and release it to type, or toggle hands-free recording with Ctrl+Alt+Space, which types each sentence as you pause
- A language setting keeps recognition in the language you speak
- Transcription through Groq or OpenAI with your own key, or fully local with whisper.cpp

### Themes and customization

- Custom themes built in-app, switch between bundled presets and your own
- Create your own themes, share them or import from the community
- Background images with adjustable opacity and blur
- Editor theme is independent from the app theme

### AI

- **BYOK providers:** OpenAI, Anthropic, Google (Gemini), Groq, xAI (Grok), Cerebras, OpenRouter, DeepSeek, Mistral, plus any OpenAI-compatible endpoint
- **Local / offline:** LM Studio, MLX, Ollama
- **Agentic workflow:** plans, sub-agents, project memory via `ANBO.md`, file read / write / edit / multi-edit / grep / glob, bash with approval gating, background processes
- **Approvals per conversation:** Ask (the default), Auto (file changes inside the workspace folder run unasked) or Yolo (nothing asks); every start begins at Ask
- **Composer:** snippets via `#handle`, files via `@path`, slash commands, voice input, attach-to-agent from explorer or selection
- **Custom agents** with their own system prompt and tool subset
- **Plan mode** for multi-step work, generates and confirms before doing

## Install

The Windows installer (x64) is on the [Releases](https://github.com/mramdann/anbo-ai/releases/latest) page. Installed copies update themselves from there.

macOS and Linux have no release builds yet. The Rust side is built and tested in CI on Linux, macOS and Windows, but the app itself is used and tested day to day on Windows; to try it elsewhere, [build from source](#build-from-source).

### Windows notes

- The installer is not Authenticode-signed yet, so Windows may show `Publisher: Unknown` or a SmartScreen warning. Signing through SignPath Foundation is prepared in the release pipeline and turns on once their setup for Anbo is finished. Every update is still checked against Tauri's updater signature.
- Default shell detection: `pwsh.exe` (PowerShell 7+) -> `powershell.exe` (Windows PowerShell 5.1) -> `cmd.exe`.
- WSL is a first-class workspace environment, not a wrapped subprocess.

### Linux notes

- **AppImage (from a source build):** needs FUSE. Without it: `./Anbo_*.AppImage --appimage-extract-and-run`. On Wayland with rendering glitches, try `WEBKIT_DISABLE_DMABUF_RENDERER=1`. The `.deb` / `.rpm` bundles link against the system GTK stack and tend to be smoother.
- **Upstream packages:** community packages for the original Terax project (Arch AUR `terax-bin`, NixOS flake) track Terax, not Anbo.

## Release integrity

- Official Windows installers are built only from this repository by GitHub Actions, after the exact release commit passes CI.
- With SignPath signing on, the release pipeline refuses to publish an installer whose Authenticode signature Windows does not validate. Until then installers are published unsigned, and each release's notes say so. See the [code signing policy](CODE_SIGNING_POLICY.md).
- Updater packages are signed with Tauri's updater key. Anbo verifies that signature before installing an update.
- Anbo's data and network behavior is documented in the [privacy policy](PRIVACY.md). Anbo has no telemetry and sends project or prompt data only to services explicitly selected by the user; update checks retrieve release metadata from this GitHub repository.

## Configure AI

1. Open **Settings -> AI**.
2. Pick a provider and paste your API key. For local inference, point Anbo at your LM Studio / MLX / Ollama endpoint.
3. Keys are written to the OS keychain via `keyring`. They never touch disk or localStorage.

## Connect to Anbo MCP

Enable **Settings -> Browser automation** and connect an MCP client to Anbo's loopback-only endpoint:

```json
{
  "mcpServers": {
    "anbomcp": {
      "type": "http",
      "url": "http://127.0.0.1:7331/mcp"
    }
  }
}
```

The server exposes `browser_*` automation, `agent_*` orchestration, `terminal_*` shared terminals, and `skills_*` tools; the built-in `anbo` skill (`skills_read`) tells an agent how to use them. Agent operations require an explicit workspace path or space id and never switch the user's active workspace. Automatic project-local MCP setup is available for Claude, Codex, OpenCode, and Antigravity from Settings. The HTTP endpoint accepts loopback connections only and does not require a token in project configuration.

To let an agent elsewhere use these tools, such as Claude on the web or the Gemini app, turn on **Settings -> Remote access -> Agents outside this computer**, point an https tunnel of your own (Cloudflare Tunnel, Tailscale Funnel) at `http://127.0.0.1:7331`, and add `https://<your address>/mcp` to the app as a custom connector. It opens a page of Anbo's; type the one-time code that Settings made there. The code decides what the app may do: read only, the browser, or everything. In the Gemini app, reload once after adding it (View -> Reload), or Gemini says it has no access to Anbo. Until you turn it on, Anbo refuses whatever comes through a tunnel.

If another program holds port 7331 when Anbo starts, the endpoint listens on 17331 instead, or on 27331 if that is taken too, and a notice names the port in use. Agents started from Anbo are set up for that port at every launch; a client configured by hand has to be pointed at it, or the other program closed and Anbo restarted.

## Build from source

**Prerequisites**
- Rust (stable), https://rustup.rs
- Node 22+ and [pnpm](https://pnpm.io)
- Tauri prerequisites for your platform, https://tauri.app/start/prerequisites/

**Run**
```bash
pnpm install
pnpm tauri dev          # development
pnpm tauri build        # production bundle
```

**Checks**
```bash
pnpm lint
pnpm check-types
pnpm test
cd src-tauri && cargo clippy --all-targets --locked -- -D warnings   # Rust lint (matches CI)
cd src-tauri && cargo nextest run --locked                           # or: cargo test --locked
```

## Tech stack

Tauri 2, Rust, `portable-pty`, React 19, TypeScript, Vite, xterm.js, CodeMirror 6, Vercel AI SDK 7, Tailwind v4, shadcn/ui, Zustand.

## Contributing

Issues and pull requests are welcome: report a bug, suggest a feature, or send a fix. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [architecture docs](docs/README.md) for more details.

## Acknowledgements

Anbo would not exist without [Terax](https://github.com/crynta/terax-ai) and its contributors. Anbo keeps Terax's Apache-2.0 license and builds on its design and engineering. 🙏

## License

Anbo is licensed under the [Apache License 2.0](LICENSE), like Terax. See [NOTICE.md](NOTICE.md) for attributions.
