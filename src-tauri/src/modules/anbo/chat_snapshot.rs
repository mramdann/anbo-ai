//! Threads for CLIs that keep their conversation in a database instead of a
//! JSONL transcript: OpenCode, read through its own `opencode export`, and
//! Antigravity, read from the language server each `agy` runs. A change to
//! the database's files wakes a worker that reads the whole conversation
//! again and sends the items that changed.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use notify::{RecursiveMode, Watcher};
use serde_json::Value;
use tauri::{ipc::Channel, Manager};

use super::{
    clip, flag, one_line, tool_summary, ChatBatch, ChatItem, ChatKind, Subscription, ThreadInfo,
    ToolStatus, MAX_WATCHES, OUTPUT_LIMIT, TEXT_LIMIT, WATCHES,
};
use crate::modules::pty::PtyState;

/// How long an export or a server answer may take before it is given up.
const READ_TIMEOUT: Duration = Duration::from_secs(20);
/// A burst of database writes is read once, after it settles.
const SETTLE: Duration = Duration::from_millis(250);
/// Antigravity looks again this often while a step still runs, in case a
/// write's event was missed.
const RUNNING_POLL: Duration = Duration::from_secs(4);
/// How often OpenCode's database files are looked at. Its background service
/// keeps the database open, and Windows reports no change to a file held
/// open, so the watcher alone never wakes for a new message.
const OPENCODE_POLL: Duration = Duration::from_millis(1_500);
/// At most this much of an export is read.
const EXPORT_LIMIT: u64 = 64 * 1024 * 1024;

pub(crate) type Stamp = Vec<(u64, Option<std::time::SystemTime>)>;

pub(crate) enum Source {
    OpenCode {
        program: PathBuf,
        cwd: PathBuf,
        session: String,
    },
    Antigravity {
        pty_id: u32,
        cascade: String,
    },
}

impl Source {
    /// The source for an agent whose thread lives in a database, if `agent`
    /// is one.
    pub(crate) fn of(
        agent: &str,
        pty_id: u32,
        cwd: &Path,
        session: &str,
    ) -> Option<Result<Self, String>> {
        match agent {
            "opencode" => Some(
                if !super::super::resume::is_valid_opencode_session_id(session) {
                    Err("invalid session id".into())
                } else {
                    opencode_program()
                        .ok_or_else(|| "opencode was not found".to_string())
                        .map(|program| Source::OpenCode {
                            program,
                            cwd: cwd.to_path_buf(),
                            session: session.to_string(),
                        })
                },
            ),
            "antigravity" => Some(if is_uuid(session) {
                Ok(Source::Antigravity {
                    pty_id,
                    cascade: session.to_string(),
                })
            } else {
                Err("invalid session id".into())
            }),
            _ => None,
        }
    }

