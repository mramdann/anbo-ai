//! A thread's side panel (round 175): its subagents at a glance, and side
//! chats.
//!
//! A side chat is a question asked beside a Claude thread while its agent
//! goes on working. Claude Code answers it headless (`claude -p`) from a fork
//! of the thread's session, so it knows the conversation; follow-ups resume
//! that fork. Side chats read: they cannot edit files or run commands, and
//! they start no MCP servers. Their transcript is an ordinary session file,
//! which the thread view follows like any other.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use serde::Serialize;
use serde_json::Value;
use tauri::{ipc::Channel, Manager};

use super::transcript::transcript_path;
use crate::modules::proc::ManagedChild;
use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

/// Side chats answering at once, over all threads.
const MAX_RUNS: usize = 4;
/// The longest question a side chat takes.
const TEXT_LIMIT: usize = 100 * 1024;
/// What a side chat may not use: it reads, it does not change anything.
const NOT_ALLOWED: [&str; 4] = ["Edit", "Write", "NotebookEdit", "Bash"];

struct Run {
    child: Arc<ManagedChild>,
    stopped: Arc<AtomicBool>,
}

static RUNS: LazyLock<Mutex<HashMap<String, Run>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// What a side chat's run reports, in order.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SideEvent {
    /// The side chat's own session, from Claude Code's first line.
    #[serde(rename_all = "camelCase")]
    Session { session_id: String },
    /// A new block of text starts: what came before is in the transcript.
    Block,
    /// Text of the answer as it is written.
    Delta { text: String },
    /// The run ended; `error` says why when it did not answer.
    Done { error: Option<String> },
}

/// Short plain names only, such as a model id or an effort level.
fn plain(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 80
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.[]".contains(c))
}

/// Claude Code's arguments for one side chat message: the first forks the
/// thread's session, a follow-up resumes the side chat's own.
fn side_chat_args(
    parent: &str,
    side: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--strict-mcp-config",
        "--permission-mode",
        "default",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();
    match side {
        Some(side) => args.extend(["--resume".into(), side.into()]),
        None => args.extend(["--resume".into(), parent.into(), "--fork-session".into()]),
    }
    if let Some(model) = model.filter(|model| plain(model)) {
        args.extend(["--model".into(), model.into()]);
    }
    if let Some(effort) = effort.filter(|effort| plain(effort)) {
        args.extend(["--effort".into(), effort.into()]);
    }
    // Last: the list takes every value after it. The question comes on stdin.
    args.push("--disallowedTools".into());
    args.extend(NOT_ALLOWED.iter().map(|tool| tool.to_string()));
    args
}

/// One line of Claude Code's stream-json output, as the event it means, and
/// whether it is the run's result.
fn read_line(line: &str) -> Option<SideEvent> {
    let value: Value = serde_json::from_str(line).ok()?;
    match value.get("type").and_then(Value::as_str)? {
        "system" if value.get("subtype").and_then(Value::as_str) == Some("init") => {
            let id = value.get("session_id").and_then(Value::as_str)?;
            super::resume::is_uuid(id).then(|| SideEvent::Session {
                session_id: id.to_string(),
            })
        }
        "stream_event" => {
            if value.pointer("/event/type").and_then(Value::as_str) == Some("content_block_start") {
                let kind = value.pointer("/event/content_block/type");
                return (kind.and_then(Value::as_str) == Some("text")).then_some(SideEvent::Block);
            }
            let delta = value.pointer("/event/delta")?;
            if value.pointer("/event/type").and_then(Value::as_str) != Some("content_block_delta")
                || delta.get("type").and_then(Value::as_str) != Some("text_delta")
            {
                return None;
            }
            let text = delta.get("text").and_then(Value::as_str)?;
            (!text.is_empty()).then(|| SideEvent::Delta {
                text: text.to_string(),
            })
        }
        "result" => {
            let failed = value.get("is_error").and_then(Value::as_bool) == Some(true)
                || value
                    .get("subtype")
                    .and_then(Value::as_str)
                    .is_some_and(|subtype| subtype != "success");
            let error = failed.then(|| {
                let said = value
                    .get("result")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .or_else(|| value.get("subtype").and_then(Value::as_str))
                    .unwrap_or("Claude Code could not answer");
                clipped(said, 300)
            });
            Some(SideEvent::Done { error })
        }
        _ => None,
    }
}

