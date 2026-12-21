//! A tab whose agent went on in another conversation without Anbo's doing:
//! `/clear` or `/new` typed straight into its terminal. Only the thread's own
//! box told Anbo of one, so a tab kept the conversation from before: its
//! thread showed that one, and after a restart the agent came back to it
//! (round 190, R190-27).
//!
//! Asked once, as a turn ends, and answered only on evidence: Claude writes
//! into the new transcript which session was cleared, agy holds the lock of
//! the conversation it is in, OpenCode names its session in the terminal
//! title, and Codex writes a turn into the rollout it belongs to.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

use super::resume;
use crate::modules::pty::PtyState;
use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

/// A new transcript names the session it was cleared from in its first lines.
const HEAD_BYTES: u64 = 16 * 1024;
/// How often a conversation may have been cleared before the turn that ended.
const MAX_CLEARS: usize = 16;
/// Transcripts of the folder read for that: those written most recently.
const MAX_HEADS: usize = 32;

/// The session the pane's agent is in since `/clear`, when a turn that began
/// at `since_ts` was not in `current`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn anbo_moved_agent_session(
    app: tauri::AppHandle,
    agent: String,
    cwd: String,
    current: String,
    since_ts: u64,
    claimed: Vec<String>,
    pty_id: Option<u32>,
    workspace: Option<WorkspaceEnv>,
    account_dir: Option<String>,
    registry: tauri::State<'_, WorkspaceRegistry>,
) -> Result<Option<String>, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    if !matches!(workspace, WorkspaceEnv::Local) {
        return Ok(None);
    }
    let cwd = authorize_existing_path(&registry, &cwd, &workspace)?
        .to_string_lossy()
        .into_owned();
    let Ok(account) = resume::resolve_account_dir(account_dir.as_deref()) else {
        return Ok(None);
    };
    let claimed: HashSet<String> = claimed.into_iter().filter(|id| *id != current).collect();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let found = match agent.as_str() {
            "claude" => claude(
                &resume::claude_projects_in(account.as_deref())
                    .join(resume::encode_claude_cwd(&cwd)),
                &current,
                since_ts,
                &claimed,
            ),
            "codex" => codex(
                &resume::codex_sessions_in(account.as_deref()),
                &cwd,
                &current,
                since_ts,
                &claimed,
            ),
            "antigravity" => pty_id
                .and_then(|id| {
                    super::antigravity_session::find(&app.state::<PtyState>(), id, &claimed)
                })
                .filter(|id| *id != current),
            "opencode" => pty_id
                .and_then(|id| app.state::<PtyState>().title_of(id))
                .and_then(|title| {
                    resume::moved_opencode_session(&cwd, &current, since_ts, &claimed, &title)
                }),
            _ => None,
        };
        if let Some(id) = &found {
            log::info!("[anbo] {agent} went on in session {id} after {current}");
        }
        found
    })
    .await
    .map_err(|error| error.to_string())
}

/// The transcript at the end of the `/clear`s that began at `current`: written
/// to in the turn, which `current` was not.
fn claude(dir: &Path, current: &str, since_ts: u64, claimed: &HashSet<String>) -> Option<String> {
    let mut written: Vec<(u64, String, std::path::PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let id = path.file_stem()?.to_str()?.to_string();
            if path.extension()? != "jsonl" || !resume::is_uuid(&id) {
                return None;
            }
            Some((
                resume::metadata_activity_ms(&entry.metadata().ok()?)?,
                id,
                path,
            ))
        })
        .collect();
    if written
        .iter()
        .any(|(at, id, _)| id == current && *at >= since_ts)
    {
        return None;
    }
    written.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    written.truncate(MAX_HEADS);
    let cleared: HashMap<String, (u64, String)> = written
        .into_iter()
        .filter_map(|(at, id, path)| Some((cleared_from(&path)?, (at, id))))
        .collect();
    let mut last: Option<&(u64, String)> = None;
    for _ in 0..MAX_CLEARS {
        let Some(next) = cleared.get(last.map_or(current, |(_, id)| id)) else {
            break;
        };
        last = Some(next);
    }
    last.filter(|(at, id)| *at >= since_ts && id != current && !claimed.contains(id))
        .map(|(_, id)| id.clone())
}

/// The session a Claude transcript began from by `/clear`, if it did.
fn cleared_from(path: &Path) -> Option<String> {
    let mut head = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(HEAD_BYTES)
        .read_to_end(&mut head)
        .ok()?;
    String::from_utf8_lossy(&head)
        .lines()
        .filter(|line| line.contains("\"derived-from\""))
        .find_map(|line| {
            let value: serde_json::Value = serde_json::from_str(line).ok()?;
            value.get("sessions")?.as_array()?.iter().find_map(|from| {
                (from.get("via")?.as_str()? == "clear")
                    .then(|| from.get("id")?.as_str().map(str::to_string))?
            })
        })
}

