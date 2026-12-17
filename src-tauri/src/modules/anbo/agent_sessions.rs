//! The Claude and Codex sessions of one workspace folder, for the thread list
//! (round 174): what each was about, so an old one can be opened again as a
//! thread, and a search through what was said in them.
//!
//! Read only. Nothing here writes into a CLI's session folder: a session is
//! opened again by the CLI's own resume, and found by the CLI's own files.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::Manager;

use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

/// How much of a transcript's start is read for its first prompt.
const HEAD_BYTES: u64 = 256 * 1024;
/// How much of its end is read for the latest title.
const TAIL_BYTES: u64 = 256 * 1024;
/// Newest sessions kept in a listing.
const MAX_LISTED: usize = 400;
/// Sessions a search stops at.
const MAX_HITS: usize = 40;
const SNIPPET_AROUND: usize = 70;
const MAX_ACCOUNTS: usize = 8;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PastSession {
    pub agent: &'static str,
    pub session_id: String,
    pub account_dir: Option<String>,
    /// The title the user gave it, else the CLI's own.
    pub title: Option<String>,
    pub first_prompt: Option<String>,
    pub started_ms: u64,
    pub updated_ms: u64,
    pub bytes: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionHit {
    pub agent: &'static str,
    pub session_id: String,
    pub account_dir: Option<String>,
    /// "user" or "assistant": who said it.
    pub role: &'static str,
    pub snippet: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearch {
    pub hits: Vec<SessionHit>,
    /// False when a newer search started before this one ended.
    pub complete: bool,
    pub searched: usize,
}

/// What one transcript said about itself, kept while its size and time stay.
#[derive(Clone)]
struct Cached {
    len: u64,
    modified: u64,
    session: Option<PastSession>,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Cached>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

static SEARCH_GENERATION: AtomicU64 = AtomicU64::new(0);

fn modified_ms(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_millis() as u64)
}

fn read_range(path: &Path, start: u64, max: u64) -> Option<Vec<u8>> {
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(max).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// Whole lines of `bytes`; a range that starts inside a line drops that part.
fn whole_lines(bytes: &[u8], from_start: bool) -> impl Iterator<Item = &[u8]> {
    let skip_first = !from_start;
    bytes
        .split(|byte| *byte == b'\n')
        .enumerate()
        .filter(move |(index, _)| !(skip_first && *index == 0))
        .map(|(_, line)| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty())
}

fn one_line(text: &str, limit: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.len() <= limit {
        return flat;
    }
    let mut end = limit;
    while !flat.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &flat[..end])
}

/// A prompt the user typed, not a command's echo, a reminder or other text
/// the CLI wrote under the user's name.
fn typed_prompt(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty() && !text.starts_with('<') && !text.starts_with("Caveat:")).then_some(text)
}

/// The text a Claude user or assistant record shows, without tool calls or
/// tool results.
fn claude_text(record: &Value) -> Option<(&'static str, String)> {
    let role = match record.get("type").and_then(Value::as_str)? {
        "user" => "user",
        "assistant" => "assistant",
        _ => return None,
    };
    if record.get("isMeta").and_then(Value::as_bool) == Some(true)
        || record.get("isSidechain").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let content = record.get("message")?.get("content")?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let text = if role == "user" {
        typed_prompt(&text)?.to_string()
    } else {
        text.trim().to_string()
    };
    (!text.is_empty()).then_some((role, text))
}

/// The text a Codex record shows as said by the user or the agent.
fn codex_text(record: &Value) -> Option<(&'static str, String)> {
    let payload = record.get("payload")?;
    match (
        record.get("type").and_then(Value::as_str)?,
        payload.get("type").and_then(Value::as_str)?,
    ) {
        ("event_msg", "user_message") => {
            let text = payload.get("message").and_then(Value::as_str)?;
            Some(("user", typed_prompt(text)?.to_string()))
        }
        ("event_msg", "agent_message") => {
            let text = payload.get("message").and_then(Value::as_str)?.trim();
            (!text.is_empty()).then(|| ("assistant", text.to_string()))
        }
        _ => None,
    }
}

fn claude_title(record: &Value) -> Option<(bool, String)> {
    let (custom, key) = match record.get("type").and_then(Value::as_str)? {
        "custom-title" => (true, "customTitle"),
        "ai-title" => (false, "aiTitle"),
        _ => return None,
    };
    let title = record.get(key).and_then(Value::as_str)?.trim();
    (!title.is_empty()).then(|| (custom, one_line(title, 120)))
}

fn claude_session(path: &Path, root: &str, account: Option<&str>) -> Option<PastSession> {
    let session_id = path.file_stem()?.to_str()?.to_string();
    if !super::resume::is_uuid(&session_id) {
        return None;
    }
    let metadata = path.metadata().ok()?;
    let len = metadata.len();
    let head = read_range(path, 0, HEAD_BYTES)?;
    let mut first_prompt = None;
    let mut started_ms = 0;
    let mut cwd_ok = None;
    let (mut custom, mut generated) = (None, None);
    for line in whole_lines(&head, true) {
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if cwd_ok.is_none() {
            if let Some(cwd) = record.get("cwd").and_then(Value::as_str) {
                cwd_ok = Some(super::resume::normalized_cwd(cwd) == root);
            }
        }
        if started_ms == 0 {
            if let Some(at) = record
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(super::resume::rfc3339_utc_ms)
            {
                started_ms = at;
            }
        }
        if let Some((is_custom, title)) = claude_title(&record) {
            if is_custom {
                custom = Some(title);
            } else {
                generated = Some(title);
            }
        }
        if first_prompt.is_none() {
            if let Some(("user", text)) = claude_text(&record) {
                first_prompt = Some(one_line(&text, 200));
            }
        }
    }
    // A sibling folder whose name encodes the same way is not this one.
    if cwd_ok == Some(false) {
        return None;
    }
    if len > HEAD_BYTES {
        let start = len.saturating_sub(TAIL_BYTES).max(HEAD_BYTES);
        if let Some(tail) = read_range(path, start, TAIL_BYTES) {
            for line in whole_lines(&tail, false) {
                if !line.windows(7).any(|window| window == b"-title\"") {
                    continue;
                }
                if let Ok(record) = serde_json::from_slice::<Value>(line) {
                    if let Some((is_custom, title)) = claude_title(&record) {
                        if is_custom {
                            custom = Some(title);
                        } else {
                            generated = Some(title);
                        }
                    }
                }
            }
        }
    }
    let title = custom.or(generated);
    if first_prompt.is_none() && title.is_none() {
        return None;
    }
    let updated_ms = modified_ms(&metadata);
    Some(PastSession {
        agent: "claude",
        session_id,
        account_dir: account.map(str::to_string),
        title,
        first_prompt,
        started_ms: if started_ms == 0 {
            updated_ms
        } else {
            started_ms
        },
        updated_ms,
        bytes: len,
    })
}

fn codex_session(
    path: &Path,
    root: &str,
    account: Option<&str>,
    names: &HashMap<String, String>,
) -> Option<PastSession> {
    let (session_id, cwd) = super::resume::codex_session_meta(path)?;
    if super::resume::normalized_cwd(&cwd) != root {
        return None;
    }
    let metadata = path.metadata().ok()?;
    let head = read_range(path, 0, HEAD_BYTES)?;
    let mut first_prompt = None;
    let mut started_ms = 0;
    for line in whole_lines(&head, true) {
        if started_ms != 0 && first_prompt.is_some() {
            break;
        }
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if started_ms == 0 {
            if let Some(at) = record
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(super::resume::rfc3339_utc_ms)
            {
                started_ms = at;
            }
        }
        if first_prompt.is_none() {
            if let Some(("user", text)) = codex_text(&record) {
                first_prompt = Some(one_line(&text, 200));
            }
        }
    }
    let title = names.get(&session_id).cloned();
    if first_prompt.is_none() && title.is_none() {
        return None;
    }
    let updated_ms = modified_ms(&metadata);
    Some(PastSession {
        agent: "codex",
        session_id,
        account_dir: account.map(str::to_string),
        title,
        first_prompt,
        started_ms: if started_ms == 0 {
            updated_ms
        } else {
            started_ms
        },
        updated_ms,
        bytes: metadata.len(),
    })
}

/// Codex's names for its sessions, `session_index.jsonl` beside `sessions`:
/// the latest line for an id wins.
fn codex_names(home: &Path) -> HashMap<String, String> {
    let mut names = HashMap::new();
    let Ok(file) = std::fs::File::open(home.join("session_index.jsonl")) else {
        return names;
    };
    for line in BufReader::new(file.take(8 * 1024 * 1024)).lines() {
        let Ok(line) = line else { break };
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let (Some(id), Some(name)) = (
            record.get("id").and_then(Value::as_str),
            record.get("thread_name").and_then(Value::as_str),
        ) else {
            continue;
        };
        let name = name.trim();
        if super::resume::is_uuid(id) && !name.is_empty() {
            names.insert(id.to_string(), one_line(name, 120));
        }
    }
    names
}

/// A transcript read once and kept while it stays the same size and age.
fn cached_session(path: &Path, read: impl FnOnce() -> Option<PastSession>) -> Option<PastSession> {
    let metadata = path.metadata().ok()?;
    let (len, modified) = (metadata.len(), modified_ms(&metadata));
    if let Some(hit) = cache().lock().unwrap().get(path) {
        if hit.len == len && hit.modified == modified {
            return hit.session.clone();
        }
    }
    let session = read();
    cache().lock().unwrap().insert(
        path.to_path_buf(),
        Cached {
            len,
            modified,
            session: session.clone(),
        },
    );
    session
}

/// Every Claude and Codex session started in `root` (the default folders and
/// the given account folders), newest first, each with where it lives.
fn sessions_of(root: &Path, accounts: &[Option<PathBuf>]) -> Vec<(PastSession, PathBuf)> {
    let root_text = super::resume::normalized_cwd(&root.to_string_lossy());
    let mut found: Vec<(PastSession, PathBuf)> = Vec::new();
    for account in accounts {
        let account_text = account.as_deref().map(crate::modules::fs::to_canon);
        let account_ref = account_text.as_deref();
        let projects = super::resume::claude_projects_in(account.as_deref());
        let folder = projects.join(super::resume::encode_claude_cwd(&root.to_string_lossy()));
        if let Ok(entries) = std::fs::read_dir(&folder) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().is_none_or(|ext| ext != "jsonl")
                    || !entry.file_type().is_ok_and(|kind| kind.is_file())
                {
                    continue;
                }
                if let Some(session) =
                    cached_session(&path, || claude_session(&path, &root_text, account_ref))
                {
                    found.push((session, path));
                }
            }
        }
        let sessions = super::resume::codex_sessions_in(account.as_deref());
        let names = sessions.parent().map(codex_names).unwrap_or_default();
        for path in super::resume::codex_session_files(&sessions) {
            if let Some(session) = cached_session(&path, || {
                codex_session(&path, &root_text, account_ref, &names)
            }) {
                found.push((session, path));
            }
        }
    }
    found.sort_by_key(|entry| std::cmp::Reverse(entry.0.updated_ms));
    found.dedup_by(|a, b| a.0.agent == b.0.agent && a.0.session_id == b.0.session_id);
    found.truncate(MAX_LISTED);
    found
}