fn clipped(text: &str, limit: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

/// Asks a side chat a question: the first one forks the thread's session
/// (`parent_session_id`); later ones resume `side_session_id`. Returns once
/// Claude Code started; the answer comes on `on_event`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn anbo_side_chat_run(
    app: tauri::AppHandle,
    key: String,
    cwd: String,
    parent_session_id: String,
    side_session_id: Option<String>,
    text: String,
    model: Option<String>,
    effort: Option<String>,
    account_dir: Option<String>,
    on_event: Channel<SideEvent>,
) -> Result<(), String> {
    if key.is_empty() || key.len() > 128 {
        return Err("invalid side chat key".into());
    }
    if !super::resume::is_uuid(&parent_session_id)
        || side_session_id
            .as_deref()
            .is_some_and(|id| !super::resume::is_uuid(id))
    {
        return Err("invalid session id".into());
    }
    let text = text.trim().to_string();
    if text.is_empty() || text.len() > TEXT_LIMIT {
        return Err("the question is empty or too long".into());
    }
    let account = super::resume::resolve_account_dir(account_dir.as_deref())?;
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    {
        let runs = RUNS.lock().unwrap();
        if runs.contains_key(&key) {
            return Err("this side chat is still answering".into());
        }
        if runs.len() >= MAX_RUNS {
            return Err(format!(
                "{MAX_RUNS} side chats are answering already; wait for one to finish"
            ));
        }
    }
    let program = crate::modules::path_env::resolve_binary("claude")
        .ok_or("Claude Code was not found on PATH")?;
    let args = side_chat_args(
        &parent_session_id,
        side_session_id.as_deref(),
        model.as_deref(),
        effort.as_deref(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        let mut command = Command::new(program);
        command
            .args(&args)
            .current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = &account {
            command.env("CLAUDE_CONFIG_DIR", dir);
        }
        crate::modules::proc::hide_console(&mut command);
        let child = ManagedChild::spawn(&mut command)
            .map_err(|e| format!("could not start Claude Code: {e}"))?;
        let stopped = Arc::new(AtomicBool::new(false));
        RUNS.lock().unwrap().insert(
            key.clone(),
            Run {
                child: child.clone(),
                stopped: stopped.clone(),
            },
        );
        if let Some(mut stdin) = child.take_stdin() {
            let _ = stdin
                .write_all(text.as_bytes())
                .and_then(|()| stdin.flush());
        }
        let stderr = child.take_stderr();
        let said = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = stderr {
            let said = said.clone();
            std::thread::spawn(move || {
                let mut tail = String::new();
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    tail.push_str(&line);
                    tail.push('\n');
                    if tail.len() > 4096 {
                        tail.drain(..tail.len() - 2048);
                    }
                }
                *said.lock().unwrap() = tail;
            });
        }
        let stdout = child.take_stdout();
        std::thread::spawn(move || {
            let mut done: Option<SideEvent> = None;
            if let Some(stdout) = stdout {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    match read_line(&line) {
                        Some(event @ SideEvent::Done { .. }) => done = Some(event),
                        Some(event) => {
                            let _ = on_event.send(event);
                        }
                        None => {}
                    }
                }
            }
            let _ = child.wait();
            RUNS.lock().unwrap().remove(&key);
            let event = if stopped.load(Ordering::SeqCst) {
                SideEvent::Done {
                    error: Some("Stopped".into()),
                }
            } else {
                done.unwrap_or_else(|| {
                    // Let the error reader finish what it has.
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    let tail = said.lock().unwrap().trim().to_string();
                    SideEvent::Done {
                        error: Some(if tail.is_empty() {
                            "Claude Code stopped before it answered".into()
                        } else {
                            clipped(tail.lines().last().unwrap_or(&tail), 300)
                        }),
                    }
                })
            };
            let _ = on_event.send(event);
        });
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stops a side chat that is answering.
#[tauri::command]
pub fn anbo_side_chat_stop(key: String) {
    let run = RUNS
        .lock()
        .unwrap()
        .get(&key)
        .map(|run| (run.child.clone(), run.stopped.clone()));
    if let Some((child, stopped)) = run {
        stopped.store(true, Ordering::SeqCst);
        child.kill_tree();
    }
}

/// One subagent of a thread, as the side panel lists it.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    pub tool_use_id: String,
    pub agent_type: Option<String>,
    pub model: Option<String>,
    /// What it did last: a tool with what it worked on, or its last words.
    pub activity: Option<String>,
    /// When its transcript last changed, in ms since the epoch.
    pub updated_ms: Option<u64>,
    pub finished: bool,
}

/// The most subagents one thread lists.
const MAX_SUBAGENTS: usize = 200;
/// How much of a subagent's transcript is read for what it did last.
const TAIL_BYTES: u64 = 64 * 1024;

/// What a tool call worked on, in a few words.
fn tool_subject(input: &Value) -> Option<String> {
    [
        "description",
        "command",
        "file_path",
        "path",
        "pattern",
        "query",
        "url",
        "prompt",
    ]
    .iter()
    .find_map(|key| input.get(*key).and_then(Value::as_str))
    .map(|text| text.lines().next().unwrap_or("").trim())
    .filter(|text| !text.is_empty())
    .map(|text| clipped(text, 100))
}

