//! The repository's recent pull requests for `#` in a thread's message box
//! (round 178), as T3 lists them: asked from the GitHub CLI (`gh`), which
//! knows the repository from the folder and the user's own sign-in. Nothing
//! is listed when `gh` is missing or not signed in. Kept per folder for a
//! minute.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

const KEEP_FOR: Duration = Duration::from_secs(60);
const ANSWER_WITHIN: Duration = Duration::from_secs(15);
const MAX_OUTPUT: usize = 512 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    number: u64,
    title: String,
    url: String,
    state: String,
    #[serde(default)]
    head_ref_name: String,
}

type Cache = Mutex<HashMap<PathBuf, (Instant, Vec<PullRequest>)>>;

fn cache() -> &'static Cache {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[tauri::command]
pub async fn anbo_list_pull_requests(
    app: tauri::AppHandle,
    cwd: String,
) -> Result<Vec<PullRequest>, String> {
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    if let Some((at, list)) = cache().lock().unwrap().get(&cwd) {
        if at.elapsed() < KEEP_FOR {
            return Ok(list.clone());
        }
    }
    let folder = cwd.clone();
    let list = tauri::async_runtime::spawn_blocking(move || ask_gh(&folder))
        .await
        .map_err(|e| e.to_string())??;
    let mut cache = cache().lock().unwrap();
    if cache.len() > 32 {
        cache.clear();
    }
    cache.insert(cwd, (Instant::now(), list.clone()));
    Ok(list)
}

fn ask_gh(cwd: &Path) -> Result<Vec<PullRequest>, String> {
    let program = crate::modules::path_env::resolve_binary("gh")
        .ok_or("the GitHub CLI (gh) was not found on PATH")?;
    let mut command = Command::new(program);
    command
        .args([
            "pr",
            "list",
            "--state",
            "all",
            "--limit",
            "30",
            "--json",
            "number,title,url,state,headRefName",
        ])
        .current_dir(cwd)
        // Never a prompt: no pager, no question about the repository.
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_PAGER", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::modules::proc::hide_console(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("could not start gh: {e}"))?;
    let mut stdout = child.stdout.take().ok_or("no output from gh")?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = (&mut stdout).take(MAX_OUTPUT as u64).read_to_end(&mut out);
        let _ = tx.send(out);
    });
    let out = rx.recv_timeout(ANSWER_WITHIN);
    if out.is_err() {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let out = out.map_err(|_| "gh did not answer in time".to_string())?;
    if !status.success() {
        return Err("gh could not list this repository's pull requests".into());
    }
    parse(&out)
}

fn parse(out: &[u8]) -> Result<Vec<PullRequest>, String> {
    let list: Vec<PullRequest> =
        serde_json::from_slice(out).map_err(|_| "gh answered in an unknown form")?;
    Ok(list
        .into_iter()
        .filter(|pr| pr.url.starts_with("https://"))
        .map(|mut pr| {
            pr.title = pr.title.chars().take(200).collect();
            pr
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_gh_answers() {
        let out = br#"[{"number":12,"title":"Fix it","url":"https://github.com/o/r/pull/12","state":"OPEN","headRefName":"fix"},{"number":3,"title":"x","url":"file:///c","state":"MERGED"}]"#;
        let list = parse(out).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].number, 12);
        assert_eq!(list[0].head_ref_name, "fix");
        assert!(parse(b"oops").is_err());
    }
}
