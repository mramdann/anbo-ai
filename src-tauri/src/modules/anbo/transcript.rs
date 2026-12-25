//! Agent transcripts: where a CLI keeps the log of one session, a reader that
//! follows that log from the last byte it read, and the usage meter built on
//! it (tokens, the context the last request filled, and the plan limits a CLI
//! writes down).
//!
//! Nothing here polls. A watch reads the file once, then only what the CLI
//! appends, when the file system says it changed.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Digest;
use tauri::{ipc::Channel, Manager};

use crate::modules::{
    pty::PtyState,
    workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry},
};

const CHUNK: usize = 1024 * 1024;
/// A record longer than this is skipped whole (Claude writes pasted images
/// inline); usage records are a few KB.
pub(super) const LINE_LIMIT: usize = 8 * 1024 * 1024;
/// The first read of an old transcript runs at about 20 MB/s and one at a time,
/// so resuming a workspace with long sessions does not crowd the disk.
const FIRST_SCAN_PAUSE: Duration = Duration::from_millis(50);
const MAX_WATCHES: usize = 64;
/// One Claude response is written as several records that repeat its usage.
/// Records of other responses can sit between them (parallel tool calls), so
/// the last few response ids are remembered, not only the last one.
const RECENT_RESPONSES: usize = 64;

static FIRST_SCAN: Mutex<()> = Mutex::new(());

/// Receives the complete lines a [`Follower`] reads.
pub(crate) trait LineSink {
    /// The file was rewritten from the start: forget what was read.
    fn reset(&mut self);
    /// Where in the file the next [`LineSink::line`] begins.
    fn at(&mut self, _offset: u64) {}
    fn line(&mut self, line: &[u8]);
}

/// Reads a growing JSON-lines file from where it stopped last time.
#[derive(Default)]
pub(crate) struct Follower {
    offset: u64,
    /// The start of a record whose newline was not written yet.
    pending: Vec<u8>,
    /// Inside a record longer than [`LINE_LIMIT`]: drop bytes up to its end.
    discarding: bool,
}

impl Follower {
    /// A follower that goes on from `offset`, the end of a complete record.
    pub(crate) fn starting_at(offset: u64) -> Self {
        Self {
            offset,
            ..Self::default()
        }
    }

    /// Where the next read should start to see whole records only: before a
    /// record whose newline was not written yet.
    pub(crate) fn complete_offset(&self) -> u64 {
        self.offset - self.pending.len() as u64
    }