/// The last thing a subagent did, and its model, from its transcript's tail.
fn last_activity(tail: &str) -> (Option<String>, Option<String>) {
    let mut model = None;
    for line in tail.lines().rev() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        if model.is_none() {
            model = value
                .pointer("/message/model")
                .and_then(Value::as_str)
                .filter(|model| plain(model))
                .map(str::to_string);
        }
        let Some(content) = value.pointer("/message/content").and_then(Value::as_array) else {
            continue;
        };
        for block in content.iter().rev() {
            match block.get("type").and_then(Value::as_str) {
                Some("tool_use") => {
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("Tool");
                    let subject = block.get("input").and_then(tool_subject);
                    return (
                        Some(match subject {
                            Some(subject) => format!("{name} · {subject}"),
                            None => name.to_string(),
                        }),
                        model,
                    );
                }
                Some("text") => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    if let Some(first) = text.lines().map(str::trim).find(|l| !l.is_empty()) {
                        return (Some(clipped(first, 140)), model);
                    }
                }
                _ => {}
            }
        }
    }
    (None, model)
}

fn read_tail(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    // A tail that starts inside a record drops that record's piece.
    Some(if start > 0 {
        text.split_once('\n')
            .map(|(_, rest)| rest.to_string())
            .unwrap_or_default()
    } else {
        text
    })
}

fn summarize_subagents(main: &Path) -> Vec<SubagentSummary> {
    let folder = main.with_extension("").join("subagents");
    let Ok(entries) = std::fs::read_dir(&folder) else {
        return Vec::new();
    };
    let mut list = Vec::new();
    for entry in entries.flatten() {
        if list.len() >= MAX_SUBAGENTS {
            break;
        }
        let path = entry.path();
        let Some(stem) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".meta.json"))
        else {
            continue;
        };
        if entry.metadata().map(|m| m.len()).unwrap_or(u64::MAX) > 64 * 1024 {
            continue;
        }
        let Some(meta) = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        else {
            continue;
        };
        let text = |key: &str| {
            meta.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        };
        let Some(tool_use_id) = text("toolUseId") else {
            continue;
        };
        let finished = match meta.get("finished") {
            Some(Value::Bool(done)) => *done,
            Some(Value::String(done)) => done == "true",
            _ => false,
        };
        let transcript = folder.join(format!("{stem}.jsonl"));
        let updated_ms = std::fs::metadata(&transcript)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|at| at.as_millis() as u64);
        let (activity, seen_model) = read_tail(&transcript)
            .map(|tail| last_activity(&tail))
            .unwrap_or((None, None));
        list.push(SubagentSummary {
            tool_use_id,
            agent_type: text("agentType"),
            model: text("model").filter(|model| plain(model)).or(seen_model),
            activity,
            updated_ms,
            finished,
        });
    }
    list
}

