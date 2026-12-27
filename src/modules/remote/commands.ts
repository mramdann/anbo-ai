/**
 * What a paired device (round 185: the whole app, as T3 gives its paired
 * devices) may have Anbo run. Every command goes to Anbo except these: the
 * ones that act on the computer's own windows, voice, screen or remote
 * access, and the ones the device answers itself (its clipboard, its own
 * start-up). Shared by the page's Tauri stand-in and Anbo's host.
 */

/** Never run for a device: they act on the computer's own screen, close
 *  the computer's terminals, or answer for its window. */
const DENIED_PREFIXES = [
  "browser_embed_",
  "browser_external_",
  "browser_automation_",
  "browser_design_",
  "global_voice_",
  "whisper_runtime_",
  "anbo_snapshot_",
  "remote_",
] as const;

const DENIED: ReadonlySet<string> = new Set([
  "pty_page_start",
  "pty_close_left",
  "pty_adopt",
  "pty_agent_again",
  "ui_reply",
  "open_settings_window",
  "refresh_window_presentation",
  "packaged_smoke_ready",
  "agent_cleanup_hooks",
  "anbo_keep_awake",
  "anbo_run_gate_script",
  "browser_set_agent_callsigns",
  "browser_note_opened_from",
  "browser_mcp_retry",
  "browser_clear_data",
  "browser_data_usage",
]);

export function remoteDenied(cmd: string): boolean {
  if (cmd.startsWith("plugin:")) return false;
  return DENIED.has(cmd) || DENIED_PREFIXES.some((p) => cmd.startsWith(p));
}

/** Followers of a transcript, and the command that stops each. Their keys
 *  are made the device's own, so they never replace Anbo's. */
export const REMOTE_WATCHES: Readonly<Record<string, string>> = {
  anbo_watch_agent_chat: "anbo_unwatch_agent_chat",
  anbo_watch_agent_subchat: "anbo_unwatch_agent_chat",
  anbo_watch_codex_turn: "anbo_unwatch_codex_turn",
  anbo_watch_agent_usage: "anbo_unwatch_agent_usage",
};

export const REMOTE_UNWATCHES: ReadonlySet<string> = new Set(
  Object.values(REMOTE_WATCHES),
);

/** Commands whose `key` names something Anbo keeps per key: a device's own
 *  must never stand in for the computer's. */
export const KEYED_COMMANDS: ReadonlySet<string> = new Set([
  ...Object.keys(REMOTE_WATCHES),
  ...REMOTE_UNWATCHES,
  "anbo_side_chat_run",
  "anbo_side_chat_stop",
]);

/** Events Anbo never sends a device: requests the computer's own window
 *  answers. A device that answered one too would answer twice. */
export function remoteEventDenied(event: string): boolean {
  return (
    // The computer's own window: its closing, focus, size and drops.
    event.startsWith("tauri://") ||
    event.startsWith("anbo://remote-") ||
    event.startsWith("anbo://global-voice") ||
    event.endsWith("-request") ||
    event === "anbo:open-file" ||
    event === "anbo:open-folder" ||
    event === "anbo:snapshot-window" ||
    event === "anbo:window-front"
  );
}

/** Events a device's own page sends that Anbo has to hear as well: a
 *  setting, a key, a theme or an AI agent changed. */
export const SHARED_EMITS: ReadonlySet<string> = new Set([
  "anbo://prefs-changed",
  "anbo://ai-keys-changed",
  "anbo://custom-themes-changed",
  "anbo://ai-agents-changed",
  "anbo://ai-snippets-changed",
]);

/** The files a device shares with the computer rather than keeping its own:
 *  settings, themes and the AI panel's agents and snippets. */
export const SHARED_STORE_FILES: ReadonlySet<string> = new Set([
  "anbo-settings.json",
  "anbo-custom-themes.json",
  "anbo-ai-agents.json",
  "anbo-ai-snippets.json",
]);

/** The settings each screen has for itself, though their file is shared: a
 *  page that zoomed or went to Threads did so on the computer too (r205). */
export const SCREEN_SETTINGS: ReadonlySet<unknown> = new Set([
  "agentView",
  "zoomLevel",
]);