    /// The folder whose files change with the conversation, and the start of
    /// those files' names.
    fn watched(&self) -> Option<(PathBuf, String)> {
        let home = dirs::home_dir()?;
        Some(match self {
            Source::OpenCode { .. } => (
                std::env::var_os("XDG_DATA_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".local").join("share"))
                    .join("opencode"),
                "opencode.db".into(),
            ),
            Source::Antigravity { cascade, .. } => (
                home.join(".gemini")
                    .join("antigravity-cli")
                    .join("conversations"),
                cascade.clone(),
            ),
        })
    }

    /// The size and change time of the files `watched` names, for a source
    /// whose files change without a watcher event (OpenCode).
    fn stamp(&self) -> Option<Stamp> {
        if !matches!(self, Source::OpenCode { .. }) {
            return None;
        }
        self.usage_stamp()
    }

    /// The least time between two reads: an export starts a whole program.
    fn gap(&self) -> Duration {
        match self {
            Source::OpenCode { .. } => Duration::from_secs(2),
            Source::Antigravity { .. } => Duration::from_millis(400),
        }
    }

    /// The size and change time of the session's own files: the database
    /// for OpenCode, the conversation's files for Antigravity.
    pub(crate) fn usage_stamp(&self) -> Option<Stamp> {
        let (dir, prefix) = self.watched()?;
        let name = match self {
            Source::OpenCode { .. } => prefix,
            Source::Antigravity { .. } => format!("{prefix}.db"),
        };
        Some(
            ["", "-wal"]
                .iter()
                .map(|tail| {
                    std::fs::metadata(dir.join(format!("{name}{tail}")))
                        .map(|meta| (meta.len(), meta.modified().ok()))
                        .unwrap_or((0, None))
                })
                .collect(),
        )
    }

    /// What usage is read from: OpenCode's export, Antigravity's steps.
    pub(crate) fn usage_raw(&self, app: &tauri::AppHandle) -> Result<Arc<Value>, String> {
        match self {
            Source::OpenCode {
                program,
                cwd,
                session,
            } => export_opencode(program, cwd, session),
            Source::Antigravity { pty_id, cascade } => {
                antigravity_steps(app, *pty_id, cascade).map(Arc::new)
            }
        }
    }

    /// Antigravity's user status, which holds the plan and its quotas; none
    /// for OpenCode, which reports no plan.
    pub(crate) fn quota_status(&self, app: &tauri::AppHandle) -> Option<Value> {
        let Source::Antigravity { pty_id, .. } = self else {
            return None;
        };
        agy_servers(app, *pty_id)
            .iter()
            .find_map(|server| ask_agy_method(server, "GetUserStatus", agy_status_body()).ok())
    }

    fn read(&self, app: &tauri::AppHandle) -> Result<Snapshot, String> {
        match self {
            Source::OpenCode {
                program,
                cwd,
                session,
            } => export_opencode(program, cwd, session).map(|value| opencode_snapshot(&value)),
            Source::Antigravity { pty_id, cascade } => {
                antigravity_steps(app, *pty_id, cascade).map(|value| antigravity_snapshot(&value))
            }
        }
    }
}

#[derive(Default)]
struct Snapshot {
    items: Vec<ChatItem>,
    model: Option<String>,
    info: ThreadInfo,
}

impl Snapshot {
    fn running(&self) -> bool {
        self.items
            .iter()
            .any(|item| item.status == Some(ToolStatus::Running))
    }
}

/// What the view was last sent, to send only what changed.
#[derive(Default)]
struct Sent {
    items: Vec<(String, String)>,
    model: Option<String>,
    info: Option<ThreadInfo>,
}

impl Sent {
    /// The batch that brings the view from what it was sent to `snapshot`.
    fn batch(&mut self, snapshot: Snapshot) -> Option<ChatBatch> {
        let now: Vec<(String, String)> = snapshot
            .items
            .iter()
            .map(|item| {
                (
                    item.id.clone(),
                    serde_json::to_string(item).unwrap_or_default(),
                )
            })
            .collect();
        let appended = self.items.len() <= now.len()
            && self.items.iter().zip(&now).all(|(was, is)| was.0 == is.0);
        let first = self.info.is_none();
        let model_changed = self.model != snapshot.model;
        let info_changed = self.info.as_ref() != Some(&snapshot.info);
        let batch = if first || !appended {
            Some(ChatBatch {
                reset: true,
                truncated: false,
                items: snapshot.items,
                model: snapshot.model.clone(),
                effort: None,
                mode: None,
                info: Some(snapshot.info.clone()),
            })
        } else {
            let items: Vec<ChatItem> = snapshot
                .items
                .into_iter()
                .zip(&now)
                .enumerate()
                .filter(|(at, (_, is))| self.items.get(*at).is_none_or(|was| was.1 != is.1))
                .map(|(_, (item, _))| item)
                .collect();
            (!items.is_empty() || model_changed || info_changed).then(|| ChatBatch {
                reset: false,
                truncated: false,
                items,
                model: snapshot.model.clone(),
                effort: None,
                mode: None,
                info: info_changed.then(|| snapshot.info.clone()),
            })
        };
        self.items = now;
        self.model = snapshot.model;
        self.info = Some(snapshot.info);
        batch
    }
}

#[derive(Default)]
struct Wake {
    dirty: bool,
    stopped: bool,
}

type Shared = Arc<(Mutex<Wake>, Condvar)>;

/// Ends the worker when the subscription goes.
pub(super) struct Stop(Shared);

impl Drop for Stop {
    fn drop(&mut self) {
        let (wake, signal) = &*self.0;
        wake.lock().unwrap().stopped = true;
        signal.notify_all();
    }
}

/// Follows one database-kept thread: the whole conversation first, then
/// every change.
pub(super) fn watch(
    app: &tauri::AppHandle,
    key: String,
    pty_id: u32,
    source: Source,
    on_batch: Channel<ChatBatch>,
) -> Result<(), String> {
    let (dir, prefix) = source.watched().ok_or("no home folder")?;
    let shared: Shared = Arc::new((Mutex::new(Wake::default()), Condvar::new()));
    let callback = Arc::clone(&shared);
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        let ours = event.paths.iter().any(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&prefix))
        });
        if ours {
            let (wake, signal) = &*callback;
            wake.lock().unwrap().dirty = true;
            signal.notify_one();
        }
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(&dir, RecursiveMode::NonRecursive)
        .map_err(|e| e.to_string())?;
    // The first read answers the call; a thread that is not written yet is
    // read again on the next change.
    let mut sent = Sent::default();
    let mut running = false;
    match source.read(app) {
        Ok(snapshot) => {
            running = snapshot.running();
            if let Some(batch) = sent.batch(snapshot) {
                on_batch.send(batch).map_err(|e| e.to_string())?;
            }
        }
        Err(_) => shared.0.lock().unwrap().dirty = true,
    }
    {
        let mut watches = WATCHES.lock().unwrap();
        if watches.len() >= MAX_WATCHES
            || watches.contains_key(&key)
            || !app.state::<PtyState>().is_live(pty_id)
        {
            return Err("subscription unavailable".into());
        }
        watches.insert(
            key,
            Subscription {
                pty_id,
                _watcher: watcher,
                _stop: Some(Stop(Arc::clone(&shared))),
            },
        );
    }
    let app = app.clone();
    std::thread::Builder::new()
        .name("anbo-chat-snapshot".into())
        .spawn(move || follow(&app, &source, &shared, &on_batch, sent, running))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn follow(
    app: &tauri::AppHandle,
    source: &Source,
    shared: &Shared,
    channel: &Channel<ChatBatch>,
    mut sent: Sent,
    mut running: bool,
) {
    let (wake, signal) = &**shared;
    let mut last_read = Instant::now();
    let mut failed = false;
    let mut stamp = source.stamp();
    loop {
        {
            let mut state = wake.lock().unwrap();
            loop {
                if state.stopped {
                    return;
                }
                if state.dirty {
                    break;
                }
                // A failed read is tried again a while later; Antigravity is
                // asked again while a step runs.
                let poll = if failed {
                    Some(source.gap().max(Duration::from_secs(3)))
                } else if running && matches!(source, Source::Antigravity { .. }) {
                    Some(RUNNING_POLL)
                } else if stamp.is_some() {
                    Some(OPENCODE_POLL)
                } else {
                    None
                };
                state = match poll {
                    Some(wait) => {
                        let (next, timeout) = signal.wait_timeout(state, wait).unwrap();
                        if timeout.timed_out() {
                            let mut next = next;
                            // OpenCode: read again only when its files moved.
                            if failed || stamp.is_none() {
                                next.dirty = true;
                            } else {
                                let now = source.stamp();
                                if now != stamp {
                                    stamp = now;
                                    next.dirty = true;
                                }
                            }
                            next
                        } else {
                            next
                        }
                    }
                    None => signal.wait(state).unwrap(),
                };
            }
        }
        let wait = SETTLE.max(source.gap().saturating_sub(last_read.elapsed()));
        {
            let state = wake.lock().unwrap();
            let (state, _) = signal
                .wait_timeout_while(state, wait, |s| !s.stopped)
                .unwrap();
            if state.stopped {
                return;
            }
        }
        wake.lock().unwrap().dirty = false;
        last_read = Instant::now();
        match source.read(app) {
            Ok(snapshot) => {
                failed = false;
                running = snapshot.running();
                if let Some(batch) = sent.batch(snapshot) {
                    if channel.send(batch).is_err() {
                        return;
                    }
                }
            }
            Err(error) => {
                if !failed {
                    log::debug!("thread snapshot read failed: {error}");
                }
                failed = true;
            }
        }
    }
}

fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.char_indices().all(|(at, c)| match at {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// The OpenCode program: on Windows the native one beside npm's `.cmd` shim
/// when there is one, so an export does not start a shell first.
pub(crate) fn opencode_program() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if cfg!(windows) {
            let exe = dir.join("opencode.exe");
            if exe.is_file() {
                return Some(exe);
            }
            let shim = dir.join("opencode.cmd");
            if shim.is_file() {
                // 2.x is published as @opencode/cli, 1.x as opencode-ai.
                let native = ["@opencode/cli", "opencode-ai"]
                    .map(|package| dir.join("node_modules").join(package))
                    .map(|package| package.join("bin").join("opencode.exe"))
                    .into_iter()
                    .find(|native| native.is_file());
                return Some(native.unwrap_or(shim));
            }
        } else {
            let program = dir.join("opencode");
            if program.is_file() {
                return Some(program);
            }
        }
    }
    None
}

/// The last export of each session, with the database's stamp when it was
/// taken: the thread and the usage meter read the same session, and an
/// export starts a whole program.
static EXPORTS: std::sync::LazyLock<Mutex<Vec<Export>>> =
    std::sync::LazyLock::new(|| Mutex::new(Vec::new()));

/// A session's id, its database's stamp, when it was exported, the export.
type Export = (String, Stamp, Instant, Arc<Value>);
/// How long an export stands for an unchanged database.
const EXPORT_FRESH: Duration = Duration::from_secs(30);
const EXPORTS_KEPT: usize = 8;

/// OpenCode 2.x exports with `session export`; older ones with `export`. An
/// export taken moments ago of an unchanged database is used again.
fn export_opencode(program: &Path, cwd: &Path, session: &str) -> Result<Arc<Value>, String> {
    let stamp = Source::OpenCode {
        program: program.to_path_buf(),
        cwd: cwd.to_path_buf(),
        session: session.to_string(),
    }
    .usage_stamp()
    .unwrap_or_default();
    if let Some((_, _, _, value)) =
        EXPORTS.lock().unwrap().iter().find(|(id, seen, at, _)| {
            id == session && *seen == stamp && at.elapsed() < EXPORT_FRESH
        })
    {
        return Ok(Arc::clone(value));
    }
    let value = Arc::new(
        export_opencode_with(program, cwd, &["session", "export", session]).or_else(|first| {
            export_opencode_with(program, cwd, &["export", session]).map_err(|_| first)
        })?,
    );
    let mut exports = EXPORTS.lock().unwrap();
    exports.retain(|(id, ..)| id != session);
    if exports.len() >= EXPORTS_KEPT {
        exports.remove(0);
    }
    exports.push((
        session.to_string(),
        stamp,
        Instant::now(),
        Arc::clone(&value),
    ));
    Ok(value)
}

fn export_opencode_with(program: &Path, cwd: &Path, args: &[&str]) -> Result<Value, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::modules::proc::hide_console(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no output")?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = (&mut stdout).take(EXPORT_LIMIT).read_to_end(&mut out);
        out
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status,
            None if started.elapsed() > READ_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("opencode export took too long".into());
            }
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    };
    let out = reader.join().map_err(|_| "output reader failed")?;
    if !status.success() {
        return Err(format!("opencode export failed: {status}"));
    }
    let start = out
        .iter()
        .position(|byte| *byte == b'{')
        .ok_or("no export")?;
    serde_json::from_slice(&out[start..]).map_err(|e| e.to_string())
}