/// The subagents a Claude session started, for its side panel.
#[tauri::command]
pub async fn anbo_subagent_overview(
    app: tauri::AppHandle,
    cwd: String,
    session_id: String,
    account_dir: Option<String>,
) -> Result<Vec<SubagentSummary>, String> {
    if !super::resume::is_uuid(&session_id) {
        return Err("invalid session id".into());
    }
    let account = super::resume::resolve_account_dir(account_dir.as_deref())?;
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let main = transcript_path("claude", &cwd, &session_id, account.as_deref())
            .ok_or("exact workspace session not found")?;
        Ok(summarize_subagents(&main))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const PARENT: &str = "f5323823-f4f5-4888-b50f-7a952d6fb417";
    const SIDE: &str = "840424a7-4e75-41d6-93b4-67d98e7a416b";

    #[test]
    fn a_first_question_forks_and_a_follow_up_resumes_the_side_chat() {
        let first = side_chat_args(PARENT, None, Some("claude-opus-5-5"), Some("high"));
        let at = first.iter().position(|arg| arg == "--resume").unwrap();
        assert_eq!(first[at + 1], PARENT);
        assert_eq!(first[at + 2], "--fork-session");
        assert!(first
            .windows(2)
            .any(|w| w == ["--model", "claude-opus-5-5"]));
        assert!(first.windows(2).any(|w| w == ["--effort", "high"]));
        assert!(first.contains(&"--strict-mcp-config".to_string()));
        // The tool list comes last, so nothing after it is taken for a tool.
        let tools = first
            .iter()
            .position(|arg| arg == "--disallowedTools")
            .unwrap();
        assert_eq!(
            &first[tools + 1..],
            ["Edit", "Write", "NotebookEdit", "Bash"]
        );

        let next = side_chat_args(PARENT, Some(SIDE), None, Some("high; rm -rf /"));
        let at = next.iter().position(|arg| arg == "--resume").unwrap();
        assert_eq!(next[at + 1], SIDE);
        assert!(!next.contains(&"--fork-session".to_string()));
        assert!(!next.contains(&"--effort".to_string()));
        assert!(!next.contains(&"--model".to_string()));
    }

    #[test]
    fn stream_lines_become_session_text_and_end() {
        assert_eq!(
            read_line(&format!(
                r#"{{"type":"system","subtype":"init","session_id":"{SIDE}","tools":[]}}"#
            )),
            Some(SideEvent::Session {
                session_id: SIDE.into()
            })
        );
        assert_eq!(
            read_line(r#"{"type":"system","subtype":"init","session_id":"../x"}"#),
            None
        );
        assert_eq!(
            read_line(
                r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Ya, "}}}"#
            ),
            Some(SideEvent::Delta {
                text: "Ya, ".into()
            })
        );
        assert_eq!(
            read_line(
                r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{"}}}"#
            ),
            None
        );
        assert_eq!(
            read_line(
                r#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}}"#
            ),
            Some(SideEvent::Block)
        );
        assert_eq!(
            read_line(
                r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":"Read"}}}"#
            ),
            None
        );
        assert_eq!(
            read_line(r#"{"type":"result","subtype":"success","is_error":false,"result":"OK"}"#),
            Some(SideEvent::Done { error: None })
        );
        assert_eq!(
            read_line(
                r#"{"type":"result","subtype":"success","is_error":true,"result":"No conversation found with session ID: x"}"#
            ),
            Some(SideEvent::Done {
                error: Some("No conversation found with session ID: x".into())
            })
        );
        assert_eq!(
            read_line(r#"{"type":"result","subtype":"error_max_turns","is_error":false}"#),
            Some(SideEvent::Done {
                error: Some("error_max_turns".into())
            })
        );
        assert_eq!(read_line("not json"), None);
    }

    #[test]
    fn the_last_activity_is_the_last_tool_or_words() {
        let tail = [
            r#"{"type":"assistant","message":{"model":"claude-opus-5-5","content":[{"type":"text","text":"Looking."},{"type":"tool_use","name":"Grep","input":{"pattern":"fn main","path":"src"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"x"}]}}"#,
        ]
        .join("\n");
        assert_eq!(
            last_activity(&tail),
            (Some("Grep · src".into()), Some("claude-opus-5-5".into()))
        );
        let words = r#"{"type":"assistant","message":{"model":"claude-sonnet-5-5","content":[{"type":"thinking","thinking":""},{"type":"text","text":"\n\nFound three callers.\nMore."}]}}"#;
        assert_eq!(
            last_activity(words),
            (
                Some("Found three callers.".into()),
                Some("claude-sonnet-5-5".into())
            )
        );
        assert_eq!(last_activity("garbage\n"), (None, None));
    }

    #[test]
    fn subagents_are_listed_from_their_meta_and_transcript() {
        let root = std::env::temp_dir().join(format!("anbo-side-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let folder = root.join("session").join("subagents");
        std::fs::create_dir_all(&folder).unwrap();
        let main = root.join("session.jsonl");
        std::fs::write(&main, "").unwrap();
        std::fs::write(
            folder.join("agent-a1.meta.json"),
            r#"{"agentType":"Explore","description":"Look","toolUseId":"toolu_1","model":"claude-opus-5-5","finished":"true"}"#,
        )
        .unwrap();
        std::fs::write(
            folder.join("agent-a1.jsonl"),
            r#"{"type":"assistant","message":{"model":"claude-opus-5-5","content":[{"type":"tool_use","name":"Read","input":{"file_path":"src/app.ts"}}]}}"#,
        )
        .unwrap();
        std::fs::write(
            folder.join("agent-a2.meta.json"),
            r#"{"agentType":"general-purpose","toolUseId":"toolu_2"}"#,
        )
        .unwrap();
        let mut list = summarize_subagents(&main);
        list.sort_by(|a, b| a.tool_use_id.cmp(&b.tool_use_id));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].tool_use_id, "toolu_1");
        assert_eq!(list[0].agent_type.as_deref(), Some("Explore"));
        assert_eq!(list[0].activity.as_deref(), Some("Read · src/app.ts"));
        assert!(list[0].finished);
        assert!(list[0].updated_ms.is_some());
        assert_eq!(list[1].activity, None);
        assert!(!list[1].finished);
        let _ = std::fs::remove_dir_all(&root);
    }
}
