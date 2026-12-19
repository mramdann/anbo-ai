//! The models OpenCode and Antigravity offer, asked from each CLI the way a
//! person would list them, so a thread's model picker can show them.
//!
//! - `agy models` prints `<id>\t<Label> (<Effort>)` per line, one line per
//!   model and effort. Lines of one model are grouped; `/model <id>` in agy's
//!   terminal takes an id, and `/effort <level>` the effort.
//! - `opencode models` prints `<provider>/<model>` per line. Their names come
//!   from OpenCode's own models.dev cache (`~/.cache/opencode/models.json`),
//!   the names its `/models` dialog shows and searches.
//!
//! Neither call reaches a model. The answer is kept for six hours.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliModel {
    /// What the CLI takes: agy's id at the first effort, OpenCode's
    /// `<provider>/<model>`.
    value: String,
    /// The model id.
    model: String,
    label: String,
    description: String,
    more: bool,
    /// Effort levels, in the CLI's order.
    efforts: Vec<String>,
    /// agy: the id for each effort, in the same order.
    ids: Vec<String>,
}

const KEEP: Duration = Duration::from_secs(6 * 3600);
const ANSWER_WITHIN: Duration = Duration::from_secs(30);
const EFFORTS: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];

type Cache = HashMap<String, (Instant, Vec<CliModel>)>;

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The models `agent` ("opencode" or "antigravity") lists.
#[tauri::command]
pub async fn anbo_cli_models(agent: String) -> Result<Vec<CliModel>, String> {
    if let Some((at, list)) = cache().lock().unwrap().get(&agent) {
        if at.elapsed() < KEEP {
            return Ok(list.clone());
        }
    }
    let which = agent.clone();
    let list = tauri::async_runtime::spawn_blocking(move || match which.as_str() {
        "antigravity" => {
            let program = crate::modules::path_env::resolve_binary("agy")
                .ok_or("Antigravity (agy) was not found on PATH")?;
            Ok(parse_agy(&run(program, &["models"])?))
        }
        "opencode" => {
            let program = super::chat::snapshot::opencode_program()
                .ok_or("OpenCode was not found on PATH")?;
            let names = std::fs::read_to_string(opencode_cache())
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                .unwrap_or(Value::Null);
            Ok(parse_opencode(&run(program, &["models"])?, &names))
        }
        _ => Err(format!("No model list for {which}")),
    })
    .await
    .map_err(|e| e.to_string())??;
    if !list.is_empty() {
        cache()
            .lock()
            .unwrap()
            .insert(agent, (Instant::now(), list.clone()));
    }
    Ok(list)
}

fn opencode_cache() -> PathBuf {
    std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".cache")))
        .unwrap_or_default()
        .join("opencode")
        .join("models.json")
}

/// Runs the program in the user's home folder and returns what it printed,
/// or an error after `ANSWER_WITHIN`.
fn run(program: PathBuf, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = dirs::home_dir() {
        command.current_dir(home);
    }
    crate::modules::proc::hide_console(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no output")?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let started = Instant::now();
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        if started.elapsed() > ANSWER_WITHIN {
            let _ = child.kill();
            let _ = child.wait();
            return Err("The CLI did not list its models in time".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    reader
        .join()
        .map_err(|_| "could not read the list".to_string())
}

/// `gemini-4-neon-high\tGemini Neon (High)` lines, grouped by model.
fn parse_agy(text: &str) -> Vec<CliModel> {
    let mut list: Vec<CliModel> = Vec::new();
    for line in text.lines() {
        let Some((id, label)) = line.trim().split_once('\t') else {
            continue;
        };
        let (id, label) = (id.trim(), label.trim());
        if id.is_empty() || label.is_empty() || id.contains(' ') {
            continue;
        }
        // "Gemini Neon (High)": an effort in brackets. "Orchestrator (Neon)"
        // names a model, so it stays whole.
        let (base, effort) = match label.rsplit_once(" (") {
            Some((base, rest)) => {
                let word = rest.trim_end_matches(')').to_ascii_lowercase();
                if EFFORTS.contains(&word.as_str()) {
                    (base.to_string(), Some(word))
                } else {
                    (label.to_string(), None)
                }
            }
            None => (label.to_string(), None),
        };
        if let Some(model) = list.iter_mut().find(|m| m.label == base) {
            if let Some(effort) = effort {
                if !model.efforts.contains(&effort) {
                    model.efforts.push(effort);
                    model.ids.push(id.to_string());
                }
            }
            continue;
        }
        list.push(CliModel {
            value: id.to_string(),
            model: id.to_string(),
            label: base,
            description: String::new(),
            more: false,
            efforts: effort.iter().cloned().collect(),
            ids: if effort.is_some() {
                vec![id.to_string()]
            } else {
                Vec::new()
            },
        });
    }
    // Efforts in their usual order, ids beside them.
    for model in &mut list {
        let mut pairs: Vec<(String, String)> =
            model.efforts.drain(..).zip(model.ids.drain(..)).collect();
        pairs.sort_by_key(|(effort, _)| EFFORTS.iter().position(|e| e == effort));
        for (effort, id) in pairs {
            model.efforts.push(effort);
            model.ids.push(id);
        }
    }
    list
}

/// `opencode/big-pickle` lines, named from the models.dev cache.
fn parse_opencode(text: &str, names: &Value) -> Vec<CliModel> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let (provider, model) = line.split_once('/')?;
            if provider.is_empty() || model.is_empty() || line.contains(' ') {
                return None;
            }
            let label = names
                .get(provider)
                .and_then(|p| p.get("models"))
                .and_then(|m| m.get(model))
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(model)
                .to_string();
            let description = names
                .get(provider)
                .and_then(|p| p.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(provider)
                .to_string();
            Some(CliModel {
                value: line.to_string(),
                model: model.to_string(),
                label,
                description,
                more: false,
                efforts: Vec::new(),
                ids: Vec::new(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_groups_efforts_in_order() {
        let text = "Fetching available models...\n\
            gemini-4-neon-high\tGemini Neon (High)\n\
            gemini-4-neon-low\tGemini Neon (Low)\n\
            gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n\
            gemini-pro-orchestrator\tOrchestrator (Carbon)\n";
        let list = parse_agy(text);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].label, "Gemini Neon");
        assert_eq!(list[0].efforts, vec!["low", "high"]);
        assert_eq!(list[0].ids, vec!["gemini-4-neon-low", "gemini-4-neon-high"]);
        assert_eq!(list[1].label, "Orchestrator (Neon)");
        assert!(list[1].efforts.is_empty());
        assert_eq!(list[2].value, "gemini-pro-orchestrator");
    }

    #[test]
    fn opencode_names_from_cache() {
        let names = serde_json::json!({
            "opencode": {"name": "OpenCode Zen", "models": {"big-pickle": {"name": "Big Pickle"}}}
        });
        let list = parse_opencode(
            "opencode/big-pickle\nopencode/flint-v1.1-free\nnoise line\n",
            &names,
        );
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].label, "Big Pickle");
        assert_eq!(list[0].value, "opencode/big-pickle");
        assert_eq!(list[0].description, "OpenCode Zen");
        assert_eq!(list[1].label, "flint-v1.1-free");
    }
}