fn tool_status(done: bool, failed: bool) -> ToolStatus {
    if failed {
        ToolStatus::Error
    } else if done {
        ToolStatus::Done
    } else {
        ToolStatus::Running
    }
}

/// An `opencode export`: its messages, each a list of parts.
fn opencode_snapshot(value: &Value) -> Snapshot {
    let mut snapshot = Snapshot::default();
    snapshot.info.title = value
        .pointer("/info/title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(|title| clip(title, 200));
    for message in value
        .get("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        // OpenCode 2.x: {type, text} for the user, {type, model, content}
        // for the assistant, with no "info".
        if message.get("info").is_none() && message.get("type").is_some() {
            opencode_2_message(message, &mut snapshot);
            continue;
        }
        let info = &message["info"];
        let user = info["role"].as_str() == Some("user");
        let at = info.pointer("/time/created").and_then(Value::as_u64);
        if !user {
            if let Some(model) = info["modelID"].as_str().filter(|m| !m.is_empty()) {
                snapshot.model = Some(model.to_string());
            }
        }
        for part in message["parts"].as_array().into_iter().flatten() {
            let Some(id) = part["id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            match part["type"].as_str() {
                Some("text") if !flag(part, "synthetic") && !flag(part, "ignored") => {
                    let text = part["text"].as_str().unwrap_or("").trim();
                    if text.is_empty() {
                        continue;
                    }
                    let kind = if user {
                        ChatKind::User
                    } else {
                        ChatKind::Assistant
                    };
                    snapshot
                        .items
                        .push(ChatItem::new(id.into(), kind, clip(text, TEXT_LIMIT), at));
                }
                Some("tool") => {
                    let state = &part["state"];
                    let mut summary = tool_summary(&state["input"]);
                    if summary.is_empty() {
                        summary = one_line(state["title"].as_str().unwrap_or(""));
                    }
                    let started = state.pointer("/time/start").and_then(Value::as_u64);
                    let mut item =
                        ChatItem::new(id.into(), ChatKind::Tool, summary, started.or(at));
                    item.tool = Some(part["tool"].as_str().unwrap_or("tool").to_string());
                    let status = state["status"].as_str();
                    item.status = Some(tool_status(
                        status == Some("completed"),
                        status == Some("error"),
                    ));
                    let output = state["output"]
                        .as_str()
                        .or_else(|| state["error"].as_str())
                        .unwrap_or("")
                        .trim();
                    if !output.is_empty() {
                        item.detail = Some(clip(output, OUTPUT_LIMIT));
                    }
                    snapshot.items.push(item);
                }
                _ => {}
            }
        }
        if !user {
            let id = info["id"].as_str().unwrap_or("");
            opencode_error(&info["error"], id, at, &mut snapshot);
        }
    }
    snapshot
}

/// An OpenCode reply that ended in an error (a usage limit, a provider that
/// refused), as a note: OpenCode shows it under the message, and without it
/// the thread shows the user's message with no answer. 2.x writes
/// `{type, message}`, 1.x `{name, data: {message}}`.
fn opencode_error(error: &Value, id: &str, at: Option<u64>, snapshot: &mut Snapshot) {
    let Some(text) = error["message"]
        .as_str()
        .or_else(|| error.pointer("/data/message").and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
    else {
        return;
    };
    let mut item = ChatItem::new(format!("error-{id}"), ChatKind::Note, clip(text, 600), at);
    item.meta = Some(serde_json::json!({
        "kind": "error",
        "error": error["type"].as_str().or_else(|| error["name"].as_str()).unwrap_or(""),
        "status": error["status"].as_u64(),
    }));
    snapshot.items.push(item);
}

/// One message of an OpenCode 2.x export.
fn opencode_2_message(message: &Value, snapshot: &mut Snapshot) {
    let Some(id) = message["id"].as_str().filter(|id| !id.is_empty()) else {
        return;
    };
    let at = message.pointer("/time/created").and_then(Value::as_u64);
    match message["type"].as_str() {
        Some("user") => {
            let text = message["text"].as_str().unwrap_or("").trim();
            if !text.is_empty() {
                snapshot.items.push(ChatItem::new(
                    id.into(),
                    ChatKind::User,
                    clip(text, TEXT_LIMIT),
                    at,
                ));
            }
        }
        Some("assistant") => {
            if let Some(model) = message
                .pointer("/model/id")
                .and_then(Value::as_str)
                .filter(|m| !m.is_empty())
            {
                snapshot.model = Some(model.to_string());
            }
            for (index, part) in message["content"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
            {
                let part_id = format!("{id}:{index}");
                match part["type"].as_str() {
                    Some("text") => {
                        let text = part["text"].as_str().unwrap_or("").trim();
                        if text.is_empty() {
                            continue;
                        }
                        snapshot.items.push(ChatItem::new(
                            part_id,
                            ChatKind::Assistant,
                            clip(text, TEXT_LIMIT),
                            at,
                        ));
                    }
                    Some("tool") => {
                        let state = &part["state"];
                        let mut summary = tool_summary(&state["input"]);
                        if summary.is_empty() {
                            summary = one_line(state["title"].as_str().unwrap_or(""));
                        }
                        let started = part.pointer("/time/created").and_then(Value::as_u64);
                        let tool_id = part["id"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .map(str::to_string)
                            .unwrap_or(part_id);
                        let mut item =
                            ChatItem::new(tool_id, ChatKind::Tool, summary, started.or(at));
                        item.tool = Some(part["name"].as_str().unwrap_or("tool").to_string());
                        let status = state["status"].as_str();
                        item.status = Some(tool_status(
                            status == Some("completed"),
                            status == Some("error"),
                        ));
                        let from_content: String = state["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|c| c["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let output = state
                            .pointer("/metadata/output")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .filter(|text| !text.trim().is_empty())
                            .unwrap_or(from_content);
                        let output = if output.trim().is_empty() {
                            state
                                .pointer("/error/message")
                                .and_then(Value::as_str)
                                .or_else(|| state["error"].as_str())
                                .unwrap_or("")
                                .to_string()
                        } else {
                            output
                        };
                        let output = output.trim();
                        if !output.is_empty() {
                            item.detail = Some(clip(output, OUTPUT_LIMIT));
                        }
                        match opencode_code_steps(&item, state) {
                            Some(steps) => snapshot.items.extend(steps),
                            None => snapshot.items.push(item),
                        }
                    }
                    _ => {}
                }
            }
            opencode_error(&message["error"], id, at, snapshot);
        }
        _ => {}
    }
}

/// OpenCode 2.x calls MCP tools from a script: one `execute` call, whose
/// metadata lists what the script called ("server.tool"). Those calls are the
/// steps to show; the script's own output stays with the last of them.
fn opencode_code_steps(script: &ChatItem, state: &Value) -> Option<Vec<ChatItem>> {
    const SHOWN: usize = 40;
    if script.tool.as_deref() != Some("execute") {
        return None;
    }
    let calls = state.pointer("/metadata/toolCalls")?.as_array()?;
    let mut steps: Vec<ChatItem> = calls
        .iter()
        .take(SHOWN)
        .enumerate()
        .filter_map(|(index, call)| {
            let name = call["tool"].as_str()?;
            let mut step = ChatItem::new(
                format!("{}:{index}", script.id),
                ChatKind::Tool,
                tool_summary(&call["input"]),
                script.at,
            );
            step.tool = Some(match name.split_once('.') {
                Some((server, tool)) => format!("mcp__{server}__{tool}"),
                None if name == "search" => "ToolSearch".to_string(),
                None => name.to_string(),
            });
            let status = call["status"].as_str();
            step.status = Some(tool_status(
                status == Some("completed"),
                status == Some("error"),
            ));
            Some(step)
        })
        .collect();
    let last = steps.last_mut()?;
    last.detail.clone_from(&script.detail);
    // A script that failed after its calls came back.
    if script.status == Some(ToolStatus::Error) {
        last.status = Some(ToolStatus::Error);
    }
    Some(steps)
}

struct AgyServer {
    #[cfg_attr(not(windows), allow(dead_code))]
    pid: u32,
    port: u16,
    token: String,
}

/// The language servers `agy` keeps in its `daemon` folder: the one the
/// tab's own `agy` runs first, then any other, since a shared server serves
/// every conversation.
fn agy_servers(app: &tauri::AppHandle, pty_id: u32) -> Vec<AgyServer> {
    let Some(dir) =
        dirs::home_dir().map(|home| home.join(".gemini").join("antigravity-cli").join("daemon"))
    else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let servers: Vec<AgyServer> = entries
        .flatten()
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter(|entry| entry.metadata().is_ok_and(|meta| meta.len() <= 64 * 1024))
        .filter_map(|entry| {
            let value: Value = serde_json::from_slice(&std::fs::read(entry.path()).ok()?).ok()?;
            Some(AgyServer {
                pid: u32::try_from(value["pid"].as_u64()?).ok()?,
                port: u16::try_from(value["httpPort"].as_u64()?)
                    .ok()
                    .filter(|port| *port > 0)?,
                token: value["csrfToken"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect();
    // Which process owns a tab is known on Windows only; elsewhere the
    // servers are tried in the folder's order.
    #[cfg(windows)]
    let servers = {
        let mut servers = servers;
        let state = app.state::<PtyState>();
        servers.sort_by_key(|server| state.owner_of_process(server.pid) != Some(pty_id));
        servers
    };
    #[cfg(not(windows))]
    let _ = (app, pty_id);
    servers
}

fn antigravity_steps(app: &tauri::AppHandle, pty_id: u32, cascade: &str) -> Result<Value, String> {
    let mut error = String::from("Antigravity's server is not running");
    for server in agy_servers(app, pty_id) {
        match ask_agy(&server, cascade) {
            Ok(value) => return Ok(value),
            Err(failure) => error = failure,
        }
    }
    Err(error)
}

fn ask_agy(server: &AgyServer, cascade: &str) -> Result<Value, String> {
    ask_agy_method(
        server,
        "GetCascadeTrajectorySteps",
        serde_json::json!({ "cascadeId": cascade }),
    )
}

/// What the user status is asked with, as Antigravity's own editor asks it.
fn agy_status_body() -> Value {
    serde_json::json!({
        "metadata": { "ideName": "antigravity", "extensionName": "antigravity", "locale": "en" }
    })
}

fn ask_agy_method(server: &AgyServer, method: &str, body: Value) -> Result<Value, String> {
    let url = format!(
        "http://127.0.0.1:{}/exa.language_server_pb.LanguageServerService/{method}",
        server.port
    );
    let body = body.to_string();
    let token = server.token.clone();
    tauri::async_runtime::block_on(async move {
        let client = crate::modules::net::client_builder()
            .no_proxy()
            .timeout(READ_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())?;
        let response = client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Connect-Protocol-Version", "1")
            .header("x-codeium-csrf-token", token)
            .body(body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            return Err(format!("Antigravity answered {}", response.status()));
        }
        let bytes = response.bytes().await.map_err(|e| e.to_string())?;
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())
    })
}

/// What a tool step did, in a line: the command it ran, the file or folder it
/// touched, else agy's own summary of the call.
fn agy_summary(arguments: &Value) -> String {
    const KEYS: [&str; 9] = [
        "CommandLine",
        "TargetFile",
        "AbsolutePath",
        "DirectoryPath",
        "SearchDirectory",
        "SearchPath",
        "Query",
        "Url",
        "toolSummary",
    ];
    for key in KEYS {
        if let Some(text) = arguments[key]
            .as_str()
            .filter(|text| !text.trim().is_empty())
        {
            return one_line(text);
        }
    }
    tool_summary(arguments)
}

/// An Antigravity conversation's steps: the user's input, the model's
/// replies and the tool calls between them.
fn antigravity_snapshot(value: &Value) -> Snapshot {
    let mut snapshot = Snapshot::default();
    for (index, step) in value["steps"].as_array().into_iter().flatten().enumerate() {
        let id = format!("s{index}");
        let at = step
            .pointer("/metadata/createdAt")
            .and_then(Value::as_str)
            .and_then(super::super::resume::rfc3339_utc_ms);
        match step["type"].as_str().unwrap_or("") {
            "CORTEX_STEP_TYPE_USER_INPUT" => {
                let input = &step["userInput"];
                let text = match input["userResponse"].as_str() {
                    Some(text) if !text.trim().is_empty() => text.trim().to_string(),
                    _ => input["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|item| item["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n"),
                };
                if !text.trim().is_empty() {
                    snapshot.items.push(ChatItem::new(
                        id,
                        ChatKind::User,
                        clip(text.trim(), TEXT_LIMIT),
                        at,
                    ));
                }
            }
            "CORTEX_STEP_TYPE_PLANNER_RESPONSE" => {
                let reply = &step["plannerResponse"];
                let text = reply["modifiedResponse"]
                    .as_str()
                    .filter(|text| !text.trim().is_empty())
                    .or_else(|| reply["response"].as_str())
                    .unwrap_or("")
                    .trim();
                if !text.is_empty() {
                    snapshot.items.push(ChatItem::new(
                        id,
                        ChatKind::Assistant,
                        clip(text, TEXT_LIMIT),
                        at,
                    ));
                }
            }
            _ => {
                let Some(call) = step.pointer("/metadata/toolCall") else {
                    continue;
                };
                let arguments: Value = call["argumentsJson"]
                    .as_str()
                    .and_then(|text| serde_json::from_str(text).ok())
                    .unwrap_or(Value::Null);
                let mut item = ChatItem::new(id, ChatKind::Tool, agy_summary(&arguments), at);
                item.tool = Some(call["name"].as_str().unwrap_or("tool").to_string());
                let status = step["status"].as_str().unwrap_or("");
                item.status = Some(tool_status(
                    status.ends_with("_DONE"),
                    status.ends_with("_ERROR") || status.contains("CANCEL"),
                ));
                let output = step
                    .pointer("/runCommand/combinedOutput/full")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if !output.is_empty() {
                    item.detail = Some(clip(output, OUTPUT_LIMIT));
                }
                snapshot.items.push(item);
            }
        }
    }
    snapshot
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_opencode_2_export_reads_as_messages_and_tool_rows() {
        let export = serde_json::json!({
            "info": {"id": "ses_x", "title": "Greeting"},
            "messages": [
                {"id": "msg_u", "type": "user", "text": "yo", "files": [], "time": {"created": 10}},
                {"id": "msg_a", "type": "assistant", "time": {"created": 11},
                 "model": {"id": "deepseek-v4.1-flash-free", "providerID": "opencode"},
                 "content": [
                    {"type": "reasoning", "text": "thinking"},
                    {"type": "tool", "id": "call_1", "name": "bash",
                     "state": {"status": "completed", "input": {"command": "ls"},
                               "content": [{"type": "text", "text": "a.txt"}],
                               "metadata": {"output": "a.txt\r\n", "exit": 0}},
                     "time": {"created": 12, "completed": 13}},
                    {"type": "tool", "id": "call_2", "name": "question",
                     "state": {"status": "error", "input": {},
                               "error": {"type": "tool.input-json", "message": "bad json"}}},
                    {"type": "text", "text": "Hey! What are you working on?"}
                 ]},
                {"id": "msg_i", "type": "idle", "outcome": "succeeded"}
            ]
        });
        let snapshot = opencode_snapshot(&export);
        assert_eq!(snapshot.info.title.as_deref(), Some("Greeting"));
        assert_eq!(snapshot.model.as_deref(), Some("deepseek-v4.1-flash-free"));
        let kinds: Vec<_> = snapshot.items.iter().map(|item| item.kind).collect();
        assert_eq!(
            kinds,
            vec![
                ChatKind::User,
                ChatKind::Tool,
                ChatKind::Tool,
                ChatKind::Assistant
            ]
        );
        assert_eq!(snapshot.items[0].text, "yo");
        assert_eq!(snapshot.items[1].tool.as_deref(), Some("bash"));
        assert_eq!(snapshot.items[1].detail.as_deref(), Some("a.txt"));
        assert_eq!(snapshot.items[2].detail.as_deref(), Some("bad json"));
        assert_eq!(snapshot.items[3].text, "Hey! What are you working on?");
    }

    #[test]
    fn a_script_of_opencode_2_reads_as_the_tools_it_called() {
        let export = json!({
            "info": {"id": "ses_x"},
            "messages": [
                {"id": "msg_a", "type": "assistant", "time": {"created": 11}, "content": [
                    {"type": "tool", "id": "call_1", "name": "execute",
                     "state": {"status": "completed", "input": {"code": "return 1"},
                               "content": [{"type": "text", "text": "{\"ok\":true}"}],
                               "metadata": {"toolCalls": [
                                   {"tool": "search", "status": "completed",
                                    "input": {"query": "browser_open"}},
                                   {"tool": "anbomcp.browser_open", "status": "completed",
                                    "input": {"url": "http://127.0.0.1:7489/"}}
                               ]}}},
                    {"type": "tool", "id": "call_2", "name": "execute",
                     "state": {"status": "error", "input": {"code": "nope"},
                               "error": {"message": "no such tool"},
                               "metadata": {"toolCalls": []}}}
                ]}
            ]
        });
        let items = opencode_snapshot(&export).items;
        let tools: Vec<_> = items.iter().map(|item| item.tool.as_deref()).collect();
        assert_eq!(
            tools,
            vec![
                Some("ToolSearch"),
                Some("mcp__anbomcp__browser_open"),
                Some("execute")
            ]
        );
        assert_eq!(items[0].id, "call_1:0");
        assert_eq!(items[0].detail, None);
        assert_eq!(items[1].text, "http://127.0.0.1:7489/");
        assert_eq!(items[1].detail.as_deref(), Some("{\"ok\":true}"));
        assert_eq!(items[2].status, Some(ToolStatus::Error));
        assert_eq!(items[2].detail.as_deref(), Some("no such tool"));
    }

    #[test]
    fn an_opencode_export_reads_as_messages_and_tool_rows() {
        let export = json!({
            "info": { "title": "Count the files" },
            "messages": [
                { "info": { "role": "user", "time": { "created": 10 } },
                  "parts": [
                      { "id": "p1", "type": "text", "text": "How many files?" },
                      { "id": "p2", "type": "text", "text": "hidden", "synthetic": true }
                  ] },
                { "info": { "role": "assistant", "modelID": "big-model", "time": { "created": 11 } },
                  "parts": [
                      { "id": "p3", "type": "step-start" },
                      { "id": "p4", "type": "reasoning", "text": "thinking" },
                      { "id": "p5", "type": "tool", "tool": "bash",
                        "state": { "status": "completed", "input": { "command": "ls" },
                                   "output": "a\nb\n", "time": { "start": 12 } } },
                      { "id": "p6", "type": "tool", "tool": "read",
                        "state": { "status": "running", "input": { "filePath": "x" }, "title": "x" } },
                      { "id": "p7", "type": "text", "text": "Two." }
                  ] }
            ]
        });
        let snapshot = opencode_snapshot(&export);
        let rows: Vec<(&str, &ChatKind, &str)> = snapshot
            .items
            .iter()
            .map(|item| (item.id.as_str(), &item.kind, item.text.as_str()))
            .collect();
        assert_eq!(
            rows,
            [
                ("p1", &ChatKind::User, "How many files?"),
                ("p5", &ChatKind::Tool, "ls"),
                ("p6", &ChatKind::Tool, "x"),
                ("p7", &ChatKind::Assistant, "Two."),
            ]
        );
        assert_eq!(snapshot.items[1].tool.as_deref(), Some("bash"));
        assert_eq!(snapshot.items[1].status, Some(ToolStatus::Done));
        assert_eq!(snapshot.items[1].detail.as_deref(), Some("a\nb"));
        assert_eq!(snapshot.items[1].at, Some(12));
        assert_eq!(snapshot.items[2].status, Some(ToolStatus::Running));
        assert!(snapshot.running());
        assert_eq!(snapshot.model.as_deref(), Some("big-model"));
        assert_eq!(snapshot.info.title.as_deref(), Some("Count the files"));
    }

    #[test]
    fn an_opencode_reply_that_failed_reads_as_a_note() {
        // OpenCode 2.6 out of free messages, as its export wrote it.
        let export = json!({ "messages": [
            { "id": "m1", "type": "user", "text": "Write about cats.", "time": { "created": 10 } },
            { "id": "m2", "type": "assistant", "model": { "id": "deepseek-v4.1-flash-free" },
              "content": [], "finish": "error", "time": { "created": 11 },
              "error": { "type": "provider.free-limit", "status": 429,
                         "message": "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models." } },
            { "id": "m3", "type": "idle", "time": { "created": 12 } }
        ]});
        let snapshot = opencode_snapshot(&export);
        assert_eq!(snapshot.items.len(), 2);
        let note = &snapshot.items[1];
        assert_eq!(note.kind, ChatKind::Note);
        assert_eq!(note.id, "error-m2");
        assert!(note.text.starts_with("Free usage limit reached."));
        let meta = note.meta.as_ref().unwrap();
        assert_eq!(meta["kind"], "error");
        assert_eq!(meta["error"], "provider.free-limit");
        assert_eq!(meta["status"], 429);

        // OpenCode 1.x: the error under the message's info.
        let old = json!({ "messages": [
            { "info": { "id": "a1", "role": "assistant", "time": { "created": 5 },
                        "error": { "name": "APIError", "data": { "message": "Rate limited" } } },
              "parts": [] }
        ]});
        let snapshot = opencode_snapshot(&old);
        assert_eq!(snapshot.items.len(), 1);
        assert_eq!(snapshot.items[0].text, "Rate limited");
        assert_eq!(
            snapshot.items[0].meta.as_ref().unwrap()["error"],
            "APIError"
        );
        // A reply with no error adds no note.
        let fine = json!({ "messages": [ { "id": "m", "type": "assistant", "content": [ { "type": "text", "text": "ok" } ] } ] });
        assert_eq!(opencode_snapshot(&fine).items.len(), 1);
    }

    #[test]
    fn antigravity_steps_read_as_messages_and_tool_rows() {
        let steps = json!({ "steps": [
            { "type": "CORTEX_STEP_TYPE_USER_INPUT", "status": "CORTEX_STEP_STATUS_DONE",
              "userInput": { "items": [{ "text": "List the files" }], "userResponse": "List the files" },
              "metadata": { "createdAt": "2026-12-19T05:44:10.477572700Z" } },
            { "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE",
              "plannerResponse": { "toolCalls": [{ "name": "run_command" }] } },
            { "type": "CORTEX_STEP_TYPE_RUN_COMMAND", "status": "CORTEX_STEP_STATUS_DONE",
              "metadata": { "toolCall": { "name": "run_command",
                  "argumentsJson": "{\"CommandLine\":\"Get-ChildItem\",\"toolSummary\":\"List files\"}" } },
              "runCommand": { "combinedOutput": { "full": "a\nb" } } },
            { "type": "CORTEX_STEP_TYPE_VIEW_FILE", "status": "CORTEX_STEP_STATUS_RUNNING",
              "metadata": { "toolCall": { "name": "view_file",
                  "argumentsJson": "{\"toolSummary\":\"Read the notes\"}" } } },
            { "type": "CORTEX_STEP_TYPE_CHECKPOINT", "status": "CORTEX_STEP_STATUS_DONE" },
            { "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "status": "CORTEX_STEP_STATUS_DONE",
              "plannerResponse": { "response": "6", "modifiedResponse": "6" } }
        ]});
        let snapshot = antigravity_snapshot(&steps);
        let rows: Vec<(&str, &ChatKind, &str)> = snapshot
            .items
            .iter()
            .map(|item| (item.id.as_str(), &item.kind, item.text.as_str()))
            .collect();
        assert_eq!(
            rows,
            [
                ("s0", &ChatKind::User, "List the files"),
                ("s2", &ChatKind::Tool, "Get-ChildItem"),
                ("s3", &ChatKind::Tool, "Read the notes"),
                ("s5", &ChatKind::Assistant, "6"),
            ]
        );
        assert_eq!(snapshot.items[0].at, Some(1_797_659_050_477));
        assert_eq!(snapshot.items[1].tool.as_deref(), Some("run_command"));
        assert_eq!(snapshot.items[1].detail.as_deref(), Some("a\nb"));
        assert_eq!(snapshot.items[2].status, Some(ToolStatus::Running));
    }

    #[test]
    fn only_what_changed_is_sent_after_the_first_batch() {
        let item =
            |id: &str, text: &str| ChatItem::new(id.into(), ChatKind::Assistant, text.into(), None);
        let snapshot = |items: Vec<ChatItem>| Snapshot {
            items,
            ..Snapshot::default()
        };
        let mut sent = Sent::default();
        let first = sent
            .batch(snapshot(vec![item("a", "1"), item("b", "2")]))
            .unwrap();
        assert!(first.reset);
        assert_eq!(first.items.len(), 2);
        assert!(sent
            .batch(snapshot(vec![item("a", "1"), item("b", "2")]))
            .is_none());
        let next = sent
            .batch(snapshot(vec![
                item("a", "1"),
                item("b", "3"),
                item("c", "4"),
            ]))
            .unwrap();
        assert!(!next.reset);
        let ids: Vec<&str> = next.items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["b", "c"]);
        // An item gone or moved sends the whole thread again.
        let again = sent.batch(snapshot(vec![item("b", "3")])).unwrap();
        assert!(again.reset);
    }

    #[test]
    fn session_ids_are_checked() {
        assert!(is_uuid("366fd0b7-7126-40fe-9428-7a56e42978e4"));
        assert!(!is_uuid("366fd0b7-7126-40fe-9428-7a56e42978e"));
        assert!(!is_uuid("../../../../etc/passwd-0000-0000-000000000"));
        let cwd = Path::new(".");
        assert!(matches!(
            Source::of("antigravity", 1, cwd, "nope"),
            Some(Err(_))
        ));
        assert!(matches!(
            Source::of("opencode", 1, cwd, "ses_a/b"),
            Some(Err(_))
        ));
        assert!(Source::of("claude", 1, cwd, "x").is_none());
    }
}
