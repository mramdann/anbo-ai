//! The chat view of an agent session: the prompts, answers and tool calls of a
//! Claude Code or Codex transcript, read from the file the usage meter follows.
//!
//! A watch starts near the end of the transcript (its last few megabytes),
//! sends the recent items at once, then only what changes as the CLI appends.
//! An item keeps its id, so a tool call that finishes is sent again under the
//! same id with its new status. Nothing here writes to the agent: what the
//! user types in the chat view goes to the terminal like any other input.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use serde_json::Value;
use tauri::{ipc::Channel, Manager};

use super::transcript::{transcript_path, Follower, LineSink};
use crate::modules::{
    pty::PtyState,
    workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry},
};

/// How far back from the end a watch starts reading.
const TAIL_BYTES: u64 = 8 * 1024 * 1024;
/// Items a watch remembers, and so the most the first batch carries.
const KEEP_ITEMS: usize = 400;
/// Tool calls whose result can still mark them finished.
const KEEP_CALLS: usize = 512;
const MAX_WATCHES: usize = 32;
const TEXT_LIMIT: usize = 64 * 1024;
const SUMMARY_LIMIT: usize = 160;
const DETAIL_LIMIT: usize = 400;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatKind {
    User,
    Assistant,
    Tool,
    Note,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolStatus {
    Running,
    Done,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatItem {
    pub id: String,
    pub kind: ChatKind,
    /// The message, a tool call's one-line summary, or a note.
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ToolStatus>,
    /// The start of a failed tool call's output.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Unix milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
}

impl ChatItem {
    fn new(id: String, kind: ChatKind, text: String, at: Option<u64>) -> Self {
        Self {
            id,
            kind,
            text,
            tool: None,
            status: None,
            detail: None,
            at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBatch {
    /// The items replace everything shown; otherwise they are added or
    /// replace the items with the same id.
    pub reset: bool,
    /// Older items exist before the first one sent.
    pub truncated: bool,
    pub items: Vec<ChatItem>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cli {
    Claude,
    Codex,
}

/// Builds chat items from transcript lines and hands out what changed.
pub(crate) struct ChatReader {
    cli: Cli,
    items: VecDeque<ChatItem>,
    /// The sequence number of `items[0]`.
    base: u64,
    next: u64,
    calls: HashMap<String, u64>,
    call_order: VecDeque<String>,
    changed: Vec<u64>,
    reset: bool,
    truncated: bool,
    /// Codex wrote `item_completed` messages: its older message events are
    /// then copies.
    codex_items: bool,
}

impl ChatReader {
    pub(crate) fn for_agent(agent: &str) -> Option<Self> {
        let cli = match agent {
            "claude" => Cli::Claude,
            "codex" => Cli::Codex,
            _ => return None,
        };
        Some(Self {
            cli,
            items: VecDeque::new(),
            base: 0,
            next: 0,
            calls: HashMap::new(),
            call_order: VecDeque::new(),
            changed: Vec::new(),
            reset: true,
            truncated: false,
            codex_items: false,
        })
    }

    fn push(&mut self, item: ChatItem) -> u64 {
        let seq = self.next;
        self.next += 1;
        self.items.push_back(item);
        if self.items.len() > KEEP_ITEMS {
            self.items.pop_front();
            self.base += 1;
            self.truncated = true;
        }
        self.changed.push(seq);
        seq
    }

    fn push_call(&mut self, call_id: &str, item: ChatItem) {
        let seq = self.push(item);
        if self.calls.insert(call_id.to_string(), seq).is_none() {
            self.call_order.push_back(call_id.to_string());
            if self.call_order.len() > KEEP_CALLS {
                if let Some(old) = self.call_order.pop_front() {
                    self.calls.remove(&old);
                }
            }
        }
    }

    fn finish_call(&mut self, call_id: &str, error: bool, detail: Option<String>) {
        let Some(&seq) = self.calls.get(call_id) else {
            return;
        };
        if seq < self.base {
            return;
        }
        let Some(item) = self.items.get_mut((seq - self.base) as usize) else {
            return;
        };
        let status = if error {
            ToolStatus::Error
        } else {
            ToolStatus::Done
        };
        if item.status == Some(status) {
            return;
        }
        item.status = Some(status);
        if error {
            item.detail = detail.filter(|detail| !detail.is_empty());
        }
        self.changed.push(seq);
    }

    fn note(&mut self, text: &str, at: Option<u64>) {
        let id = format!("note-{}", self.next);
        self.push(ChatItem::new(id, ChatKind::Note, text.to_string(), at));
    }

    /// What changed since the last call, oldest first; everything after a
    /// reset. None when nothing changed.
    pub(crate) fn take_batch(&mut self) -> Option<ChatBatch> {
        if self.reset {
            self.reset = false;
            self.changed.clear();
            return Some(ChatBatch {
                reset: true,
                truncated: self.truncated,
                items: self.items.iter().cloned().collect(),
            });
        }
        if self.changed.is_empty() {
            return None;
        }
        let mut seqs = std::mem::take(&mut self.changed);
        seqs.sort_unstable();
        seqs.dedup();
        let items: Vec<ChatItem> = seqs
            .into_iter()
            .filter(|seq| *seq >= self.base)
            .filter_map(|seq| self.items.get((seq - self.base) as usize).cloned())
            .collect();
        (!items.is_empty()).then_some(ChatBatch {
            reset: false,
            truncated: false,
            items,
        })
    }

    fn claude(&mut self, record: &Value) {
        if flag(record, "isSidechain") {
            return;
        }
        let at = timestamp(record);
        let uuid = record.get("uuid").and_then(Value::as_str).unwrap_or("");
        match record.get("type").and_then(Value::as_str) {
            Some("user") => {
                if flag(record, "isMeta")
                    || flag(record, "isCompactSummary")
                    || flag(record, "isVisibleInTranscriptOnly")
                {
                    return;
                }
                let typed = record.pointer("/origin/kind").and_then(Value::as_str) == Some("human");
                match record.pointer("/message/content") {
                    Some(Value::String(text)) => self.claude_prompt(uuid, text, typed, at),
                    Some(Value::Array(blocks)) => {
                        let mut text = String::new();
                        for block in blocks {
                            match block.get("type").and_then(Value::as_str) {
                                Some("tool_result") => {
                                    let Some(id) = block.get("tool_use_id").and_then(Value::as_str)
                                    else {
                                        continue;
                                    };
                                    let error = block.get("is_error").and_then(Value::as_bool)
                                        == Some(true);
                                    let detail = error.then(|| {
                                        clip(
                                            &result_text(
                                                block.get("content").unwrap_or(&Value::Null),
                                            ),
                                            DETAIL_LIMIT,
                                        )
                                    });
                                    self.finish_call(id, error, detail);
                                }
                                Some("text") => {
                                    if let Some(part) = block.get("text").and_then(Value::as_str) {
                                        text.push_str(part);
                                    }
                                }
                                Some("image") => text.push_str("[image] "),
                                _ => {}
                            }
                        }
                        self.claude_prompt(uuid, &text, typed, at);
                    }
                    _ => {}
                }
            }
            Some("assistant") => {
                let Some(blocks) = record.pointer("/message/content").and_then(Value::as_array)
                else {
                    return;
                };
                for (index, block) in blocks.iter().enumerate() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                            let text = text.trim();
                            if text.is_empty() {
                                continue;
                            }
                            self.push(ChatItem::new(
                                format!("{uuid}:{index}"),
                                ChatKind::Assistant,
                                clip(text, TEXT_LIMIT),
                                at,
                            ));
                        }
                        Some("tool_use") => {
                            let Some(id) = block.get("id").and_then(Value::as_str) else {
                                continue;
                            };
                            let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                            let mut item = ChatItem::new(
                                id.to_string(),
                                ChatKind::Tool,
                                tool_summary(block.get("input").unwrap_or(&Value::Null)),
                                at,
                            );
                            item.tool = Some(name.to_string());
                            item.status = Some(ToolStatus::Running);
                            self.push_call(id, item);
                        }
                        _ => {}
                    }
                }
            }
            Some("system") if record.get("compactMetadata").is_some() => {
                self.note("Conversation compacted", at);
            }
            _ => {}
        }
    }

    fn claude_prompt(&mut self, uuid: &str, text: &str, typed: bool, at: Option<u64>) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        // Text the CLI or a hook put in starts with a tag. A slash command
        // shows as itself; notifications and reminders stay out.
        let shown = if !typed && text.starts_with('<') {
            match slash_command(text) {
                Some(command) => command,
                None => return,
            }
        } else {
            clip(text, TEXT_LIMIT)
        };
        let id = if uuid.is_empty() {
            format!("user-{}", self.next)
        } else {
            uuid.to_string()
        };
        self.push(ChatItem::new(id, ChatKind::User, shown, at));
    }

    fn codex(&mut self, record: &Value) {
        let at = timestamp(record);
        let Some(payload) = record.get("payload") else {
            if record.get("type").and_then(Value::as_str) == Some("compacted") {
                self.note("Context compacted", at);
            }
            return;
        };
        let kind = payload.get("type").and_then(Value::as_str);
        match (record.get("type").and_then(Value::as_str), kind) {
            (Some("event_msg"), Some("item_completed")) => {
                let Some(item) = payload.get("item") else {
                    return;
                };
                let id = item.get("id").and_then(Value::as_str).unwrap_or("");
                match item.get("type").and_then(Value::as_str) {
                    Some("UserMessage") => {
                        self.codex_items = true;
                        let text = joined_text(item.get("content"));
                        self.codex_message(id, ChatKind::User, &text, at);
                    }
                    Some("AgentMessage") => {
                        self.codex_items = true;
                        let text = joined_text(item.get("content"));
                        self.codex_message(id, ChatKind::Assistant, &text, at);
                    }
                    Some("McpToolCall") => {
                        let server = item.get("server").and_then(Value::as_str).unwrap_or("");
                        let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
                        let failed = item
                            .get("status")
                            .and_then(Value::as_str)
                            .is_some_and(|status| status != "completed");
                        let mut chat = ChatItem::new(
                            if id.is_empty() {
                                format!("mcp-{}", self.next)
                            } else {
                                id.to_string()
                            },
                            ChatKind::Tool,
                            tool_summary(item.get("arguments").unwrap_or(&Value::Null)),
                            at,
                        );
                        chat.tool = Some(if server.is_empty() {
                            tool.to_string()
                        } else {
                            format!("{server}.{tool}")
                        });
                        chat.status = Some(if failed {
                            ToolStatus::Error
                        } else {
                            ToolStatus::Done
                        });
                        if failed {
                            chat.detail = item
                                .get("error")
                                .map(result_text)
                                .map(|text| clip(&text, DETAIL_LIMIT))
                                .filter(|text| !text.is_empty());
                        }
                        self.push(chat);
                    }
                    Some("ContextCompaction") => self.note("Context compacted", at),
                    _ => {}
                }
            }
            (Some("event_msg"), Some("user_message")) if !self.codex_items => {
                let text = payload.get("message").and_then(Value::as_str).unwrap_or("");
                self.codex_message("", ChatKind::User, text, at);
            }
            (Some("event_msg"), Some("agent_message")) if !self.codex_items => {
                let text = payload.get("message").and_then(Value::as_str).unwrap_or("");
                self.codex_message("", ChatKind::Assistant, text, at);
            }
            (Some("event_msg"), Some("task_complete")) => {
                if let Some(message) = payload.pointer("/error/message").and_then(Value::as_str) {
                    let text = format!("The turn failed: {}", clip(message, DETAIL_LIMIT));
                    self.note(&text, at);
                }
            }
            (
                Some("response_item"),
                Some("custom_tool_call" | "function_call" | "local_shell_call"),
            ) => {
                let Some(call_id) = payload
                    .get("call_id")
                    .or_else(|| payload.get("id"))
                    .and_then(Value::as_str)
                else {
                    return;
                };
                let name = payload
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("shell");
                let input = payload
                    .get("input")
                    .or_else(|| payload.get("arguments"))
                    .or_else(|| payload.pointer("/action/command"))
                    .unwrap_or(&Value::Null);
                let mut item =
                    ChatItem::new(call_id.to_string(), ChatKind::Tool, tool_summary(input), at);
                item.tool = Some(name.to_string());
                item.status = Some(ToolStatus::Running);
                self.push_call(call_id, item);
            }
            (
                Some("response_item"),
                Some(
                    "custom_tool_call_output" | "function_call_output" | "local_shell_call_output",
                ),
            ) => {
                if let Some(call_id) = payload.get("call_id").and_then(Value::as_str) {
                    self.finish_call(call_id, false, None);
                }
            }
            _ => {}
        }
    }

    fn codex_message(&mut self, id: &str, kind: ChatKind, text: &str, at: Option<u64>) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        let id = if id.is_empty() {
            format!("msg-{}", self.next)
        } else {
            id.to_string()
        };
        self.push(ChatItem::new(id, kind, clip(text, TEXT_LIMIT), at));
    }
}

impl LineSink for ChatReader {
    fn reset(&mut self) {
        let cli = self.cli;
        *self = Self {
            cli,
            ..Self::for_agent("claude").expect("claude has a reader")
        };
    }

    fn line(&mut self, line: &[u8]) {
        // Cheap tests first: most lines of a long session are tool output or
        // bookkeeping the view does not show.
        let wanted = match self.cli {
            Cli::Claude => {
                memchr_find(line, br#""type":"user""#)
                    || memchr_find(line, br#""type":"assistant""#)
                    || memchr_find(line, br#""compactMetadata""#)
            }
            Cli::Codex => {
                memchr_find(line, br#""item_completed""#)
                    || memchr_find(line, br#""response_item""#)
                    || memchr_find(line, br#""user_message""#)
                    || memchr_find(line, br#""agent_message""#)
                    || memchr_find(line, br#""task_complete""#)
                    || memchr_find(line, br#""compacted""#)
            }
        };
        if !wanted {
            return;
        }
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        match self.cli {
            Cli::Claude => self.claude(&record),
            Cli::Codex => self.codex(&record),
        }
    }
}

fn memchr_find(haystack: &[u8], needle: &[u8]) -> bool {
    super::transcript::contains(haystack, needle)
}

fn flag(record: &Value, key: &str) -> bool {
    record.get(key).and_then(Value::as_bool) == Some(true)
}

fn timestamp(record: &Value) -> Option<u64> {
    record
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(super::resume::rfc3339_utc_ms)
}

/// At most `limit` bytes of `text`, cut at a character boundary.
fn clip(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_string();
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// The text of a tool result or an error: a string, or text blocks.
fn result_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().to_string(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string(),
        Value::Object(map) => map
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        _ => String::new(),
    }
}

/// The text blocks of a Codex message item, in order.
fn joined_text(content: Option<&Value>) -> String {
    content
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

/// One line that says what a tool call is about: the command, the file, the
/// pattern or the address it was given, before anything else.
fn tool_summary(input: &Value) -> String {
    const KEYS: [&str; 12] = [
        "command",
        "cmd",
        "file_path",
        "path",
        "pattern",
        "url",
        "query",
        "description",
        "prompt",
        "notebook_path",
        "skill",
        "workspace",
    ];
    let parsed;
    let input = match input {
        // Codex passes function arguments as a JSON string.
        Value::String(text) if text.trim_start().starts_with('{') => {
            parsed = serde_json::from_str::<Value>(text).unwrap_or(Value::Null);
            if parsed.is_null() {
                return one_line(text);
            }
            &parsed
        }
        Value::String(text) => return one_line(text),
        Value::Array(parts) => {
            let words: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
            return one_line(&words.join(" "));
        }
        other => other,
    };
    let Some(map) = input.as_object() else {
        return String::new();
    };
    for key in KEYS {
        match map.get(key) {
            Some(Value::String(text)) if !text.trim().is_empty() => return one_line(text),
            Some(Value::Array(parts)) => {
                let words: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
                if !words.is_empty() {
                    return one_line(&words.join(" "));
                }
            }
            _ => {}
        }
    }
    // Claude's AskUserQuestion: the first question it asks.
    if let Some(question) = map
        .get("questions")
        .and_then(Value::as_array)
        .and_then(|questions| questions.first())
        .and_then(|first| first.get("question"))
        .and_then(Value::as_str)
    {
        return one_line(question);
    }
    map.values()
        .find_map(Value::as_str)
        .map(one_line)
        .unwrap_or_default()
}

fn one_line(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    clip(line, SUMMARY_LIMIT)
}

fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let end = text[start..].find(close)? + start;
    Some(&text[start..end])
}

/// "/model opus" from the tags Claude Code writes for a slash command.
fn slash_command(text: &str) -> Option<String> {
    let name = between(text, "<command-name>", "</command-name>")?.trim();
    if name.is_empty() {
        return None;
    }
    let args = between(text, "<command-args>", "</command-args>")
        .unwrap_or("")
        .trim();
    let command = if name.starts_with('/') {
        name.to_string()
    } else {
        format!("/{name}")
    };
    Some(clip(format!("{command} {args}").trim(), SUMMARY_LIMIT))
}

/// Where a watch starts: the first whole record in the last [`TAIL_BYTES`],
/// and whether anything comes before it.
fn tail_start(path: &Path) -> std::io::Result<(u64, bool)> {
    let mut file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    if len <= TAIL_BYTES {
        return Ok((0, false));
    }
    let mut offset = len - TAIL_BYTES;
    file.seek(SeekFrom::Start(offset))?;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let got = file.read(&mut buffer)?;
        if got == 0 {
            return Ok((len, true));
        }
        if let Some(end) = buffer[..got].iter().position(|byte| *byte == b'\n') {
            return Ok((offset + end as u64 + 1, true));
        }
        offset += got as u64;
    }
}

struct ChatWatch {
    follower: Follower,
    reader: ChatReader,
}

struct Subscription {
    pty_id: u32,
    _watcher: RecommendedWatcher,
}

static WATCHES: LazyLock<Mutex<HashMap<String, Subscription>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn stop_pty(pty_id: u32) {
    WATCHES
        .lock()
        .unwrap()
        .retain(|_, watch| watch.pty_id != pty_id);
}

#[tauri::command]
pub fn anbo_unwatch_agent_chat(key: String) {
    WATCHES.lock().unwrap().remove(&key);
}

/// Follows one agent session's transcript for the chat view: the recent
/// items first, then every change.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn anbo_watch_agent_chat(
    app: tauri::AppHandle,
    key: String,
    pty_id: u32,
    cwd: String,
    agent: String,
    session_id: String,
    account_dir: Option<String>,
    on_batch: Channel<ChatBatch>,
) -> Result<(), String> {
    if key.is_empty() || key.len() > 128 {
        return Err("invalid subscription key".into());
    }
    let reader = ChatReader::for_agent(&agent).ok_or("no chat reader for this agent")?;
    let account = super::resume::resolve_account_dir(account_dir.as_deref())?;
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        if !app.state::<PtyState>().is_live(pty_id) {
            return Err("PTY is closed".into());
        }
        if WATCHES.lock().unwrap().len() >= MAX_WATCHES {
            return Err("subscription unavailable".into());
        }
        let path = transcript_path(&agent, &cwd, &session_id, account.as_deref())
            .ok_or("exact workspace session not found")?;
        let (start, truncated) = tail_start(&path).map_err(|e| e.to_string())?;
        let mut reader = reader;
        reader.truncated = truncated;
        let watch = Arc::new(Mutex::new(ChatWatch {
            follower: Follower::starting_at(start),
            reader,
        }));
        // Watch before the first read, so nothing appended meanwhile is lost.
        let callback_watch = Arc::clone(&watch);
        let callback_path = path.clone();
        let callback_channel = on_batch.clone();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if event.as_ref().is_ok_and(|e| {
                    !matches!(
                        e.kind,
                        notify::EventKind::Modify(_)
                            | notify::EventKind::Create(_)
                            | notify::EventKind::Remove(_)
                    )
                }) {
                    return;
                }
                let mut watch = callback_watch.lock().unwrap();
                let ChatWatch { follower, reader } = &mut *watch;
                if follower.read(&callback_path, None, reader).is_err() {
                    return;
                }
                if let Some(batch) = reader.take_batch() {
                    let _ = callback_channel.send(batch);
                }
            })
            .map_err(|e| e.to_string())?;
        watcher
            .watch(&path, RecursiveMode::NonRecursive)
            .map_err(|e| e.to_string())?;
        {
            let mut watch = watch.lock().unwrap();
            let ChatWatch { follower, reader } = &mut *watch;
            follower
                .read(&path, None, reader)
                .map_err(|e| e.to_string())?;
            if let Some(batch) = reader.take_batch() {
                on_batch.send(batch).map_err(|e| e.to_string())?;
            }
        }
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
            },
        );
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(reader: &mut ChatReader, lines: &[Value]) {
        for line in lines {
            reader.line(line.to_string().as_bytes());
        }
    }

    fn kinds(batch: &ChatBatch) -> Vec<(ChatKind, String)> {
        batch
            .items
            .iter()
            .map(|item| (item.kind, item.text.clone()))
            .collect()
    }

    #[test]
    fn claude_shows_prompts_answers_and_tool_calls_and_leaves_the_rest_out() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"user","uuid":"u1","origin":{"kind":"human"},
                    "message":{"role":"user","content":"explain src-tauri"}}),
                serde_json::json!({"type":"user","uuid":"u2","isMeta":true,
                    "message":{"role":"user","content":[{"type":"text","text":"skill text"}]}}),
                serde_json::json!({"type":"user","uuid":"u3",
                    "message":{"role":"user","content":"<task-notification>done</task-notification>"}}),
                serde_json::json!({"type":"user","uuid":"u4",
                    "message":{"role":"user","content":"<command-name>/model</command-name><command-args>opus</command-args>"}}),
                serde_json::json!({"type":"assistant","uuid":"a1","isSidechain":true,
                    "message":{"content":[{"type":"text","text":"a subagent"}]}}),
                serde_json::json!({"type":"assistant","uuid":"a2",
                    "message":{"content":[{"type":"thinking","thinking":""},
                        {"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src-tauri/src/lib.rs","limit":40}}]}}),
                serde_json::json!({"type":"assistant","uuid":"a3",
                    "message":{"content":[{"type":"text","text":"It holds the Rust side."}]}}),
            ],
        );
        let first = reader.take_batch().unwrap();
        assert!(first.reset);
        assert_eq!(
            kinds(&first),
            vec![
                (ChatKind::User, "explain src-tauri".into()),
                (ChatKind::User, "/model opus".into()),
                (ChatKind::Tool, "src-tauri/src/lib.rs".into()),
                (ChatKind::Assistant, "It holds the Rust side.".into()),
            ]
        );
        assert_eq!(first.items[2].tool.as_deref(), Some("Read"));
        assert_eq!(first.items[2].status, Some(ToolStatus::Running));
        assert!(reader.take_batch().is_none());

        // The result comes later and only the tool call is sent again.
        feed(
            &mut reader,
            &[serde_json::json!({"type":"user","uuid":"u5",
                "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1",
                    "is_error":true,"content":"file not found"}]}})],
        );
        let next = reader.take_batch().unwrap();
        assert!(!next.reset);
        assert_eq!(next.items.len(), 1);
        assert_eq!(next.items[0].id, "t1");
        assert_eq!(next.items[0].status, Some(ToolStatus::Error));
        assert_eq!(next.items[0].detail.as_deref(), Some("file not found"));
    }

    #[test]
    fn codex_reads_completed_items_and_shell_calls() {
        let mut reader = ChatReader::for_agent("codex").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user",
                    "content":[{"type":"input_text","text":"<environment_context>...</environment_context>"}]}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"item_completed",
                    "item":{"type":"UserMessage","id":"m1","content":[{"type":"text","text":"run the tests"}]}}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"run the tests"}}),
                serde_json::json!({"type":"response_item","payload":{"type":"function_call","name":"shell",
                    "arguments":"{\"command\":[\"pnpm\",\"test\"]}","call_id":"c1"}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"item_completed",
                    "item":{"type":"McpToolCall","id":"x1","server":"anbo","tool":"browser_open",
                        "arguments":{"url":"https://example.com"},"status":"completed"}}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"item_completed",
                    "item":{"type":"AgentMessage","id":"m2","content":[{"type":"Text","text":"All green."}]}}}),
            ],
        );
        let first = reader.take_batch().unwrap();
        assert_eq!(
            kinds(&first),
            vec![
                (ChatKind::User, "run the tests".into()),
                (ChatKind::Tool, "pnpm test".into()),
                (ChatKind::Tool, "https://example.com".into()),
                (ChatKind::Assistant, "All green.".into()),
            ]
        );
        assert_eq!(first.items[2].tool.as_deref(), Some("anbo.browser_open"));
        assert_eq!(first.items[2].status, Some(ToolStatus::Done));

        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"response_item","payload":{"type":"function_call_output",
                "call_id":"c1","output":"ok"}}),
            ],
        );
        let next = reader.take_batch().unwrap();
        assert_eq!(next.items.len(), 1);
        assert_eq!(next.items[0].status, Some(ToolStatus::Done));
    }

    #[test]
    fn older_codex_message_events_show_when_there_are_no_items() {
        let mut reader = ChatReader::for_agent("codex").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"hi"}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"agent_message","message":"hello"}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"task_complete",
                    "error":{"message":"usage limit reached"}}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(
            kinds(&batch),
            vec![
                (ChatKind::User, "hi".into()),
                (ChatKind::Assistant, "hello".into()),
                (
                    ChatKind::Note,
                    "The turn failed: usage limit reached".into()
                ),
            ]
        );
    }

    #[test]
    fn a_long_session_keeps_the_latest_items_and_says_so() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        for index in 0..(KEEP_ITEMS + 5) {
            feed(
                &mut reader,
                &[
                    serde_json::json!({"type":"assistant","uuid":format!("a{index}"),
                    "message":{"content":[{"type":"tool_use","id":format!("t{index}"),"name":"Bash",
                        "input":{"command":format!("echo {index}")}}]}}),
                ],
            );
        }
        let batch = reader.take_batch().unwrap();
        assert!(batch.truncated);
        assert_eq!(batch.items.len(), KEEP_ITEMS);
        assert_eq!(batch.items[0].text, "echo 5");
        // A result for a call no longer kept changes nothing.
        feed(
            &mut reader,
            &[serde_json::json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":"t0","content":"0"}]}})],
        );
        assert!(reader.take_batch().is_none());
    }

    #[test]
    fn a_watch_starts_at_a_whole_record_near_the_end() {
        let dir = std::env::temp_dir().join(format!("anbo-chat-tail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let small = dir.join("small.jsonl");
        std::fs::write(&small, b"{\"a\":1}\n").unwrap();
        assert_eq!(tail_start(&small).unwrap(), (0, false));

        let big = dir.join("big.jsonl");
        let record = format!("{{\"pad\":\"{}\"}}\n", "x".repeat(1000));
        let count = (TAIL_BYTES as usize / record.len()) + 10;
        std::fs::write(&big, record.repeat(count)).unwrap();
        let (start, truncated) = tail_start(&big).unwrap();
        assert!(truncated);
        assert_eq!(start % record.len() as u64, 0);
        assert!(std::fs::metadata(&big).unwrap().len() - start <= TAIL_BYTES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Reads the tail of a real transcript and prints how many items of each
    /// kind it found, never their text. Run with
    /// `ANBO_CHAT_PROBE="claude|<path to .jsonl>"` and `--ignored --nocapture`.
    #[test]
    #[ignore]
    fn probe_a_real_transcript() {
        let probe = std::env::var("ANBO_CHAT_PROBE").expect("ANBO_CHAT_PROBE");
        let (agent, path) = probe.split_once('|').expect("agent|path");
        let path = Path::new(path);
        let started = std::time::Instant::now();
        let (start, truncated) = tail_start(path).unwrap();
        let mut follower = Follower::starting_at(start);
        let mut reader = ChatReader::for_agent(agent).unwrap();
        reader.truncated = truncated;
        follower.read(path, None, &mut reader).unwrap();
        let batch = reader.take_batch().unwrap();
        let mut counts = std::collections::BTreeMap::new();
        for item in &batch.items {
            let key = format!(
                "{:?}{}",
                item.kind,
                item.status.map(|s| format!("/{s:?}")).unwrap_or_default()
            );
            *counts.entry(key).or_insert(0) += 1;
        }
        println!(
            "read {} bytes in {:?}; truncated {}; {} items: {:?}",
            std::fs::metadata(path).unwrap().len() - start,
            started.elapsed(),
            batch.truncated,
            batch.items.len(),
            counts
        );
    }

    #[test]
    fn a_summary_is_one_short_line() {
        assert_eq!(
            tool_summary(&serde_json::json!({"command":"\n  cargo test\n  --locked"})),
            "cargo test"
        );
        let long = "y".repeat(400);
        assert!(tool_summary(&serde_json::json!({ "pattern": long })).len() <= SUMMARY_LIMIT + 3);
        assert_eq!(tool_summary(&serde_json::json!("ls -la\nmore")), "ls -la");
        assert_eq!(
            tool_summary(&serde_json::json!({"questions": [
                {"question": "Which color do you prefer?", "header": "Color",
                 "options": [{"label": "Red"}, {"label": "Blue"}]}
            ]})),
            "Which color do you prefer?"
        );
    }
}
