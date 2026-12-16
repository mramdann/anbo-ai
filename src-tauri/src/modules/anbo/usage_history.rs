//! What the agent CLIs used, hour by hour, over the last days: read from their
//! transcripts on disk (Claude Code's projects folder, Codex's sessions
//! folder), for the agent usage view.
//!
//! The transcripts run to gigabytes, so each file's totals are kept in a cache
//! beside Anbo's other runtime files, with how far the file was read. A later
//! look reads only what was written since; the first one reads at a capped
//! pace so the machine stays usable.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{ipc::Channel, Manager};

use super::transcript::{contains, count, Follower, LineSink, Tokens};

const CACHE_VERSION: u32 = 1;
const MAX_DAYS: u32 = 90;
const MAX_ACCOUNTS: usize = 16;
const HOUR_MS: u64 = 3_600_000;
const DAY_MS: u64 = 24 * HOUR_MS;
/// Responses whose usage a later record of the same response may still
/// replace. Records of one response are written next to each other.
const OPEN_RESPONSES: usize = 8;
/// Slept after each mebibyte read: about 20 MB a second.
const READ_PAUSE: Duration = Duration::from_millis(50);
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

/// One look at a time; a second one waits and then reads the fresh cache.
static SCAN: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bucket {
    /// The hour's start, in Unix milliseconds.
    hour: u64,
    model: String,
    tokens: Tokens,
    requests: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenResponse {
    id: String,
    hour: u64,
    model: String,
    tokens: Tokens,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileState {
    cli: String,
    /// Bytes read, up to the end of the last complete record.
    offset: u64,
    modified_ms: u64,
    cwd: Option<String>,
    buckets: Vec<Bucket>,
    /// Claude: responses that may still be rewritten.
    open: Vec<OpenResponse>,
    /// Codex: the model in force, and the session's running total so far.
    model: Option<String>,
    total: Option<Tokens>,
}

#[derive(Default, Serialize, Deserialize)]
struct Cache {
    version: u32,
    files: HashMap<String, FileState>,
}

fn add_to(buckets: &mut Vec<Bucket>, hour: u64, model: &str, tokens: Tokens, requests: u32) {
    if let Some(bucket) = buckets
        .iter_mut()
        .rev()
        .find(|bucket| bucket.hour == hour && bucket.model == model)
    {
        bucket.tokens.add(tokens);
        bucket.requests += requests;
    } else {
        buckets.push(Bucket {
            hour,
            model: model.to_string(),
            tokens,
            requests,
        });
    }
}

fn hour_of(record: &Value) -> Option<u64> {
    let at = record["timestamp"]
        .as_str()
        .filter(|at| at.len() <= 40)
        .and_then(super::resume::rfc3339_utc_ms)?;
    Some(at - at % HOUR_MS)
}

fn keep_cwd(state: &mut FileState, cwd: &Value) {
    if state.cwd.is_none() {
        if let Some(cwd) = cwd
            .as_str()
            .filter(|cwd| !cwd.is_empty() && cwd.len() <= 1024)
        {
            state.cwd = Some(cwd.to_string());
        }
    }
}

struct HistorySink<'a> {
    state: &'a mut FileState,
}

impl HistorySink<'_> {
    fn claude(&mut self, line: &[u8]) {
        if !contains(line, br#""usage":{"#) || !contains(line, br#""type":"assistant""#) {
            return;
        }
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        if record["type"] != "assistant" {
            return;
        }
        keep_cwd(self.state, &record["cwd"]);
        let message = &record["message"];
        let (Some(id), Some(model), Some(hour)) = (
            message["id"].as_str(),
            message["model"].as_str(),
            hour_of(&record),
        ) else {
            return;
        };
        if id.is_empty() || id.len() > 128 || model.is_empty() || model.starts_with('<') {
            return;
        }
        let usage = &message["usage"];
        let tokens = Tokens {
            input: count(&usage["input_tokens"]),
            cache_read: count(&usage["cache_read_input_tokens"]),
            cache_write: count(&usage["cache_creation_input_tokens"]),
            cache_write_long: count(&usage["cache_creation"]["ephemeral_1h_input_tokens"]),
            output: count(&usage["output_tokens"]),
        };
        let open = &mut self.state.open;
        if let Some(response) = open.iter_mut().find(|response| response.id == id) {
            response.model = model.to_string();
            response.tokens = tokens;
            return;
        }
        if open.len() >= OPEN_RESPONSES {
            let done = open.remove(0);
            add_to(
                &mut self.state.buckets,
                done.hour,
                &done.model,
                done.tokens,
                1,
            );
        }
        self.state.open.push(OpenResponse {
            id: id.to_string(),
            hour,
            model: model.to_string(),
            tokens,
        });
    }

    fn codex(&mut self, line: &[u8]) {
        let meta = contains(line, br#""session_meta""#);
        let context = contains(line, br#""turn_context""#);
        let counted = contains(line, br#""token_count""#);
        if !meta && !context && !counted {
            return;
        }
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let payload = &record["payload"];
        match record["type"].as_str() {
            Some("session_meta") => keep_cwd(self.state, &payload["cwd"]),
            Some("turn_context") => {
                if let Some(model) = payload["model"].as_str() {
                    if !model.is_empty() && model.len() <= 128 {
                        self.state.model = Some(model.to_string());
                    }
                }
            }
            Some("event_msg") if payload["type"] == "token_count" => {
                let info = &payload["info"];
                if !info.is_object() {
                    return;
                }
                let Some(hour) = hour_of(&record) else {
                    return;
                };
                // The running total, so a count Codex writes twice is not
                // counted twice; the last request's own figures when the
                // total went back.
                let total = super::transcript::codex_tokens(&info["total_token_usage"]);
                let used = match self.state.total {
                    Some(before) if total.covers(before) => total.minus(before),
                    Some(_) => super::transcript::codex_tokens(&info["last_token_usage"]),
                    None => total,
                };
                self.state.total = Some(total);
                if used == Tokens::default() {
                    return;
                }
                let model = self.state.model.clone().unwrap_or_default();
                add_to(&mut self.state.buckets, hour, &model, used, 1);
            }
            _ => {}
        }
    }
}

impl LineSink for HistorySink<'_> {
    fn reset(&mut self) {
        let cli = std::mem::take(&mut self.state.cli);
        *self.state = FileState {
            cli,
            ..FileState::default()
        };
    }

    fn line(&mut self, line: &[u8]) {
        if self.state.cli == "claude" {
            self.claude(line);
        } else {
            self.codex(line);
        }
    }
}

fn modified_ms(path: &Path) -> Option<u64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// Claude Code's transcripts: one per session, and its subagents' beside it.
fn claude_files(projects: &Path, out: &mut Vec<PathBuf>) {
    let Ok(projects) = std::fs::read_dir(projects) else {
        return;
    };
    for project in projects.flatten() {
        if !project.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(project.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_file() && path.extension().is_some_and(|ext| ext == "jsonl") {
                out.push(path);
            } else if kind.is_dir() {
                if let Ok(subagents) = std::fs::read_dir(path.join("subagents")) {
                    out.extend(
                        subagents
                            .flatten()
                            .map(|entry| entry.path())
                            .filter(|path| {
                                path.extension().is_some_and(|ext| ext == "jsonl") && path.is_file()
                            }),
                    );
                }
            }
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistoryRow {
    hour: u64,
    cli: String,
    cwd: Option<String>,
    model: String,
    tokens: Tokens,
    requests: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistory {
    rows: Vec<UsageHistoryRow>,
    files: u32,
    read_bytes: u64,
    elapsed_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistoryProgress {
    read_bytes: u64,
    total_bytes: u64,
}

fn cache_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?.join("runtime");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("agent-usage-history.json"))
}

fn load_cache(path: Option<&Path>) -> Cache {
    path.and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Cache>(&bytes).ok())
        .filter(|cache| cache.version == CACHE_VERSION)
        .unwrap_or_default()
}

fn save_cache(path: Option<&Path>, cache: &Cache) {
    let Some(path) = path else {
        return;
    };
    let Ok(bytes) = serde_json::to_vec(cache) else {
        return;
    };
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    if std::fs::write(&temporary, bytes).is_ok() && std::fs::rename(&temporary, path).is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
}

/// Hour, CLI, folder and model.
type RowKey = (u64, String, Option<String>, String);

/// Reads what is new in each transcript of the last `days` days and returns
/// the totals per hour, CLI, folder and model.
fn scan(
    cache: &mut Cache,
    claude_roots: &[PathBuf],
    codex_roots: &[PathBuf],
    since: u64,
    pause: Option<Duration>,
    progress: &mut dyn FnMut(u64, u64),
) -> UsageHistory {
    let started = Instant::now();
    let mut files: Vec<(PathBuf, &'static str)> = Vec::new();
    for root in claude_roots {
        let mut found = Vec::new();
        claude_files(root, &mut found);
        files.extend(found.into_iter().map(|path| (path, "claude")));
    }
    for root in codex_roots {
        files.extend(
            super::resume::codex_session_files(root)
                .into_iter()
                .map(|path| (path, "codex")),
        );
    }
    let mut seen = HashSet::new();
    let mut work = Vec::new();
    let mut total_bytes = 0;
    for (path, cli) in files {
        let Some(modified) = modified_ms(&path) else {
            continue;
        };
        if modified < since {
            continue;
        }
        let key = path.to_string_lossy().into_owned();
        if !seen.insert(key.clone()) {
            continue;
        }
        let len = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        let state = cache.files.entry(key.clone()).or_insert_with(|| FileState {
            cli: cli.to_string(),
            ..FileState::default()
        });
        if state.cli != cli || len < state.offset {
            *state = FileState {
                cli: cli.to_string(),
                ..FileState::default()
            };
        }
        if len > state.offset || state.modified_ms != modified {
            total_bytes += len - state.offset;
            work.push((key, path, modified));
        }
    }
    // Files gone, or older than the longest view, leave the cache.
    let horizon = since.min(now_ms().saturating_sub(u64::from(MAX_DAYS) * DAY_MS));
    cache.files.retain(|key, state| {
        seen.contains(key) || state.modified_ms >= horizon && Path::new(key).is_file()
    });

    let mut read_bytes = 0;
    let mut last_report = Instant::now();
    progress(0, total_bytes);
    for (key, path, modified) in work {
        let Some(state) = cache.files.get_mut(&key) else {
            continue;
        };
        let before = state.offset;
        let mut follower = Follower::starting_at(state.offset);
        let mut sink = HistorySink { state };
        let read = follower.read(&path, pause, &mut sink);
        let state = sink.state;
        if read.is_ok() {
            state.offset = follower.complete_offset();
            state.modified_ms = modified;
        }
        read_bytes += state.offset.saturating_sub(before);
        if last_report.elapsed() >= PROGRESS_EVERY {
            progress(read_bytes, total_bytes);
            last_report = Instant::now();
        }
    }
    progress(total_bytes, total_bytes);

    let mut totals: BTreeMap<RowKey, (Tokens, u32)> = BTreeMap::new();
    let mut counted = 0;
    for state in cache.files.values_mut() {
        state
            .buckets
            .retain(|bucket| bucket.hour + HOUR_MS > horizon);
        counted += 1;
        let open = state
            .open
            .iter()
            .map(|response| (response.hour, &response.model, response.tokens, 1));
        let closed = state
            .buckets
            .iter()
            .map(|bucket| (bucket.hour, &bucket.model, bucket.tokens, bucket.requests));
        for (hour, model, tokens, requests) in closed.chain(open) {
            if hour + HOUR_MS <= since {
                continue;
            }
            let entry = totals
                .entry((hour, state.cli.clone(), state.cwd.clone(), model.clone()))
                .or_default();
            entry.0.add(tokens);
            entry.1 += requests;
        }
    }
    UsageHistory {
        rows: totals
            .into_iter()
            .map(
                |((hour, cli, cwd, model), (tokens, requests))| UsageHistoryRow {
                    hour,
                    cli,
                    cwd,
                    model,
                    tokens,
                    requests,
                },
            )
            .collect(),
        files: counted,
        read_bytes,
        elapsed_ms: started.elapsed().as_millis() as u64,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|at| at.as_millis() as u64)
        .unwrap_or(0)
}

/// What the agent CLIs used over the last `days` days (at most 90), from the
/// default folders and the account folders of the user's launchers.
#[tauri::command]
pub async fn anbo_agent_usage_history(
    app: tauri::AppHandle,
    days: u32,
    account_dirs: Vec<String>,
    on_progress: Channel<UsageHistoryProgress>,
) -> Result<UsageHistory, String> {
    let days = days.clamp(1, MAX_DAYS);
    let accounts: Vec<PathBuf> = account_dirs
        .iter()
        .take(MAX_ACCOUNTS)
        .filter_map(|dir| super::resume::resolve_account_dir(Some(dir)).ok().flatten())
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        let _scan = SCAN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut claude_roots = vec![super::resume::claude_projects_in(None)];
        let mut codex_roots = vec![super::resume::codex_sessions_in(None)];
        for account in &accounts {
            claude_roots.push(super::resume::claude_projects_in(Some(account)));
            codex_roots.push(super::resume::codex_sessions_in(Some(account)));
        }
        let canonical = |roots: Vec<PathBuf>| {
            let mut unique = Vec::new();
            for root in roots {
                if let Ok(real) = std::fs::canonicalize(&root) {
                    if !unique.contains(&real) {
                        unique.push(real);
                    }
                }
            }
            unique
        };
        let claude_roots = canonical(claude_roots);
        let codex_roots = canonical(codex_roots);
        let path = cache_path(&app);
        let mut cache = load_cache(path.as_deref());
        cache.version = CACHE_VERSION;
        let since = now_ms().saturating_sub(u64::from(days) * DAY_MS);
        let history = scan(
            &mut cache,
            &claude_roots,
            &codex_roots,
            since,
            Some(READ_PAUSE),
            &mut |read_bytes, total_bytes| {
                let _ = on_progress.send(UsageHistoryProgress {
                    read_bytes,
                    total_bytes,
                });
            },
        );
        save_cache(path.as_deref(), &cache);
        Ok(history)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claude_line(id: &str, at: &str, input: u64, output: u64) -> String {
        format!(
            r#"{{"type":"assistant","timestamp":"{at}","cwd":"C:\\work\\demo","message":{{"id":"{id}","model":"claude-opus-5-5","usage":{{"input_tokens":{input},"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":{output}}}}}}}"#
        )
    }

    fn codex_line(at: &str, total_in: u64, out: u64) -> String {
        format!(
            r#"{{"timestamp":"{at}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{total_in},"cached_input_tokens":0,"output_tokens":{out}}},"last_token_usage":{{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}}}}}}}"#
        )
    }

    fn write(path: &Path, lines: &[String]) {
        let mut text = lines.join("\n");
        text.push('\n');
        std::fs::write(path, text).unwrap();
    }

    fn append(path: &Path, lines: &[String]) {
        let mut text = std::fs::read_to_string(path).unwrap();
        for line in lines {
            text.push_str(line);
            text.push('\n');
        }
        std::fs::write(path, text).unwrap();
    }

    fn total(history: &UsageHistory, cli: &str) -> (u64, u64, u32) {
        history.rows.iter().filter(|row| row.cli == cli).fold(
            (0, 0, 0),
            |(input, output, requests), row| {
                (
                    input + row.tokens.input,
                    output + row.tokens.output,
                    requests + row.requests,
                )
            },
        )
    }

    #[test]
    fn reads_only_what_was_written_since_and_counts_a_response_once() {
        let dir = tempfile::tempdir().unwrap();
        let claude = dir.path().join("claude");
        let project = claude.join("C--work-demo");
        std::fs::create_dir_all(project.join("s1").join("subagents")).unwrap();
        let session = project.join("s1.jsonl");
        let now = now_ms();
        let at = |hours_ago: u64| {
            let ms = now - hours_ago * HOUR_MS;
            let seconds = ms / 1000;
            let (days, rest) = (seconds / 86_400, seconds % 86_400);
            // Civil date from days since the epoch (Howard Hinnant's method).
            let z = days as i64 + 719_468;
            let era = z.div_euclid(146_097);
            let doe = z.rem_euclid(146_097);
            let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let day = doy - (153 * mp + 2) / 5 + 1;
            let month = if mp < 10 { mp + 3 } else { mp - 9 };
            let year = yoe + era * 400 + i64::from(month <= 2);
            format!(
                "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
                rest / 3600,
                rest % 3600 / 60,
                rest % 60
            )
        };
        // One response written as two records: its last usage counts once.
        write(
            &session,
            &[
                claude_line("msg_a", &at(2), 100, 5),
                claude_line("msg_a", &at(2), 100, 40),
                claude_line("msg_b", &at(1), 10, 1),
            ],
        );
        write(
            &project.join("s1").join("subagents").join("agent-1.jsonl"),
            &[claude_line("msg_c", &at(1), 7, 3)],
        );
        let codex = dir.path().join("codex");
        std::fs::create_dir_all(codex.join("2026")).unwrap();
        let rollout = codex.join("2026").join("rollout-1.jsonl");
        write(
            &rollout,
            &[
                format!(
                    r#"{{"timestamp":"{}","type":"session_meta","payload":{{"cwd":"C:\\work\\demo"}}}}"#,
                    at(3)
                ),
                format!(
                    r#"{{"timestamp":"{}","type":"turn_context","payload":{{"model":"gpt-6.1-sol"}}}}"#,
                    at(3)
                ),
                codex_line(&at(3), 50, 5),
                codex_line(&at(3), 50, 5),
                codex_line(&at(2), 80, 9),
            ],
        );

        let mut cache = Cache::default();
        let since = now - 7 * DAY_MS;
        let roots = (vec![claude.clone()], vec![codex.clone()]);
        let first = scan(&mut cache, &roots.0, &roots.1, since, None, &mut |_, _| {});
        assert_eq!(total(&first, "claude"), (117, 44, 3));
        assert_eq!(total(&first, "codex"), (80, 9, 2));
        assert!(first.read_bytes > 0);
        assert!(first
            .rows
            .iter()
            .all(|row| row.cwd.as_deref() == Some("C:\\work\\demo")));

        // Nothing new: nothing read, the same totals.
        let again = scan(&mut cache, &roots.0, &roots.1, since, None, &mut |_, _| {});
        assert_eq!(again.read_bytes, 0);
        assert_eq!(total(&again, "claude"), (117, 44, 3));

        // Appended: only the new records are read, and they add up.
        append(&session, &[claude_line("msg_d", &at(0), 1, 1)]);
        append(&rollout, &[codex_line(&at(0), 90, 10)]);
        let later = scan(&mut cache, &roots.0, &roots.1, since, None, &mut |_, _| {});
        assert!(later.read_bytes < first.read_bytes);
        assert_eq!(total(&later, "claude"), (118, 45, 4));
        assert_eq!(total(&later, "codex"), (90, 10, 3));

        // Rewritten shorter: read again from the start.
        write(&session, &[claude_line("msg_e", &at(0), 2, 2)]);
        let rewritten = scan(&mut cache, &roots.0, &roots.1, since, None, &mut |_, _| {});
        assert_eq!(total(&rewritten, "claude"), (9, 5, 2));
    }
}
