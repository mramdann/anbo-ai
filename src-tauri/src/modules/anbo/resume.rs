//! Resume strategy — IP inti anbo (port dari server/src/resume-strategy.ts +
//! opencode-discover.ts, lihat juga desktop-rust/src/resume.rs).
//!
//! Tiap tab agen me-resume percakapannya SENDIRI setelah restart. CLI yang bisa
//! resume-by-id (claude, opencode) dipetakan ke strategi `discover`: kita capture
//! session-id ASLI yang dibuat CLI post-hoc, lalu pin → restart resume by-id.
//! Gagal capture → fallback `--continue` (never-worse).
//!
//! Spike ini mengandung discoverer claude (lengkap & teruji). opencode (log parse)
//! + integrasi ke pty/session.rs spawn menyusul.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::Manager;

use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

const CODEX_SESSION_META_MAX_BYTES: u64 = 256 * 1024;
const CODEX_SESSION_SCAN_LIMIT: usize = 20_000;
const SESSION_LOG_TAIL_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// Dir projects claude (port claudeProjectsDir). Override via env utk test.
/// Default: ~/.claude/projects.
pub fn claude_projects_dir() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("ANBO_CLAUDE_PROJECTS") {
        return std::path::PathBuf::from(p);
    }
    // Legacy name from before the anbo rebrand — keep honoring it so existing
    // setups/test harnesses aren't silently dropped, but nudge toward the new.
    if let Ok(p) = std::env::var("ANBOAI_CLAUDE_PROJECTS") {
        log::warn!("ANBOAI_CLAUDE_PROJECTS is deprecated; rename it to ANBO_CLAUDE_PROJECTS");
        return std::path::PathBuf::from(p);
    }
    if let Some(config) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
        return PathBuf::from(config).join("projects");
    }
    dirs::home_dir()
        .map(|h| h.join(".claude").join("projects"))
        .unwrap_or_else(|| std::path::PathBuf::from(".claude/projects"))
}

/// The folder a launcher keeps its CLI's sign-in and sessions in when it is not
/// the CLI's default (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). `Err` when one was
/// named but is no absolute folder that exists: the caller then finds nothing,
/// never another account's sessions in the default folder.
pub(crate) fn resolve_account_dir(raw: Option<&str>) -> Result<Option<PathBuf>, String> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return Ok(None);
    };
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err("the account folder is not an absolute path".into());
    }
    let real = std::fs::canonicalize(path).map_err(|_| "the account folder does not exist")?;
    if !real.is_dir() {
        return Err("the account folder is not a folder".into());
    }
    Ok(Some(real))
}

/// Claude's session folder for an account folder, or the default one.
pub(crate) fn claude_projects_in(account: Option<&Path>) -> PathBuf {
    account.map_or_else(claude_projects_dir, |dir| dir.join("projects"))
}

/// Codex's session folder for an account folder, or the default one.
pub(crate) fn codex_sessions_in(account: Option<&Path>) -> PathBuf {
    account.map_or_else(codex_sessions_dir, |dir| dir.join("sessions"))
}

fn codex_sessions_dir() -> PathBuf {
    if let Ok(path) = std::env::var("ANBO_CODEX_SESSIONS") {
        return PathBuf::from(path);
    }
    if let Ok(home) = std::env::var("CODEX_HOME") {
        return PathBuf::from(home).join("sessions");
    }
    dirs::home_dir()
        .map(|home| home.join(".codex").join("sessions"))
        .unwrap_or_else(|| PathBuf::from(".codex/sessions"))
}

fn opencode_log_path() -> PathBuf {
    std::env::var_os("ANBO_OPENCODE_LOG")
        .map(PathBuf::from)
        .or_else(|| {
            dirs::home_dir().map(|home| {
                home.join(".local")
                    .join("share")
                    .join("opencode")
                    .join("log")
                    .join("opencode.log")
            })
        })
        .unwrap_or_else(|| PathBuf::from(".local/share/opencode/log/opencode.log"))
}

fn pi_sessions_dir() -> PathBuf {
    std::env::var_os("ANBO_PI_SESSIONS")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".pi").join("agent").join("sessions")))
        .unwrap_or_else(|| PathBuf::from(".pi/agent/sessions"))
}

/// Encode cwd claude → nama folder (port encodeClaudeCwd opencode-discover.ts:64).
/// claude mengganti SETIAP char non-alfanumerik jadi '-' (bukan cuma \ / : — juga
/// spasi, kurung, titik). "D:\a\OFFLINE SCADA" → "D--a-OFFLINE-SCADA".
/// Dulu hanya /[\\/:]/ → cwd berspasi meleset folder → transkrip tak ketemu.
pub fn encode_claude_cwd(cwd: &str) -> String {
    let resolved = std::fs::canonicalize(cwd)
        .map(|p| strip_verbatim_prefix(&p.to_string_lossy()))
        .unwrap_or_else(|_| cwd.to_string());
    resolved
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// Strip the `\\?\` verbatim prefix that `std::fs::canonicalize` prepends on
/// Windows. Claude Code (Node `process.cwd()`) reports the path WITHOUT this
/// prefix, so leaving it would make the encoded projects folder name gain
/// leading dashes (`----C--...`) and never match the folder Claude creates.
/// Verbatim UNC (`\\?\UNC\server\share`) maps back to the Node form
/// (`\\server\share`). No-op on platforms that don't add the prefix.
pub(crate) fn strip_verbatim_prefix(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", rest)
    } else if let Some(rest) = p.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        p.to_string()
    }
}

/// UUID v4 format check: 8-4-4-4-12 hex.
pub(super) fn is_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    if parts.len() != 5 {
        return false;
    }
    let lens = [8, 4, 4, 4, 12];
    parts
        .iter()
        .zip(lens.iter())
        .all(|(p, &l)| p.len() == l && p.chars().all(|c| c.is_ascii_hexdigit()))
}

/// Cari UUID claude yg aktif di `cwd` setelah `since_ts` (epoch ms) & belum di-claim
/// (port findClaudeSession opencode-discover.ts:72). Sumber: file `<uuid>.jsonl` di
/// folder project claude (birthtime = saat sesi dibuat). Return UUID TERBARU yang
/// cocok, atau None (→ pemanggil fallback `--continue`, never-worse).
#[cfg(test)]
pub fn find_claude_session(cwd: &str, since_ts: u64, claimed: &HashSet<String>) -> Option<String> {
    find_claude_session_in(&claude_projects_dir(), cwd, since_ts, claimed)
}

pub fn find_claude_session_in(
    projects: &Path,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
) -> Option<String> {
    let dir = projects.join(encode_claude_cwd(cwd));
    let entries = std::fs::read_dir(&dir).ok()?;
    let mut best: Option<(String, u64)> = None;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".jsonl") {
            continue;
        }
        let id = &name[..name.len() - 6];
        if !is_uuid(id) {
            continue;
        }
        if claimed.contains(id) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let ts = match metadata_activity_ms(&meta) {
            Some(t) => t,
            None => continue,
        };
        if ts < since_ts {
            continue;
        }
        if best.as_ref().is_none_or(|(_, b_ts)| ts > *b_ts) {
            best = Some((id.to_string(), ts));
        }
    }
    best.map(|(id, _)| id).inspect(|id| {
        log::info!("[anbo] discover claude → sesi {id} (cwd={cwd})");
    })
}

/// The session of the Claude that runs among `pids`, a tab's processes. Without
/// a record of it, the folder's newest one that no tab has.
fn find_claude_session_of(
    projects: &Path,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    pids: &[u32],
) -> Option<String> {
    use super::claude_process::Owned;
    let transcripts = projects.join(encode_claude_cwd(cwd));
    // Claude keeps `sessions` next to `projects`.
    let running = projects.with_file_name("sessions");
    match super::claude_process::find(&running, &transcripts, pids, since_ts, claimed) {
        Owned::Session(id) => {
            log::info!("[anbo] discover claude → sesi {id} (its own process, cwd={cwd})");
            Some(id)
        }
        Owned::NotYet(mut others) => {
            others.extend(claimed.iter().cloned());
            find_claude_session_in(projects, cwd, since_ts, &others)
        }
        Owned::Unknown => find_claude_session_in(projects, cwd, since_ts, claimed),
    }
}

