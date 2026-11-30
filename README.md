<div align="center">
  <img src="public/logo.svg" width="144" height="144" alt="Anbo" />
  <h1>Anbo</h1>

  <p><strong>Lightweight Terminal-first AI-native dev workspace.</strong></p>

  <p>
    <img src="https://img.shields.io/github/v/release/mramdann/anbo-ai?label=version&color=blue" alt="version" />
    <img src="https://img.shields.io/github/downloads/mramdann/anbo-ai/total?label=downloads&color=blue" alt="downloads" />
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey" alt="platform" />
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

> ### 🍴 Anbo is a fork of [Terax](https://github.com/crynta/terax-ai)
> Anbo is built on top of the excellent [Terax](https://github.com/crynta/terax-ai) project by [crynta](https://github.com/crynta). All credit for the core architecture, terminal, editor, and AI foundations goes to the original Terax maintainers. Anbo is a personal fork that diverges with its own tweaks, branding, and experiments. If you're looking for the upstream project, please visit [Terax](https://github.com/crynta/terax-ai).

Anbo is a lightweight open-source terminal (ADE) built on Tauri 2 + Rust and React 19. A native PTY backend with a WebGL renderer, an agentic AI side-panel that runs against your own keys or fully local models, plus a code editor, file explorer, source control with a git graph, and a built-in browser pane. CLI agents run in workspace tabs and drive the browser, shared terminals and each other through a local MCP server, and AnboVoice types what you say into any app. On Windows the installer is about 5 MB and the app about 12 MB on disk. No telemetry. No account.

## Screenshots

<table>
  <tr>
    <td align="center"><img src="docs/terminal.png" alt="Terminal" /><br/><sub>Multi-tab terminal with WebGL rendering</sub></td>
    <td align="center"><img src="docs/themes.png" alt="Themes and background image" /><br/><sub>Custom themes, presets, and background images</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/web-preview.png" alt="Browser" /><br/><sub>Built-in browser for dev servers and the web</sub></td>
    <td align="center"><img src="docs/source-control.png" alt="Source control and git graph" /><br/><sub>Source control panel with git graph in history</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/ai-workflow.png" alt="AI window" /><br/><sub>Agentic AI workflow with edit diffs in the code editor</sub></td>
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

- Launch Claude, Codex, OpenCode, Antigravity, and Kimi in independent workspace-scoped terminal tabs, or add your own launchers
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
- **Approvals per conversation:** Ask (the default), Auto files (file changes inside the workspace folder run unasked) or Yolo (nothing asks); every start begins at Ask
- **Composer:** snippets via `#handle`, files via `@path`, slash commands, voice input, attach-to-agent from explorer or selection
- **Custom agents** with their own system prompt and tool subset
- **Plan mode** for multi-step work, generates and confirms before doing

## Install

Latest installers are on the [Releases](https://github.com/mramdann/anbo-ai/releases/latest) page.

### Windows notes

- The release pipeline is prepared to Authenticode-sign Windows installers through SignPath and refuses to publish when trusted signing is unavailable. Until SignPath Foundation finishes provisioning the GitHub.com trusted build system for Anbo, available installers remain historical unsigned builds and may show a SmartScreen warning.
- Default shell detection: `pwsh.exe` (PowerShell 7+) -> `powershell.exe` (Windows PowerShell 5.1) -> `cmd.exe`.
- WSL is a first-class workspace environment, not a wrapped subprocess.

### Linux notes

- **AppImage:** needs FUSE. Without it: `./Anbo_*.AppImage --appimage-extract-and-run`. On Wayland with rendering glitches, try `WEBKIT_DISABLE_DMABUF_RENDERER=1`. Otherwise the `.deb` / `.rpm` packages link against the system GTK stack and tend to be smoother.
- **Upstream packages:** community packages for the original Terax project (Arch AUR `terax-bin`, NixOS flake) track Terax, not Anbo. For Anbo, prefer the build-from-source instructions below or the release bundles above.

## Release integrity

- Official Windows binaries are built only from this repository by GitHub Actions after the exact release commit passes CI.
- The release pipeline refuses to publish a Windows installer unless Windows validates its trusted Authenticode signature. See the [code signing policy](CODE_SIGNING_POLICY.md).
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

If another program holds port 7331 when Anbo starts, the endpoint listens on 17331 instead, or on 27331 if that is taken too, and a notice names the port in use. Agents started from Anbo are set up for that port at every launch; a client configured by hand has to be pointed at it, or the other program closed and Anbo restarted.

## Build from source

**Prerequisites**
- Rust (stable), https://rustup.rs
- Node 20+ and [pnpm](https://pnpm.io)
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

Issues and PRs are welcome! Feel free to open issues, suggest features, or submit pull requests against this fork. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [architecture docs](docs/README.md) for more details.

## Acknowledgements

Anbo would not exist without [Terax](https://github.com/crynta/terax-ai) and its contributors. This fork keeps the original Apache-2.0 license and inherits the upstream's design and engineering. 🙏

## License

Anbo is licensed under the Apache-2.0 License. For more information on our dependencies, see [Apache License 2.0](LICENSE).