    /// Hands every complete line appended since the last call to `sink`.
    /// `pause` is slept between chunks of a long read.
    pub(crate) fn read(
        &mut self,
        path: &Path,
        pause: Option<Duration>,
        sink: &mut dyn LineSink,
    ) -> std::io::Result<()> {
        let mut file = std::fs::File::open(path)?;
        let len = file.metadata()?.len();
        if len < self.offset {
            *self = Self::default();
            sink.reset();
        }
        if len == self.offset {
            return Ok(());
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut buffer = vec![0u8; CHUNK.min((len - self.offset) as usize)];
        let mut remaining = len - self.offset;
        while remaining > 0 {
            let want = buffer.len().min(remaining as usize);
            let got = file.read(&mut buffer[..want])?;
            if got == 0 {
                break;
            }
            remaining -= got as u64;
            self.offset += got as u64;
            self.feed(&buffer[..got], sink);
            if remaining > 0 {
                if let Some(pause) = pause {
                    std::thread::sleep(pause);
                }
            }
        }
        Ok(())
    }

    fn feed(&mut self, mut bytes: &[u8], sink: &mut dyn LineSink) {
        let fed = self.offset;
        while let Some(end) = bytes.iter().position(|byte| *byte == b'\n') {
            let head = &bytes[..end];
            sink.at(fed.saturating_sub((bytes.len() + self.pending.len()) as u64));
            if self.discarding {
                self.discarding = false;
            } else if self.pending.is_empty() {
                sink.line(trim_cr(head));
            } else if self.pending.len() + head.len() > LINE_LIMIT {
                self.pending = Vec::new();
            } else {
                self.pending.extend_from_slice(head);
                let line = std::mem::take(&mut self.pending);
                sink.line(trim_cr(&line));
            }
            bytes = &bytes[end + 1..];
        }
        if self.discarding || bytes.is_empty() {
            return;
        }
        if self.pending.len() + bytes.len() > LINE_LIMIT {
            self.pending = Vec::new();
            self.discarding = true;
        } else {
            self.pending.extend_from_slice(bytes);
        }
    }
}

fn trim_cr(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\r").unwrap_or(line)
}

pub(crate) fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// The transcript of `session_id`, only inside the CLI's own session folder.
pub(crate) fn transcript_path(
    agent: &str,
    cwd: &Path,
    session_id: &str,
    account: Option<&Path>,
) -> Option<PathBuf> {
    let cwd = cwd.to_string_lossy();
    match agent {
        "claude" => {
            if !super::resume::is_uuid(session_id) {
                return None;
            }
            let root = std::fs::canonicalize(super::resume::claude_projects_in(account)).ok()?;
            let path = root
                .join(super::resume::encode_claude_cwd(&cwd))
                .join(format!("{session_id}.jsonl"));
            let real = std::fs::canonicalize(path).ok()?;
            (real.starts_with(&root) && real.is_file()).then_some(real)
        }
        "codex" => super::resume::exact_codex_rollout_in(
            &super::resume::codex_sessions_in(account),
            &cwd,
            session_id,
        ),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    /// Input the model read fresh (not from the prompt cache).
    pub(crate) input: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write: u64,
    /// The part of `cache_write` kept for an hour, which Anthropic bills
    /// higher than the five-minute writes.
    pub(crate) cache_write_long: u64,
    pub(crate) output: u64,
}

impl Tokens {
    /// Whether every figure is at least `other`'s: a running total that
    /// only grew.
    pub(crate) fn covers(&self, other: Tokens) -> bool {
        self.input >= other.input
            && self.cache_read >= other.cache_read
            && self.cache_write >= other.cache_write
            && self.cache_write_long >= other.cache_write_long
            && self.output >= other.output
    }

    pub(crate) fn minus(mut self, other: Tokens) -> Tokens {
        self.sub(other);
        self
    }

    pub(crate) fn add(&mut self, other: Tokens) {
        self.input += other.input;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.cache_write_long += other.cache_write_long;
        self.output += other.output;
    }

    fn sub(&mut self, other: Tokens) {
        self.input = self.input.saturating_sub(other.input);
        self.cache_read = self.cache_read.saturating_sub(other.cache_read);
        self.cache_write = self.cache_write.saturating_sub(other.cache_write);
        self.cache_write_long = self.cache_write_long.saturating_sub(other.cache_write_long);
        self.output = self.output.saturating_sub(other.output);
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    model: String,
    tokens: Tokens,
    requests: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanLimit {
    window_minutes: u64,
    used_percent: f64,
    /// Unix seconds.
    resets_at: Option<i64>,
    /// What the limit is of, when it is no window of time: Antigravity
    /// keeps one quota per family of models ("Gemini", "Claude").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

/// What one session used so far.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    models: Vec<ModelUsage>,
    /// The model of the last request.
    model: Option<String>,
    /// Input tokens of the last request: how full the context is.
    context_tokens: u64,
    /// Known only when the CLI writes it down (Codex does).
    context_window: Option<u64>,
    limits: Vec<PlanLimit>,
    plan: Option<String>,
    /// When the CLI last reported the limits, in Unix milliseconds.
    limits_at: Option<u64>,
    /// Claude's effort level, from the statusline tap.
    effort: Option<String>,
    /// The model Claude's status line names now: after a switch or a resume
    /// it is right before the next request names it.
    live_model: Option<String>,
    /// What the CLI itself says the session cost, in USD (OpenCode).
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_usd: Option<f64>,
}

pub(crate) fn count(value: &Value) -> u64 {
    value.as_u64().unwrap_or(0)
}

#[derive(Default)]
pub(crate) struct ClaudeUsage {
    by_model: BTreeMap<String, ModelUsage>,
    recent: VecDeque<(String, String, Tokens)>,
    model: Option<String>,
    context_tokens: u64,
    /// From the statusline tap: Claude Code writes its plan limits nowhere
    /// else.
    limits: Vec<PlanLimit>,
    limits_at: Option<u64>,
    /// The effort level, the model and when the tap last wrote, also from
    /// the tap.
    effort: Option<String>,
    live_model: Option<String>,
    tapped_at: Option<u64>,
    /// When the main chain last answered, in ms. The statusline runs after
    /// every answer, so a tap older than this has stopped: its model and
    /// effort are left out rather than shown as current.
    replied_at: Option<u64>,
}

/// How far a tap may trail the last answer before it counts as stopped.
const TAP_STALE_MS: u64 = 120_000;

/// What `anbo-browser statusline-tap` writes for one session.
#[derive(Deserialize)]
struct TappedLimits {
    limits: Vec<PlanLimit>,
    at: u64,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

impl ClaudeUsage {
    fn entry(&mut self, model: &str) -> &mut ModelUsage {
        self.by_model
            .entry(model.to_string())
            .or_insert_with(|| ModelUsage {
                model: model.to_string(),
                ..ModelUsage::default()
            })
    }

    fn snapshot(&self) -> AgentUsage {
        let stale = matches!(
            (self.replied_at, self.tapped_at),
            (Some(replied), Some(tapped)) if replied > tapped.saturating_add(TAP_STALE_MS)
        );
        AgentUsage {
            models: self.by_model.values().cloned().collect(),
            model: self.model.clone(),
            context_tokens: self.context_tokens,
            limits: self.limits.clone(),
            limits_at: self.limits_at,
            effort: if stale { None } else { self.effort.clone() },
            live_model: if stale { None } else { self.live_model.clone() },
            ..AgentUsage::default()
        }
    }

    fn read_limits(&mut self, path: &Path) {
        let Ok(file) = std::fs::File::open(path) else {
            return;
        };
        let mut bytes = Vec::new();
        if file.take(16 * 1024).read_to_end(&mut bytes).is_err() {
            return;
        }
        let Ok(tapped) = serde_json::from_slice::<TappedLimits>(&bytes) else {
            return;
        };
        if self.tapped_at.is_some_and(|at| tapped.at < at) {
            return;
        }
        self.tapped_at = Some(tapped.at);
        if let Some(effort) = tapped.effort.filter(|level| {
            !level.is_empty()
                && level.len() <= 16
                && level.chars().all(|c| c.is_ascii_alphanumeric())
        }) {
            self.effort = Some(effort);
        }
        if let Some(model) = tapped.model.filter(|model| {
            !model.is_empty()
                && model.len() <= 80
                && model
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.[]".contains(c))
        }) {
            self.live_model = Some(model);
        }
        // A tap with only a model or an effort leaves the limits as they are.
        if !tapped.limits.is_empty()
            && tapped.limits.len() <= 4
            && tapped
                .limits
                .iter()
                .all(|limit| (0.0..=1000.0).contains(&limit.used_percent))
        {
            self.limits = tapped.limits;
            self.limits_at = Some(tapped.at);
        }
    }
}

impl LineSink for ClaudeUsage {
    fn reset(&mut self) {
        // The limits and the effort come from the tap, not from the rewritten
        // transcript.
        let limits = std::mem::take(&mut self.limits);
        let limits_at = self.limits_at;
        let effort = self.effort.take();
        let live_model = self.live_model.take();
        let tapped_at = self.tapped_at;
        *self = Self::default();
        self.limits = limits;
        self.limits_at = limits_at;
        self.effort = effort;
        self.live_model = live_model;
        self.tapped_at = tapped_at;
    }

    fn line(&mut self, line: &[u8]) {
        // Unescaped, so text quoted inside a tool result never matches.
        if !contains(line, br#""usage":{"#) || !contains(line, br#""type":"assistant""#) {
            return;
        }
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        if record["type"] != "assistant" {
            return;
        }
        let message = &record["message"];
        let (Some(id), Some(model)) = (message["id"].as_str(), message["model"].as_str()) else {
            return;
        };
        // "<synthetic>" marks messages Claude Code writes itself, not the model.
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
        if let Some(index) = self.recent.iter().position(|(seen, _, _)| seen == id) {
            let (_, old_model, old_tokens) = self.recent[index].clone();
            self.entry(&old_model).tokens.sub(old_tokens);
            self.entry(model).tokens.add(tokens);
            self.recent[index] = (id.to_string(), model.to_string(), tokens);
        } else {
            let entry = self.entry(model);
            entry.tokens.add(tokens);
            entry.requests += 1;
            self.recent
                .push_back((id.to_string(), model.to_string(), tokens));
            if self.recent.len() > RECENT_RESPONSES {
                self.recent.pop_front();
            }
        }
        // A subagent's request says nothing about the main context.
        if record["isSidechain"] != true {
            let at = record
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(super::resume::rfc3339_utc_ms);
            self.replied_at = self.replied_at.max(at);
            self.model = Some(model.to_string());
            self.context_tokens = tokens.input + tokens.cache_read + tokens.cache_write;
        }
    }
}

#[derive(Default)]
pub(crate) struct CodexUsage {
    total: Tokens,
    requests: u32,
    model: Option<String>,
    context_tokens: u64,
    context_window: Option<u64>,
    limits: Vec<PlanLimit>,
    plan: Option<String>,
    limits_at: Option<u64>,
}

pub(crate) fn codex_tokens(value: &Value) -> Tokens {
    let input = count(&value["input_tokens"]);
    let cached = count(&value["cached_input_tokens"]);
    Tokens {
        input: input.saturating_sub(cached),
        cache_read: cached,
        cache_write: count(&value["cache_write_input_tokens"]),
        cache_write_long: 0,
        output: count(&value["output_tokens"]),
    }
}

fn codex_limit(value: &Value) -> Option<PlanLimit> {
    let used_percent = value["used_percent"].as_f64()?;
    if !(0.0..=1000.0).contains(&used_percent) {
        return None;
    }
    Some(PlanLimit {
        window_minutes: value["window_minutes"].as_u64().unwrap_or(0),
        used_percent,
        resets_at: value["resets_at"].as_i64(),
        label: None,
    })
}

impl CodexUsage {
    fn snapshot(&self) -> AgentUsage {
        let model = self.model.clone();
        let models = if self.requests == 0 && self.total == Tokens::default() {
            Vec::new()
        } else {
            // Codex keeps one running total per session, not one per model.
            vec![ModelUsage {
                model: model.clone().unwrap_or_default(),
                tokens: self.total,
                requests: self.requests,
            }]
        };
        AgentUsage {
            models,
            model,
            context_tokens: self.context_tokens,
            context_window: self.context_window,
            limits: self.limits.clone(),
            plan: self.plan.clone(),
            limits_at: self.limits_at,
            // Codex names its effort in the transcript; the thread reads it there.
            effort: None,
            live_model: None,
            cost_usd: None,
        }
    }
}

impl LineSink for CodexUsage {
    fn reset(&mut self) {
        *self = Self::default();
    }

    fn line(&mut self, line: &[u8]) {
        if contains(line, br#""turn_context""#) {
            let Ok(record) = serde_json::from_slice::<Value>(line) else {
                return;
            };
            if record["type"] == "turn_context" {
                if let Some(model) = record["payload"]["model"].as_str() {
                    if !model.is_empty() && model.len() <= 128 {
                        self.model = Some(model.to_string());
                    }
                }
            }
            return;
        }
        if !contains(line, br#""token_count""#) {
            return;
        }
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let payload = &record["payload"];
        if record["type"] != "event_msg" || payload["type"] != "token_count" {
            return;
        }
        let info = &payload["info"];
        if info.is_object() {
            self.total = codex_tokens(&info["total_token_usage"]);
            self.requests += 1;
            let last = &info["last_token_usage"];
            self.context_tokens = count(&last["input_tokens"]);
            if let Some(window) = info["model_context_window"].as_u64() {
                self.context_window = Some(window);
            }
        }
        let limits = &payload["rate_limits"];
        let found: Vec<PlanLimit> = [&limits["primary"], &limits["secondary"]]
            .into_iter()
            .filter_map(codex_limit)
            .collect();
        if !found.is_empty() {
            self.limits = found;
            self.limits_at = record["timestamp"]
                .as_str()
                .filter(|at| at.len() <= 40)
                .and_then(super::resume::rfc3339_utc_ms);
            if let Some(plan) = limits["plan_type"].as_str() {
                if plan.len() <= 40 {
                    self.plan = Some(plan.to_string());
                }
            }
        }
    }
}

/// A count OpenCode or Antigravity wrote, as a number or as a string.
fn loose_count(value: &Value) -> u64 {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        .unwrap_or(0)
}

/// What an OpenCode session used, from `opencode export`: tokens and the
/// cost OpenCode reckons per model, and how full the last request was.
/// OpenCode 2 writes a message's fields on it, 1.x under `info`.
pub(crate) fn opencode_usage(export: &Value) -> AgentUsage {
    let mut by_model: BTreeMap<String, ModelUsage> = BTreeMap::new();
    let mut usage = AgentUsage::default();
    let mut cost = 0.0;
    for message in export["messages"].as_array().into_iter().flatten() {
        let info = if message["info"].is_object() {
            &message["info"]
        } else {
            message
        };
        if info["role"] != "assistant" && info["type"] != "assistant" {
            continue;
        }
        let tokens = &info["tokens"];
        let used = Tokens {
            input: loose_count(&tokens["input"]),
            cache_read: loose_count(&tokens["cache"]["read"]),
            cache_write: loose_count(&tokens["cache"]["write"]),
            cache_write_long: 0,
            // Reasoning is billed as output, as Claude's thinking is.
            output: loose_count(&tokens["output"]) + loose_count(&tokens["reasoning"]),
        };
        if used == Tokens::default() {
            continue;
        }
        let model = info["model"]["id"]
            .as_str()
            .or_else(|| info["modelID"].as_str())
            .unwrap_or("")
            .to_string();
        let entry = by_model.entry(model.clone()).or_insert_with(|| ModelUsage {
            model: model.clone(),
            ..ModelUsage::default()
        });
        entry.tokens.add(used);
        entry.requests += 1;
        cost += info["cost"].as_f64().unwrap_or(0.0);
        usage.context_tokens = used.input + used.cache_read + used.cache_write;
        usage.model = (!model.is_empty()).then_some(model);
    }
    usage.models = by_model.into_values().collect();
    // The session's own total also counts what made its title.
    let total = export["info"]["cost"].as_f64().unwrap_or(cost);
    usage.cost_usd = (!usage.models.is_empty()).then_some(total);
    usage
}

/// What an Antigravity conversation used, from its steps, and the plan's
/// quotas from the server's user status, when asked (`status`, read at
/// `now_ms`). Its models go by code names; the status names them.
pub(crate) fn antigravity_usage(steps: &Value, status: Option<&Value>, now_ms: u64) -> AgentUsage {
    let configs = status
        .and_then(|status| status.pointer("/userStatus/cascadeModelConfigData/clientModelConfigs"))
        .and_then(Value::as_array);
    let label_of = |code: &str| -> String {
        configs
            .into_iter()
            .flatten()
            .find(|config| {
                config
                    .pointer("/modelOrAlias/model")
                    .and_then(Value::as_str)
                    == Some(code)
            })
            .and_then(|config| config["label"].as_str())
            .unwrap_or(code)
            .to_string()
    };
    let mut by_model: BTreeMap<String, ModelUsage> = BTreeMap::new();
    let mut usage = AgentUsage::default();
    for step in steps["steps"].as_array().into_iter().flatten() {
        let Some(counted) = step.pointer("/metadata/modelUsage") else {
            continue;
        };
        let cached =
            loose_count(&counted["cacheReadTokens"]) + loose_count(&counted["cachedInputTokens"]);
        let used = Tokens {
            input: loose_count(&counted["inputTokens"]).saturating_sub(cached),
            cache_read: cached,
            cache_write: 0,
            cache_write_long: 0,
            output: loose_count(&counted["outputTokens"]),
        };
        if used == Tokens::default() {
            continue;
        }
        let model = label_of(counted["model"].as_str().unwrap_or(""));
        let entry = by_model.entry(model.clone()).or_insert_with(|| ModelUsage {
            model: model.clone(),
            ..ModelUsage::default()
        });
        entry.tokens.add(used);
        entry.requests += 1;
        usage.context_tokens = used.input + used.cache_read;
        usage.model = (!model.is_empty()).then_some(model);
    }
    usage.models = by_model.into_values().collect();
    if let Some(status) = status {
        // Models share a quota: one bar per pool, named by its family.
        let mut pools: Vec<(String, PlanLimit)> = Vec::new();
        for config in configs.into_iter().flatten() {
            let quota = &config["quotaInfo"];
            let Some(reset) = quota["resetTime"].as_str() else {
                continue;
            };
            // A field at zero is left out of the answer: none left.
            let left = quota["remainingFraction"]
                .as_f64()
                .unwrap_or(0.0)
                .clamp(0.0, 1.0);
            let key = format!("{left}@{reset}");
            if pools.iter().any(|(seen, _)| *seen == key) {
                continue;
            }
            let label = config["label"].as_str().unwrap_or("");
            let family = label.split_whitespace().next().unwrap_or(label);
            pools.push((
                key,
                PlanLimit {
                    window_minutes: 0,
                    used_percent: (1.0 - left) * 100.0,
                    resets_at: super::resume::rfc3339_utc_ms(reset).map(|ms| (ms / 1000) as i64),
                    label: Some(family.chars().take(24).collect()),
                },
            ));
        }
        usage.limits = pools.into_iter().map(|(_, limit)| limit).collect();
        usage.plan = status
            .pointer("/userStatus/userTier/name")
            .and_then(Value::as_str)
            .filter(|name| name.len() <= 40)
            .map(str::to_string);
        usage.limits_at = (!usage.limits.is_empty()).then_some(now_ms);
    }
    usage
}

pub(crate) enum UsageReader {
    Claude(ClaudeUsage),
    Codex(CodexUsage),
}

impl UsageReader {
    pub(crate) fn for_agent(agent: &str) -> Option<Self> {
        match agent {
            "claude" => Some(Self::Claude(ClaudeUsage::default())),
            "codex" => Some(Self::Codex(CodexUsage::default())),
            _ => None,
        }
    }

    pub(crate) fn snapshot(&self) -> AgentUsage {
        match self {
            Self::Claude(reader) => reader.snapshot(),
            Self::Codex(reader) => reader.snapshot(),
        }
    }

    fn sink(&mut self) -> &mut dyn LineSink {
        match self {
            Self::Claude(reader) => reader,
            Self::Codex(reader) => reader,
        }
    }
}

struct UsageWatch {
    follower: Follower,
    reader: UsageReader,
    last_sent: Option<AgentUsage>,
    /// The statusline tap's file for this session (Claude only).
    limits_path: Option<PathBuf>,
}

impl UsageWatch {
    fn read(&mut self, path: &Path, pause: Option<Duration>) -> std::io::Result<()> {
        self.follower.read(path, pause, self.reader.sink())
    }

    fn read_limits(&mut self) {
        if let (Some(path), UsageReader::Claude(reader)) = (&self.limits_path, &mut self.reader) {
            reader.read_limits(path);
        }
    }

    /// The snapshot, when it differs from the one sent last.
    fn changed(&mut self) -> Option<AgentUsage> {
        let snapshot = self.reader.snapshot();
        if self.last_sent.as_ref() == Some(&snapshot) {
            return None;
        }
        self.last_sent = Some(snapshot.clone());
        Some(snapshot)
    }
}

struct Subscription {
    pty_id: u32,
    _watcher: Option<RecommendedWatcher>,
    /// Ends a database-kept session's worker with the subscription.
    _stop: Option<StopFlag>,
}

/// Set when its subscription goes: the worker it was given to then ends.
struct StopFlag(Arc<std::sync::atomic::AtomicBool>);

impl Drop for StopFlag {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }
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
pub fn anbo_unwatch_agent_usage(key: String) {
    WATCHES.lock().unwrap().remove(&key);
}

/// Follows one agent session's transcript and sends its usage whenever it
/// changes, starting with what the session used before the watch.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn anbo_watch_agent_usage(
    app: tauri::AppHandle,
    key: String,
    pty_id: u32,
    cwd: String,
    agent: String,
    session_id: String,
    account_dir: Option<String>,
    on_change: Channel<AgentUsage>,
) -> Result<(), String> {
    if key.is_empty() || key.len() > 128 {
        return Err("invalid subscription key".into());
    }
    if matches!(agent.as_str(), "opencode" | "antigravity") {
        return watch_database_usage(app, key, pty_id, cwd, agent, session_id, on_change).await;
    }
    let reader = UsageReader::for_agent(&agent).ok_or("no usage reader for this agent")?;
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
        let limits_dir = (agent == "claude")
            .then(|| claude_limits_dir(&app))
            .flatten();
        let limits_path = limits_dir
            .as_ref()
            .map(|dir| dir.join(format!("{session_id}.json")));
        let watch = Arc::new(Mutex::new(UsageWatch {
            follower: Follower::default(),
            reader,
            last_sent: None,
            limits_path: limits_path.clone(),
        }));
        // Watch before the first read, so nothing appended meanwhile is lost:
        // an event that arrives during the read waits for the lock, then reads
        // from where the first read stopped.
        let callback_watch = Arc::clone(&watch);
        let callback_path = path.clone();
        let callback_channel = on_change.clone();
        let callback_limits = limits_path
            .as_ref()
            .and_then(|path| path.file_name().map(|name| name.to_os_string()));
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
                let paths = event.as_ref().map(|e| e.paths.as_slice()).unwrap_or(&[]);
                // Compared by file name: the folder of the limits file also
                // holds other sessions' files.
                let tapped = callback_limits.as_ref().is_some_and(|name| {
                    paths
                        .iter()
                        .any(|path| path.file_name() == Some(name.as_os_str()))
                });
                let appended = paths.is_empty()
                    || paths
                        .iter()
                        .any(|path| path.file_name() == callback_path.file_name());
                if !tapped && !appended {
                    return;
                }
                if tapped {
                    watch.read_limits();
                }
                if appended && watch.read(&callback_path, None).is_err() {
                    return;
                }
                if let Some(snapshot) = watch.changed() {
                    let _ = callback_channel.send(snapshot);
                }
            })
            .map_err(|e| e.to_string())?;
        watcher
            .watch(&path, RecursiveMode::NonRecursive)
            .map_err(|e| e.to_string())?;
        if let Some(dir) = &limits_dir {
            // Without the folder only the limits stay unknown.
            let _ = watcher.watch(dir, RecursiveMode::NonRecursive);
        }
        {
            let mut watch = watch.lock().unwrap();
            watch.read_limits();
            {
                let _turn = FIRST_SCAN.lock().unwrap_or_else(|e| e.into_inner());
                watch
                    .read(&path, Some(FIRST_SCAN_PAUSE))
                    .map_err(|e| e.to_string())?;
            }
            let snapshot = watch.reader.snapshot();
            watch.last_sent = Some(snapshot.clone());
            on_change.send(snapshot).map_err(|e| e.to_string())?;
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
                _watcher: Some(watcher),
                _stop: None,
            },
        );
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Where the statusline tap writes Claude's plan limits, one file per session.
/// How often a database-kept session's files are looked at for a change.
const DATABASE_POLL: Duration = Duration::from_secs(2);
/// The least time between two reads of one: an OpenCode export starts a
/// whole program, and usage need not be as fresh as the thread.
const DATABASE_GAP: Duration = Duration::from_secs(6);
/// How often Antigravity's server is asked for the plan's quotas.
const QUOTA_GAP: Duration = Duration::from_secs(60);

/// Usage of an OpenCode or Antigravity session, which keep it in a database:
/// read again whenever the session's files change, at most every few
/// seconds, by a worker that ends with the subscription.
async fn watch_database_usage(
    app: tauri::AppHandle,
    key: String,
    pty_id: u32,
    cwd: String,
    agent: String,
    session_id: String,
    on_change: Channel<AgentUsage>,
) -> Result<(), String> {
    use super::chat::snapshot::Source;
    use std::sync::atomic::{AtomicBool, Ordering};
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        if !app.state::<PtyState>().is_live(pty_id) {
            return Err("PTY is closed".into());
        }
        let source = Source::of(&agent, pty_id, &cwd, &session_id)
            .ok_or("no usage reader for this agent")??;
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut watches = WATCHES.lock().unwrap();
            if watches.len() >= MAX_WATCHES || watches.contains_key(&key) {
                return Err("subscription unavailable".into());
            }
            watches.insert(
                key,
                Subscription {
                    pty_id,
                    _watcher: None,
                    _stop: Some(StopFlag(Arc::clone(&stop))),
                },
            );
        }
        let worker = move || {
            let mut stamp = None;
            let mut last_sent: Option<AgentUsage> = None;
            let mut status: Option<(Value, Instant)> = None;
            let mut last_read: Option<Instant> = None;
            while !stop.load(Ordering::Relaxed) {
                let now = source.usage_stamp();
                let due = last_read.is_none_or(|at| at.elapsed() >= DATABASE_GAP);
                if (now != stamp || last_read.is_none()) && due {
                    let raw = source.usage_raw(&app);
                    last_read = Some(Instant::now());
                    // Unread, the session is read again at its next change.
                    if let Ok(raw) = raw {
                        stamp = now;
                        let usage = if agent == "antigravity" {
                            if status
                                .as_ref()
                                .is_none_or(|(_, at)| at.elapsed() >= QUOTA_GAP)
                            {
                                if let Some(answer) = source.quota_status(&app) {
                                    status = Some((answer, Instant::now()));
                                }
                            }
                            let at = status.as_ref().map(|(_, at)| {
                                let age = at.elapsed().as_millis() as u64;
                                now_ms().saturating_sub(age)
                            });
                            antigravity_usage(
                                &raw,
                                status.as_ref().map(|(value, _)| value),
                                at.unwrap_or(0),
                            )
                        } else {
                            opencode_usage(&raw)
                        };
                        if last_sent.as_ref() != Some(&usage) {
                            if on_change.send(usage.clone()).is_err() {
                                return;
                            }
                            last_sent = Some(usage);
                        }
                    }
                }
                std::thread::sleep(DATABASE_POLL);
            }
        };
        std::thread::Builder::new()
            .name("anbo-usage-db".into())
            .spawn(worker)
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn claude_limits_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app
        .path()
        .app_local_data_dir()
        .ok()?
        .join("runtime")
        .join("claude-limits");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Limits files of sessions not seen for two weeks are dropped.
const LIMITS_KEEP: Duration = Duration::from_secs(14 * 24 * 3600);

fn prune_limits(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|age| age > LIMITS_KEEP);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn statusline_in(file: &Path) -> Option<(String, Option<Value>)> {
    let meta = std::fs::metadata(file).ok()?;
    if meta.len() > 1024 * 1024 {
        return None;
    }
    let value: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    let line = &value["statusLine"];
    if line["type"] != "command" {
        return None;
    }
    let command = line["command"].as_str()?.trim();
    (!command.is_empty()).then(|| (command.to_string(), line.get("padding").cloned()))
}

/// The statusLine Claude Code would show in `root`: local project
/// settings first, then the shared project settings, then the user's own.
fn effective_statusline(root: &Path, account: Option<&Path>) -> Option<(String, Option<Value>)> {
    let config = account
        .map(Path::to_path_buf)
        .or_else(|| {
            std::env::var_os("CLAUDE_CONFIG_DIR")
                .filter(|dir| !dir.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| dirs::home_dir().map(|home| home.join(".claude")))?;
    [
        root.join(".claude").join("settings.local.json"),
        root.join(".claude").join("settings.json"),
        config.join("settings.json"),
    ]
    .iter()
    .find_map(|file| statusline_in(file))
}

/// A command the tap can be piped into whole: no list, pipe or redirect
/// outside quotes, which the pipe would split off from its input.
fn single_command(command: &str) -> bool {
    let mut quote = None;
    for c in command.chars() {
        match (quote, c) {
            (Some(open), c) if c == open => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '&' | '|' | ';' | '<' | '>' | '\n' | '\r' | '`') => return false,
            (None, _) => {}
        }
    }
    quote.is_none()
}

fn plain_path(path: &str) -> bool {
    !path
        .chars()
        .any(|c| matches!(c, '"' | '$' | '`' | '%' | '!' | '\n' | '\r'))
}

/// What `anbo-browser statusline-tap --probe` prints (see that binary).
const STATUSLINE_TAP_PROBE: &str = "anbo-statusline-tap-1";

/// A tap file as it is on disk: path, size and write time.
type TapFile = (PathBuf, u64, std::time::SystemTime);

/// Answers per tap file: one probe run per file.
static TAP_PROBES: LazyLock<Mutex<HashMap<TapFile, bool>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Whether the tap beside the app knows the statusline command. An older
/// `anbo-browser` in the same place (a Dev build rebuilds only the app) takes
/// `statusline-tap` for something else: wired in, it would leave the user's
/// own statusline with no input.
fn tap_answers_probe(tap: &Path) -> bool {
    let Some(key) = std::fs::metadata(tap)
        .ok()
        .and_then(|meta| Some((tap.to_path_buf(), meta.len(), meta.modified().ok()?)))
    else {
        return false;
    };
    if let Some(answer) = TAP_PROBES
        .lock()
        .ok()
        .and_then(|map| map.get(&key).copied())
    {
        return answer;
    }
    let answer = run_tap_probe(tap);
    if let Ok(mut map) = TAP_PROBES.lock() {
        map.insert(key, answer);
    }
    answer
}

fn run_tap_probe(tap: &Path) -> bool {
    use std::process::{Command, Stdio};
    let mut command = Command::new(tap);
    command
        .args(["statusline-tap", "--probe"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::modules::proc::hide_console(&mut command);
    let Ok(mut child) = command.spawn() else {
        return false;
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                if let Some(stdout) = child.stdout.take() {
                    let _ = stdout.take(256).read_to_string(&mut out);
                }
                return status.success() && out.trim() == STATUSLINE_TAP_PROBE;
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// A settings file for one Claude launch whose statusline first hands the
/// plan limits to Anbo, then runs the statusline the user already has, with
/// the same input, so the terminal shows what it showed before. None when
/// that cannot be done exactly; the launch then goes without it.
#[tauri::command]
pub async fn anbo_claude_statusline(
    app: tauri::AppHandle,
    workspace_root: String,
    account_dir: Option<String>,
) -> Result<Option<String>, String> {
    let root = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &workspace_root,
        &WorkspaceEnv::Local,
    )?;
    // A first launch into a new account folder finds no folder yet, and no
    // statusline of that account to keep either.
    let account = super::resume::resolve_account_dir(account_dir.as_deref())
        .ok()
        .flatten();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(dir) = claude_limits_dir(&app) else {
            return Ok(None);
        };
        prune_limits(&dir);
        let tap = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name(if cfg!(windows) {
                "anbo-browser.exe"
            } else {
                "anbo-browser"
            });
        if !tap.is_file() || !tap_answers_probe(&tap) {
            return Ok(None);
        }
        let tap = super::resume::strip_verbatim_prefix(&tap.to_string_lossy());
        let out = super::resume::strip_verbatim_prefix(&dir.to_string_lossy());
        if !plain_path(&tap) || !plain_path(&out) {
            return Ok(None);
        }
        let base = format!("\"{tap}\" statusline-tap --out \"{out}\"");
        let mut line = serde_json::Map::new();
        line.insert("type".into(), "command".into());
        match effective_statusline(&root, account.as_deref()) {
            Some((command, _)) if !single_command(&command) => return Ok(None),
            Some((command, padding)) => {
                line.insert(
                    "command".into(),
                    format!("{base} --pass | {command}").into(),
                );
                if let Some(padding) = padding {
                    line.insert("padding".into(), padding);
                }
            }
            None => {
                line.insert("command".into(), base.into());
            }
        }
        let body = serde_json::json!({ "statusLine": line }).to_string();
        let name: String = sha2::Sha256::digest(body.as_bytes())
            .iter()
            .take(8)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let file = dir
            .parent()
            .ok_or("no runtime folder")?
            .join(format!("claude-statusline-{name}.json"));
        if std::fs::read_to_string(&file).ok().as_deref() != Some(body.as_str()) {
            std::fs::write(&file, &body).map_err(|e| e.to_string())?;
        }
        Ok(Some(super::resume::strip_verbatim_prefix(
            &file.to_string_lossy(),
        )))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn a_tap_that_cannot_answer_the_probe_is_not_wired() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!tap_answers_probe(&dir.path().join("missing.exe")));
        // A file that is no program: the spawn fails, nothing waits.
        let text = dir.path().join("anbo-browser.exe");
        std::fs::write(&text, "not a program").unwrap();
        assert!(!tap_answers_probe(&text));
        assert!(!tap_answers_probe(&text), "the cached answer holds");
    }

    #[derive(Default)]
    struct Lines {
        lines: Vec<String>,
        resets: u32,
    }

    impl LineSink for Lines {
        fn reset(&mut self) {
            self.lines.clear();
            self.resets += 1;
        }
        fn line(&mut self, line: &[u8]) {
            self.lines.push(String::from_utf8_lossy(line).into_owned());
        }
    }

    #[test]
    fn follower_waits_for_the_newline_and_starts_over_after_a_rewrite() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        let mut follower = Follower::default();
        let mut sink = Lines::default();
        file.write_all(b"one\r\ntw").unwrap();
        follower.read(file.path(), None, &mut sink).unwrap();
        assert_eq!(sink.lines, ["one"]);
        file.write_all(b"o\nthree").unwrap();
        follower.read(file.path(), None, &mut sink).unwrap();
        assert_eq!(sink.lines, ["one", "two"]);
        file.as_file().set_len(0).unwrap();
        file.as_file().seek(SeekFrom::Start(0)).unwrap();
        file.write_all(b"new\n").unwrap();
        follower.read(file.path(), None, &mut sink).unwrap();
        assert_eq!(sink.resets, 1);
        assert_eq!(sink.lines, ["new"]);
    }

    #[test]
    fn follower_skips_a_record_longer_than_the_limit() {
        let mut follower = Follower::default();
        let mut sink = Lines::default();
        let long = vec![b'x'; LINE_LIMIT + 10];
        follower.feed(&long[..LINE_LIMIT / 2], &mut sink);
        follower.feed(&long[LINE_LIMIT / 2..], &mut sink);
        follower.feed(b"tail\nnext\n", &mut sink);
        assert_eq!(sink.lines, ["next"]);
    }

    fn claude(id: &str, model: &str, input: u64, output: u64, sidechain: bool) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "type": "assistant",
            "isSidechain": sidechain,
            "message": {"id": id, "model": model, "usage": {
                "input_tokens": input, "cache_read_input_tokens": 100,
                "cache_creation_input_tokens": 10, "output_tokens": output}}
        }))
        .unwrap()
    }

    #[test]
    fn claude_counts_one_response_once_and_keeps_its_last_usage() {
        let mut usage = ClaudeUsage::default();
        usage.line(&claude("msg_1", "claude-opus-5", 5, 1, false));
        usage.line(&claude("msg_1", "claude-opus-5", 5, 40, false));
        usage.line(&claude("msg_2", "claude-opus-5", 7, 3, false));
        usage.line(&claude("msg_1", "claude-opus-5", 5, 50, false));
        let snapshot = usage.snapshot();
        assert_eq!(snapshot.models.len(), 1);
        let model = &snapshot.models[0];
        assert_eq!(model.requests, 2);
        assert_eq!(model.tokens.output, 53);
        assert_eq!(model.tokens.input, 12);
        assert_eq!(model.tokens.cache_read, 200);
        assert_eq!(snapshot.context_tokens, 5 + 100 + 10);
    }

    #[test]
    fn claude_context_follows_the_main_thread_only() {
        let mut usage = ClaudeUsage::default();
        usage.line(&claude("msg_1", "claude-opus-5", 1000, 1, false));
        usage.line(&claude("msg_2", "claude-haiku-4-5", 3, 1, true));
        usage.line(&claude("msg_3", "<synthetic>", 9, 9, false));
        let snapshot = usage.snapshot();
        assert_eq!(snapshot.models.len(), 2);
        assert_eq!(snapshot.model.as_deref(), Some("claude-opus-5"));
        assert_eq!(snapshot.context_tokens, 1110);
    }

    #[test]
    fn claude_ignores_usage_quoted_inside_other_records() {
        let mut usage = ClaudeUsage::default();
        let quoted = serde_json::to_vec(&serde_json::json!({
            "type": "user",
            "message": {"content": String::from_utf8(claude("msg_9", "claude-opus-5", 9, 9, false)).unwrap()}
        }))
        .unwrap();
        usage.line(&quoted);
        assert_eq!(usage.snapshot(), AgentUsage::default());
    }

    fn codex_count(total_in: u64, cached: u64, out: u64, primary: Option<f64>) -> Vec<u8> {
        let limit = primary.map(|used| {
            serde_json::json!({"used_percent": used, "window_minutes": 300, "resets_at": 1796182839})
        });
        serde_json::to_vec(&serde_json::json!({
            "timestamp": "2026-12-01T00:00:00Z", "type": "event_msg",
            "payload": {"type": "token_count",
                "info": {"total_token_usage": {"input_tokens": total_in, "cached_input_tokens": cached, "output_tokens": out},
                          "last_token_usage": {"input_tokens": 900, "cached_input_tokens": 800, "output_tokens": 5},
                          "model_context_window": 475000},
                "rate_limits": {"primary": limit, "secondary": null, "plan_type": "pro"}}
        }))
        .unwrap()
    }

    #[test]
    fn codex_takes_the_running_total_and_the_last_known_limits() {
        let mut usage = CodexUsage::default();
        usage.line(br#"{"type":"turn_context","payload":{"model":"gpt-6.2-sol"}}"#);
        usage.line(&codex_count(1000, 600, 20, Some(12.0)));
        usage.line(&codex_count(3000, 2000, 50, None));
        usage.line(br#"{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":null}}}"#);
        let snapshot = usage.snapshot();
        assert_eq!(snapshot.model.as_deref(), Some("gpt-6.2-sol"));
        assert_eq!(snapshot.models[0].tokens.input, 1000);
        assert_eq!(snapshot.models[0].tokens.cache_read, 2000);
        assert_eq!(snapshot.models[0].requests, 2);
        assert_eq!(snapshot.context_tokens, 900);
        assert_eq!(snapshot.context_window, Some(475000));
        assert_eq!(snapshot.limits.len(), 1);
        assert_eq!(snapshot.limits[0].used_percent, 12.0);
        assert_eq!(snapshot.plan.as_deref(), Some("pro"));
    }

    #[test]
    fn only_a_single_command_takes_the_tap_in_front() {
        assert!(single_command(
            r#"powershell -NoProfile -Command "& 'C:\Users\a\.claude\statusline.ps1'""#
        ));
        assert!(single_command("bash ~/.claude/line.sh"));
        assert!(!single_command("cat x | jq ."));
        assert!(!single_command("a && b"));
        assert!(!single_command("echo 'open"));
    }

    #[test]
    fn claude_limits_from_the_tap_replace_older_ones_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.json");
        let mut usage = ClaudeUsage::default();
        std::fs::write(&path, r#"{"limits":[{"windowMinutes":300,"usedPercent":42.0,"resetsAt":1796182839}],"at":20}"#).unwrap();
        usage.read_limits(&path);
        std::fs::write(
            &path,
            r#"{"limits":[{"windowMinutes":300,"usedPercent":10.0,"resetsAt":null}],"at":10}"#,
        )
        .unwrap();
        usage.read_limits(&path);
        let snapshot = usage.snapshot();
        assert_eq!(snapshot.limits[0].used_percent, 42.0);
        assert_eq!(snapshot.limits_at, Some(20));
        usage.reset();
        assert_eq!(usage.snapshot().limits.len(), 1);
    }

    #[test]
    fn the_tap_names_claudes_effort_without_dropping_the_limits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.json");
        let mut usage = ClaudeUsage::default();
        std::fs::write(&path, r#"{"limits":[{"windowMinutes":10080,"usedPercent":18.0,"resetsAt":null}],"at":20,"model":"claude-opus-5-5","effort":"xhigh"}"#).unwrap();
        usage.read_limits(&path);
        // A later status with no limits, only a new effort.
        std::fs::write(
            &path,
            r#"{"limits":[],"at":30,"model":"claude-sonnet-5-5","effort":"high"}"#,
        )
        .unwrap();
        usage.read_limits(&path);
        let snapshot = usage.snapshot();
        assert_eq!(snapshot.effort.as_deref(), Some("high"));
        assert_eq!(snapshot.live_model.as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(snapshot.limits.len(), 1);
        assert_eq!(snapshot.limits_at, Some(20));
        // An older file changes nothing; odd names are not taken.
        std::fs::write(&path, r#"{"limits":[],"at":25,"effort":"low"}"#).unwrap();
        usage.read_limits(&path);
        std::fs::write(&path, r#"{"limits":[],"at":40,"effort":"<b>"}"#).unwrap();
        usage.read_limits(&path);
        assert_eq!(usage.snapshot().effort.as_deref(), Some("high"));
        usage.reset();
        assert_eq!(usage.snapshot().effort.as_deref(), Some("high"));
    }

    #[test]
    fn a_tap_that_stopped_names_no_model_or_effort() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.json");
        let mut usage = ClaudeUsage::default();
        // The tap last wrote at 2026-12-17T06:18:30Z.
        std::fs::write(&path, r#"{"limits":[{"windowMinutes":10080,"usedPercent":18.0,"resetsAt":null}],"at":1797488310000,"model":"claude-opus-5-5","effort":"max"}"#).unwrap();
        usage.read_limits(&path);
        let answer = |at: &str| {
            format!(
                r#"{{"type":"assistant","timestamp":"{at}","message":{{"id":"m-{at}","model":"claude-opus-5-5","usage":{{"input_tokens":1,"output_tokens":1}}}}}}"#
            )
        };
        usage.line(answer("2026-12-17T06:19:00.000Z").as_bytes());
        assert_eq!(usage.snapshot().effort.as_deref(), Some("max"));
        // Claude answered hours later and the tap never ran again.
        usage.line(answer("2026-12-17T09:16:00.000Z").as_bytes());
        let snapshot = usage.snapshot();
        assert_eq!(snapshot.effort, None);
        assert_eq!(snapshot.live_model, None);
        assert_eq!(snapshot.limits.len(), 1);
    }

    /// Reads a real transcript: ANBO_USAGE_PROBE="claude|<cwd>|<session>".
    #[test]
    #[ignore]
    fn probe_a_real_transcript() {
        let probe = std::env::var("ANBO_USAGE_PROBE").unwrap();
        let mut parts = probe.splitn(3, '|');
        let (agent, cwd, session) = (
            parts.next().unwrap(),
            parts.next().unwrap(),
            parts.next().unwrap(),
        );
        let path = transcript_path(agent, Path::new(cwd), session, None).expect("transcript");
        let mut reader = UsageReader::for_agent(agent).unwrap();
        let started = std::time::Instant::now();
        Follower::default()
            .read(&path, None, reader.sink())
            .unwrap();
        println!("{:?} in {:?}", reader.snapshot(), started.elapsed());
    }

    #[test]
    fn codex_quoted_tool_output_is_not_a_token_count() {
        let mut usage = CodexUsage::default();
        usage.line(br#"{"type":"response_item","payload":{"type":"custom_tool_call_output","output":"{\"type\":\"token_count\"}"}}"#);
        assert_eq!(usage.snapshot(), AgentUsage::default());
    }

    #[test]
    fn opencode_usage_counts_its_messages_and_takes_its_own_cost() {
        // OpenCode 2.6's export, cut down; the second reply's tokens are the
        // context now.
        let export: Value = serde_json::json!({
            "info": { "cost": 0.0123, "tokens": { "input": 99 } },
            "messages": [
                { "type": "user", "content": "hi" },
                { "type": "assistant", "model": { "id": "deepseek-v4.1-flash-free" }, "cost": 0.004,
                  "tokens": { "input": 900, "output": 40, "reasoning": 10, "cache": { "read": 100, "write": 0 } } },
                { "type": "idle" },
                { "type": "assistant", "model": { "id": "deepseek-v4.1-flash-free" }, "cost": 0.006,
                  "tokens": { "input": 1045, "output": 63, "reasoning": 0, "cache": { "read": 19456, "write": 5 } } },
                { "type": "assistant", "model": { "id": "empty" }, "tokens": {} }
            ]
        });
        let usage = opencode_usage(&export);
        assert_eq!(usage.models.len(), 1);
        assert_eq!(usage.models[0].model, "deepseek-v4.1-flash-free");
        assert_eq!(usage.models[0].requests, 2);
        assert_eq!(usage.models[0].tokens.input, 1945);
        assert_eq!(usage.models[0].tokens.output, 113);
        assert_eq!(usage.models[0].tokens.cache_read, 19556);
        assert_eq!(usage.context_tokens, 1045 + 19456 + 5);
        assert_eq!(usage.model.as_deref(), Some("deepseek-v4.1-flash-free"));
        assert_eq!(usage.cost_usd, Some(0.0123));
        assert!(usage.limits.is_empty());

        // OpenCode 1.x: a message's fields under `info`, the model as modelID.
        let old: Value = serde_json::json!({ "messages": [
            { "info": { "role": "assistant", "modelID": "kimi-k3", "cost": 0.5,
                        "tokens": { "input": 10, "output": 2, "cache": { "read": 0, "write": 0 } } } }
        ]});
        let usage = opencode_usage(&old);
        assert_eq!(usage.models[0].model, "kimi-k3");
        assert_eq!(usage.cost_usd, Some(0.5));
        assert_eq!(
            opencode_usage(&serde_json::json!({ "messages": [] })),
            AgentUsage::default()
        );
    }

    #[test]
    fn antigravity_usage_reads_steps_and_one_bar_per_quota_pool() {
        // Antigravity 1.x writes counts as strings and names models by code.
        let steps: Value = serde_json::json!({ "steps": [
            { "type": "CORTEX_STEP_TYPE_USER_INPUT", "metadata": {} },
            { "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "metadata": { "modelUsage": {
                "model": "MODEL_PLACEHOLDER_M532", "inputTokens": "30196", "outputTokens": "35" } } },
            { "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE", "metadata": { "modelUsage": {
                "model": "MODEL_PLACEHOLDER_M532", "inputTokens": "31000", "cacheReadTokens": "30000", "outputTokens": "12" } } }
        ]});
        let status: Value = serde_json::json!({ "userStatus": {
            "userTier": { "name": "Google AI Pro" },
            "cascadeModelConfigData": { "clientModelConfigs": [
                { "label": "Gemini Neon (High)", "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M532" },
                  "quotaInfo": { "remainingFraction": 0.75, "resetTime": "2026-12-22T07:23:47Z" } },
                { "label": "Gemini Carbon (Low)", "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M438" },
                  "quotaInfo": { "remainingFraction": 0.75, "resetTime": "2026-12-22T07:23:47Z" } },
                { "label": "Claude Opus 5.5 (High)", "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M402" },
                  "quotaInfo": { "resetTime": "2026-12-22T08:54:36Z" } },
                { "label": "No quota", "modelOrAlias": { "model": "X" } }
            ]}
        }});
        let usage = antigravity_usage(&steps, Some(&status), 1_000);
        assert_eq!(usage.models.len(), 1);
        assert_eq!(usage.models[0].model, "Gemini Neon (High)");
        assert_eq!(usage.models[0].requests, 2);
        assert_eq!(usage.models[0].tokens.input, 30196 + 1000);
        assert_eq!(usage.models[0].tokens.cache_read, 30000);
        assert_eq!(usage.context_tokens, 31000);
        assert_eq!(usage.plan.as_deref(), Some("Google AI Pro"));
        assert_eq!(usage.limits_at, Some(1_000));
        assert_eq!(usage.limits.len(), 2);
        assert_eq!(usage.limits[0].label.as_deref(), Some("Gemini"));
        assert!((usage.limits[0].used_percent - 25.0).abs() < 1e-9);
        assert_eq!(usage.limits[0].resets_at, Some(1_797_924_227));
        // A pool with no fraction left has none left.
        assert_eq!(usage.limits[1].label.as_deref(), Some("Claude"));
        assert!((usage.limits[1].used_percent - 100.0).abs() < 1e-9);

        // Unasked, the steps alone: no limits, no plan.
        let alone = antigravity_usage(&steps, None, 1_000);
        assert!(alone.limits.is_empty() && alone.plan.is_none() && alone.limits_at.is_none());
        assert_eq!(alone.models[0].model, "MODEL_PLACEHOLDER_M532");
    }
}