pub(super) fn normalized_cwd(path: &str) -> String {
    let resolved = std::fs::canonicalize(path)
        .unwrap_or_else(|_| PathBuf::from(path))
        .to_string_lossy()
        .into_owned();
    normalize_cwd_text(&resolved)
}

fn normalize_cwd_text(path: &str) -> String {
    let value = strip_verbatim_prefix(path)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        value.to_ascii_lowercase()
    } else {
        value
    }
}

fn system_time_ms(value: std::time::SystemTime) -> Option<u64> {
    value
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
}

pub(super) fn metadata_activity_ms(metadata: &std::fs::Metadata) -> Option<u64> {
    [metadata.created().ok(), metadata.modified().ok()]
        .into_iter()
        .flatten()
        .filter_map(system_time_ms)
        .max()
}

pub(super) fn session_activity_ms(path: &Path) -> Option<u64> {
    let metadata = path.metadata().ok()?;
    metadata_activity_ms(&metadata)
}

pub(super) fn codex_session_meta(path: &Path) -> Option<(String, String)> {
    let file = std::fs::File::open(path).ok()?;
    let mut input = String::new();
    file.take(CODEX_SESSION_META_MAX_BYTES)
        .read_to_string(&mut input)
        .ok()?;
    let first_line = input.lines().next()?;
    let value: serde_json::Value = serde_json::from_str(first_line).ok()?;
    if value.get("type").and_then(serde_json::Value::as_str) != Some("session_meta") {
        return None;
    }
    let payload = value.get("payload")?;
    let id = payload.get("id")?.as_str()?;
    let cwd = payload.get("cwd")?.as_str()?;
    is_uuid(id).then(|| (id.to_string(), cwd.to_string()))
}

#[cfg(test)]
pub(super) fn exact_codex_rollout(cwd: &str, session_id: &str) -> Option<PathBuf> {
    exact_codex_rollout_in(&codex_sessions_dir(), cwd, session_id)
}

pub(super) fn exact_codex_rollout_in(
    sessions: &Path,
    cwd: &str,
    session_id: &str,
) -> Option<PathBuf> {
    if !is_uuid(session_id) {
        return None;
    }
    let root = std::fs::canonicalize(sessions).ok()?;
    let cwd = normalized_cwd(cwd);
    let mut matches = codex_session_files(&root).into_iter().filter(|path| {
        path.file_name().is_some_and(|name| {
            name.to_string_lossy()
                .ends_with(&format!("{session_id}.jsonl"))
        }) && std::fs::canonicalize(path).is_ok_and(|p| p.starts_with(&root))
            && codex_session_meta(path)
                .is_some_and(|(id, actual)| id == session_id && normalized_cwd(&actual) == cwd)
    });
    let path = matches.next()?;
    matches.next().is_none().then_some(path)
}

pub(super) fn codex_session_files(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    let mut inspected = 0usize;

    while let Some(directory) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            inspected += 1;
            if inspected > CODEX_SESSION_SCAN_LIMIT {
                return files;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                pending.push(entry.path());
            } else if file_type.is_file()
                && entry.path().extension().is_some_and(|ext| ext == "jsonl")
            {
                files.push(entry.path());
            }
        }
    }
    files
}

/// Find the newest unclaimed Codex session created in `cwd` after `since_ts`.
/// Codex writes the canonical session UUID and cwd into the first `session_meta`
/// record of each rollout, so resume identity does not depend on terminal hooks.
#[cfg(test)]
pub fn find_codex_session(cwd: &str, since_ts: u64, claimed: &HashSet<String>) -> Option<String> {
    find_codex_session_in(&codex_sessions_dir(), cwd, since_ts, claimed)
}

#[cfg(test)]
pub fn find_codex_session_in(
    sessions: &Path,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
) -> Option<String> {
    find_codex_session_of(sessions, cwd, since_ts, claimed, &[], |_| Err(()))
}

/// The unclaimed Codex sessions of `cwd` written since `since_ts`, newest first.
fn codex_sessions_since(
    sessions: &Path,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
) -> Vec<(u64, String, PathBuf)> {
    let expected_cwd = normalized_cwd(cwd);
    let mut found: Vec<(u64, String, PathBuf)> = codex_session_files(sessions)
        .into_iter()
        .filter_map(|path| {
            let at = session_activity_ms(&path).filter(|at| *at >= since_ts)?;
            let (id, session_cwd) = codex_session_meta(&path)?;
            (!claimed.contains(&id) && normalized_cwd(&session_cwd) == expected_cwd)
                .then_some((at, id, path))
        })
        .collect();
    found.sort_unstable_by(|a, b| b.cmp(a));
    found
}

/// The session of the tab whose processes are `pids`. Codex holds the rollout it
/// writes open, and from its start a lock named after its session, so where
/// `holders` can tell, the tab gets its own Codex's session and never the one
/// that another Codex in the folder has just begun (round 204).
fn find_codex_session_of(
    sessions: &Path,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    pids: &[u32],
    holders: impl Fn(&Path) -> Result<Vec<u32>, ()>,
) -> Option<String> {
    let mut free = None;
    // The shell alone: what runs in the tab is not known.
    let known = pids.len() > 1;
    for (_, id, path) in codex_sessions_since(sessions, cwd, since_ts, claimed) {
        let held_by = if known {
            holders(&path).unwrap_or_default()
        } else {
            Vec::new()
        };
        if held_by.iter().any(|pid| pids.contains(pid)) {
            log::info!("[anbo] discovered Codex session {id} (its own process, cwd={cwd})");
            return Some(id);
        }
        if held_by.is_empty() && free.is_none() {
            free = Some(id);
        }
    }
    let id = free?;
    if known && holds_codex_lock(sessions, pids, holders) {
        // Its session is still to be written: this one was another Codex's.
        return None;
    }
    log::info!("[anbo] discovered Codex session {id} (cwd={cwd})");
    Some(id)
}

/// Locks looked at, the newest: a Codex that was killed leaves its own behind.
const CODEX_LOCK_LIMIT: usize = 512;

fn holds_codex_lock(
    sessions: &Path,
    pids: &[u32],
    holders: impl Fn(&Path) -> Result<Vec<u32>, ()>,
) -> bool {
    // Codex keeps the locks next to `sessions`.
    let Ok(entries) = std::fs::read_dir(sessions.with_file_name("thread-writer-locks")) else {
        return false;
    };
    let mut locks: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let named = path.extension()? == "lock" && is_uuid(path.file_stem()?.to_str()?);
            named.then_some((entry.metadata().ok()?.modified().ok()?, path))
        })
        .collect();
    locks.sort_unstable_by(|a, b| b.cmp(a));
    locks.iter().take(CODEX_LOCK_LIMIT).any(|(_, path)| {
        holders(path).is_ok_and(|held_by| held_by.iter().any(|pid| pids.contains(pid)))
    })
}

fn read_file_tail(path: &Path, max_bytes: u64) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::with_capacity((len - start) as usize);
    file.read_to_end(&mut bytes).ok()?;
    if start > 0 {
        if let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') {
            bytes.drain(..=newline);
        }
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn quoted_log_field(line: &str, key: &str) -> Option<String> {
    let start = line.find(key)? + key.len();
    let tail = line.get(start..)?;
    let end = tail.find('"')?;
    Some(tail[..end].replace("\\\\", "\\"))
}

fn plain_log_field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let start = line.find(key)? + key.len();
    line.get(start..)?.split_whitespace().next()
}