fn accounts_from(raw: Vec<String>) -> Vec<Option<PathBuf>> {
    let mut accounts = vec![None];
    for dir in raw.into_iter().take(MAX_ACCOUNTS) {
        if let Ok(Some(dir)) = super::resume::resolve_account_dir(Some(&dir)) {
            if !accounts.contains(&Some(dir.clone())) {
                accounts.push(Some(dir));
            }
        }
    }
    accounts
}

/// The Claude and Codex sessions started in the workspace folder `root`,
/// newest first, with their titles and first prompts.
#[tauri::command]
pub async fn anbo_list_agent_sessions(
    app: tauri::AppHandle,
    root: String,
    account_dirs: Vec<String>,
) -> Result<Vec<PastSession>, String> {
    let root = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &root,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let accounts = accounts_from(account_dirs);
        sessions_of(&root, &accounts)
            .into_iter()
            .map(|(session, _)| session)
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// A piece of `text` around the first place it says `query` (already lower
/// case), on one line.
fn snippet(text: &str, query: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let at = lower.find(query)?;
    // Lower casing can change byte lengths; keep the cut on boundaries of the
    // original text, close enough for a preview.
    let at = at.min(text.len());
    let mut start = at.saturating_sub(SNIPPET_AROUND);
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (at + query.len() + SNIPPET_AROUND).min(text.len());
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    let piece = one_line(&text[start..end], SNIPPET_AROUND * 3);
    Some(format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        piece.trim_end_matches('…'),
        if end < text.len() { "…" } else { "" }
    ))
}

