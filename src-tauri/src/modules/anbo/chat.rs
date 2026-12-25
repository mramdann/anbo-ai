//! The chat view of an agent session: the prompts, answers and tool calls of a
//! Claude Code or Codex transcript, read from the file the usage meter follows.
//!
//! A watch starts near the end of the transcript (its last few megabytes),
//! sends the recent items at once, then only what changes as the CLI appends.
//! An item keeps its id, so a tool call that finishes is sent again under the
//! same id with its new status. Nothing here writes to the agent: what the
//! user types in the chat view goes to the terminal like any other input.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use serde_json::Value;
use tauri::{ipc::Channel, Manager};

use super::transcript::{transcript_path, Follower, LineSink, LINE_LIMIT};

#[path = "chat_snapshot.rs"]
pub(crate) mod snapshot;
use crate::modules::{
    pty::PtyState,
    workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry},
};

/// How far back from the end a watch starts reading.
const TAIL_BYTES: u64 = 8 * 1024 * 1024;
/// Items a watch remembers, and so the most the first batch carries.
const KEEP_ITEMS: usize = 400;
/// Items one page of earlier messages carries at most, and the fewest it
/// looks for before it stops reading further back.
const PAGE_ITEMS: usize = 200;
const PAGE_FEWEST: usize = 80;
/// How far back a page reads: twice as far each time it found too little,
/// since one screenshot in a transcript is a megabyte and one row.
const PAGE_BYTES: u64 = 8 * 1024 * 1024;
const PAGE_BYTES_MOST: u64 = 64 * 1024 * 1024;
/// Read past a page's end, for the results of the calls it ends with and for
/// a rewind of its last prompts.
const PAGE_AHEAD: u64 = 1024 * 1024;
/// Tool calls whose result can still mark them finished.
const KEEP_CALLS: usize = 512;
/// Typed prompts whose parents are kept to find a rewind: a session's last
/// prompts, far more than a rewind reaches back.
const KEEP_PROMPT_PARENTS: usize = 2048;
const MAX_WATCHES: usize = 32;
const TEXT_LIMIT: usize = 64 * 1024;
const SUMMARY_LIMIT: usize = 160;
const DETAIL_LIMIT: usize = 400;
/// The start of a command's output kept for its row.
const OUTPUT_LIMIT: usize = 3 * 1024;
/// Diff lines an edit keeps for its row, and the length of each.
const PATCH_LINES: usize = 80;
const PATCH_LINE_CHARS: usize = 240;
/// Questions and options an AskUserQuestion keeps.
const QUESTIONS_KEPT: usize = 4;
const OPTIONS_KEPT: usize = 8;
const TODOS_KEPT: usize = 40;
/// An MCP tool's arguments kept for its row.
const INPUT_LIMIT: usize = 2 * 1024;
/// Images held for the view, by the bytes of their base64 text.
const IMAGE_CACHE_BYTES: usize = 48 * 1024 * 1024;
/// A single image larger than this is left out.
const IMAGE_LIMIT: usize = 12 * 1024 * 1024;
/// Messages waiting in Claude's queue that the view shows.
const QUEUED_KEPT: usize = 20;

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
    /// The start of a failed tool call's output, or of a command's output.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Unix milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// What some tools carry for their own row: an edit's diff lines, a
    /// subagent, a task list or the questions asked. Its `kind` names which.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
    /// Images a tool call returned or the user pasted, as ids for
    /// `anbo_chat_image`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    /// An MCP tool's arguments, as indented JSON.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    /// Where the item's record begins in the transcript: earlier messages
    /// are asked for from the first item's place.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pos: Option<u64>,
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
            meta: None,
            images: Vec::new(),
            input: None,
            pos: None,
        }
    }
}

/// A pull request Claude Code linked to the session.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrLink {
    pub number: u64,
    pub url: String,
}

/// A session this one came from, and how: "compact", "fork" or "branch".
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedFrom {
    pub id: String,
    pub via: String,
}

/// What the transcript says about the session as a whole.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInfo {
    /// The title the user gave the session (`/rename`), else Claude's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The git branch the last message was sent on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub prs: Vec<PrLink>,
    pub derived_from: Vec<DerivedFrom>,
    /// Messages typed while Claude worked that it has not read yet.
    pub queued: Vec<String>,
    /// The session's `/goal`, as its last check left it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<Goal>,
}

/// A `/goal`: the condition Claude works toward and whether a check found it
/// met.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Goal {
    pub condition: String,
    pub met: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iterations: Option<u64>,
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
    /// The model the session answers with, as the transcript last named it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Codex's reasoning effort for the current turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// What the agent may do without asking: Claude's permission mode
    /// ("default", "acceptEdits", "plan", "bypassPermissions", "auto"), or
    /// Codex's ("read-only", "auto", "full-access").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// The session's title, branch, pull requests, origin and queue, whole,
    /// whenever one of them changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub info: Option<ThreadInfo>,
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
    /// Items it holds at most.
    keep: usize,
    /// Where the record being read begins.
    pos: Option<u64>,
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
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
    context_changed: bool,
    /// Reads a subagent's own transcript, whose records are all marked as a
    /// side chain; the main transcript leaves those out.
    sidechain: bool,
    /// Claude Code's task list as its TaskCreate and TaskUpdate calls left it.
    tasks: Vec<TaskRow>,
    custom_title: Option<String>,
    ai_title: Option<String>,
    branch: Option<String>,
    prs: Vec<PrLink>,
    derived: Vec<DerivedFrom>,
    queued: Vec<String>,
    goal: Option<Goal>,
    info_changed: bool,
    /// Claude: the record each typed prompt followed, and where that prompt's
    /// items began. A later prompt on the same parent means the user rewound
    /// the conversation there.
    prompt_parents: HashMap<String, u64>,
    /// Claude: each background command's task id, to its tool call. A
    /// TaskStop names the task, and no notification follows it.
    background_tasks: HashMap<String, String>,
}