pub(super) fn rfc3339_utc_ms(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || *bytes.last()? != b'Z'
    {
        return None;
    }
    let parse = |start: usize, end: usize| value.get(start..end)?.parse::<i64>().ok();
    let year = parse(0, 4)?;
    let month = parse(5, 7)?;
    let day = parse(8, 10)?;
    let hour = parse(11, 13)?;
    let minute = parse(14, 16)?;
    let second = parse(17, 19)?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=12).contains(&month)
        || day < 1
        || day > month_days[(month - 1) as usize]
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let adjusted_year = year - if month <= 2 { 1 } else { 0 };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let year_of_era = adjusted_year - era * 400;
    let shifted_month = month + if month > 2 { -3 } else { 9 };
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    if days < 0 {
        return None;
    }
    let fraction = value.get(19..bytes.len() - 1)?;
    let milliseconds = if fraction.is_empty() {
        0
    } else {
        let digits = fraction.strip_prefix('.')?;
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let mut padded = digits.chars().take(3).collect::<String>();
        while padded.len() < 3 {
            padded.push('0');
        }
        padded.parse::<i64>().ok()?
    };
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second;
    u64::try_from(seconds * 1_000 + milliseconds).ok()
}

fn opencode_log_timestamp_ms(line: &str) -> Option<u64> {
    rfc3339_utc_ms(plain_log_field(line, "timestamp=")?)
}

/// The OpenCode session a tab started in `cwd`. OpenCode before 2.x logged
/// each session with its folder; 2.x runs a background service and logs no
/// session ids, so when the log names none, OpenCode's own
/// `session list --format json` is asked, only once its database has changed
/// since the tab started. `title` is the tab's terminal title: OpenCode shows
/// the session in view there, which tells two tabs of one folder apart.
fn find_opencode_session(
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    title: Option<&str>,
) -> Option<String> {
    find_opencode_session_in_log(cwd, since_ts, claimed).or_else(|| {
        let changed = opencode_db_activity_ms()?;
        if changed < since_ts {
            return None;
        }
        let listing = opencode_sessions(cwd, changed)?;
        let found = pick_opencode_listed_session(
            &listing,
            cwd,
            since_ts,
            claimed,
            &OpencodeView::of(title, now_ms().saturating_sub(since_ts)),
            now_ms(),
        );
        if let Some(id) = &found {
            log::info!("[anbo] discover opencode → sesi {id} (session list, cwd={cwd})");
        }
        found
    })
}

fn opencode_data_dir() -> Option<PathBuf> {
    std::env::var_os("ANBO_OPENCODE_DATA")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_DATA_HOME").map(|dir| PathBuf::from(dir).join("opencode"))
        })
        .or_else(|| dirs::home_dir().map(|home| home.join(".local").join("share").join("opencode")))
}

/// When OpenCode's database last changed: a new session or message writes it.
fn opencode_db_activity_ms() -> Option<u64> {
    let dir = opencode_data_dir()?;
    ["opencode.db", "opencode.db-wal"]
        .iter()
        .filter_map(|name| session_activity_ms(&dir.join(name)))
        .max()
}

/// What a tab's OpenCode shows, by its terminal title.
#[derive(Debug, PartialEq, Eq)]
enum OpencodeView {
    /// "OC | <title>": that session, its title cut short with "..." when long.
    Session(String),
    /// "OpenCode": its home screen, or a session that has no title yet.
    Untitled,
    /// No title of OpenCode's in a tab that only just started: it is on its
    /// way, and until then any new session may be another tab's.
    Starting,
    /// No title of OpenCode's: an older version, or its titles are off.
    Unknown,
}

/// How long a tab's OpenCode may take to set its title. A tab that was still
/// loading took the session a tab beside it had just begun (round 190).
const OPENCODE_TITLE_WITHIN_MS: u64 = 20_000;

impl OpencodeView {
    /// `age` is how long ago the tab began to look for its session, in ms.
    fn of(title: Option<&str>, age: u64) -> Self {
        let title = title.unwrap_or_default().trim();
        match title.strip_prefix("OC | ") {
            Some(session) => Self::Session(session.trim().to_string()),
            None if title == "OpenCode" => Self::Untitled,
            None if age < OPENCODE_TITLE_WITHIN_MS => Self::Starting,
            None => Self::Unknown,
        }
    }

    fn shows(&self, session: &OpencodeListedSession, now: u64) -> bool {
        match self {
            Self::Session(shown) => {
                let title = session.title.trim();
                title == shown
                    || shown
                        .strip_suffix("...")
                        .or_else(|| shown.strip_suffix('…'))
                        .is_some_and(|start| !start.is_empty() && title.starts_with(start))
            }
            // A tab on its home screen must not take the session another tab
            // has just begun: only one OpenCode never named counts.
            Self::Untitled => {
                session.title.starts_with("New session - ")
                    && now.saturating_sub(session.created) >= OPENCODE_UNNAMED_AFTER_MS
            }
            Self::Starting => false,
            Self::Unknown => true,
        }
    }
}

/// How old a session still called "New session - <time>" is before its name
/// is not on its way any more. Longer than a tab that just started looks for
/// its session (30 s).
const OPENCODE_UNNAMED_AFTER_MS: u64 = 45_000;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

/// One folder's `session list`, and OpenCode's last change when it was asked.
struct OpencodeListing {
    changed: u64,
    asked: std::time::Instant,
    text: String,
}

/// The least time between two `session list` runs for one folder: each starts
/// a process, and a tab looks twice a second.
const OPENCODE_LIST_EVERY: std::time::Duration = std::time::Duration::from_secs(2);

/// `session list` for a folder, asked again only when OpenCode's database has
/// changed since, and not more often than every two seconds.
fn opencode_sessions(cwd: &str, changed: u64) -> Option<String> {
    use std::sync::{Mutex, OnceLock};
    static LISTINGS: OnceLock<Mutex<HashMap<String, OpencodeListing>>> = OnceLock::new();
    // Held while OpenCode answers, so tabs that look together share one answer.
    let mut listings = LISTINGS.get_or_init(Default::default).lock().unwrap();
    if let Some(listing) = listings.get(cwd) {
        if listing.changed >= changed || listing.asked.elapsed() < OPENCODE_LIST_EVERY {
            return Some(listing.text.clone());
        }
    }
    let asked = std::time::Instant::now();
    let text = opencode_session_listing(cwd)?;
    let listing = OpencodeListing {
        changed,
        asked,
        text: text.clone(),
    };
    listings.insert(cwd.to_string(), listing);
    Some(text)
}

const OPENCODE_SESSION_LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

fn opencode_session_listing(cwd: &str) -> Option<String> {
    use shared_child::SharedChild;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::sync::Arc;

    let program = std::env::var_os("ANBO_OPENCODE_BIN")
        .map(PathBuf::from)
        .or_else(super::chat::snapshot::opencode_program)?;
    let mut command = Command::new(program);
    command
        .args(["session", "list", "--format", "json", "-n", "20"])
        .current_dir(strip_verbatim_prefix(cwd))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::modules::proc::hide_console(&mut command);

    let child = Arc::new(SharedChild::spawn(&mut command).ok()?);
    let mut stdout = child.take_stdout()?;
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("anbo-opencode-session-list".into())
        .spawn(move || {
            let mut buffer = String::new();
            let _ = stdout.read_to_string(&mut buffer);
            let _ = sender.send(buffer);
        })
        .ok()?;
    match receiver.recv_timeout(OPENCODE_SESSION_LIST_TIMEOUT) {
        Ok(listing) => {
            let status = child.wait().ok()?;
            status.success().then_some(listing)
        }
        Err(_) => {
            log::warn!("resume: opencode session list timed out");
            let _ = child.kill();
            None
        }
    }
}

#[derive(serde::Deserialize)]
struct OpencodeListedSession {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    created: u64,
    #[serde(default)]
    updated: u64,
    #[serde(default)]
    directory: String,
}

