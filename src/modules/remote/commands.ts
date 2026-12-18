/**
 * The commands a remote page (round 180) may have Anbo run, shared by the
 * page's Tauri stand-in, which sends only these, and Anbo's host, which
 * runs only these. Reads, and the work of the thread itself; nothing that
 * runs a command line. The one write is a turn's Revert, which puts back
 * only files of one of this repository's checkpoints, with an Undo; the
 * host checks each command's folders, terminals and sessions (hostArgs.ts).
 */
export const REMOTE_COMMANDS: ReadonlySet<string> = new Set([
  "anbo_subagent_overview",
  "anbo_side_chat_run",
  "anbo_side_chat_stop",
  "anbo_list_pull_requests",
  "anbo_list_agent_sessions",
  "anbo_search_agent_sessions",
  "anbo_export_agent_thread",
  "anbo_claude_models",
  "anbo_chat_image",
  "anbo_chat_file",
  "fs_search",
  "pty_listening_ports",
  "pty_stop_process",
  "git_checkpoint_list",
  "git_checkpoint_diff",
  "git_checkpoint_commits",
  "git_checkpoint_base",
  "git_checkpoint_revert_plan",
  "git_checkpoint_revert",
]);

/** Followers of a transcript, and the command that stops each. Their keys
 *  are made the page's own, so they never replace Anbo's. */
export const REMOTE_WATCHES: Readonly<Record<string, string>> = {
  anbo_watch_agent_chat: "anbo_unwatch_agent_chat",
  anbo_watch_agent_subchat: "anbo_unwatch_agent_chat",
  anbo_watch_codex_turn: "anbo_unwatch_codex_turn",
};

export const REMOTE_UNWATCHES: ReadonlySet<string> = new Set(
  Object.values(REMOTE_WATCHES),
);

export function remoteRuns(cmd: string): boolean {
  return (
    REMOTE_COMMANDS.has(cmd) ||
    cmd in REMOTE_WATCHES ||
    REMOTE_UNWATCHES.has(cmd)
  );
}
