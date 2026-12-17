//! The models and slash commands Claude Code offers this account, asked from
//! the CLI itself, so a thread can switch models and list commands without
//! opening Claude's menus in its terminal.
//!
//! `claude -p --input-format stream-json` answers an `initialize` control
//! request with its model list (names, descriptions, effort levels) and its
//! commands and skills before any prompt: no model is called. MCP servers and
//! hooks stay off for that run, and it runs in a folder of its own, so a
//! project's own commands are not listed. The answer is kept per account
//! folder for six hours.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    /// What `/model` takes.
    value: String,
    /// The model id it runs.
    model: String,
    label: String,
    description: String,
    /// Older models, listed behind "Show more".
    more: bool,
    /// The effort levels `/effort` takes with this model.
    efforts: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandChoice {
    /// Typed after the slash.
    name: String,
    description: String,
    /// What it takes after its name, such as "<instructions>".
    hint: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCatalog {
    models: Vec<ModelChoice>,
    commands: Vec<CommandChoice>,
}

const KEEP: Duration = Duration::from_secs(6 * 3600);
const ANSWER_WITHIN: Duration = Duration::from_secs(25);
const REQUEST: &str =
    r#"{"type":"control_request","request_id":"anbo-models","request":{"subtype":"initialize"}}"#;

type Cache = HashMap<String, (Instant, ClaudeCatalog)>;

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The models and commands Claude Code lists for this account folder (or the
/// default one).
#[tauri::command]
pub async fn anbo_claude_models(
    app: tauri::AppHandle,
    account_dir: Option<String>,
) -> Result<ClaudeCatalog, String> {
    let account = account_dir
        .map(|dir| dir.trim().to_string())
        .filter(|dir| !dir.is_empty());
    let key = account.clone().unwrap_or_default();
    if let Some((at, list)) = cache().lock().unwrap().get(&key) {
        if at.elapsed() < KEEP {
            return Ok(list.clone());
        }
    }
    // A folder of its own: no project's settings or hooks apply there.
    let cwd = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("runtime")
        .join("claude-models");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let list = tauri::async_runtime::spawn_blocking(move || ask_claude(&cwd, account))
        .await
        .map_err(|e| e.to_string())??;
    cache()
        .lock()
        .unwrap()
        .insert(key, (Instant::now(), list.clone()));
    Ok(list)
}

fn ask_claude(cwd: &Path, account: Option<String>) -> Result<ClaudeCatalog, String> {
    let program: PathBuf = crate::modules::path_env::resolve_binary("claude")
        .ok_or("Claude Code was not found on PATH")?;
    let mut command = Command::new(program);
    command
        .args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--strict-mcp-config",
            "--settings",
            r#"{"disableAllHooks":true}"#,
        ])
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(dir) = &account {
        command.env("CLAUDE_CONFIG_DIR", dir);
    }
    crate::modules::proc::hide_console(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("could not start Claude Code: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("no input to Claude Code")?;
    let stdout = child.stdout.take().ok_or("no output from Claude Code")?;
    let (answer_tx, answer_rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
            .take(500)
        {
            if line.contains("\"control_response\"") {
                let _ = answer_tx.send(line);
                return;
            }
        }
    });
    let sent = writeln!(stdin, "{REQUEST}").and_then(|()| stdin.flush());
    let answer = sent.map_err(|e| e.to_string()).and_then(|()| {
        answer_rx
            .recv_timeout(ANSWER_WITHIN)
            .map_err(|_| "Claude Code did not list its models in time".to_string())
    });
    // Closing its input ends the session; it is stopped only if it lingers.
    drop(stdin);
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => break,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
    let answer = answer?;
    Ok(ClaudeCatalog {
        models: parse_models(&answer)?,
        commands: parse_commands(&answer),
    })
}

/// Names typed into the terminal as `/model <value>`: plain ones only.
fn plain(text: &str, limit: usize, extra: &str) -> bool {
    !text.is_empty()
        && text.len() <= limit
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

fn clipped(text: &str, limit: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

pub(crate) fn parse_models(line: &str) -> Result<Vec<ModelChoice>, String> {
    let value: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    let models = value
        .pointer("/response/response/models")
        .and_then(Value::as_array)
        .ok_or("no model list in Claude Code's answer")?;
    let text = |model: &Value, key: &str| {
        model
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };
    let mut list = Vec::new();
    for model in models.iter().take(60) {
        let value = text(model, "value");
        if !plain(&value, 80, "-_.[]") {
            continue;
        }
        let resolved = text(model, "resolvedModel");
        let label = text(model, "displayName");
        let efforts = model
            .get("supportedEffortLevels")
            .and_then(Value::as_array)
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|level| plain(level, 16, ""))
                    .take(8)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        list.push(ModelChoice {
            model: if plain(&resolved, 80, "-_.[]") {
                resolved
            } else {
                value.clone()
            },
            label: clipped(if label.is_empty() { &value } else { &label }, 60),
            description: clipped(&text(model, "description"), 120),
            more: model.get("overflow").and_then(Value::as_bool) == Some(true),
            efforts,
            value,
        });
    }
    if list.is_empty() {
        return Err("Claude Code listed no models".into());
    }
    Ok(list)
}

/// Claude's slash commands and skills, by name. Names are typed into the
/// terminal after a slash, so only plain ones are kept.
pub(crate) fn parse_commands(line: &str) -> Vec<CommandChoice> {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let Some(commands) = value
        .pointer("/response/response/commands")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let text = |command: &Value, key: &str| {
        command
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };
    commands
        .iter()
        .take(400)
        .filter_map(|command| {
            let name = text(command, "name");
            (plain(&name, 80, "-_:.") && !name.starts_with('_')).then(|| CommandChoice {
                description: clipped(&text(command, "description"), 140),
                hint: clipped(&text(command, "argumentHint"), 60),
                name,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_initialize_answer_and_drops_odd_names() {
        let line = serde_json::json!({"type":"control_response","response":{"subtype":"success","request_id":"anbo-models","response":{"models":[
            {"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","description":"Opus 5.5 · For complex work","supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"sonnet","resolvedModel":"claude-sonnet-5-5","displayName":"Sonnet 5.5","description":"Most efficient","supportedEffortLevels":["low","high","<b>"]},
            {"value":"claude-haiku-4-5-20251001","displayName":"Haiku 4.5","overflow":true},
            {"value":"opus; rm -rf","displayName":"bad"}
        ]}}}).to_string();
        let list = parse_models(&line).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].model, "claude-opus-5-5");
        assert_eq!(list[1].efforts, ["low", "high"]);
        assert!(list[2].more);
        assert_eq!(list[2].model, "claude-haiku-4-5-20251001");
        assert!(list[2].efforts.is_empty());
        assert!(parse_models(r#"{"type":"control_response","response":{}}"#).is_err());
    }

    #[test]
    fn reads_the_commands_and_drops_hidden_or_odd_ones() {
        let line = serde_json::json!({"type":"control_response","response":{"response":{"commands":[
            {"name":"compact","description":"Free up context","argumentHint":"<instructions>","builtin":true},
            {"name":"cloudflare:agents-sdk","description":"(cloudflare) Build agents"},
            {"name":"__remote-workflow","description":"hidden"},
            {"name":"rm -rf /","description":"bad"}
        ]}}}).to_string();
        let commands = parse_commands(&line);
        assert_eq!(
            commands.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            ["compact", "cloudflare:agents-sdk"]
        );
        assert_eq!(commands[0].hint, "<instructions>");
        assert!(parse_commands("not json").is_empty());
    }
}