/// Codex names no origin, so the turn has to be in exactly one other rollout
/// of the folder, and not in the tab's own.
fn codex(
    sessions: &Path,
    cwd: &str,
    current: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
) -> Option<String> {
    let expected = resume::normalized_cwd(cwd);
    let mut found: Option<String> = None;
    for path in resume::codex_session_files(sessions) {
        if resume::session_activity_ms(&path).is_none_or(|at| at < since_ts) {
            continue;
        }
        let Some((id, session_cwd)) = resume::codex_session_meta(&path) else {
            continue;
        };
        if id == current {
            return None;
        }
        if claimed.contains(&id) || resume::normalized_cwd(&session_cwd) != expected {
            continue;
        }
        if found.replace(id).is_some() {
            return None;
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const A: &str = "11111111-2222-4333-8444-555555555555";
    const B: &str = "22222222-2222-4333-8444-555555555555";
    const C: &str = "33333333-2222-4333-8444-555555555555";

    /// Writes a file and gives it a time `ago` seconds back.
    fn written(path: &Path, text: &str, ago: u64) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        let at = SystemTime::now() - Duration::from_secs(ago);
        let file = std::fs::File::options().write(true).open(path).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTimesExt;
            file.set_times(std::fs::FileTimes::new().set_modified(at).set_created(at))
                .unwrap();
        }
        #[cfg(not(windows))]
        file.set_times(std::fs::FileTimes::new().set_modified(at))
            .unwrap();
    }

    fn ago(seconds: u64) -> u64 {
        (SystemTime::now() - Duration::from_secs(seconds))
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    fn transcript(dir: &Path, id: &str, from: Option<(&str, &str)>, age: u64) {
        let origin = from.map_or(String::new(), |(from, via)| {
            format!("{{\"type\":\"derived-from\",\"v\":1,\"sessionId\":\"{id}\",\"sessions\":[{{\"type\":\"claude_code_session\",\"id\":\"{from}\",\"via\":\"{via}\"}}]}}\n")
        });
        written(
            &dir.join(format!("{id}.jsonl")),
            &format!(
                "{{\"type\":\"mode\",\"sessionId\":\"{id}\"}}\n{origin}{{\"type\":\"user\"}}\n"
            ),
            age,
        );
    }

    fn claimed(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[cfg(windows)]
    #[test]
    fn a_claude_cleared_in_its_terminal_is_followed_to_where_its_turn_was() {
        let dir = tempfile::tempdir().unwrap();
        transcript(dir.path(), A, None, 60);
        transcript(dir.path(), B, Some((A, "clear")), 1);
        assert_eq!(
            claude(dir.path(), A, ago(10), &claimed(&[])).as_deref(),
            Some(B)
        );
        // Another tab holds it already.
        assert_eq!(claude(dir.path(), A, ago(10), &claimed(&[B])), None);
        // Cleared twice before the turn: the second one has it.
        transcript(dir.path(), B, Some((A, "clear")), 30);
        transcript(dir.path(), C, Some((B, "clear")), 1);
        assert_eq!(
            claude(dir.path(), A, ago(10), &claimed(&[])).as_deref(),
            Some(C)
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_claude_whose_turn_was_in_its_own_session_stays() {
        let dir = tempfile::tempdir().unwrap();
        // Cleared once, long ago, then resumed by hand in this tab.
        transcript(dir.path(), A, None, 1);
        transcript(dir.path(), B, Some((A, "clear")), 1);
        assert_eq!(claude(dir.path(), A, ago(10), &claimed(&[])), None);
        // Nothing was written in the turn: it was stopped before it began.
        transcript(dir.path(), A, None, 60);
        transcript(dir.path(), B, Some((A, "clear")), 50);
        assert_eq!(claude(dir.path(), A, ago(10), &claimed(&[])), None);
        // A fork is another tab's, and a session beside it is nobody's news.
        transcript(dir.path(), B, Some((A, "fork")), 1);
        transcript(dir.path(), C, None, 1);
        assert_eq!(claude(dir.path(), A, ago(10), &claimed(&[])), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_codex_turn_moves_the_tab_only_to_the_one_rollout_it_can_be_in() {
        let root = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let cwd = work.path().to_string_lossy().into_owned();
        let rollout = |id: &str, folder: &str, age: u64| {
            let meta = serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":folder}});
            written(
                &root.path().join(format!("2026/12/21/rollout-{id}.jsonl")),
                &format!("{meta}\n"),
                age,
            );
        };
        rollout(A, &cwd, 60);
        rollout(B, &cwd, 1);
        assert_eq!(
            codex(root.path(), &cwd, A, ago(10), &claimed(&[])).as_deref(),
            Some(B)
        );
        rollout(C, "C:/elsewhere", 1);
        assert_eq!(
            codex(root.path(), &cwd, A, ago(10), &claimed(&[])).as_deref(),
            Some(B)
        );
        // Two could be it, or the turn was in the tab's own: it stays.
        rollout(C, &cwd, 1);
        assert_eq!(codex(root.path(), &cwd, A, ago(10), &claimed(&[])), None);
        assert_eq!(
            codex(root.path(), &cwd, A, ago(10), &claimed(&[C])).as_deref(),
            Some(B)
        );
        rollout(A, &cwd, 1);
        assert_eq!(codex(root.path(), &cwd, A, ago(10), &claimed(&[C])), None);
    }
}