/// The session a tab's OpenCode is in, when its title no longer names
/// `current`: `/new`, or another session picked in its own list, in the turn
/// that began at `since_ts`.
pub(super) fn moved_opencode_session(
    cwd: &str,
    current: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    title: &str,
) -> Option<String> {
    let view = OpencodeView::of(Some(title), u64::MAX);
    if !matches!(view, OpencodeView::Session(_)) {
        return None;
    }
    let listing = opencode_sessions(cwd, opencode_db_activity_ms()?)?;
    pick_moved_opencode_session(&listing, cwd, current, since_ts, claimed, &view)
}

fn pick_moved_opencode_session(
    listing: &str,
    cwd: &str,
    current: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    view: &OpencodeView,
) -> Option<String> {
    let start = listing.find('[')?;
    let sessions: Vec<OpencodeListedSession> = serde_json::from_str(&listing[start..]).ok()?;
    let shown = |session: &OpencodeListedSession| view.shows(session, 0);
    // A name just given to the session, which the list does not have yet,
    // looks like another one: it takes one that has the name shown.
    if sessions.iter().any(|one| one.id == current && shown(one)) {
        return None;
    }
    let expected = normalized_cwd(cwd);
    sessions
        .into_iter()
        .filter(|session| {
            session.id != current
                && session.updated >= since_ts
                && is_valid_opencode_session_id(&session.id)
                && !claimed.contains(&session.id)
                && normalized_cwd(&session.directory) == expected
                && shown(session)
        })
        .max_by_key(|session| session.updated)
        .map(|session| session.id)
}

/// The newest session of `opencode session list` in `cwd` that the tab shows,
/// created since the tab started and not held by another tab.
fn pick_opencode_listed_session(
    listing: &str,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    view: &OpencodeView,
    now: u64,
) -> Option<String> {
    let start = listing.find('[')?;
    let sessions: Vec<OpencodeListedSession> = serde_json::from_str(&listing[start..]).ok()?;
    let expected = normalized_cwd(cwd);
    sessions
        .into_iter()
        .filter(|session| {
            session.created >= since_ts
                && is_valid_opencode_session_id(&session.id)
                && !claimed.contains(&session.id)
                && normalized_cwd(&session.directory) == expected
                && view.shows(session, now)
        })
        .max_by_key(|session| session.created)
        .map(|session| session.id)
}

fn find_opencode_session_in_log(
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
) -> Option<String> {
    let expected = normalized_cwd(cwd);
    let path = opencode_log_path();
    if session_activity_ms(&path)? < since_ts {
        return None;
    }
    let log = read_file_tail(&path, SESSION_LOG_TAIL_MAX_BYTES)?;
    let lines: Vec<&str> = log.lines().collect();
    let mut newest_matching_run: Option<(usize, String)> = None;
    for (index, line) in lines.iter().enumerate() {
        let Some(timestamp) = opencode_log_timestamp_ms(line) else {
            continue;
        };
        if timestamp < since_ts {
            continue;
        }
        let Some(run) = plain_log_field(line, "run=") else {
            continue;
        };
        let Some(directory) = quoted_log_field(line, " directory=\"") else {
            continue;
        };
        let normalized = normalized_cwd(&directory);
        if normalized == expected {
            newest_matching_run = Some((index, run.to_string()));
        }
    }

    if let Some((_, run)) = newest_matching_run {
        let candidate = lines.iter().rev().find_map(|line| {
            if opencode_log_timestamp_ms(line).is_none_or(|timestamp| timestamp < since_ts)
                || plain_log_field(line, "run=") != Some(run.as_str())
            {
                return None;
            }
            let id =
                plain_log_field(line, "session.id=").or_else(|| plain_log_field(line, " id="))?;
            (is_valid_opencode_session_id(id) && !claimed.contains(id)).then(|| id.to_string())
        });
        if candidate.is_some() {
            return candidate;
        }
    }

    lines.iter().rev().find_map(|line| {
        let id = plain_log_field(line, " id=")?;
        let directory = quoted_log_field(line, " directory=\"")?;
        let created = plain_log_field(line, " time.created=")?
            .parse::<u64>()
            .ok()?;
        (created >= since_ts
            && normalized_cwd(&directory) == expected
            && is_valid_opencode_session_id(id)
            && !claimed.contains(id))
        .then(|| id.to_string())
    })
}

/// How long Kimi's own CLI gets to answer before Anbo gives up on it.
///
/// Discovery is best-effort: a slow or wedged `session list` must not hold a
/// blocking thread for the life of the app, and falling back to `--continue`
/// costs the user nothing they had.
const KIMI_SESSION_LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// The newest Kimi session in `cwd` that this tab could own.
///
/// Kimi keeps sessions behind its own store, and `kimi session list` is the
/// documented way in: newest first, scoped to a working directory, carrying
/// the ids and timestamps needed here. Reading the store directly would tie
/// Anbo to a layout Kimi is free to change between releases.
///
/// Only whose a session is comes from the store: since 2.10 Kimi notes in the
/// folder of a session which processes are in it, which its CLI does not say.
fn find_kimi_session(
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    pids: &[u32],
) -> Option<String> {
    let taken = match kimi_home().map(|home| kimi_session_of(&home, cwd, since_ts, claimed, pids)) {
        Some(KimiOwned::Session(id)) => {
            log::info!("[anbo] discover kimi → sesi {id} (its own process, cwd={cwd})");
            return Some(id);
        }
        Some(KimiOwned::Others(taken)) => taken,
        None => HashSet::new(),
    };
    // Kimi buckets its sessions by a hash of the working directory, so the path
    // has to reach it in the shape the CLI itself would produce. Anbo authorizes
    // paths through canonicalize, which on Windows returns the verbatim
    // `\\?\` form -- handing that over hashes to a different bucket, and every
    // lookup comes back empty.
    let listing = kimi_sessions(&strip_verbatim_prefix(cwd))?;
    let sessions: Vec<KimiSessionSummary> = serde_json::from_str(&listing).ok()?;
    sessions
        .into_iter()
        .filter(|session| !session.archived)
        // A session Kimi has not touched since this tab started belongs to some
        // earlier run, not this one.
        .filter(|session| session.updated_at >= since_ts)
        .find(|session| {
            is_valid_kimi_session_id(&session.id)
                && !claimed.contains(&session.id)
                && !taken.contains(&session.id)
        })
        .map(|session| session.id)
}

#[derive(Debug, PartialEq)]
enum KimiOwned {
    /// The session the tab's own Kimi is in.
    Session(String),
    /// None yet; these are the sessions other processes are or were in.
    Others(HashSet<String>),
}