#[derive(Clone, Debug)]
struct TaskRow {
    /// Claude's own id, or `call:<tool call id>` until the create returns.
    id: String,
    text: String,
    status: String,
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
            keep: KEEP_ITEMS,
            pos: None,
            base: 0,
            next: 0,
            calls: HashMap::new(),
            call_order: VecDeque::new(),
            changed: Vec::new(),
            reset: true,
            truncated: false,
            codex_items: false,
            model: None,
            effort: None,
            mode: None,
            context_changed: false,
            sidechain: false,
            tasks: Vec::new(),
            custom_title: None,
            ai_title: None,
            branch: None,
            prs: Vec::new(),
            derived: Vec::new(),
            queued: Vec::new(),
            goal: None,
            info_changed: false,
            prompt_parents: HashMap::new(),
            background_tasks: HashMap::new(),
        })
    }

    fn info(&self) -> ThreadInfo {
        ThreadInfo {
            title: self.custom_title.clone().or_else(|| self.ai_title.clone()),
            branch: self.branch.clone(),
            prs: self.prs.clone(),
            derived_from: self.derived.clone(),
            queued: self.queued.clone(),
            goal: self.goal.clone(),
        }
    }

    /// The branch the session works on. A change after the first one read
    /// shows as a note in the thread.
    fn set_branch(&mut self, branch: &str, at: Option<u64>) {
        let branch = branch.trim();
        if branch.is_empty() || self.branch.as_deref() == Some(branch) {
            return;
        }
        let branch = clip(branch, 120);
        if let Some(old) = self.branch.replace(branch.clone()) {
            let mut item = ChatItem::new(
                format!("branch-{}", self.next),
                ChatKind::Note,
                format!("Branch changed from {old} to {branch}"),
                at,
            );
            item.meta = Some(serde_json::json!({ "kind": "branch", "from": old, "to": branch }));
            self.push(item);
        }
        self.info_changed = true;
    }

    /// A check of the session's `/goal`: the condition, and once met, a note
    /// with the check's reason.
    fn goal_status(&mut self, attachment: &Value, at: Option<u64>) {
        let condition = attachment
            .get("condition")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if condition.is_empty() {
            return;
        }
        let met = flag(attachment, "met");
        let goal = Goal {
            condition: clip(condition, 600),
            met,
            reason: attachment
                .get("reason")
                .and_then(Value::as_str)
                .map(|reason| clip(reason.trim(), 1200)),
            iterations: attachment.get("iterations").and_then(Value::as_u64),
        };
        let was_met = self
            .goal
            .as_ref()
            .is_some_and(|old| old.met && old.condition == goal.condition);
        if met && !was_met {
            let checks = goal
                .iterations
                .map(|n| format!(" after {n} check{}", if n == 1 { "" } else { "s" }))
                .unwrap_or_default();
            let mut item = ChatItem::new(
                format!("goal-{}", self.next),
                ChatKind::Note,
                format!("Goal met{checks}"),
                at,
            );
            item.meta = Some(serde_json::json!({
                "kind": "goal",
                "condition": goal.condition,
                "reason": goal.reason,
            }));
            self.push(item);
        }
        if self.goal.as_ref() != Some(&goal) {
            self.goal = Some(goal);
            self.info_changed = true;
        }
    }

    /// Claude Code's records about the session rather than its messages:
    /// titles, linked pull requests, where it came from, its queue of typed
    /// messages, a queued message read in the middle of a turn, and notices.
    /// True when the record was one of them.
    fn claude_session_record(
        &mut self,
        kind: Option<&str>,
        record: &Value,
        at: Option<u64>,
    ) -> bool {
        let text = |key: &str| record.get(key).and_then(Value::as_str).map(str::trim);
        match kind {
            Some("custom-title") | Some("ai-title") => {
                let key = if kind == Some("custom-title") {
                    "customTitle"
                } else {
                    "aiTitle"
                };
                let title = text(key).filter(|title| !title.is_empty()).map(one_line);
                let slot = if kind == Some("custom-title") {
                    &mut self.custom_title
                } else {
                    &mut self.ai_title
                };
                if title.is_some() && *slot != title {
                    *slot = title;
                    self.info_changed = true;
                }
            }
            Some("pr-link") => {
                let number = record.get("prNumber").and_then(Value::as_u64);
                let url = text("prUrl").filter(|url| url.starts_with("https://"));
                if let (Some(number), Some(url)) = (number, url) {
                    if !self.prs.iter().any(|pr| pr.url == url) {
                        self.prs.push(PrLink {
                            number,
                            url: clip(url, 300),
                        });
                        if self.prs.len() > 5 {
                            self.prs.remove(0);
                        }
                        self.info_changed = true;
                    }
                }
            }
            Some("derived-from") => {
                let sessions = record.get("sessions").and_then(Value::as_array);
                for session in sessions.into_iter().flatten() {
                    let id = session
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    let via = session
                        .get("via")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if id.is_empty() || self.derived.iter().any(|from| from.id == id) {
                        continue;
                    }
                    self.derived.push(DerivedFrom {
                        id: clip(id, 80),
                        via: clip(via, 24),
                    });
                    self.info_changed = true;
                }
            }
            Some("queue-operation") => {
                let content = text("content").unwrap_or("");
                if content.is_empty() || content.starts_with('<') {
                    return true;
                }
                let content = clip(content, 2000);
                match text("operation") {
                    Some("enqueue") => {
                        self.queued.push(content);
                        if self.queued.len() > QUEUED_KEPT {
                            self.queued.remove(0);
                        }
                    }
                    Some("remove") | Some("dequeue") => {
                        if let Some(at) = self.queued.iter().position(|queued| *queued == content) {
                            self.queued.remove(at);
                        }
                    }
                    _ => return true,
                }
                self.info_changed = true;
            }
            Some("attachment") => {
                let Some(attachment) = record.get("attachment") else {
                    return true;
                };
                if attachment.get("type").and_then(Value::as_str) == Some("goal_status") {
                    self.goal_status(attachment, at);
                    return true;
                }
                if attachment.get("type").and_then(Value::as_str) != Some("queued_command") {
                    return true;
                }
                let prompt = attachment
                    .get("prompt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if prompt.starts_with("<task-notification>") {
                    // A background task ended while Claude worked.
                    self.claude_task_notification(prompt);
                    return true;
                }
                let mode = attachment.get("commandMode").and_then(Value::as_str);
                if prompt.is_empty()
                    || prompt.starts_with('<')
                    || mode.is_some_and(|mode| mode != "prompt")
                {
                    return true;
                }
                // A message typed while Claude worked, read before its turn
                // ended: a steer.
                let id = attachment
                    .get("source_uuid")
                    .and_then(Value::as_str)
                    .map(|uuid| format!("steer-{uuid}"))
                    .unwrap_or_else(|| format!("steer-{}", self.next));
                let mut item = ChatItem::new(id, ChatKind::User, clip(prompt, TEXT_LIMIT), at);
                item.meta = Some(serde_json::json!({ "kind": "steer" }));
                self.push(item);
            }
            Some("system") if text("subtype") == Some("informational") => {
                let notice = strip_ansi(text("content").unwrap_or(""));
                let notice = notice.trim();
                if !notice.is_empty() {
                    self.note(&clip(notice, 400), at);
                }
            }
            _ => return false,
        }
        true
    }

    /// A reader for a Claude subagent's transcript.
    pub(crate) fn for_subagent() -> Self {
        Self {
            sidechain: true,
            ..Self::for_agent("claude").expect("claude has a reader")
        }
    }

    fn set_context(&mut self, model: Option<&str>, effort: Option<&str>) {
        let clean = |value: Option<&str>| {
            value
                .map(str::trim)
                .filter(|value| !value.is_empty() && !value.starts_with('<'))
                .map(|value| clip(value, 80))
        };
        if let Some(model) = clean(model) {
            if self.model.as_deref() != Some(model.as_str()) {
                self.model = Some(model);
                self.context_changed = true;
            }
        }
        if let Some(effort) = clean(effort) {
            if self.effort.as_deref() != Some(effort.as_str()) {
                self.effort = Some(effort);
                self.context_changed = true;
            }
        }
    }

    /// The permission mode, as a plain word.
    fn set_mode(&mut self, mode: &str) {
        let mode = mode.trim();
        if mode.is_empty()
            || mode.len() > 24
            || !mode.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return;
        }
        if self.mode.as_deref() != Some(mode) {
            self.mode = Some(mode.to_string());
            self.context_changed = true;
        }
    }

    fn push(&mut self, mut item: ChatItem) -> u64 {
        item.pos = self.pos;
        let seq = self.next;
        self.next += 1;
        self.items.push_back(item);
        if self.items.len() > self.keep {
            let gone = self.items.pop_front().and_then(|item| item.pos);
            self.base += 1;
            // The rest of that record goes with it: the first item's place is
            // where earlier messages end.
            while gone.is_some()
                && self.items.len() > 1
                && self.items.front().is_some_and(|item| item.pos == gone)
            {
                self.items.pop_front();
                self.base += 1;
            }
            self.truncated = true;
        }
        self.changed.push(seq);
        seq
    }

    /// A typed prompt that follows `parent`. Claude Code's /rewind (Esc Esc)
    /// writes nothing until the next prompt, which then follows the same
    /// parent as the prompt rewound: what came from that earlier prompt on is
    /// no longer the conversation, and leaves the thread.
    fn claude_prompt_parent(&mut self, parent: &str) {
        if let Some(&cut) = self.prompt_parents.get(parent) {
            self.cut_from(cut);
        }
        self.prompt_parents.insert(parent.to_string(), self.next);
        if self.prompt_parents.len() > KEEP_PROMPT_PARENTS {
            let mut seqs: Vec<u64> = self.prompt_parents.values().copied().collect();
            seqs.sort_unstable();
            let floor = seqs[seqs.len() - KEEP_PROMPT_PARENTS / 2];
            self.prompt_parents.retain(|_, seq| *seq >= floor);
        }
    }

    /// Drops the items from sequence `cut` on and sends the thread whole.
    fn cut_from(&mut self, cut: u64) {
        if cut >= self.next {
            return;
        }
        if cut <= self.base {
            self.items.clear();
            self.base = cut;
        } else {
            self.items.truncate((cut - self.base) as usize);
        }
        self.next = cut;
        self.calls.retain(|_, seq| *seq < cut);
        let calls = &self.calls;
        self.call_order.retain(|id| calls.contains_key(id));
        self.prompt_parents.retain(|_, seq| *seq < cut);
        self.changed.clear();
        self.reset = true;
        if !self.queued.is_empty() {
            self.queued.clear();
            self.info_changed = true;
        }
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

    /// Marks a tool call finished. `output` is the start of what it returned;
    /// a failed call and a command keep it. `result` is what Claude Code
    /// records about the call beside the transcript's text: the exact diff
    /// of an edit, or a subagent's totals.
    fn finish_call(
        &mut self,
        call_id: &str,
        error: bool,
        output: Option<String>,
        result: Option<&Value>,
    ) {
        let Some(&seq) = self.calls.get(call_id) else {
            return;
        };
        if seq < self.base {
            return;
        }
        let index = (seq - self.base) as usize;
        let Some(tool) = self.items.get(index).and_then(|item| item.tool.clone()) else {
            return;
        };
        let result = result.filter(|result| result.is_object());
        // A subagent started in the background answers at once; it is done
        // when its notification comes (`claude_task_notification`).
        let launched = !error
            && is_subagent(&tool)
            && result
                .and_then(|result| result.get("status"))
                .and_then(Value::as_str)
                == Some("async_launched");
        // Claude stopped a background command: it ends here.
        if !error && matches!(tool.as_str(), "TaskStop" | "KillShell" | "KillBash") {
            let task = result.and_then(|result| {
                result
                    .get("task_id")
                    .or_else(|| result.get("shell_id"))
                    .and_then(id_text)
            });
            if let Some(task) = task {
                self.stop_background(&task);
            }
        }
        let tasks = if tool == "TaskCreate" && !error {
            let id = result
                .and_then(|result| result.pointer("/task/id"))
                .and_then(id_text);
            if let Some(id) = id {
                let pending = format!("call:{call_id}");
                if let Some(row) = self.tasks.iter_mut().find(|row| row.id == pending) {
                    row.id = id;
                }
            }
            Some(self.tasks_meta())
        } else {
            None
        };
        let Some(item) = self.items.get_mut(index) else {
            return;
        };
        if launched {
            if let (Some(Value::Object(meta)), Some(result)) = (item.meta.as_mut(), result) {
                meta.insert("background".to_string(), Value::Bool(true));
                if let Some(id) = result.get("agentId") {
                    meta.insert("agentId".to_string(), id.clone());
                }
            }
            self.changed.push(seq);
            return;
        }
        // A command started in the background answers at once with its task
        // id; its notification says when it ended.
        if !error
            && is_shell(&tool)
            && result
                .and_then(|result| result.get("backgroundTaskId"))
                .is_some()
        {
            // Claude Code also moves a running command there to read a
            // message the user sent meanwhile.
            let moved = result
                .and_then(|result| result.get("backgroundedToDeliverMessage"))
                .and_then(Value::as_bool)
                == Some(true);
            item.meta = Some(if moved {
                serde_json::json!({ "kind": "background", "moved": true })
            } else {
                serde_json::json!({ "kind": "background" })
            });
            if let Some(task) = result
                .and_then(|result| result.get("backgroundTaskId"))
                .and_then(id_text)
            {
                if self.background_tasks.len() > KEEP_CALLS {
                    let calls = &self.calls;
                    self.background_tasks
                        .retain(|_, call| calls.contains_key(call.as_str()));
                }
                self.background_tasks.insert(task, call_id.to_string());
            }
            self.changed.push(seq);
            return;
        }
        let status = if error {
            ToolStatus::Error
        } else {
            ToolStatus::Done
        };
        if item.status == Some(status) {
            return;
        }
        if tasks.is_some() {
            item.meta = tasks;
        }
        item.status = Some(status);
        let tool = item.tool.as_deref().unwrap_or("");
        if error {
            item.detail = output
                .map(|text| clip(&text, DETAIL_LIMIT))
                .filter(|text| !text.is_empty());
        } else if is_shell(tool) || keeps_output(tool) {
            item.detail = output
                .map(|text| clip(&text, OUTPUT_LIMIT))
                .filter(|text| !text.is_empty());
        }
        // The plan file stays the plan: its write result carries a diff too.
        let plan = item
            .meta
            .as_ref()
            .and_then(|meta| meta.get("kind"))
            .and_then(Value::as_str)
            == Some("plan");
        if let Some(result) = result {
            if is_edit(tool) && !plan {
                if let Some(meta) = structured_patch_meta(result) {
                    item.meta = Some(meta);
                }
            } else if is_subagent(tool) {
                if let Some(Value::Object(meta)) = item.meta.as_mut() {
                    for (from, to) in [
                        ("agentId", "agentId"),
                        ("totalDurationMs", "durationMs"),
                        ("totalToolUseCount", "toolUses"),
                        ("totalTokens", "tokens"),
                    ] {
                        if let Some(value) = result.get(from) {
                            meta.insert(to.to_string(), value.clone());
                        }
                    }
                }
            }
        }
        self.changed.push(seq);
    }

    /// Claude Code's note that a background task ended: a subagent started
    /// in the background, or a command run in the background.
    /// A background command Claude stopped itself: done, and marked stopped.
    fn stop_background(&mut self, task: &str) {
        let Some(call_id) = self.background_tasks.remove(task) else {
            return;
        };
        let Some(&seq) = self.calls.get(&call_id) else {
            return;
        };
        if seq < self.base {
            return;
        }
        let Some(item) = self.items.get_mut((seq - self.base) as usize) else {
            return;
        };
        if item.status != Some(ToolStatus::Running) {
            return;
        }
        item.status = Some(ToolStatus::Done);
        if let Some(Value::Object(meta)) = item.meta.as_mut() {
            meta.insert("stopped".to_string(), Value::Bool(true));
        }
        self.changed.push(seq);
    }

    fn claude_task_notification(&mut self, text: &str) {
        let Some(call_id) = between(text, "<tool-use-id>", "</tool-use-id>") else {
            return;
        };
        let Some(&seq) = self.calls.get(call_id.trim()) else {
            return;
        };
        if seq < self.base {
            return;
        }
        let Some(item) = self.items.get_mut((seq - self.base) as usize) else {
            return;
        };
        if item.status != Some(ToolStatus::Running) {
            return;
        }
        let status = between(text, "<status>", "</status>").map(str::trim);
        item.status = Some(if status == Some("completed") {
            ToolStatus::Done
        } else {
            ToolStatus::Error
        });
        if let Some(Value::Object(meta)) = item.meta.as_mut() {
            for (tag, key) in [
                ("duration_ms", "durationMs"),
                ("tool_uses", "toolUses"),
                ("subagent_tokens", "tokens"),
            ] {
                let open = format!("<{tag}>");
                let close = format!("</{tag}>");
                if let Some(number) =
                    between(text, &open, &close).and_then(|value| value.trim().parse::<u64>().ok())
                {
                    meta.insert(key.to_string(), Value::from(number));
                }
            }
        }
        self.changed.push(seq);
    }

    /// Applies a TaskCreate or TaskUpdate call to the task list.
    fn claude_task_call(&mut self, name: &str, call_id: &str, input: &Value) -> Option<Value> {
        let field = |key: &str| input.get(key).and_then(Value::as_str).map(one_line);
        match name {
            "TaskCreate" => {
                self.tasks.push(TaskRow {
                    id: format!("call:{call_id}"),
                    text: field("subject").unwrap_or_default(),
                    status: "pending".to_string(),
                });
            }
            "TaskUpdate" => {
                let id = input.get("taskId").and_then(id_text)?;
                let status = field("status");
                if status.as_deref() == Some("deleted") {
                    self.tasks.retain(|row| row.id != id);
                } else if let Some(row) = self.tasks.iter_mut().find(|row| row.id == id) {
                    if let Some(status) = status {
                        row.status = status;
                    }
                    if let Some(text) = field("subject") {
                        row.text = text;
                    }
                } else {
                    // Created before the part of the transcript that was read.
                    self.tasks.push(TaskRow {
                        id,
                        text: field("subject").unwrap_or_default(),
                        status: status.unwrap_or_else(|| "pending".to_string()),
                    });
                }
            }
            _ => return None,
        }
        if self.tasks.len() > TODOS_KEPT {
            let extra = self.tasks.len() - TODOS_KEPT;
            self.tasks.drain(..extra);
        }
        Some(self.tasks_meta())
    }

    fn tasks_meta(&self) -> Value {
        let todos: Vec<Value> = self
            .tasks
            .iter()
            .map(|row| {
                let status = match row.status.as_str() {
                    "in_progress" | "completed" => row.status.as_str(),
                    _ => "pending",
                };
                serde_json::json!({ "text": row.text, "status": status })
            })
            .collect();
        serde_json::json!({ "kind": "todos", "todos": todos })
    }

    /// The user stopped the turn. The view marks the turn, not a row.
    fn stopped(&mut self, at: Option<u64>) {
        if !self.queued.is_empty() {
            self.queued.clear();
            self.info_changed = true;
        }
        let mut item = ChatItem::new(
            format!("stop-{}", self.next),
            ChatKind::Note,
            "Stopped".to_string(),
            at,
        );
        item.meta = Some(serde_json::json!({ "kind": "stopped" }));
        self.push(item);
    }

    fn note(&mut self, text: &str, at: Option<u64>) {
        let id = format!("note-{}", self.next);
        self.push(ChatItem::new(id, ChatKind::Note, text.to_string(), at));
    }

    /// What changed since the last call, oldest first; everything after a
    /// reset. None when nothing changed.
    pub(crate) fn take_batch(&mut self) -> Option<ChatBatch> {
        let context = std::mem::take(&mut self.context_changed);
        if self.reset {
            self.reset = false;
            self.changed.clear();
            return Some(ChatBatch {
                reset: true,
                truncated: self.truncated,
                items: self.items.iter().cloned().collect(),
                model: self.model.clone(),
                effort: self.effort.clone(),
                mode: self.mode.clone(),
                info: Some(self.info()),
            });
        }
        let mut seqs = std::mem::take(&mut self.changed);
        seqs.sort_unstable();
        seqs.dedup();
        let items: Vec<ChatItem> = seqs
            .into_iter()
            .filter(|seq| *seq >= self.base)
            .filter_map(|seq| self.items.get((seq - self.base) as usize).cloned())
            .collect();
        let info = std::mem::take(&mut self.info_changed);
        (!items.is_empty() || context || info).then(|| ChatBatch {
            reset: false,
            truncated: false,
            items,
            model: context.then(|| self.model.clone()).flatten(),
            effort: context.then(|| self.effort.clone()).flatten(),
            mode: context.then(|| self.mode.clone()).flatten(),
            info: info.then(|| self.info()),
        })
    }

    fn claude(&mut self, record: &Value) {
        if flag(record, "isSidechain") && !self.sidechain {
            return;
        }
        if let Some(mode) = record.get("permissionMode").and_then(Value::as_str) {
            self.set_mode(mode);
        }
        if record.get("type").and_then(Value::as_str) == Some("permission-mode") {
            return;
        }
        let at = timestamp(record);
        let uuid = record.get("uuid").and_then(Value::as_str).unwrap_or("");
        let kind = record.get("type").and_then(Value::as_str);
        if !self.sidechain {
            if self.claude_session_record(kind, record, at) {
                return;
            }
            if matches!(kind, Some("user") | Some("assistant")) {
                if let Some(branch) = record.get("gitBranch").and_then(Value::as_str) {
                    self.set_branch(branch, at);
                }
            }
        }
        match kind {
            Some("user") => {
                if flag(record, "isMeta")
                    || flag(record, "isCompactSummary")
                    || flag(record, "isVisibleInTranscriptOnly")
                {
                    return;
                }
                let origin = record.pointer("/origin/kind").and_then(Value::as_str);
                let typed = origin == Some("human");
                if typed && !self.sidechain {
                    if let Some(parent) = record.get("parentUuid").and_then(Value::as_str) {
                        self.claude_prompt_parent(parent);
                    }
                }
                match record.pointer("/message/content") {
                    Some(Value::String(text))
                        if origin == Some("task-notification")
                            || text.trim_start().starts_with("<task-notification>") =>
                    {
                        self.claude_task_notification(text);
                    }
                    Some(Value::String(text)) => self.claude_prompt(uuid, text, typed, at),
                    Some(Value::Array(blocks)) => {
                        let mut text = String::new();
                        let mut images = Vec::new();
                        for block in blocks {
                            match block.get("type").and_then(Value::as_str) {
                                Some("tool_result") => {
                                    let Some(id) = block.get("tool_use_id").and_then(Value::as_str)
                                    else {
                                        continue;
                                    };
                                    let error = block.get("is_error").and_then(Value::as_bool)
                                        == Some(true);
                                    let content = block.get("content").unwrap_or(&Value::Null);
                                    let output = result_text(content);
                                    let shown: Vec<String> = content
                                        .as_array()
                                        .into_iter()
                                        .flatten()
                                        .filter_map(cache_image)
                                        .collect();
                                    self.finish_call(
                                        id,
                                        error,
                                        Some(output),
                                        record.get("toolUseResult"),
                                    );
                                    if !shown.is_empty() {
                                        self.add_images(id, shown);
                                    }
                                }
                                Some("text") => {
                                    if let Some(part) = block.get("text").and_then(Value::as_str) {
                                        text.push_str(part);
                                    }
                                }
                                Some("image") => match cache_image(block) {
                                    Some(image) => images.push(image),
                                    None => text.push_str("[image] "),
                                },
                                _ => {}
                            }
                        }
                        if text.trim().is_empty() && !images.is_empty() {
                            text.push_str("Image");
                        }
                        let before = self.next;
                        self.claude_prompt(uuid, &text, typed, at);
                        if self.next > before && !images.is_empty() {
                            if let Some(item) = self.items.back_mut() {
                                item.images = images;
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some("assistant") if flag(record, "isApiErrorMessage") => {
                // Claude Code's own message about a failed request: a sign-in
                // that ended, a usage limit, an overloaded server.
                let text = record
                    .pointer("/message/content")
                    .map(result_text)
                    .unwrap_or_default();
                let id = if uuid.is_empty() {
                    format!("error-{}", self.next)
                } else {
                    format!("error-{uuid}")
                };
                let mut item = ChatItem::new(id, ChatKind::Note, clip(&strip_ansi(&text), 600), at);
                item.meta = Some(serde_json::json!({
                    "kind": "error",
                    "error": record.get("error").and_then(Value::as_str).unwrap_or(""),
                    "status": record.get("apiErrorStatus").and_then(Value::as_u64),
                }));
                self.push(item);
            }
            Some("assistant") => {
                if !self.sidechain {
                    self.set_context(
                        record.pointer("/message/model").and_then(Value::as_str),
                        None,
                    );
                }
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
                            let input = block.get("input").unwrap_or(&Value::Null);
                            let mut item = ChatItem::new(
                                id.to_string(),
                                ChatKind::Tool,
                                tool_summary(input),
                                at,
                            );
                            item.tool = Some(name.to_string());
                            item.status = Some(ToolStatus::Running);
                            if name.starts_with("mcp__") {
                                item.input = serde_json::to_string_pretty(input)
                                    .ok()
                                    .map(|text| clip(&text, INPUT_LIMIT));
                            }
                            item.meta = if self.sidechain {
                                claude_tool_meta(name, input)
                            } else {
                                self.claude_task_call(name, id, input)
                                    .or_else(|| claude_tool_meta(name, input))
                            };
                            self.push_call(id, item);
                        }
                        _ => {}
                    }
                }
            }
            Some("system") if record.get("compactMetadata").is_some() => {
                let tokens = |key: &str| {
                    record
                        .pointer(&format!("/compactMetadata/{key}"))
                        .and_then(Value::as_u64)
                };
                let text = match (tokens("preTokens"), tokens("postTokens")) {
                    (Some(before), Some(after)) => format!(
                        "Conversation compacted · {} → {} tokens",
                        short_count(before),
                        short_count(after)
                    ),
                    _ => "Conversation compacted".to_string(),
                };
                self.note(&text, at);
            }
            _ => {}
        }
    }

    fn claude_prompt(&mut self, uuid: &str, text: &str, typed: bool, at: Option<u64>) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        if text.starts_with("[Request interrupted by user") {
            self.stopped(at);
            return;
        }
        if !typed && text.starts_with("<task-notification>") {
            self.claude_task_notification(text);
            return;
        }
        if !typed && text.starts_with("<local-command-stdout>") {
            self.claude_command_output(text, at);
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
        if typed {
            let queued = clip(text, 2000);
            if let Some(at) = self.queued.iter().position(|entry| *entry == queued) {
                self.queued.remove(at);
                self.info_changed = true;
            }
        }
        self.push(ChatItem::new(id, ChatKind::User, shown, at));
    }

    /// Images a tool call returned, on its row.
    fn add_images(&mut self, call_id: &str, images: Vec<String>) {
        let Some(&seq) = self.calls.get(call_id) else {
            return;
        };
        if seq < self.base {
            return;
        }
        if let Some(item) = self.items.get_mut((seq - self.base) as usize) {
            item.images = images;
            self.changed.push(seq);
        }
    }

    /// What Claude Code printed for a command typed in its terminal. A model
    /// or effort switch shows at once, before the next answer names the model.
    fn claude_command_output(&mut self, text: &str, at: Option<u64>) {
        if self.sidechain {
            return;
        }
        let Some(output) = between(text, "<local-command-stdout>", "</local-command-stdout>")
        else {
            return;
        };
        let output = strip_ansi(output);
        let output = output.trim();
        if let Some(rest) = output.strip_prefix("Set model to ") {
            let model = model_display_name(rest);
            if model.is_empty() {
                return;
            }
            self.model = Some(clip(&model, 80));
            // Claude Code keeps an effort per model: the status line names
            // the new one, so the old one is dropped here.
            self.effort = Some(String::new());
            self.context_changed = true;
            self.note(&format!("Model: {model}"), at);
        } else if let Some(rest) = output.strip_prefix("Set effort level to ") {
            let level: String = rest
                .chars()
                .take_while(char::is_ascii_alphanumeric)
                .take(16)
                .collect();
            if level.is_empty() {
                return;
            }
            self.effort = Some(level.clone());
            self.context_changed = true;
            self.note(&format!("Effort: {level}"), at);
        } else if !output.is_empty() {
            // Any other command's answer, such as /fast or /cost: its first
            // lines, as the CLI printed them.
            let lines: Vec<&str> = output
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .take(3)
                .collect();
            self.note(&clip(&lines.join(" · "), 300), at);
        }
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
        if record.get("type").and_then(Value::as_str) == Some("turn_context") {
            let sandbox = payload
                .pointer("/sandbox_policy/type")
                .and_then(Value::as_str)
                .unwrap_or("");
            let approval = payload
                .get("approval_policy")
                .and_then(Value::as_str)
                .unwrap_or("");
            match (sandbox, approval) {
                ("danger-full-access", _) => self.set_mode("full-access"),
                ("read-only", _) => self.set_mode("read-only"),
                ("workspace-write", _) => self.set_mode("auto"),
                _ => {}
            }
            self.set_context(
                payload.get("model").and_then(Value::as_str),
                payload
                    .get("effort")
                    .or_else(|| payload.pointer("/collaboration_mode/settings/reasoning_effort"))
                    .and_then(Value::as_str),
            );
            return;
        }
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
                            // Named as Claude names MCP tools, so both read alike.
                            format!("mcp__{server}__{tool}")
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
            (Some("event_msg"), Some("turn_aborted")) => {
                match payload.get("reason").and_then(Value::as_str) {
                    Some("interrupted") | None => self.stopped(at),
                    Some(reason) => self.note(&format!("The turn ended: {}", one_line(reason)), at),
                }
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
                let (summary, meta) = match name {
                    "apply_patch" => {
                        let patch = input.as_str().unwrap_or("");
                        let meta = codex_patch_meta(patch);
                        let file = meta
                            .as_ref()
                            .and_then(|meta| meta.get("file"))
                            .and_then(Value::as_str)
                            .map(one_line);
                        (file.unwrap_or_else(|| tool_summary(input)), meta)
                    }
                    "update_plan" => (String::new(), codex_plan_meta(input)),
                    _ => (tool_summary(input), None),
                };
                let mut item = ChatItem::new(call_id.to_string(), ChatKind::Tool, summary, at);
                item.tool = Some(name.to_string());
                item.status = Some(ToolStatus::Running);
                item.meta = meta;
                self.push_call(call_id, item);
            }
            (
                Some("response_item"),
                Some(
                    "custom_tool_call_output" | "function_call_output" | "local_shell_call_output",
                ),
            ) => {
                if let Some(call_id) = payload.get("call_id").and_then(Value::as_str) {
                    let output = codex_output(payload.get("output").unwrap_or(&Value::Null));
                    self.finish_call(call_id, false, Some(output), None);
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
        let sidechain = self.sidechain;
        *self = Self {
            cli,
            sidechain,
            ..Self::for_agent("claude").expect("claude has a reader")
        };
    }

    fn at(&mut self, offset: u64) {
        self.pos = Some(offset);
    }

    fn line(&mut self, line: &[u8]) {
        // Cheap tests first: most lines of a long session are tool output or
        // bookkeeping the view does not show.
        let wanted = match self.cli {
            Cli::Claude => {
                memchr_find(line, br#""type":"user""#)
                    || memchr_find(line, br#""type":"assistant""#)
                    || memchr_find(line, br#""compactMetadata""#)
                    || memchr_find(line, br#""type":"permission-mode""#)
                    || memchr_find(line, br#""type":"queue-operation""#)
                    || memchr_find(line, br#""queued_command""#)
                    || memchr_find(line, br#""goal_status""#)
                    || memchr_find(line, br#""type":"custom-title""#)
                    || memchr_find(line, br#""type":"ai-title""#)
                    || memchr_find(line, br#""type":"pr-link""#)
                    || memchr_find(line, br#""type":"derived-from""#)
                    || memchr_find(line, br#""subtype":"informational""#)
            }
            Cli::Codex => {
                memchr_find(line, br#""item_completed""#)
                    || memchr_find(line, br#""response_item""#)
                    || memchr_find(line, br#""user_message""#)
                    || memchr_find(line, br#""agent_message""#)
                    || memchr_find(line, br#""task_complete""#)
                    || memchr_find(line, br#""compacted""#)
                    || memchr_find(line, br#""turn_context""#)
                    || memchr_find(line, br#""turn_aborted""#)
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

/// An id Claude Code writes as a string or a number.
fn id_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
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

fn is_shell(tool: &str) -> bool {
    matches!(
        tool,
        "Bash" | "exec" | "shell" | "exec_command" | "local_shell" | "local_shell_call"
    )
}

fn is_edit(tool: &str) -> bool {
    matches!(
        tool,
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" | "apply_patch"
    )
}

fn is_subagent(tool: &str) -> bool {
    matches!(tool, "Agent" | "Task")
}

/// Tools whose output the expanded row shows: a file's start, the matches of
/// a search, what an MCP tool or a web tool returned.
fn keeps_output(tool: &str) -> bool {
    matches!(
        tool,
        "Read" | "Grep" | "Glob" | "WebSearch" | "WebFetch" | "ToolSearch" | "LS"
    ) || tool.starts_with("mcp__")
}

/// "369k", "1.2M": a token count in a few characters.
fn short_count(count: u64) -> String {
    match count {
        0..=999 => count.to_string(),
        1_000..=999_999 => format!("{}k", count / 1_000),
        _ => format!("{:.1}M", count as f64 / 1_000_000.0),
    }
}

/// Images the view asked about recently, by id, oldest first.
#[derive(Default)]
struct ImageCache {
    order: VecDeque<String>,
    images: HashMap<String, (String, String)>,
    bytes: usize,
}

static IMAGES: LazyLock<Mutex<ImageCache>> = LazyLock::new(Mutex::default);

/// Keeps a base64 image block of a transcript for the view and returns its
/// id. The same picture read twice keeps one copy.
fn cache_image(block: &Value) -> Option<String> {
    use std::hash::{Hash, Hasher};
    if block.get("type").and_then(Value::as_str) != Some("image") {
        return None;
    }
    let source = block.get("source")?;
    if source.get("type").and_then(Value::as_str) != Some("base64") {
        return None;
    }
    let media = source.get("media_type").and_then(Value::as_str)?;
    let data = source.get("data").and_then(Value::as_str)?;
    if !media.starts_with("image/") || data.is_empty() || data.len() > IMAGE_LIMIT {
        return None;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    media.hash(&mut hasher);
    data.hash(&mut hasher);
    let id = format!("img-{:016x}", hasher.finish());
    let mut cache = IMAGES.lock().unwrap_or_else(|e| e.into_inner());
    if !cache.images.contains_key(&id) {
        cache.bytes += data.len();
        cache
            .images
            .insert(id.clone(), (media.to_string(), data.to_string()));
        cache.order.push_back(id.clone());
        while cache.bytes > IMAGE_CACHE_BYTES && cache.order.len() > 1 {
            let Some(old) = cache.order.pop_front() else {
                break;
            };
            if let Some((_, data)) = cache.images.remove(&old) {
                cache.bytes -= data.len();
            }
        }
    }
    Some(id)
}

/// An image a thread shows, as a data URL.
#[tauri::command]
pub fn anbo_chat_image(id: String) -> Result<String, String> {
    let cache = IMAGES.lock().unwrap_or_else(|e| e.into_inner());
    cache
        .images
        .get(&id)
        .map(|(media, data)| format!("data:{media};base64,{data}"))
        .ok_or_else(|| "this image is no longer held".to_string())
}

/// What a Claude tool call carries for its row before it finishes.
/** A plan file Claude Code keeps: `<config>/plans/<name>.md`. */
fn is_plan_file(path: &str) -> bool {
    let parts: Vec<&str> = path.split(['/', '\\']).collect();
    parts.len() >= 3
        && parts[parts.len() - 2] == "plans"
        && parts[parts.len() - 3].eq_ignore_ascii_case(".claude")
        && parts[parts.len() - 1].ends_with(".md")
}

fn claude_tool_meta(name: &str, input: &Value) -> Option<Value> {
    let text = |key: &str| input.get(key).and_then(Value::as_str).unwrap_or("");
    match name {
        "Edit" => Some(edit_meta(
            text("file_path"),
            changed_lines(text("old_string"), text("new_string")),
        )),
        "MultiEdit" => {
            let mut lines = Vec::new();
            for edit in input
                .get("edits")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let old = edit.get("old_string").and_then(Value::as_str).unwrap_or("");
                let new = edit.get("new_string").and_then(Value::as_str).unwrap_or("");
                lines.extend(changed_lines(old, new));
            }
            Some(edit_meta(text("file_path"), lines))
        }
        // Claude Code 2.1.35x writes its plan to ~/.claude/plans/ before it
        // asks to leave plan mode, and that ask stays out of the transcript
        // until it is answered: the plan shows from this write meanwhile.
        "Write" if is_plan_file(text("file_path")) && !text("content").trim().is_empty() => {
            Some(serde_json::json!({
                "kind": "plan",
                "plan": clip(text("content").trim(), 40_000),
            }))
        }
        "Write" => Some(edit_meta(
            text("file_path"),
            text("content")
                .lines()
                .map(|line| format!("+{line}"))
                .collect(),
        )),
        // The plan Claude proposes in plan mode, whole: the thread shows it
        // as a card to read, copy or keep.
        "ExitPlanMode" => {
            let plan = text("plan");
            (!plan.trim().is_empty())
                .then(|| serde_json::json!({ "kind": "plan", "plan": clip(plan.trim(), 40_000) }))
        }
        "Agent" | "Task" => Some(serde_json::json!({
            "kind": "subagent",
            "description": one_line(text("description")),
            "agentType": one_line(text("subagent_type")),
        })),
        "TodoWrite" => {
            let todos: Vec<Value> = input
                .get("todos")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(TODOS_KEPT)
                .map(|todo| {
                    serde_json::json!({
                        "text": one_line(
                            todo.get("content").and_then(Value::as_str).unwrap_or("")
                        ),
                        "status": todo.get("status").and_then(Value::as_str).unwrap_or("pending"),
                    })
                })
                .collect();
            Some(serde_json::json!({ "kind": "todos", "todos": todos }))
        }
        "AskUserQuestion" => {
            let questions: Vec<Value> = input
                .get("questions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(QUESTIONS_KEPT)
                .map(|question| {
                    let field = |key: &str| {
                        question
                            .get(key)
                            .and_then(Value::as_str)
                            .map(|text| clip(text.trim(), 600))
                    };
                    let options: Vec<Value> = question
                        .get("options")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .take(OPTIONS_KEPT)
                        .map(|option| {
                            serde_json::json!({
                                "label": one_line(
                                    option.get("label").and_then(Value::as_str).unwrap_or("")
                                ),
                                "description": clip(
                                    option
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .trim(),
                                    400,
                                ),
                            })
                        })
                        .collect();
                    serde_json::json!({
                        "question": field("question").unwrap_or_default(),
                        "header": field("header").unwrap_or_default(),
                        "multiSelect": question.get("multiSelect").and_then(Value::as_bool)
                            == Some(true),
                        "options": options,
                    })
                })
                .collect();
            Some(serde_json::json!({ "kind": "question", "questions": questions }))
        }
        _ => None,
    }
}

/// The lines an edit removes and adds, without the lines both keep at its
/// start and end.
fn changed_lines(old: &str, new: &str) -> Vec<String> {
    let old: Vec<&str> = old.lines().collect();
    let new: Vec<&str> = new.lines().collect();
    let mut start = 0;
    while start < old.len() && start < new.len() && old[start] == new[start] {
        start += 1;
    }
    let mut end = 0;
    while end < old.len() - start
        && end < new.len() - start
        && old[old.len() - 1 - end] == new[new.len() - 1 - end]
    {
        end += 1;
    }
    let removed = old[start..old.len() - end]
        .iter()
        .map(|line| format!("-{line}"));
    let added = new[start..new.len() - end]
        .iter()
        .map(|line| format!("+{line}"));
    removed.chain(added).collect()
}

/// An edit's row: its file, how many lines it adds and removes, and the
/// first of its diff lines, each marked "+", "-" or " ".
fn edit_meta(file: &str, lines: Vec<String>) -> Value {
    let added = lines.iter().filter(|line| line.starts_with('+')).count();
    let removed = lines.iter().filter(|line| line.starts_with('-')).count();
    let more = lines.len().saturating_sub(PATCH_LINES);
    let kept: Vec<String> = lines
        .into_iter()
        .take(PATCH_LINES)
        .map(|line| clip(&line, PATCH_LINE_CHARS))
        .collect();
    serde_json::json!({
        "kind": "edit",
        "file": file,
        "added": added,
        "removed": removed,
        "lines": kept,
        "more": more,
    })
}

/// The exact diff Claude Code records for a finished edit.
fn structured_patch_meta(result: &Value) -> Option<Value> {
    let file = result.get("filePath").and_then(Value::as_str).unwrap_or("");
    let hunks = result.get("structuredPatch").and_then(Value::as_array)?;
    if hunks.is_empty() {
        // A new file: the whole content is added.
        let content = result.get("content").and_then(Value::as_str)?;
        if result.get("type").and_then(Value::as_str) != Some("create") {
            return None;
        }
        return Some(edit_meta(
            file,
            content.lines().map(|line| format!("+{line}")).collect(),
        ));
    }
    let mut lines = Vec::new();
    for hunk in hunks {
        for line in hunk
            .get("lines")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(line) = line.as_str() {
                lines.push(line.to_string());
            }
        }
    }
    Some(edit_meta(file, lines))
}

/// A Codex apply_patch: the first file it names and its "+" and "-" lines.
fn codex_patch_meta(patch: &str) -> Option<Value> {
    let mut file = None;
    let mut lines = Vec::new();
    for line in patch.lines() {
        if let Some(rest) = line
            .strip_prefix("*** Update File: ")
            .or_else(|| line.strip_prefix("*** Add File: "))
            .or_else(|| line.strip_prefix("*** Delete File: "))
        {
            file.get_or_insert_with(|| rest.trim().to_string());
            continue;
        }
        if line.starts_with("***") || line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') || line.starts_with('-') || line.starts_with(' ') {
            lines.push(line.to_string());
        }
    }
    let file = file?;
    Some(edit_meta(&file, lines))
}

/// Codex's update_plan: its steps as a task list.
fn codex_plan_meta(input: &Value) -> Option<Value> {
    let parsed;
    let input = match input {
        Value::String(text) => {
            parsed = serde_json::from_str::<Value>(text).ok()?;
            &parsed
        }
        other => other,
    };
    let todos: Vec<Value> = input
        .get("plan")
        .and_then(Value::as_array)?
        .iter()
        .take(TODOS_KEPT)
        .map(|step| {
            serde_json::json!({
                "text": one_line(step.get("step").and_then(Value::as_str).unwrap_or("")),
                "status": step.get("status").and_then(Value::as_str).unwrap_or("pending"),
            })
        })
        .collect();
    Some(serde_json::json!({ "kind": "todos", "todos": todos }))
}

/// The text of a Codex tool output: text blocks, or a JSON string whose
/// `output` holds it.
fn codex_output(output: &Value) -> String {
    match output {
        Value::String(text) if text.trim_start().starts_with('{') => {
            serde_json::from_str::<Value>(text)
                .ok()
                .and_then(|value| {
                    value
                        .get("output")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| text.clone())
        }
        other => result_text(other),
    }
}

fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let end = text[start..].find(close)? + start;
    Some(&text[start..end])
}

/// "/model opus" from the tags Claude Code writes for a slash command.
/// Drops terminal colour codes (ESC [ ... letter) from a command's output.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// The model in "Set model to `Sonnet 5.5` and saved ...": the quoted name,
/// without a "Default (...)" wrapper.
fn model_display_name(rest: &str) -> String {
    let quoted = rest
        .split('`')
        .nth(1)
        .filter(|name| !name.trim().is_empty());
    let name = quoted
        .unwrap_or_else(|| rest.split(" and ").next().unwrap_or(rest))
        .trim();
    let name = name
        .strip_prefix("Default (")
        .and_then(|inner| inner.strip_suffix(')'))
        .unwrap_or(name);
    name.trim().to_string()
}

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

/// Messages from before the ones a thread holds.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierPage {
    pub items: Vec<ChatItem>,
    /// Where the page after this one ends.
    pub before: u64,
    /// The transcript has more before it.
    pub more: bool,
}

/// Where the first whole record at or after `offset` begins.
fn record_start(file: &mut std::fs::File, offset: u64) -> std::io::Result<u64> {
    if offset == 0 {
        return Ok(0);
    }
    // From the byte before, so a record that begins right here counts.
    file.seek(SeekFrom::Start(offset - 1))?;
    let mut at = offset - 1;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let got = file.read(&mut buffer)?;
        if got == 0 {
            return Ok(at);
        }
        if let Some(end) = buffer[..got].iter().position(|byte| *byte == b'\n') {
            return Ok(at + end as u64 + 1);
        }
        at += got as u64;
    }
}

/// The last messages of `path` whose records begin before `before`.
fn earlier_page(path: &Path, agent: &str, before: u64) -> Result<EarlierPage, String> {
    let fail = |e: std::io::Error| e.to_string();
    let mut file = std::fs::File::open(path).map_err(fail)?;
    let len = file.metadata().map_err(fail)?.len();
    let before = before.min(len);
    let mut window = PAGE_BYTES;
    loop {
        let start = record_start(&mut file, before.saturating_sub(window))
            .map_err(fail)?
            .min(before);
        let mut reader = ChatReader::for_agent(agent).ok_or("no chat reader for this agent")?;
        reader.keep = usize::MAX;
        // Ids made from the sequence never meet those of the watch, which
        // count from zero, nor another page's.
        reader.base = (1 << 40) + start;
        reader.next = reader.base;
        file.seek(SeekFrom::Start(start)).map_err(fail)?;
        let mut lines = BufReader::with_capacity(256 * 1024, &mut file);
        let (mut at, mut line) = (start, Vec::new());
        while at < before.saturating_add(PAGE_AHEAD).min(len) {
            line.clear();
            let got = lines.read_until(b'\n', &mut line).map_err(fail)?;
            if got == 0 || line.last() != Some(&b'\n') {
                break;
            }
            if got <= LINE_LIMIT {
                reader.at(at);
                reader.line(line.trim_ascii_end());
            }
            at += got as u64;
        }
        let mut items: Vec<ChatItem> = reader
            .items
            .into_iter()
            .filter(|item| item.pos.is_some_and(|pos| pos < before))
            .collect();
        if items.len() < PAGE_FEWEST && start > 0 && window < PAGE_BYTES_MOST {
            window *= 2;
            continue;
        }
        // One record longer than the most a page reads is stepped over.
        let mut from = if start == before {
            before.saturating_sub(window)
        } else {
            start
        };
        if items.len() > PAGE_ITEMS {
            let mut cut = items.len() - PAGE_ITEMS;
            // Whole records only, as the next page ends where this begins.
            while cut > 0 && items[cut - 1].pos == items[cut].pos {
                cut -= 1;
            }
            items.drain(..cut);
            from = items[0].pos.unwrap_or(start);
        }
        for item in &mut items {
            // The conversation went on after it, so nothing here still runs.
            if item.status == Some(ToolStatus::Running) {
                item.status = Some(ToolStatus::Done);
            }
        }
        return Ok(EarlierPage {
            items,
            before: from,
            more: from > 0,
        });
    }
}

/// The messages of a Claude Code or Codex session from before `before`, the
/// place of the first item a thread holds, for its "Show earlier messages".
/// Without a place: from before where a watch begins.
#[tauri::command]
pub async fn anbo_earlier_agent_chat(
    app: tauri::AppHandle,
    cwd: String,
    agent: String,
    session_id: String,
    account_dir: Option<String>,
    before: Option<u64>,
) -> Result<EarlierPage, String> {
    let account = super::resume::resolve_account_dir(account_dir.as_deref())?;
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = transcript_path(&agent, &cwd, &session_id, account.as_deref())
            .ok_or("exact workspace session not found")?;
        let before = match before {
            Some(before) => before,
            None => tail_start(&path).map_err(|e| e.to_string())?.0,
        };
        earlier_page(&path, &agent, before)
    })
    .await
    .map_err(|e| e.to_string())?
}

struct ChatWatch {
    follower: Follower,
    reader: ChatReader,
}

struct Subscription {
    pty_id: u32,
    _watcher: RecommendedWatcher,
    /// Ends a database-kept thread's worker with the subscription.
    _stop: Option<snapshot::Stop>,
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
    // OpenCode and Antigravity keep the conversation in a database.
    if matches!(agent.as_str(), "opencode" | "antigravity") {
        let cwd = authorize_existing_path(
            &app.state::<WorkspaceRegistry>(),
            &cwd,
            &WorkspaceEnv::Local,
        )?;
        return tauri::async_runtime::spawn_blocking(move || {
            if !app.state::<PtyState>().is_live(pty_id) {
                return Err("PTY is closed".into());
            }
            if WATCHES.lock().unwrap().len() >= MAX_WATCHES {
                return Err("subscription unavailable".into());
            }
            let source = snapshot::Source::of(&agent, pty_id, &cwd, &session_id)
                .ok_or("no chat reader for this agent")??;
            snapshot::watch(&app, key, pty_id, source, on_batch)
        })
        .await
        .map_err(|e| e.to_string())?;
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
        watch_transcript(&app, key, pty_id, path, reader, on_batch)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Follows the transcript of one Claude subagent, the one the main session's
/// `tool_use_id` call started, for its own timeline.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn anbo_watch_agent_subchat(
    app: tauri::AppHandle,
    key: String,
    pty_id: u32,
    cwd: String,
    session_id: String,
    account_dir: Option<String>,
    tool_use_id: String,
    on_batch: Channel<ChatBatch>,
) -> Result<(), String> {
    if key.is_empty() || key.len() > 128 {
        return Err("invalid subscription key".into());
    }
    if tool_use_id.is_empty()
        || tool_use_id.len() > 128
        || !tool_use_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("invalid tool call id".into());
    }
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
        let main = transcript_path("claude", &cwd, &session_id, account.as_deref())
            .ok_or("exact workspace session not found")?;
        let path = subagent_transcript(&main, &tool_use_id).ok_or("subagent not found")?;
        watch_transcript(
            &app,
            key,
            pty_id,
            path,
            ChatReader::for_subagent(),
            on_batch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The largest file a message can carry pasted into it.
const ATTACHMENT_LIMIT: usize = 50 * 1024 * 1024;
/// Pasted files older than this are removed the next time one is saved.
const ATTACHMENT_KEEP: std::time::Duration = std::time::Duration::from_secs(7 * 24 * 60 * 60);

/// Saves a file pasted into a thread's message box, such as a screenshot,
/// so the agent can read it by its path. The body is the file's bytes and the
/// `x-name` header its URL-encoded name. Returns the saved file's path.
#[tauri::command]
pub fn anbo_chat_save_attachment(
    app: tauri::AppHandle,
    request: tauri::ipc::Request,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the file's bytes".into());
    };
    let name = request
        .headers()
        .get("x-name")
        .and_then(|value| value.to_str().ok())
        .map(percent_decode)
        .unwrap_or_default();
    save_attachment(&app, bytes, &name)
}

/// Saves a message's attachment where the agent can read it: the command's
/// work, and what a remote device's upload does (round 180).
pub fn save_attachment(app: &tauri::AppHandle, bytes: &[u8], name: &str) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() > ATTACHMENT_LIMIT {
        return Err("the file is empty or larger than 50 MB".into());
    }
    let name = safe_file_name(name);
    let folder = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("attachments");
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    remove_old_attachments(&folder);
    let mut nonce = [0u8; 4];
    getrandom::fill(&mut nonce).map_err(|_| "cannot name the file")?;
    let prefix: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    let path = folder.join(format!("{prefix}-{name}"));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Another thread of the workspace as Markdown, saved beside the attachments
/// (round 178): what `@` a thread puts in a message, for the agent to read
/// when it needs to. The last [`KEEP_ITEMS`] items of the last
/// [`TAIL_BYTES`] of the transcript. Returns the saved file's path.
#[tauri::command]
pub async fn anbo_export_agent_thread(
    app: tauri::AppHandle,
    cwd: String,
    agent: String,
    session_id: String,
    account_dir: Option<String>,
    title: String,
) -> Result<String, String> {
    let mut reader = ChatReader::for_agent(&agent).ok_or("no chat reader for this agent")?;
    let account = super::resume::resolve_account_dir(account_dir.as_deref())?;
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    let folder = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("attachments");
    tauri::async_runtime::spawn_blocking(move || {
        let path = transcript_path(&agent, &cwd, &session_id, account.as_deref())
            .ok_or("exact workspace session not found")?;
        let (start, cut) = tail_start(&path).map_err(|e| e.to_string())?;
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        for line in bytes.split(|byte| *byte == b'\n') {
            if !line.is_empty() {
                reader.line(line);
            }
        }
        let title = title.trim();
        let title = if title.is_empty() { "thread" } else { title };
        let text = thread_markdown(title, &agent, &session_id, cut, reader.items.iter());
        std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        remove_old_attachments(&folder);
        let mut nonce = [0u8; 4];
        getrandom::fill(&mut nonce).map_err(|_| "cannot name the file")?;
        let prefix: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
        let name = safe_file_name(&format!("thread {title}.md"));
        let out = folder.join(format!("{prefix}-{name}"));
        std::fs::write(&out, text).map_err(|e| e.to_string())?;
        Ok(out.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The longest reply [`anbo_agent_last_reply`] answers, in characters.
const LAST_REPLY_CHARS: usize = 2_000;

/// The agent's final answer of its last turn: the last assistant message
/// after the last prompt. None when the turn wrote no answer, as a scheduled
/// task that found nothing to do may.
fn last_reply<'a>(items: impl DoubleEndedIterator<Item = &'a ChatItem>) -> Option<String> {
    for item in items.rev() {
        match item.kind {
            ChatKind::User => return None,
            ChatKind::Assistant => {
                let text = item.text.trim();
                if text.is_empty() {
                    continue;
                }
                let mut reply: String = text.chars().take(LAST_REPLY_CHARS).collect();
                if text.chars().count() > LAST_REPLY_CHARS {
                    reply.push('…');
                }
                return Some(reply);
            }
            ChatKind::Tool | ChatKind::Note => {}
        }
    }
    None
}

/// The last answer in a session's transcript (round 179): a scheduled task's
/// notice shows it, and `anbo-browser agent show` prints it. Reads the
/// transcript's tail the way the thread view does.
#[tauri::command]
pub async fn anbo_agent_last_reply(
    app: tauri::AppHandle,
    cwd: String,
    agent: String,
    session_id: String,
    account_dir: Option<String>,
) -> Result<Option<String>, String> {
    let mut reader = ChatReader::for_agent(&agent).ok_or("no chat reader for this agent")?;
    let account = super::resume::resolve_account_dir(account_dir.as_deref())?;
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = transcript_path(&agent, &cwd, &session_id, account.as_deref())
            .ok_or("exact workspace session not found")?;
        let (start, _) = tail_start(&path).map_err(|e| e.to_string())?;
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        for line in bytes.split(|byte| *byte == b'\n') {
            if !line.is_empty() {
                reader.line(line);
            }
        }
        Ok(last_reply(reader.items.iter()))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn thread_markdown<'a>(
    title: &str,
    agent: &str,
    session_id: &str,
    cut: bool,
    items: impl Iterator<Item = &'a ChatItem>,
) -> String {
    let speaker = if agent == "codex" { "Codex" } else { "Claude" };
    let mut out = format!("# Thread: {title}\n\n{speaker} session {session_id}.\n");
    if cut {
        out.push_str("Earlier messages are left out.\n");
    }
    let mut in_tools = false;
    for item in items {
        let text = item.text.trim();
        if text.is_empty() {
            continue;
        }
        match item.kind {
            ChatKind::User => {
                out.push_str(&format!("\n## User\n\n{text}\n"));
                in_tools = false;
            }
            ChatKind::Assistant => {
                out.push_str(&format!("\n## {speaker}\n\n{text}\n"));
                in_tools = false;
            }
            ChatKind::Tool => {
                if !in_tools {
                    out.push('\n');
                    in_tools = true;
                }
                let tool = item.tool.as_deref().unwrap_or("tool");
                let failed = if item.status == Some(ToolStatus::Error) {
                    " (failed)"
                } else {
                    ""
                };
                let line = text.replace('\n', " ");
                out.push_str(&format!("- {tool}: {line}{failed}\n"));
            }
            ChatKind::Note => {
                out.push_str(&format!("\n> {}\n", text.replace('\n', " ")));
                in_tools = false;
            }
        }
    }
    out
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() && text.is_char_boundary(index + 3) {
            if let Ok(byte) = u8::from_str_radix(&text[index + 1..index + 3], 16) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A file name with only plain characters, short enough for any folder.
fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('.');
    let cleaned: String = cleaned
        .chars()
        .rev()
        .take(80)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if cleaned.is_empty() {
        "pasted".to_string()
    } else {
        cleaned
    }
}

fn remove_old_attachments(folder: &Path) {
    static SWEPT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if SWEPT.swap(true, std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > ATTACHMENT_KEEP);
        if old && entry.path().is_file() {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Media the thread shows in place, and the editor previews.
const SHOWABLE: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif", "mp4", "webm", "mov", "m4v",
    "ogv", "mp3", "wav", "ogg", "oga", "flac", "aac", "m4a", "opus",
];

/// A file a thread names (an attachment, or a link or image in a reply), made
/// ready for the page. It has to exist inside a folder Anbo has open, or among
/// the chat's saved attachments. A media file, or a file that starts as a PDF,
/// is also let through the asset protocol, so the thread can show it and the
/// editor can preview it. Returns the file's path in its plain form.
#[tauri::command]
pub fn anbo_chat_file(
    path: String,
    app: tauri::AppHandle,
    registry: tauri::State<'_, WorkspaceRegistry>,
) -> Result<String, String> {
    let file = chat_file(&path, &app, &registry)?;
    if showable(&file) {
        app.asset_protocol_scope()
            .allow_file(&file)
            .map_err(|e| e.to_string())?;
    }
    Ok(crate::modules::fs::to_canon(&file))
}

fn chat_file(
    path: &str,
    app: &tauri::AppHandle,
    registry: &WorkspaceRegistry,
) -> Result<PathBuf, String> {
    let home_relative = path
        .strip_prefix('~')
        .filter(|rest| rest.is_empty() || rest.starts_with(['/', '\\']));
    let expanded = match home_relative {
        Some(rest) => dirs::home_dir()
            .ok_or("there is no home folder")?
            .join(rest.trim_start_matches(['/', '\\'])),
        None => PathBuf::from(path),
    };
    let canonical = std::fs::canonicalize(&expanded).map_err(|_| format!("No file at {path}"))?;
    if !canonical.is_file() {
        return Err(format!("{path} is not a file"));
    }
    let attachments = app
        .path()
        .app_local_data_dir()
        .ok()
        .and_then(|dir| std::fs::canonicalize(dir.join("attachments")).ok());
    if registry.is_authorized(&canonical)
        || attachments.is_some_and(|dir| canonical.starts_with(dir))
    {
        Ok(canonical)
    } else {
        Err(format!("{path} is outside the folders Anbo has open"))
    }
}

fn showable(file: &Path) -> bool {
    let ext = file
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if SHOWABLE.contains(&ext.as_str()) {
        return true;
    }
    // A PDF goes into a frame, where a web page saved as ".pdf" would run.
    ext == "pdf" && starts_as_pdf(file)
}

fn starts_as_pdf(file: &Path) -> bool {
    let mut head = [0u8; 5];
    std::fs::File::open(file)
        .and_then(|mut opened| opened.read_exact(&mut head))
        .is_ok()
        && &head == b"%PDF-"
}

/// The transcript of the subagent a main transcript's tool call started:
/// Claude Code keeps it as `<session>/subagents/agent-<id>.jsonl` beside a
/// `.meta.json` that names the call.
fn subagent_transcript(main: &Path, tool_use_id: &str) -> Option<std::path::PathBuf> {
    let folder = main.with_extension("").join("subagents");
    let needle = format!("\"toolUseId\":\"{tool_use_id}\"");
    for entry in std::fs::read_dir(&folder).ok()?.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".meta.json") else {
            continue;
        };
        if entry.metadata().map(|m| m.len()).unwrap_or(u64::MAX) > 64 * 1024 {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        if !text.replace([' ', '\n', '\r'], "").contains(&needle) {
            continue;
        }
        let transcript = folder.join(format!("{stem}.jsonl"));
        return transcript.is_file().then_some(transcript);
    }
    None
}

/// Reads a transcript's recent records into `reader`, sends the first batch,
/// then sends every change until the key is unwatched or the PTY closes.
fn watch_transcript(
    app: &tauri::AppHandle,
    key: String,
    pty_id: u32,
    path: std::path::PathBuf,
    reader: ChatReader,
    on_batch: Channel<ChatBatch>,
) -> Result<(), String> {
    {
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
                _stop: None,
            },
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_media_and_real_pdfs_are_shown() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, body: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, body).unwrap();
            path
        };
        assert!(super::showable(&write("shot.PNG", b"x")));
        assert!(super::showable(&write("demo.mp4", b"x")));
        assert!(super::showable(&write("note.m4a", b"x")));
        assert!(super::showable(&write("paper.pdf", b"%PDF-1.7 ...")));
        assert!(!super::showable(&write("page.pdf", b"<html><script>")));
        assert!(!super::showable(&write("notes.md", b"# x")));
        assert!(!super::showable(&write("index.html", b"<html>")));
    }

    use super::*;

    fn feed(reader: &mut ChatReader, lines: &[Value]) {
        for line in lines {
            reader.line(line.to_string().as_bytes());
        }
    }

    #[test]
    fn a_thread_reads_as_markdown() {
        let mut user = ChatItem::new("1".into(), ChatKind::User, "Fix the bug".into(), None);
        user.at = Some(1);
        let mut tool = ChatItem::new("2".into(), ChatKind::Tool, "src/a.ts".into(), None);
        tool.tool = Some("Read".into());
        tool.status = Some(ToolStatus::Error);
        let reply = ChatItem::new("3".into(), ChatKind::Assistant, "Done.".into(), None);
        let text = thread_markdown("Bug", "claude", "abc", true, [user, tool, reply].iter());
        assert_eq!(
            text,
            "# Thread: Bug\n\nClaude session abc.\nEarlier messages are left out.\n\n## User\n\nFix the bug\n\n- Read: src/a.ts (failed)\n\n## Claude\n\nDone.\n"
        );
    }

    #[test]
    fn the_last_reply_is_the_final_answer_after_the_last_prompt() {
        let item = |id: &str, kind, text: &str| ChatItem::new(id.into(), kind, text.into(), None);
        let items = [
            item("1", ChatKind::User, "check the build"),
            item("2", ChatKind::Assistant, "Looking."),
            item("3", ChatKind::Tool, "pnpm build"),
            item("4", ChatKind::Assistant, "The build passes."),
            item("5", ChatKind::Note, "/model opus"),
        ];
        assert_eq!(
            last_reply(items.iter()).as_deref(),
            Some("The build passes.")
        );
        // A turn that has not answered yet has no reply, not the one before.
        let waiting = [
            item("1", ChatKind::User, "first"),
            item("2", ChatKind::Assistant, "One."),
            item("3", ChatKind::User, "second"),
            item("4", ChatKind::Tool, "ls"),
        ];
        assert_eq!(last_reply(waiting.iter()), None);
        let long = [item(
            "1",
            ChatKind::Assistant,
            &"x".repeat(LAST_REPLY_CHARS + 5),
        )];
        let reply = last_reply(long.iter()).unwrap();
        assert_eq!(reply.chars().count(), LAST_REPLY_CHARS + 1);
        assert!(reply.ends_with('…'));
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
    fn claude_rewind_drops_what_came_after_the_rewound_prompt() {
        let prompt = |uuid: &str, parent: &str, text: &str| {
            serde_json::json!({"type":"user","uuid":uuid,"parentUuid":parent,
                "origin":{"kind":"human"},"message":{"role":"user","content":text}})
        };
        let answer = |uuid: &str, parent: &str, text: &str| {
            serde_json::json!({"type":"assistant","uuid":uuid,"parentUuid":parent,
                "message":{"content":[{"type":"text","text":text}]}})
        };
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                prompt("u1", "s0", "first"),
                answer("a1", "u1", "one"),
                prompt("u2", "a1", "second"),
                serde_json::json!({"type":"assistant","uuid":"a2","parentUuid":"u2",
                    "message":{"content":[{"type":"tool_use","id":"t9","name":"Read",
                        "input":{"file_path":"a.txt"}}]}}),
                answer("a3", "a2", "two"),
            ],
        );
        assert_eq!(reader.take_batch().unwrap().items.len(), 5);

        // /rewind to before "second", then a new prompt on the same parent.
        feed(
            &mut reader,
            &[
                prompt("u3", "a1", "second, edited"),
                answer("a4", "u3", "two again"),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert!(batch.reset, "the thread is sent whole after a cut");
        assert_eq!(
            kinds(&batch),
            vec![
                (ChatKind::User, "first".into()),
                (ChatKind::Assistant, "one".into()),
                (ChatKind::User, "second, edited".into()),
                (ChatKind::Assistant, "two again".into()),
            ]
        );
        // The dropped tool call is forgotten: its late result adds nothing.
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"user","uuid":"r9","parentUuid":"a4",
                "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t9",
                    "content":"late"}]}}),
            ],
        );
        assert!(reader.take_batch().is_none());

        // A rewind further back, to before "first".
        feed(&mut reader, &[prompt("u4", "s0", "start over")]);
        let batch = reader.take_batch().unwrap();
        assert_eq!(kinds(&batch), vec![(ChatKind::User, "start over".into())]);
    }

    #[test]
    fn claude_session_records_fill_the_thread_info() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"user","uuid":"u1","gitBranch":"main","message":{"role":"user","content":"hello"},"origin":{"kind":"human"}}),
                serde_json::json!({"type":"ai-title","aiTitle":"Greeting"}),
                serde_json::json!({"type":"custom-title","customTitle":"My title"}),
                serde_json::json!({"type":"pr-link","prNumber":178,"prUrl":"https://github.com/o/r/pull/178","prRepository":"o/r"}),
                serde_json::json!({"type":"derived-from","v":1,"sessions":[{"type":"claude_code_session","id":"abc","via":"fork"}]}),
                serde_json::json!({"type":"queue-operation","operation":"enqueue","content":"also check the tests"}),
                serde_json::json!({"type":"queue-operation","operation":"enqueue","content":"and the docs"}),
                serde_json::json!({"type":"queue-operation","operation":"remove","content":"also check the tests","reason":"absorbed_mid_turn"}),
                serde_json::json!({"type":"attachment","attachment":{"type":"queued_command","prompt":"also check the tests","source_uuid":"s1","commandMode":"prompt"}}),
                serde_json::json!({"type":"assistant","uuid":"a1","gitBranch":"feature","message":{"role":"assistant","model":"claude-opus-5-5","content":[{"type":"text","text":"ok"}]}}),
                serde_json::json!({"type":"system","subtype":"informational","content":"Compacted while idle","level":"notice"}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let info = batch.info.unwrap();
        assert_eq!(info.title.as_deref(), Some("My title"));
        assert_eq!(info.branch.as_deref(), Some("feature"));
        assert_eq!(info.prs[0].number, 178);
        assert_eq!(info.derived_from[0].via, "fork");
        assert_eq!(info.queued, vec!["and the docs".to_string()]);
        let steer = batch
            .items
            .iter()
            .find(|item| item.id == "steer-s1")
            .unwrap();
        assert_eq!(steer.kind, ChatKind::User);
        assert_eq!(steer.meta.as_ref().unwrap()["kind"], "steer");
        let branch = batch
            .items
            .iter()
            .find(|item| {
                item.meta
                    .as_ref()
                    .is_some_and(|meta| meta["kind"] == "branch")
            })
            .unwrap();
        assert_eq!(branch.text, "Branch changed from main to feature");
        assert!(batch
            .items
            .iter()
            .any(|item| item.text == "Compacted while idle"));
        // A later change sends the info again; nothing else does.
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"queue-operation","operation":"dequeue","content":"and the docs"}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert!(batch.items.is_empty());
        assert!(batch.info.unwrap().queued.is_empty());
        assert!(reader.take_batch().is_none());
    }

    #[test]
    fn a_goal_shows_its_condition_and_a_note_once_met() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"all tests pass"}}),
                serde_json::json!({"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"all tests pass"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert!(batch.items.is_empty());
        let goal = batch.info.unwrap().goal.unwrap();
        assert_eq!(goal.condition, "all tests pass");
        assert!(!goal.met);
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"attachment","attachment":{"type":"goal_status","met":true,"condition":"all tests pass","reason":"42 passed","iterations":3}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.items[0].text, "Goal met after 3 checks");
        assert!(batch.info.unwrap().goal.unwrap().met);
    }

    #[test]
    fn claude_errors_background_commands_images_and_tool_output() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        let png = "iVBORw0KGgo=";
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"e1","isApiErrorMessage":true,"error":"rate_limit","message":{"role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"You've hit your session limit · resets 5pm"}]}}),
                serde_json::json!({"type":"assistant","uuid":"a1","message":{"role":"assistant","model":"claude-opus-5-5","content":[
                    {"type":"tool_use","id":"b1","name":"Bash","input":{"command":"npm run dev","run_in_background":true}},
                    {"type":"tool_use","id":"r1","name":"Read","input":{"file_path":"shot.png"}},
                    {"type":"tool_use","id":"m1","name":"mcp__anbo__browser_open","input":{"url":"https://example.com"}}]}}),
                serde_json::json!({"type":"user","uuid":"u2","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"b1","content":"Command running in background with ID: x1"},
                    {"type":"tool_result","tool_use_id":"r1","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":png}}]},
                    {"type":"tool_result","tool_use_id":"m1","content":"opened tab 3"}]},
                    "toolUseResult":{"stdout":"","stderr":"","interrupted":false,"isImage":false,"backgroundTaskId":"x1"}}),
                serde_json::json!({"type":"assistant","uuid":"a2","message":{"role":"assistant","model":"claude-opus-5-5","content":[
                    {"type":"tool_use","id":"b2","name":"Bash","input":{"command":"ping -n 30 127.0.0.1"}}]}}),
                serde_json::json!({"type":"user","uuid":"u3","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"b2","content":"Command was moved to the background (ID: x2)"}]},
                    "toolUseResult":{"stdout":"","stderr":"","interrupted":false,"isImage":false,"backgroundTaskId":"x2","backgroundedToDeliverMessage":true}}),
                serde_json::json!({"type":"system","uuid":"c1","compactMetadata":{"trigger":"auto","preTokens":369296,"postTokens":35597}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let error = &batch.items[0];
        assert_eq!(error.kind, ChatKind::Note);
        assert_eq!(error.meta.as_ref().unwrap()["kind"], "error");
        assert_eq!(error.meta.as_ref().unwrap()["error"], "rate_limit");
        let item = |id: &str| batch.items.iter().find(|item| item.id == id).unwrap();
        assert_eq!(item("b1").status, Some(ToolStatus::Running));
        assert_eq!(item("b1").meta.as_ref().unwrap()["kind"], "background");
        assert!(item("b1").meta.as_ref().unwrap().get("moved").is_none());
        assert_eq!(item("b2").meta.as_ref().unwrap()["moved"], true);
        assert_eq!(item("b2").status, Some(ToolStatus::Running));
        assert_eq!(item("r1").images.len(), 1);
        let image = anbo_chat_image(item("r1").images[0].clone()).unwrap();
        assert_eq!(image, format!("data:image/png;base64,{png}"));
        assert_eq!(item("m1").detail.as_deref(), Some("opened tab 3"));
        assert!(item("m1").input.as_deref().unwrap().contains("example.com"));
        assert!(batch
            .items
            .iter()
            .any(|item| item.text == "Conversation compacted · 369k → 35k tokens"));
        // The background command ends with its notification.
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"attachment","attachment":{"type":"queued_command","prompt":"<task-notification>\n<task-id>x1</task-id>\n<tool-use-id>b1</tool-use-id>\n<status>completed</status>\n</task-notification>","commandMode":"task-notification"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.items[0].status, Some(ToolStatus::Done));
        // Claude stops the other one itself: no notification follows.
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"a3","message":{"role":"assistant","model":"claude-opus-5-5","content":[
                    {"type":"tool_use","id":"s1","name":"TaskStop","input":{"task_id":"x2"}}]}}),
                serde_json::json!({"type":"user","uuid":"u4","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"s1","content":"Successfully stopped task: x2"}]},
                    "toolUseResult":{"message":"Successfully stopped task: x2","task_id":"x2","task_type":"local_bash","command":"ping -n 30 127.0.0.1"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let stopped = batch.items.iter().find(|item| item.id == "b2").unwrap();
        assert_eq!(stopped.status, Some(ToolStatus::Done));
        assert_eq!(stopped.meta.as_ref().unwrap()["stopped"], true);
    }

    #[test]
    fn a_plan_file_write_shows_as_the_plan() {
        assert!(is_plan_file(r"C:\Users\me\.claude\plans\calm-storm.md"));
        assert!(is_plan_file("/home/me/.claude/plans/calm-storm.md"));
        assert!(!is_plan_file("/home/me/project/plans/calm-storm.md"));
        assert!(!is_plan_file("/home/me/.claude/plans/notes.txt"));
        let meta = claude_tool_meta(
            "Write",
            &serde_json::json!({"file_path": "/home/me/.claude/plans/a.md", "content": "# Plan\n1. Read"}),
        )
        .unwrap();
        assert_eq!(meta["kind"], "plan");
        assert_eq!(meta["plan"], "# Plan\n1. Read");
        let edit = claude_tool_meta(
            "Write",
            &serde_json::json!({"file_path": "/home/me/project/a.md", "content": "x"}),
        )
        .unwrap();
        assert_eq!(edit["kind"], "edit");
    }

    #[test]
    fn the_plan_file_write_result_keeps_the_plan() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        let path = r"C:\Users\me\.claude\plans\calm-storm.md";
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"a1","message":{"role":"assistant",
                    "model":"claude-opus-5-5","content":[{"type":"tool_use","id":"t1",
                    "name":"Write","input":{"file_path": path,"content":"# Plan\n1. Read"}}]}}),
                serde_json::json!({"type":"user","uuid":"u2","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"t1","content":"File created"}]},
                    "toolUseResult":{"type":"create","filePath": path,"content":"# Plan\n1. Read","structuredPatch":[]}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let item = batch.items.iter().find(|item| item.id == "t1").unwrap();
        assert_eq!(item.meta.as_ref().unwrap()["kind"], "plan");
    }

    #[test]
    fn a_proposed_plan_is_kept_whole() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"a1","message":{"role":"assistant",
                "model":"claude-opus-5-5","content":[{"type":"tool_use","id":"t1",
                "name":"ExitPlanMode","input":{"plan":"# Plan\n\n1. Read app.ts\n2. Fix the bug"}}]}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let meta = batch.items[0].meta.as_ref().unwrap();
        assert_eq!(meta["kind"], "plan");
        assert_eq!(meta["plan"], "# Plan\n\n1. Read app.ts\n2. Fix the bug");
    }

    #[test]
    fn the_permission_mode_follows_both_clis() {
        let mut claude = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut claude,
            &[
                serde_json::json!({"type":"permission-mode","permissionMode":"plan","sessionId":"s"}),
                serde_json::json!({"type":"user","uuid":"u1","permissionMode":"acceptEdits",
                    "message":{"role":"user","content":"hi"}}),
            ],
        );
        assert_eq!(
            claude.take_batch().unwrap().mode.as_deref(),
            Some("acceptEdits")
        );
        feed(
            &mut claude,
            &[serde_json::json!({"type":"permission-mode","permissionMode":"rm -rf"})],
        );
        assert!(claude.take_batch().is_none());

        let mut codex = ChatReader::for_agent("codex").unwrap();
        feed(
            &mut codex,
            &[
                serde_json::json!({"type":"turn_context","payload":{"model":"gpt-6-luna",
                "approval_policy":"never","sandbox_policy":{"type":"danger-full-access"}}}),
            ],
        );
        assert_eq!(
            codex.take_batch().unwrap().mode.as_deref(),
            Some("full-access")
        );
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
        assert_eq!(
            first.items[2].tool.as_deref(),
            Some("mcp__anbo__browser_open")
        );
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

    /// A transcript of `turns` prompts, each with a command and its result,
    /// an answer of two parts, and `pad` bytes of tool output.
    fn long_transcript(path: &Path, turns: usize, pad: usize) {
        let mut out = String::new();
        for n in 0..turns {
            for record in [
                serde_json::json!({"type":"user","uuid":format!("u{n}"),"parentUuid":format!("p{n}"),
                    "origin":{"kind":"human"},"message":{"role":"user","content":format!("prompt {n}")}}),
                serde_json::json!({"type":"assistant","uuid":format!("a{n}"),"message":{"content":[
                    {"type":"text","text":format!("one {n}")},{"type":"text","text":format!("two {n}")},
                    {"type":"tool_use","id":format!("t{n}"),"name":"Bash","input":{"command":format!("echo {n}")}}]}}),
                serde_json::json!({"type":"user","uuid":format!("r{n}"),"message":{"content":[
                    {"type":"tool_result","tool_use_id":format!("t{n}"),"is_error":n % 7 == 0,"content":"x".repeat(pad)}]}}),
            ] {
                out.push_str(&record.to_string());
                out.push('\n');
            }
        }
        std::fs::write(path, out).unwrap();
    }

    fn whole_thread(path: &Path) -> Vec<(ChatKind, String, Option<ToolStatus>)> {
        let (start, truncated) = tail_start(path).unwrap();
        let mut reader = ChatReader::for_agent("claude").unwrap();
        reader.truncated = truncated;
        Follower::starting_at(start)
            .read(path, None, &mut reader)
            .unwrap();
        let batch = reader.take_batch().unwrap();
        let (mut items, mut more) = (batch.items, batch.truncated);
        let mut pages = 0;
        while more {
            let before = items[0].pos.expect("a transcript's items have a place");
            let page = earlier_page(path, "claude", before).unwrap();
            assert!(page.before < before, "a page always goes further back");
            assert!(page.items.len() <= PAGE_ITEMS + 4);
            more = page.more;
            items = page.items.into_iter().chain(items).collect();
            pages += 1;
            assert!(pages < 100);
        }
        let mut ids: Vec<_> = items.iter().map(|item| item.id.clone()).collect();
        ids.sort();
        let count = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), count, "no id comes twice");
        items
            .into_iter()
            .map(|item| (item.kind, item.text, item.status))
            .collect()
    }

    #[test]
    fn earlier_pages_reach_the_start_with_nothing_missing_or_twice() {
        let dir = tempfile::tempdir().unwrap();
        // Small records: the item limit cuts. Large ones: the byte limit does.
        for (turns, pad) in [(500, 10), (90, 300 * 1024)] {
            let path = dir.path().join(format!("{turns}.jsonl"));
            long_transcript(&path, turns, pad);
            let items = whole_thread(&path);
            let expected: Vec<_> = (0..turns)
                .flat_map(|n| {
                    let status = if n % 7 == 0 {
                        ToolStatus::Error
                    } else {
                        ToolStatus::Done
                    };
                    [
                        (ChatKind::User, format!("prompt {n}"), None),
                        (ChatKind::Assistant, format!("one {n}"), None),
                        (ChatKind::Assistant, format!("two {n}"), None),
                        (ChatKind::Tool, format!("echo {n}"), Some(status)),
                    ]
                })
                .collect();
            assert_eq!(items, expected, "{turns} turns");
        }
    }

    #[test]
    fn a_page_leaves_nothing_running_and_a_short_file_has_no_more() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("open.jsonl");
        let call = serde_json::json!({"type":"assistant","uuid":"a","message":{"content":[
            {"type":"tool_use","id":"t","name":"Bash","input":{"command":"sleep"}}]}});
        std::fs::write(&path, format!("{call}\n")).unwrap();
        let page = earlier_page(&path, "claude", u64::MAX).unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].status, Some(ToolStatus::Done));
        assert!(!page.more);
        let none = earlier_page(&path, "claude", 0).unwrap();
        assert!(none.items.is_empty() && !none.more);
        assert!(earlier_page(&path, "opencode", 0).is_err());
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
                "{:?}{}{}",
                item.kind,
                item.status.map(|s| format!("/{s:?}")).unwrap_or_default(),
                item.meta
                    .as_ref()
                    .and_then(|meta| meta.get("kind"))
                    .and_then(Value::as_str)
                    .map(|kind| format!("+{kind}"))
                    .unwrap_or_default()
            );
            *counts.entry(key).or_insert(0) += 1;
        }
        println!("model {:?}, effort {:?}", batch.model, batch.effort);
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
    #[test]
    fn claude_rows_carry_diffs_outputs_subagents_tasks_and_questions() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"a1","message":{"model":"claude-opus-5-5","content":[
                    {"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"src/a.rs",
                        "old_string":"one\ntwo\nthree","new_string":"one\n2\nthree"}},
                    {"type":"tool_use","id":"t2","name":"Bash","input":{"command":"cargo test"}},
                    {"type":"tool_use","id":"t3","name":"Agent","input":{"description":"Find the bug","subagent_type":"Explore","prompt":"look"}},
                    {"type":"tool_use","id":"t4","name":"TodoWrite","input":{"todos":[
                        {"content":"Read","status":"completed"},{"content":"Fix","status":"in_progress"}]}},
                    {"type":"tool_use","id":"t5","name":"AskUserQuestion","input":{"questions":[
                        {"question":"Tea or coffee?","header":"Drink","multiSelect":false,
                         "options":[{"label":"Tea","description":"Hot"},{"label":"Coffee"}]}]}}
                ]}}),
                serde_json::json!({"type":"user","uuid":"u1","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"t1","content":"ok"}]},
                    "toolUseResult":{"filePath":"src/a.rs","structuredPatch":[
                        {"oldStart":1,"oldLines":3,"newStart":1,"newLines":3,"lines":[" one","-two","+2"," three"]}]}}),
                serde_json::json!({"type":"user","uuid":"u2","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"t2","content":"test result: ok"}]}}),
                serde_json::json!({"type":"user","uuid":"u3","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"t3","content":[{"type":"text","text":"found"}]}]},
                    "toolUseResult":{"agentId":"abc","totalDurationMs":1200,"totalToolUseCount":4,"totalTokens":900}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.model.as_deref(), Some("claude-opus-5-5"));
        let item = |id: &str| batch.items.iter().find(|item| item.id == id).unwrap();
        let edit = item("t1").meta.as_ref().unwrap();
        assert_eq!(edit["kind"], "edit");
        assert_eq!(
            (edit["added"].as_u64(), edit["removed"].as_u64()),
            (Some(1), Some(1))
        );
        assert_eq!(edit["lines"].as_array().unwrap().len(), 4);
        assert_eq!(item("t2").detail.as_deref(), Some("test result: ok"));
        let agent = item("t3").meta.as_ref().unwrap();
        assert_eq!(agent["description"], "Find the bug");
        assert_eq!(agent["agentId"], "abc");
        assert_eq!(agent["toolUses"], 4);
        assert_eq!(item("t3").detail, None);
        let todos = item("t4").meta.as_ref().unwrap();
        assert_eq!(todos["todos"][1]["status"], "in_progress");
        let question = item("t5").meta.as_ref().unwrap();
        assert_eq!(question["questions"][0]["options"][0]["label"], "Tea");
        assert_eq!(item("t5").status, Some(ToolStatus::Running));
    }

    #[test]
    fn claude_task_tools_build_one_task_list() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        let call = |id: &str, name: &str, input: Value| {
            serde_json::json!({"type":"assistant","uuid":format!("a-{id}"),"message":{"content":[
                {"type":"tool_use","id":id,"name":name,"input":input}]}})
        };
        let result = |id: &str, result: Value| {
            serde_json::json!({"type":"user","uuid":format!("u-{id}"),"message":{"role":"user","content":[
                {"type":"tool_result","tool_use_id":id,"content":"ok"}]},"toolUseResult":result})
        };
        feed(
            &mut reader,
            &[
                call(
                    "c1",
                    "TaskCreate",
                    serde_json::json!({"subject":"Count pages","description":"d","activeForm":"Counting"}),
                ),
                result(
                    "c1",
                    serde_json::json!({"task":{"id":"1","subject":"Count pages"}}),
                ),
                call(
                    "c2",
                    "TaskCreate",
                    serde_json::json!({"subject":"Report","description":"d"}),
                ),
                result(
                    "c2",
                    serde_json::json!({"task":{"id":"2","subject":"Report"}}),
                ),
                call(
                    "c3",
                    "TaskUpdate",
                    serde_json::json!({"taskId":"1","status":"in_progress"}),
                ),
                call(
                    "c4",
                    "TaskUpdate",
                    serde_json::json!({"taskId":"1","status":"completed"}),
                ),
                call(
                    "c5",
                    "TaskUpdate",
                    serde_json::json!({"taskId":"7","status":"in_progress","subject":"Older"}),
                ),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let last = batch
            .items
            .iter()
            .rev()
            .find(|item| item.id == "c5")
            .unwrap();
        let todos = &last.meta.as_ref().unwrap()["todos"];
        assert_eq!(last.meta.as_ref().unwrap()["kind"], "todos");
        assert_eq!(todos[0]["text"], "Count pages");
        assert_eq!(todos[0]["status"], "completed");
        assert_eq!(todos[1]["status"], "pending");
        assert_eq!(todos[2]["text"], "Older");
        assert_eq!(todos.as_array().unwrap().len(), 3);
        let created = batch.items.iter().find(|item| item.id == "c2").unwrap();
        assert_eq!(
            created.meta.as_ref().unwrap()["todos"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn a_background_subagent_finishes_with_its_notification() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"a1","message":{"content":[
                    {"type":"tool_use","id":"t1","name":"Agent","input":{"description":"Count pages","subagent_type":"Explore","prompt":"p"}}]}}),
                serde_json::json!({"type":"user","uuid":"u1","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"t1","content":"launched"}]},
                    "toolUseResult":{"isAsync":true,"status":"async_launched","agentId":"ag1"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        let item = batch.items.iter().find(|item| item.id == "t1").unwrap();
        assert_eq!(item.status, Some(ToolStatus::Running));
        assert_eq!(item.meta.as_ref().unwrap()["background"], true);
        assert_eq!(item.meta.as_ref().unwrap()["agentId"], "ag1");
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"user","uuid":"u2","origin":{"kind":"task-notification"},
                "message":{"role":"user","content":"<task-notification>\n<task-id>ag1</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n<usage><subagent_tokens>2743</subagent_tokens><tool_uses>3</tool_uses><duration_ms>6674</duration_ms></usage>\n</task-notification>"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.items.len(), 1, "only the subagent row changes");
        let item = &batch.items[0];
        assert_eq!(item.status, Some(ToolStatus::Done));
        let meta = item.meta.as_ref().unwrap();
        assert_eq!(
            (
                meta["durationMs"].as_u64(),
                meta["toolUses"].as_u64(),
                meta["tokens"].as_u64()
            ),
            (Some(6674), Some(3), Some(2743))
        );
    }

    #[test]
    fn a_stopped_turn_is_marked_for_both_clis() {
        let mut claude = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut claude,
            &[
                serde_json::json!({"type":"user","uuid":"u1","origin":{"kind":"human"},"message":{"role":"user","content":"read all"}}),
                serde_json::json!({"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}),
            ],
        );
        let batch = claude.take_batch().unwrap();
        assert_eq!(batch.items.len(), 2);
        assert_eq!(batch.items[1].kind, ChatKind::Note);
        assert_eq!(batch.items[1].meta.as_ref().unwrap()["kind"], "stopped");

        let mut codex = ChatReader::for_agent("codex").unwrap();
        feed(
            &mut codex,
            &[
                serde_json::json!({"type":"event_msg","payload":{"type":"turn_aborted","reason":"interrupted"}}),
            ],
        );
        let batch = codex.take_batch().unwrap();
        assert_eq!(batch.items[0].meta.as_ref().unwrap()["kind"], "stopped");
    }

    #[test]
    fn a_model_or_effort_switch_shows_before_the_next_answer() {
        let mut reader = ChatReader::for_agent("claude").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"assistant","uuid":"a1","message":{"model":"claude-opus-5-5","content":[{"type":"text","text":"Hi"}]}}),
                serde_json::json!({"type":"user","uuid":"u1","message":{"role":"user","content":"<local-command-stdout>Set effort level to high (saved as your default for new sessions): Comprehensive</local-command-stdout>"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(batch.effort.as_deref(), Some("high"));
        assert_eq!(batch.items.last().unwrap().text, "Effort: high");

        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"user","uuid":"u2","message":{"role":"user","content":"<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>"}}),
                serde_json::json!({"type":"user","uuid":"u3","message":{"role":"user","content":"<local-command-stdout>Set model to \u{1b}[1m`Sonnet 5.5`\u{1b}[22m and saved as your default for new sessions</local-command-stdout>"}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.model.as_deref(), Some("Sonnet 5.5"));
        // The old effort belonged to the old model; the status line names the new one.
        assert_eq!(batch.effort.as_deref(), Some(""));
        let texts: Vec<&str> = batch.items.iter().map(|item| item.text.as_str()).collect();
        assert_eq!(texts, ["/model sonnet", "Model: Sonnet 5.5"]);

        assert_eq!(
            model_display_name("`Default (Opus 5.5)` and saved"),
            "Opus 5.5"
        );
        assert_eq!(model_display_name("Haiku 5.5"), "Haiku 5.5");
    }

    #[test]
    fn an_edit_before_its_result_counts_only_the_changed_lines() {
        assert_eq!(
            changed_lines("a\nb\nc", "a\nB\nc"),
            vec!["-b".to_string(), "+B".to_string()]
        );
        assert_eq!(changed_lines("same", "same"), Vec::<String>::new());
        assert_eq!(changed_lines("", "new"), vec!["+new".to_string()]);
    }

    #[test]
    fn codex_rows_carry_model_effort_patches_plans_and_output() {
        let mut reader = ChatReader::for_agent("codex").unwrap();
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"turn_context","payload":{"model":"gpt-6-luna","effort":"high"}}),
                serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call","call_id":"c1",
                    "name":"apply_patch","input":"*** Begin Patch\n*** Update File: src/x.ts\n@@\n-old\n+new\n+more\n*** End Patch"}}),
                serde_json::json!({"type":"response_item","payload":{"type":"function_call","call_id":"c2",
                    "name":"update_plan","arguments":"{\"plan\":[{\"step\":\"Read\",\"status\":\"completed\"}]}"}}),
                serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call","call_id":"c3",
                    "name":"exec","input":"ls"}}),
                serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c3",
                    "output":[{"type":"text","text":"a.txt"}]}}),
            ],
        );
        let batch = reader.take_batch().unwrap();
        assert_eq!(batch.model.as_deref(), Some("gpt-6-luna"));
        assert_eq!(batch.effort.as_deref(), Some("high"));
        let item = |id: &str| batch.items.iter().find(|item| item.id == id).unwrap();
        let patch = item("c1").meta.as_ref().unwrap();
        assert_eq!(item("c1").text, "src/x.ts");
        assert_eq!(
            (patch["added"].as_u64(), patch["removed"].as_u64()),
            (Some(2), Some(1))
        );
        assert_eq!(
            item("c2").meta.as_ref().unwrap()["todos"][0]["text"],
            "Read"
        );
        assert_eq!(item("c3").detail.as_deref(), Some("a.txt"));
        // A later context change alone still makes a batch.
        feed(
            &mut reader,
            &[
                serde_json::json!({"type":"turn_context","payload":{"model":"gpt-6-luna","effort":"low"}}),
            ],
        );
        let next = reader.take_batch().unwrap();
        assert!(next.items.is_empty());
        assert_eq!(next.effort.as_deref(), Some("low"));
        assert!(reader.take_batch().is_none());
    }

    #[test]
    fn a_subagent_reader_keeps_side_chain_records_and_finds_its_file() {
        let record = serde_json::json!({"type":"assistant","uuid":"s1","isSidechain":true,
            "message":{"content":[{"type":"text","text":"from the subagent"}]}});
        let mut main = ChatReader::for_agent("claude").unwrap();
        feed(&mut main, std::slice::from_ref(&record));
        assert!(main.take_batch().unwrap().items.is_empty());
        let mut sub = ChatReader::for_subagent();
        feed(&mut sub, &[record]);
        assert_eq!(sub.take_batch().unwrap().items[0].text, "from the subagent");

        let root = std::env::temp_dir().join(format!("anbo-subchat-{}", std::process::id()));
        let folder = root.join("session").join("subagents");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(
            folder.join("agent-x.meta.json"),
            r#"{"toolUseId": "toolu_9", "finished": true}"#,
        )
        .unwrap();
        std::fs::write(folder.join("agent-x.jsonl"), "").unwrap();
        let main_path = root.join("session.jsonl");
        assert_eq!(
            subagent_transcript(&main_path, "toolu_9"),
            Some(folder.join("agent-x.jsonl"))
        );
        assert_eq!(subagent_transcript(&main_path, "toolu_1"), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_pasted_file_keeps_a_plain_name() {
        assert_eq!(percent_decode("shot%20one.png"), "shot one.png");
        assert_eq!(
            safe_file_name(&percent_decode("shot%20one.png")),
            "shot_one.png"
        );
        assert_eq!(safe_file_name("..\\..\\evil.exe"), "evil.exe");
        assert_eq!(safe_file_name("../"), "pasted");
        assert!(safe_file_name(&"a".repeat(300)).len() <= 80);
    }
}