/// The first thing said in this transcript that contains `query` (lower
/// case), or None. Gives up when `current` turns false.
fn search_file(
    path: &Path,
    agent: &'static str,
    query: &str,
    current: &dyn Fn() -> bool,
) -> Option<(&'static str, String)> {
    // Every step below is the standard library's own string search and case
    // folding, which stay fast in a debug build as well.
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut line = Vec::new();
    let mut lines = 0u32;
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return None,
            Ok(_) => {}
        }
        lines += 1;
        if lines.is_multiple_of(2048) && !current() {
            return None;
        }
        let Ok(text) = std::str::from_utf8(&line) else {
            continue;
        };
        // Tool results are most of a transcript and never what was said.
        if agent == "claude" && text.contains("\"tool_result\"") {
            continue;
        }
        if !text.to_ascii_lowercase().contains(query) {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        let said = if agent == "claude" {
            claude_text(&record)
        } else {
            codex_text(&record)
        };
        if let Some((role, text)) = said {
            if let Some(piece) = snippet(&text, query) {
                return Some((role, piece));
            }
        }
    }
}

/// Searches what was said in every Claude and Codex session of `root`, newest
/// session first, one hit per session, each sent on `on_hit` as it is found.
/// A newer search makes an older one stop.
#[tauri::command]
pub async fn anbo_search_agent_sessions(
    app: tauri::AppHandle,
    root: String,
    account_dirs: Vec<String>,
    query: String,
    on_hit: Channel<SessionHit>,
) -> Result<SessionSearch, String> {
    let generation = SEARCH_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let query = query.trim().to_lowercase();
    if query.chars().count() < 2 || query.len() > 200 {
        return Ok(SessionSearch {
            hits: Vec::new(),
            complete: true,
            searched: 0,
        });
    }
    let root = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &root,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let current = || SEARCH_GENERATION.load(Ordering::SeqCst) == generation;
        let accounts = accounts_from(account_dirs);
        let mut hits = Vec::new();
        let mut searched = 0;
        for (session, path) in sessions_of(&root, &accounts) {
            if !current() {
                return SessionSearch {
                    hits,
                    complete: false,
                    searched,
                };
            }
            searched += 1;
            if let Some((role, snippet)) = search_file(&path, session.agent, &query, &current) {
                let hit = SessionHit {
                    agent: session.agent,
                    session_id: session.session_id,
                    account_dir: session.account_dir,
                    role,
                    snippet,
                };
                if current() {
                    let _ = on_hit.send(hit.clone());
                }
                hits.push(hit);
                if hits.len() >= MAX_HITS {
                    break;
                }
            }
        }
        SessionSearch {
            complete: current(),
            hits,
            searched,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_lines(path: &Path, lines: &[Value]) {
        let text = lines
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(path, format!("{text}\n")).unwrap();
    }

    #[test]
    fn claude_session_reads_prompt_title_and_skips_echoes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir_all(&root).unwrap();
        let root_text = super::super::resume::normalized_cwd(&root.to_string_lossy());
        let id = "0e8022c3-0dc5-494c-b0dc-94df768e26d7";
        let path = dir.path().join(format!("{id}.jsonl"));
        write_lines(
            &path,
            &[
                json!({"type":"user","cwd":root.to_string_lossy(),"timestamp":"2026-12-17T10:00:00.000Z","message":{"role":"user","content":"<command-name>/model</command-name>"}}),
                json!({"type":"user","isMeta":true,"message":{"role":"user","content":"Caveat: meta"}}),
                json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"  Fix the   login bug "}]}}),
                json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}),
                json!({"type":"ai-title","aiTitle":"Login fix"}),
                json!({"type":"custom-title","customTitle":"My login"}),
            ],
        );
        let session = claude_session(&path, &root_text, None).unwrap();
        assert_eq!(session.session_id, id);
        assert_eq!(session.first_prompt.as_deref(), Some("Fix the login bug"));
        assert_eq!(session.title.as_deref(), Some("My login"));
        assert!(session.started_ms > 0);

        // Another folder that encodes to the same name is left out.
        let elsewhere = super::super::resume::normalized_cwd("C:/somewhere/else");
        assert!(claude_session(&path, &elsewhere, None).is_none());
    }

    #[test]
    fn codex_text_reads_user_and_agent_messages() {
        let user =
            json!({"type":"event_msg","payload":{"type":"user_message","message":"hello there"}});
        let echo = json!({"type":"event_msg","payload":{"type":"user_message","message":"<environment_context>x</environment_context>"}});
        let agent = json!({"type":"event_msg","payload":{"type":"agent_message","message":"Hi!"}});
        assert_eq!(codex_text(&user), Some(("user", "hello there".into())));
        assert_eq!(codex_text(&echo), None);
        assert_eq!(codex_text(&agent), Some(("assistant", "Hi!".into())));
    }

    #[test]
    fn search_finds_said_text_but_not_tool_results() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        write_lines(
            &path,
            &[
                json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"needle in a tool"}]}}),
                json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","input":{"command":"echo NEEDLE"}}]}}),
                json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"The Needle is in the second drawer of the old desk."}]}}),
            ],
        );
        let hit = search_file(&path, "claude", "needle", &|| true).unwrap();
        assert_eq!(hit.0, "assistant");
        assert!(hit.1.contains("Needle is in the second drawer"));
        assert!(search_file(&path, "claude", "haystack", &|| true).is_none());
    }

    #[test]
    fn snippet_cuts_around_the_match() {
        let text = format!("{} the word here {}", "a".repeat(200), "b".repeat(200));
        let piece = snippet(&text, "word").unwrap();
        assert!(piece.starts_with('…') && piece.ends_with('…'));
        assert!(piece.contains("the word here"));
        assert_eq!(
            snippet("short text", "short").as_deref(),
            Some("short text")
        );
    }
}