fn kimi_home() -> Option<PathBuf> {
    std::env::var_os("KIMI_CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".kimi-code")))
}

/// Reads `session_index.jsonl` (one line a session, with its folder) and each
/// session's `presence/<pid>-<uuid>.json`. A Kimi of before 2.10 has none.
fn kimi_session_of(
    home: &Path,
    cwd: &str,
    since_ts: u64,
    claimed: &HashSet<String>,
    pids: &[u32],
) -> KimiOwned {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Entry {
        session_id: String,
        session_dir: PathBuf,
        work_dir: String,
    }
    let mut others = HashSet::new();
    let mut own: Option<(u64, String)> = None;
    // The shell alone: what runs in the tab is not known.
    if pids.len() < 2 {
        return KimiOwned::Others(others);
    }
    let expected = normalized_cwd(cwd);
    let index = read_file_tail(&home.join("session_index.jsonl"), KIMI_INDEX_TAIL_BYTES)
        .unwrap_or_default();
    for line in index.lines() {
        let Ok(entry) = serde_json::from_str::<Entry>(line) else {
            continue;
        };
        if !is_valid_kimi_session_id(&entry.session_id)
            || normalize_cwd_text(&entry.work_dir) != expected
        {
            continue;
        }
        let Ok(present) = std::fs::read_dir(entry.session_dir.join("presence")) else {
            continue;
        };
        for file in present.flatten() {
            let Some(pid) = file
                .file_name()
                .to_str()
                .and_then(|name| name.split_once('-')?.0.parse::<u32>().ok())
            else {
                continue;
            };
            // A killed Kimi leaves its file, and Windows uses its pid again.
            let at = file.metadata().ok().and_then(|m| metadata_activity_ms(&m));
            match at.filter(|at| pids.contains(&pid) && *at >= since_ts) {
                Some(at) if !claimed.contains(&entry.session_id) => {
                    own = own.max(Some((at, entry.session_id.clone())));
                }
                Some(_) => {}
                None => {
                    others.insert(entry.session_id.clone());
                }
            }
        }
    }
    own.map_or(KimiOwned::Others(others), |(_, id)| KimiOwned::Session(id))
}

const KIMI_INDEX_TAIL_BYTES: u64 = 1024 * 1024;

/// `session list` of a folder, at most once every two seconds: each starts a
/// process, and every tab that looks does so twice a second.
fn kimi_sessions(cwd: &str) -> Option<String> {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    type Listings = HashMap<String, (Instant, Option<String>)>;
    static LISTINGS: OnceLock<Mutex<Listings>> = OnceLock::new();
    // Held while Kimi answers, so tabs that look together share one answer.
    let mut listings = LISTINGS.get_or_init(Default::default).lock().unwrap();
    if let Some((asked, text)) = listings.get(cwd) {
        if asked.elapsed() < Duration::from_secs(2) {
            return text.clone();
        }
    }
    let text = kimi_session_listing(cwd);
    listings.insert(cwd.to_string(), (Instant::now(), text.clone()));
    text
}

#[derive(serde::Deserialize)]
struct KimiSessionSummary {
    id: String,
    #[serde(rename = "updatedAt", default)]
    updated_at: u64,
    #[serde(default)]
    archived: bool,
}

fn kimi_session_listing(cwd: &str) -> Option<String> {
    use shared_child::SharedChild;
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::sync::Arc;

    let program = std::env::var_os("ANBO_KIMI_BIN")
        .map(std::path::PathBuf::from)
        .or_else(|| crate::modules::path_env::resolve_binary("kimi"))?;
    let mut command = Command::new(program);
    command
        .args(["session", "list", "--cwd", cwd, "--json", "--limit", "20"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::modules::proc::hide_console(&mut command);

    let child = Arc::new(SharedChild::spawn(&mut command).ok()?);
    let mut stdout = child.take_stdout()?;
    let (sender, receiver) = mpsc::channel();
    std::thread::Builder::new()
        .name("anbo-kimi-session-list".into())
        .spawn(move || {
            let mut buffer = String::new();
            let _ = stdout.read_to_string(&mut buffer);
            let _ = sender.send(buffer);
        })
        .ok()?;

    match receiver.recv_timeout(KIMI_SESSION_LIST_TIMEOUT) {
        Ok(listing) => {
            let status = child.wait().ok()?;
            status.success().then_some(listing)
        }
        Err(_) => {
            log::warn!("resume: kimi session list timed out after {KIMI_SESSION_LIST_TIMEOUT:?}");
            let _ = child.kill();
            None
        }
    }
}

/// Kimi mints `session_<uuid>`; anything else came from somewhere Anbo should
/// not hand back to the CLI as a selector.
fn is_valid_kimi_session_id(value: &str) -> bool {
    value.strip_prefix("session_").is_some_and(|tail| {
        tail.len() == 36
            && tail.bytes().enumerate().all(|(index, byte)| match index {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
    })
}

pub(super) fn is_valid_opencode_session_id(value: &str) -> bool {
    value
        .strip_prefix("ses_")
        .is_some_and(|tail| !tail.is_empty() && tail.chars().all(|c| c.is_ascii_alphanumeric()))
}

fn pi_session_meta(path: &Path) -> Option<(String, String)> {
    let file = std::fs::File::open(path).ok()?;
    let mut input = String::new();
    file.take(64 * 1024).read_to_string(&mut input).ok()?;
    let value: serde_json::Value = serde_json::from_str(input.lines().next()?).ok()?;
    if value.get("type").and_then(serde_json::Value::as_str) != Some("session") {
        return None;
    }
    Some((
        value.get("id")?.as_str()?.to_string(),
        value.get("cwd")?.as_str()?.to_string(),
    ))
}

fn find_pi_session(cwd: &str, since_ts: u64, claimed: &HashSet<String>) -> Option<String> {
    let expected = normalized_cwd(cwd);
    let mut best: Option<(String, u64)> = None;
    for path in codex_session_files(&pi_sessions_dir()) {
        let Some(created) = session_activity_ms(&path) else {
            continue;
        };
        if created < since_ts {
            continue;
        }
        let Some((id, directory)) = pi_session_meta(&path) else {
            continue;
        };
        if !is_uuid(&id) || claimed.contains(&id) || normalized_cwd(&directory) != expected {
            continue;
        }
        if best.as_ref().is_none_or(|(_, ts)| created > *ts) {
            best = Some((id, created));
        }
    }
    best.map(|(id, _)| id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn anbo_find_agent_session(
    app: tauri::AppHandle,
    agent: String,
    cwd: String,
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
    let cwd = authorize_existing_path(&registry, &cwd, &workspace)?;
    let cwd = cwd.to_string_lossy().into_owned();
    let claimed: HashSet<String> = claimed.into_iter().collect();
    // A launcher signed in elsewhere keeps its sessions there; until that
    // folder exists there is no session of it to find.
    let Ok(account) = resolve_account_dir(account_dir.as_deref()) else {
        return Ok(None);
    };
    let pids = {
        let app = app.clone();
        move || {
            pty_id
                .map(|id| {
                    app.state::<crate::modules::pty::PtyState>()
                        .processes_of(id)
                })
                .unwrap_or_default()
        }
    };
    tauri::async_runtime::spawn_blocking(move || match agent.as_str() {
        "claude" => find_claude_session_of(
            &claude_projects_in(account.as_deref()),
            &cwd,
            since_ts,
            &claimed,
            &pids(),
        ),
        "codex" => find_codex_session_of(
            &codex_sessions_in(account.as_deref()),
            &cwd,
            since_ts,
            &claimed,
            &pids(),
            super::file_holders::of,
        ),
        "antigravity" => pty_id.and_then(|id| {
            super::antigravity_session::find(
                &app.state::<crate::modules::pty::PtyState>(),
                id,
                &claimed,
            )
        }),
        "pi" => find_pi_session(&cwd, since_ts, &claimed),
        "opencode" => {
            let title =
                pty_id.and_then(|id| app.state::<crate::modules::pty::PtyState>().title_of(id));
            find_opencode_session(&cwd, since_ts, &claimed, title.as_deref())
        }
        "kimi" => find_kimi_session(&cwd, since_ts, &claimed, &pids()),
        _ => None,
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_folder_must_be_an_absolute_existing_folder() {
        assert_eq!(resolve_account_dir(None), Ok(None));
        assert_eq!(resolve_account_dir(Some("  ")), Ok(None));
        assert!(resolve_account_dir(Some("relative/dir")).is_err());
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        assert!(resolve_account_dir(Some(&missing.to_string_lossy())).is_err());
        let found = resolve_account_dir(Some(&dir.path().to_string_lossy()))
            .unwrap()
            .unwrap();
        assert_eq!(found, std::fs::canonicalize(dir.path()).unwrap());
        assert_eq!(claude_projects_in(Some(&found)), found.join("projects"));
        assert_eq!(codex_sessions_in(Some(&found)), found.join("sessions"));
    }

    #[test]
    fn kimi_is_asked_about_the_path_shape_its_own_cli_produces() {
        // Anbo authorizes a cwd through canonicalize, which on Windows hands
        // back the verbatim form. Kimi hashes the path it is given to find the
        // session bucket, so the verbatim spelling is a different workspace to
        // it -- one that never has any sessions.
        assert_eq!(
            strip_verbatim_prefix(r"\\?\D:\anbo-dev-local\sandbox"),
            r"D:\anbo-dev-local\sandbox"
        );
        assert_eq!(
            strip_verbatim_prefix(r"\\?\UNC\host\share\work"),
            r"\\host\share\work"
        );
    }

    const OURS: &str = "11111111-2222-4333-8444-555555555555";
    const THEIRS: &str = "22222222-2222-4333-8444-555555555555";

    #[test]
    fn a_codex_tab_gets_its_own_processs_session_not_the_newest_of_the_folder() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().to_string_lossy().into_owned();
        let sessions = home.path().join("sessions");
        let locks = home.path().join("thread-writer-locks");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::create_dir_all(&locks).unwrap();
        let rollout = |id: &str| {
            let meta = serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":cwd}});
            std::fs::write(
                sessions.join(format!("rollout-{id}.jsonl")),
                meta.to_string(),
            )
            .unwrap();
        };
        let find = |pids: &[u32], held: &[(&str, u32)]| {
            find_codex_session_of(&sessions, &cwd, 0, &HashSet::new(), pids, |path| {
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                Ok(held
                    .iter()
                    .filter(|(file, _)| name.contains(file))
                    .map(|(_, pid)| *pid)
                    .collect())
            })
        };
        rollout(OURS);
        std::thread::sleep(std::time::Duration::from_millis(30));
        rollout(THEIRS);
        let both = [(OURS, 11), (THEIRS, 22)];
        assert_eq!(find(&[10, 11], &both).as_deref(), Some(OURS));
        assert_eq!(find(&[20, 22], &both).as_deref(), Some(THEIRS));
        // A third tab, no message sent yet: neither is its own.
        assert_eq!(find(&[30, 33], &both), None);
        // Another's that has ended is held by nobody. A Codex that holds a lock
        // has a session of its own to come; an older one has no lock.
        assert_eq!(find(&[30, 33], &[(OURS, 11)]).as_deref(), Some(THEIRS));
        let third = "33333333-2222-4333-8444-555555555555";
        std::fs::write(locks.join(format!("{third}.lock")), "").unwrap();
        assert_eq!(find(&[30, 33], &[(OURS, 11), (third, 33)]), None);
        // Only the shell is known (not Windows): the newest, as before.
        assert_eq!(find(&[30], &both).as_deref(), Some(THEIRS));
    }

    #[test]
    fn a_kimi_tab_gets_the_session_its_own_process_is_in() {
        let home = tempfile::tempdir().unwrap();
        let cwd = std::fs::canonicalize(home.path()).unwrap();
        let cwd = cwd.to_string_lossy().into_owned();
        let session = |id: &str, pid: u32| {
            let id = format!("session_{id}");
            let dir = home.path().join("sessions").join(&id);
            std::fs::create_dir_all(dir.join("presence")).unwrap();
            std::fs::write(dir.join(format!("presence/{pid}-{OURS}.json")), "{}").unwrap();
            serde_json::json!({"sessionId":id,"sessionDir":dir,"workDir":strip_verbatim_prefix(&cwd)})
                .to_string()
        };
        let index = [session(OURS, 11), session(THEIRS, 22), "not json".into()].join("\n");
        std::fs::write(home.path().join("session_index.jsonl"), index).unwrap();
        let find = |cwd: &str, since: u64, claimed: &[String], pids: &[u32]| {
            let claimed = claimed.iter().cloned().collect();
            kimi_session_of(home.path(), cwd, since, &claimed, pids)
        };
        let (ours, theirs) = (format!("session_{OURS}"), format!("session_{THEIRS}"));
        let others =
            |ids: &[&String]| KimiOwned::Others(ids.iter().map(|id| id.to_string()).collect());
        assert_eq!(
            find(&cwd, 0, &[], &[10, 11]),
            KimiOwned::Session(ours.clone())
        );
        assert_eq!(
            find(&cwd, 0, &[], &[20, 22]),
            KimiOwned::Session(theirs.clone())
        );
        assert_eq!(find(&cwd, 0, &[], &[30, 33]), others(&[&ours, &theirs]));
        // The file of a process that ended, whose pid the tab's Kimi now has.
        assert_eq!(
            find(&cwd, u64::MAX, &[], &[10, 11]),
            others(&[&ours, &theirs])
        );
        assert_eq!(
            find(&cwd, 0, std::slice::from_ref(&ours), &[10, 11]),
            others(&[&theirs])
        );
        assert_eq!(find("/elsewhere", 0, &[], &[10, 11]), others(&[]));
        assert_eq!(find(&cwd, 0, &[], &[10]), others(&[]));
    }

    #[test]
    fn only_a_real_kimi_id_is_handed_back_as_a_session_selector() {
        // Whatever comes out of `kimi session list` is passed straight back to
        // the CLI as an argument, so the shape is checked before it is trusted.
        assert!(is_valid_kimi_session_id(
            "session_01a02fbc-ed2d-72b3-9111-0e1395a678bb"
        ));
        for rejected in [
            "01a02fbc-ed2d-72b3-9111-0e1395a678bb",
            "session_",
            "session_not-a-uuid-at-all-really-nope-x",
            "session_01a02fbc ed2d 72b3 9111 0e1395a678bb",
            "session_01a02fbc-ed2d-72b3-9111-0e1395a678bb ; rm -rf /",
        ] {
            assert!(!is_valid_kimi_session_id(rejected), "{rejected}");
        }
    }
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn uuid_validation() {
        assert!(is_uuid("a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
        assert!(!is_uuid("not-a-uuid"));
        assert!(!is_uuid("a1b2c3d4-e5f6-7890")); // terlalu pendek
        assert!(!is_uuid("a1b2c3d4-e5f6-7890-abcd-ef1234567890-extra"));
    }

    #[test]
    fn parses_opencode_log_timestamps_without_timezone_ambiguity() {
        assert_eq!(rfc3339_utc_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(rfc3339_utc_ms("1970-01-02T00:00:00.125Z"), Some(86_400_125));
        assert!(rfc3339_utc_ms("2026-02-30T00:00:00Z").is_none());
        assert!(rfc3339_utc_ms("2026-08-24T00:00:00+07:00").is_none());
    }

    #[test]
    fn cwd_normalization_preserves_case_on_case_sensitive_platforms() {
        let normalized = normalize_cwd_text("/tmp/Upper/Project/");
        if cfg!(windows) {
            assert_eq!(normalized, "/tmp/upper/project");
        } else {
            assert_eq!(normalized, "/tmp/Upper/Project");
        }
    }

    // Versi encode tanpa canonicalize (canonicalize butuh path nyata di disk;
    // utk unit test string murni, bypass fs). Setiap char non-alfanumerik → '-'.
    fn encode_segments_only(cwd: &str) -> String {
        cwd.chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect()
    }

    #[test]
    fn encode_replaces_all_non_alphanumeric() {
        // Spasi, kurung, titik, slash, colon — SEMUA → '-'.
        assert_eq!(
            encode_segments_only("D:\\a\\OFFLINE SCADA"),
            "D--a-OFFLINE-SCADA"
        );
        assert_eq!(encode_segments_only("FLORES (FCC)"), "FLORES--FCC-");
    }

    #[test]
    fn strip_verbatim_prefix_matches_node_cwd() {
        // Windows canonicalize adds `\\?\`; Node process.cwd() (what Claude
        // derives the projects folder from) does not. After stripping, the
        // encoded name must NOT gain leading dashes.
        let enc = |p: &str| -> String {
            strip_verbatim_prefix(p)
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect()
        };
        assert_eq!(
            strip_verbatim_prefix(r"\\?\C:\Users\ramdan\my-app"),
            r"C:\Users\ramdan\my-app"
        );
        assert_eq!(enc(r"\\?\C:\Users\ramdan\my-app"), "C--Users-ramdan-my-app");
        assert_eq!(
            enc(r"\\?\C:\Users\ramdan\my-app"),
            enc(r"C:\Users\ramdan\my-app"),
            "verbatim and non-verbatim must encode identically"
        );
        // Verbatim UNC → Node UNC form.
        assert_eq!(
            strip_verbatim_prefix(r"\\?\UNC\server\share\dir"),
            r"\\server\share\dir"
        );
        // No prefix (non-Windows / already Node form) → unchanged.
        assert_eq!(
            strip_verbatim_prefix(r"/home/ramdan/my-app"),
            r"/home/ramdan/my-app"
        );
    }

    #[test]
    fn find_returns_newest_unclaimed_and_respects_filters() {
        // Isolasi: arahkan ANBO_CLAUDE_PROJECTS ke tmp dir.
        let tmp = std::env::temp_dir().join(format!("anbo-spike-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        std::env::set_var("ANBO_CLAUDE_PROJECTS", &tmp);

        // cwd NYATA (jadi canonicalize di encode_claude_cwd berhasil). Nama folder
        // project di-derive lewat fungsi encode yang SAMA → tak bisa mismatch.
        let cwd_dir = tmp.join("my proj");
        fs::create_dir_all(&cwd_dir).unwrap();
        let cwd = cwd_dir.to_string_lossy().into_owned();
        let proj = claude_projects_dir().join(encode_claude_cwd(&cwd));
        fs::create_dir_all(&proj).unwrap();

        let old_id = "11111111-1111-1111-1111-111111111111";
        let new_id = "22222222-2222-2222-2222-222222222222";
        // Buat berurutan dgn jeda → created(new) > created(old) deterministik
        // (tanpa set_created, yg tak ada di toolchain <1.79). Lalu satu non-uuid.
        write_jsonl(&proj.join(format!("{old_id}.jsonl")));
        thread::sleep(Duration::from_millis(20));
        write_jsonl(&proj.join(format!("{new_id}.jsonl")));
        write_jsonl(&proj.join("bukan-uuid.jsonl")); // diabaikan: bukan UUID

        // (A) since_ts=0 → yg TERBARU (new_id). Bukti: scan + encode folder + uuid.
        let found = find_claude_session(&cwd, 0, &HashSet::new());
        assert_eq!(found.as_deref(), Some(new_id), "harus ambil sesi TERBARU");

        // (B) claimed new_id → old masih ada & unclaimed → fallback ke old_id.
        let mut claimed = HashSet::new();
        claimed.insert(new_id.to_string());
        let found2 = find_claude_session(&cwd, 0, &claimed);
        assert_eq!(
            found2.as_deref(),
            Some(old_id),
            "claimed new → fallback old"
        );

        // (C) since_ts di masa depan → semua sesi (created≈now) < since → None.
        let future = now_ms() + 3_600_000;
        let found3 = find_claude_session(&cwd, future, &HashSet::new());
        assert!(
            found3.is_none(),
            "since_ts masa depan → tak ada yg eligible"
        );

        let resumed_since = now_ms();
        thread::sleep(Duration::from_millis(20));
        OpenOptions::new()
            .append(true)
            .open(proj.join(format!("{old_id}.jsonl")))
            .unwrap()
            .write_all(b"{\"type\":\"resume\"}\n")
            .unwrap();
        assert_eq!(
            find_claude_session(&cwd, resumed_since, &HashSet::new()).as_deref(),
            Some(old_id),
            "a resumed existing Claude session must win by recent activity"
        );

        std::env::remove_var("ANBO_CLAUDE_PROJECTS");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_discovery_matches_cwd_time_and_unclaimed_session() {
        let tmp = std::env::temp_dir().join(format!("anbo-codex-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let sessions = tmp.join("sessions").join("2026").join("08").join("16");
        let cwd = tmp.join("project");
        let other_cwd = tmp.join("other-project");
        fs::create_dir_all(&sessions).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&other_cwd).unwrap();
        std::env::set_var("ANBO_CODEX_SESSIONS", tmp.join("sessions"));

        let old_id = "01a00862-cfd1-72e0-a7b4-a4a50f9e0e29";
        let new_id = "01a00863-1111-7222-a333-444444444444";
        let other_id = "01a00864-5555-7666-a777-888888888888";
        write_codex_rollout(
            &sessions.join(format!("rollout-old-{old_id}.jsonl")),
            old_id,
            &cwd,
        );
        thread::sleep(Duration::from_millis(20));
        write_codex_rollout(
            &sessions.join(format!("rollout-new-{new_id}.jsonl")),
            new_id,
            &cwd,
        );
        thread::sleep(Duration::from_millis(20));
        write_codex_rollout(
            &sessions.join(format!("rollout-other-{other_id}.jsonl")),
            other_id,
            &other_cwd,
        );

        assert_eq!(
            find_codex_session(&cwd.to_string_lossy(), 0, &HashSet::new()).as_deref(),
            Some(new_id)
        );
        assert!(exact_codex_rollout(&cwd.to_string_lossy(), new_id).is_some());
        assert!(exact_codex_rollout(&other_cwd.to_string_lossy(), new_id).is_none());
        assert!(exact_codex_rollout(&cwd.to_string_lossy(), "../rollout").is_none());

        let mut claimed = HashSet::new();
        claimed.insert(new_id.to_string());
        assert_eq!(
            find_codex_session(&cwd.to_string_lossy(), 0, &claimed).as_deref(),
            Some(old_id)
        );
        assert!(find_codex_session(
            &cwd.to_string_lossy(),
            now_ms() + 3_600_000,
            &HashSet::new(),
        )
        .is_none());

        let resumed_since = now_ms();
        thread::sleep(Duration::from_millis(20));
        OpenOptions::new()
            .append(true)
            .open(sessions.join(format!("rollout-old-{old_id}.jsonl")))
            .unwrap()
            .write_all(b"{\"type\":\"turn_context\"}\n")
            .unwrap();
        assert_eq!(
            find_codex_session(&cwd.to_string_lossy(), resumed_since, &HashSet::new(),).as_deref(),
            Some(old_id),
            "a resumed existing Codex session must win by recent activity"
        );

        std::env::remove_var("ANBO_CODEX_SESSIONS");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn opencode_2_session_list_picks_the_newest_new_session_in_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().into_owned();
        let other = tempfile::tempdir().unwrap();
        let json = |path: &str| serde_json::to_string(path).unwrap();
        let listing = format!(
            "[{{\"id\":\"ses_newA\",\"created\":2000,\"directory\":{a}}},\
             {{\"id\":\"ses_newB\",\"created\":3000,\"directory\":{a}}},\
             {{\"id\":\"ses_old\",\"created\":500,\"directory\":{a}}},\
             {{\"id\":\"ses_elsewhere\",\"created\":4000,\"directory\":{b}}}]",
            a = json(&cwd),
            b = json(&other.path().to_string_lossy()),
        );
        let none = HashSet::new();
        let pick = |listing: &str, since: u64, claimed: &HashSet<String>| {
            pick_opencode_listed_session(
                listing,
                &cwd,
                since,
                claimed,
                &OpencodeView::Unknown,
                9000,
            )
        };
        assert_eq!(pick(&listing, 1000, &none).as_deref(), Some("ses_newB"));
        let claimed: HashSet<String> = ["ses_newB".to_string()].into();
        assert_eq!(pick(&listing, 1000, &claimed).as_deref(), Some("ses_newA"));
        assert_eq!(pick(&listing, 3500, &none), None);
        assert_eq!(pick("not json", 0, &none), None);
    }

    #[test]
    fn an_opencode_tab_takes_the_session_its_title_names() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().into_owned();
        let folder = serde_json::to_string(&cwd).unwrap();
        let long = "Explain how the terminal picks its colours";
        let listing = format!(
            "[{{\"id\":\"ses_first\",\"title\":\"Fix the parser\",\"created\":2000,\"directory\":{folder}}},\
             {{\"id\":\"ses_second\",\"title\":\"{long}\",\"created\":3000,\"directory\":{folder}}},\
             {{\"id\":\"ses_unnamed\",\"title\":\"New session - 2026-12-21T06:00:00.000Z\",\"created\":4000,\"directory\":{folder}}}]",
        );
        let none = HashSet::new();
        let pick = |title: Option<&str>, now: u64| {
            let view = OpencodeView::of(title, OPENCODE_TITLE_WITHIN_MS);
            pick_opencode_listed_session(&listing, &cwd, 1000, &none, &view, now)
        };
        assert_eq!(
            pick(Some("OC | Fix the parser"), 5000).as_deref(),
            Some("ses_first"),
            "not the newest session, which another tab runs"
        );
        assert_eq!(
            pick(Some("OC | Explain how the terminal picks its..."), 5000).as_deref(),
            Some("ses_second"),
            "a long title is cut short in the terminal's"
        );
        assert_eq!(pick(Some("OC | Something else"), 5000), None);
        assert_eq!(
            pick(Some("OpenCode"), 5000),
            None,
            "the home screen shows no session, whatever another tab began"
        );
        assert_eq!(
            pick(Some("OpenCode"), 4000 + OPENCODE_UNNAMED_AFTER_MS).as_deref(),
            Some("ses_unnamed"),
            "a session OpenCode never named"
        );
        assert_eq!(
            pick(Some("Windows PowerShell"), 5000).as_deref(),
            Some("ses_unnamed"),
            "no title of OpenCode's: the newest, as before"
        );
        assert_eq!(pick(None, 5000).as_deref(), Some("ses_unnamed"));

        // Its OpenCode still loads: the shell's title, or none, says nothing.
        for title in [None, Some("Windows PowerShell")] {
            let view = OpencodeView::of(title, OPENCODE_TITLE_WITHIN_MS - 1);
            assert_eq!(view, OpencodeView::Starting);
            assert_eq!(
                pick_opencode_listed_session(&listing, &cwd, 1000, &none, &view, 5000),
                None,
                "a session another tab began while this one was loading"
            );
        }
        assert_eq!(
            OpencodeView::of(Some("OC | Fix the parser"), 0),
            OpencodeView::Session("Fix the parser".into()),
            "a title of OpenCode's counts at once"
        );
    }

    #[test]
    fn hookless_discovery_reads_opencode_and_pi_storage() {
        let tmp = std::env::temp_dir().join(format!("anbo-agent-stores-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let cwd = tmp.join("project");
        fs::create_dir_all(&cwd).unwrap();
        let cwd_text = cwd.to_string_lossy();

        let opencode_log = tmp.join("opencode.log");
        let opencode_id = "ses_hookless123";
        let escaped_cwd = cwd_text.replace('\\', "\\\\");
        fs::write(
            &opencode_log,
            format!(
                "timestamp=2026-08-20T00:00:00Z level=INFO message=created id={opencode_id} directory=\"{escaped_cwd}\" time.created=1787000000000\n"
            ),
        )
        .unwrap();
        std::env::set_var("ANBO_OPENCODE_LOG", &opencode_log);
        assert_eq!(
            find_opencode_session(&cwd_text, 0, &HashSet::new(), None).as_deref(),
            Some(opencode_id)
        );

        let opencode_resumed_since = now_ms();
        thread::sleep(Duration::from_millis(20));
        let mut opencode = OpenOptions::new().append(true).open(&opencode_log).unwrap();
        writeln!(
            opencode,
            "timestamp=2099-08-24T00:00:00Z level=INFO run=manual message=\"creating instance\" directory=\"{escaped_cwd}\""
        )
        .unwrap();
        writeln!(
            opencode,
            "timestamp=2099-08-24T00:00:01Z level=INFO run=manual message=process session.id={opencode_id}"
        )
        .unwrap();
        drop(opencode);
        assert_eq!(
            find_opencode_session(&cwd_text, opencode_resumed_since, &HashSet::new(), None)
                .as_deref(),
            Some(opencode_id),
            "a resumed OpenCode run must expose its existing session id"
        );

        let pi_dir = tmp.join("pi").join("project");
        fs::create_dir_all(&pi_dir).unwrap();
        let pi_id = "019fc684-96b2-7717-ac08-3afca66e8a0b";
        let pi_session = serde_json::json!({
            "type": "session",
            "id": pi_id,
            "cwd": cwd_text.as_ref(),
        });
        fs::write(
            pi_dir.join(format!("session_{pi_id}.jsonl")),
            format!("{}\n", serde_json::to_string(&pi_session).unwrap()),
        )
        .unwrap();
        std::env::set_var("ANBO_PI_SESSIONS", tmp.join("pi"));
        assert_eq!(
            find_pi_session(&cwd_text, 0, &HashSet::new()).as_deref(),
            Some(pi_id)
        );
        let pi_resumed_since = now_ms();
        thread::sleep(Duration::from_millis(20));
        OpenOptions::new()
            .append(true)
            .open(pi_dir.join(format!("session_{pi_id}.jsonl")))
            .unwrap()
            .write_all(b"{}\n")
            .unwrap();
        assert_eq!(
            find_pi_session(&cwd_text, pi_resumed_since, &HashSet::new()).as_deref(),
            Some(pi_id),
            "a resumed Pi session must win by recent activity"
        );

        std::env::remove_var("ANBO_OPENCODE_LOG");
        std::env::remove_var("ANBO_PI_SESSIONS");
        let _ = fs::remove_dir_all(&tmp);
    }

    /// Tulis file jsonl dummy (isi tak relevan — discoverer cuma baca nama + mtime).
    fn write_jsonl(path: &std::path::Path) {
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(b"{}\n").unwrap();
    }

    fn write_codex_rollout(path: &Path, id: &str, cwd: &Path) {
        let value = serde_json::json!({
            "type": "session_meta",
            "payload": {
                "id": id,
                "cwd": cwd,
            }
        });
        let mut file = std::fs::File::create(path).unwrap();
        writeln!(file, "{}", serde_json::to_string(&value).unwrap()).unwrap();
    }

    #[test]
    fn a_tab_goes_with_its_opencode_to_the_session_its_title_names() {
        let folder = tempfile::tempdir().unwrap();
        let cwd = folder.path().to_string_lossy().into_owned();
        let one = |id: &str, title: &str, updated: u64| serde_json::json!({"id": id, "title": title, "created": 1, "updated": updated, "directory": cwd});
        let listing = serde_json::json!([
            one("ses_old1", "Halaman uji", 2000),
            one("ses_new1", "Warna langit", 5000),
            one("ses_new2", "Warna langit", 4000),
            one("ses_other", "Lain", 5000),
        ])
        .to_string();
        let pick = |title: &str, since: u64, claimed: &[&str]| {
            pick_moved_opencode_session(
                &listing,
                &cwd,
                "ses_old1",
                since,
                &claimed.iter().map(|id| id.to_string()).collect(),
                &OpencodeView::of(Some(title), u64::MAX),
            )
        };
        assert_eq!(
            pick("OC | Warna langit", 3000, &[]).as_deref(),
            Some("ses_new1")
        );
        assert_eq!(
            pick("OC | Warna lan...", 3000, &["ses_new1"]).as_deref(),
            Some("ses_new2")
        );
        // Still in its own, in one whose name the list does not have yet, or
        // in one no turn was in since.
        assert_eq!(pick("OC | Halaman uji", 3000, &[]), None);
        assert_eq!(pick("OC | Nama baru", 3000, &[]), None);
        assert_eq!(pick("OC | Warna langit", 6000, &[]), None);
    }
}
