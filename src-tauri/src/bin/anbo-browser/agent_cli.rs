//! `anbo-browser agent ...` and `anbo-browser task ...` (round 179, as T3's
//! `t3 thread`): a script, Windows Task Scheduler or any other program drives
//! Anbo's agents and scheduled tasks through the same local pipe and token as
//! the browser commands, so there is no port of its own to open.
//!
//! The workspace is the folder the command runs in, or the nearest one above
//! it that Anbo has open, unless `--workspace` names one.

use serde_json::{json, Value};
use std::io::Read;
use std::time::{Duration, Instant};

use crate::{execute_ipc_command, InstanceDescriptor};

/// Exit codes, as `t3 thread --wait` uses them.
const EXIT_OK: i32 = 0;
const EXIT_FAILED: i32 = 1;
const EXIT_NEEDS_INPUT: i32 = 2;
const EXIT_USAGE: i32 = 2;

#[derive(Default, Debug)]
struct Options {
    workspace: Option<String>,
    worktree: bool,
    wait: bool,
    json: bool,
    prompt: Option<String>,
    timeout: Option<Duration>,
    cursor: Option<String>,
    positional: Vec<String>,
}

fn parse(args: &[String]) -> Result<Options, String> {
    let mut options = Options::default();
    let mut index = 0;
    let value = |index: usize, name: &str| -> Result<String, String> {
        args.get(index + 1)
            .cloned()
            .ok_or_else(|| format!("{name} needs a value"))
    };
    while index < args.len() {
        match args[index].as_str() {
            "--workspace" => {
                options.workspace = Some(value(index, "--workspace")?);
                index += 1;
            }
            "--prompt" | "--message" => {
                options.prompt = Some(value(index, "--prompt")?);
                index += 1;
            }
            "--timeout" => {
                let seconds: f64 = value(index, "--timeout")?
                    .parse()
                    .map_err(|_| "--timeout takes seconds".to_string())?;
                if !(seconds.is_finite() && seconds > 0.0) {
                    return Err("--timeout takes a number of seconds above 0".into());
                }
                options.timeout = Some(Duration::from_secs_f64(seconds));
                index += 1;
            }
            "--cursor" => {
                options.cursor = Some(value(index, "--cursor")?);
                index += 1;
            }
            "--worktree" => options.worktree = true,
            "--wait" => options.wait = true,
            "--json" => options.json = true,
            flag if flag.starts_with("--") => return Err(format!("unknown option {flag}")),
            positional => options.positional.push(positional.to_string()),
        }
        index += 1;
    }
    Ok(options)
}

/// `-` reads the text from stdin, so a long prompt needs no quoting.
fn text_argument(text: &str) -> Result<String, String> {
    if text != "-" {
        return Ok(text.to_string());
    }
    let mut read = String::new();
    std::io::stdin()
        .read_to_string(&mut read)
        .map_err(|e| format!("cannot read stdin: {e}"))?;
    let read = read.trim().to_string();
    if read.is_empty() {
        return Err("stdin was empty".into());
    }
    Ok(read)
}

fn not_open(message: &str) -> bool {
    message.contains("workspace_not_found") || message.contains("not open in Anbo")
}

async fn call(
    desc: &InstanceDescriptor,
    method: &str,
    params: Value,
) -> Result<Value, (i32, String)> {
    execute_ipc_command(desc, method, params, None).await
}

/// The workspace to act in: `--workspace`, else the current folder or the
/// nearest folder above it that Anbo has open.
async fn workspace(desc: &InstanceDescriptor, options: &Options) -> Result<String, (i32, String)> {
    if let Some(workspace) = &options.workspace {
        return Ok(workspace.clone());
    }
    let cwd =
        std::env::current_dir().map_err(|e| (EXIT_FAILED, format!("no current folder: {e}")))?;
    for folder in cwd.ancestors() {
        let candidate = folder.to_string_lossy().into_owned();
        match call(desc, "agent_list", json!({ "workspace": candidate })).await {
            Ok(_) => return Ok(candidate),
            Err((_, message)) if not_open(&message) => continue,
            Err(error) => return Err(error),
        }
    }
    Err((
        EXIT_FAILED,
        format!(
            "{} is not inside a workspace open in Anbo; pass --workspace <root or space id>",
            cwd.display()
        ),
    ))
}

struct Finished {
    outcome: &'static str,
    phase: Option<String>,
    reply: Option<String>,
    code: i32,
}

/// Waits for the agent's turn to end, then reads its answer. The answer is
/// its last message in the transcript for Claude and Codex.
async fn wait_for_turn(
    desc: &InstanceDescriptor,
    workspace: &str,
    agent_id: &str,
    started: bool,
    timeout: Option<Duration>,
) -> Result<Finished, (i32, String)> {
    let deadline = timeout.map(|timeout| Instant::now() + timeout);
    if !started {
        // A message just sent takes a moment to start a turn; without this
        // the wait below would see the idle state from before it.
        let _ = call(
            desc,
            "agent_wait",
            json!({ "workspace": workspace, "agentId": agent_id, "status": "working", "timeout": 30_000 }),
        )
        .await;
    }
    let phase = loop {
        let left = deadline.map(|deadline| deadline.saturating_duration_since(Instant::now()));
        if left.is_some_and(|left| left.is_zero()) {
            return Ok(Finished {
                outcome: "timeout",
                phase: None,
                reply: None,
                code: EXIT_FAILED,
            });
        }
        let slice = left.map_or(50_000, |left| left.as_millis().clamp(100, 50_000) as u64);
        let answer = call(
            desc,
            "agent_wait",
            json!({ "workspace": workspace, "agentId": agent_id, "status": "waiting", "timeout": slice }),
        )
        .await?;
        if answer["matched"] == true {
            break answer["agent"]["phase"].as_str().map(str::to_string);
        }
        if answer["closed"] == true {
            return Ok(Finished {
                outcome: "closed",
                phase: None,
                reply: None,
                code: EXIT_FAILED,
            });
        }
    };
    let reply = call(
        desc,
        "agent_reply",
        json!({ "workspace": workspace, "agentId": agent_id }),
    )
    .await
    .ok()
    .and_then(|answer| answer["reply"].as_str().map(str::to_string));
    Ok(if phase.as_deref() == Some("attention") {
        Finished {
            outcome: "needs_input",
            phase,
            reply,
            code: EXIT_NEEDS_INPUT,
        }
    } else {
        Finished {
            outcome: "finished",
            phase,
            reply,
            code: EXIT_OK,
        }
    })
}

fn print_finished(finished: &Finished) {
    match finished.outcome {
        "needs_input" => eprintln!("The agent is waiting for you in Anbo."),
        "closed" => eprintln!("The agent ended before its turn did."),
        "timeout" => eprintln!("The agent was still working when --timeout ran out."),
        _ => {}
    }
    if let Some(reply) = &finished.reply {
        println!("{reply}");
    }
}

fn finished_json(finished: &Finished) -> Value {
    json!({ "outcome": finished.outcome, "phase": finished.phase, "reply": finished.reply })
}

pub fn usage() -> &'static str {
    concat!(
        "Usage:\n",
        "  anbo-browser agent list                          Agents in the workspace\n",
        "  anbo-browser agent start [launcher] [--worktree] [--prompt <text>|-] [--wait]\n",
        "                                                    Start an agent (default claude); prints its id\n",
        "  anbo-browser agent send <agent> <message|-> [--wait]\n",
        "  anbo-browser agent wait <agent> [--timeout <s>]   Until its turn ends\n",
        "  anbo-browser agent show <agent>                  Its state and last answer\n",
        "  anbo-browser agent read <agent> [--cursor <c>]   Its terminal, from a cursor\n",
        "  anbo-browser task list                           Scheduled tasks of the workspace\n",
        "  anbo-browser task run|enable|disable|delete <task id>\n",
        "Options: --workspace <root or space id> (default: this folder or the nearest open one above),\n",
        "  --json, --timeout <seconds>. --wait prints the answer; exit 1 if the agent ended or\n",
        "  --timeout ran out, 2 if it waits for you.\n",
        "ANBO_INSTANCE=<path of instance.json> talks to another Anbo, such as a development build.\n",
    )
}

/// Runs `agent ...` or `task ...` and answers the process exit code.
pub async fn run(desc: &InstanceDescriptor, group: &str, args: &[String]) -> i32 {
    let options = match parse(args) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}\n\n{}", usage());
            return EXIT_USAGE;
        }
    };
    let json_mode = options.json;
    match act(desc, group, options).await {
        Ok(code) => code,
        Err((code, message)) => {
            if json_mode {
                println!(
                    "{}",
                    json!({ "ok": false, "error": { "message": message } })
                );
            } else {
                eprintln!("Error: {message}");
            }
            if code == 0 {
                EXIT_FAILED
            } else {
                code
            }
        }
    }
}

async fn act(
    desc: &InstanceDescriptor,
    group: &str,
    options: Options,
) -> Result<i32, (i32, String)> {
    let action = options.positional.first().map(String::as_str).unwrap_or("");
    let target = options.positional.get(1).cloned();
    let need_target = |what: &str| -> Result<String, (i32, String)> {
        target.clone().ok_or_else(|| {
            (
                EXIT_USAGE,
                format!("{group} {action} needs {what}\n\n{}", usage()),
            )
        })
    };
    match (group, action) {
        ("agent", "list") => {
            let workspace = workspace(desc, &options).await?;
            let answer = call(desc, "agent_list", json!({ "workspace": workspace })).await?;
            if options.json {
                println!(
                    "{}",
                    json!({ "ok": true, "workspace": answer["workspace"], "agents": answer["agents"] })
                );
            } else {
                for agent in answer["agents"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{}\t{}\t{}",
                        agent["name"].as_str().unwrap_or(""),
                        agent["cli"].as_str().unwrap_or(""),
                        agent["phase"]
                            .as_str()
                            .or(agent["status"].as_str())
                            .unwrap_or(""),
                        agent["agentId"].as_str().unwrap_or("")
                    );
                }
            }
            Ok(EXIT_OK)
        }
        ("agent", "start") => {
            let workspace = workspace(desc, &options).await?;
            let launcher = target.clone().unwrap_or_else(|| "claude".to_string());
            let prompt = options
                .prompt
                .as_deref()
                .map(text_argument)
                .transpose()
                .map_err(|m| (EXIT_USAGE, m))?;
            let answer = call(
                desc,
                "agent_spawn",
                json!({ "workspace": workspace, "agent": launcher, "worktree": options.worktree, "timeout": 50_000 }),
            )
            .await?;
            let agent = &answer["agent"];
            let agent_id = agent["agentId"].as_str().unwrap_or("").to_string();
            if agent_id.is_empty() {
                return Err((EXIT_FAILED, "Anbo started nothing it could name".into()));
            }
            let mut sent = false;
            let mut finished = None;
            if let Some(prompt) = prompt {
                call(
                    desc,
                    "agent_send",
                    json!({ "workspace": workspace, "agentId": agent_id, "message": prompt, "timeout": 50_000 }),
                )
                .await?;
                sent = true;
                if options.wait {
                    finished = Some(
                        wait_for_turn(desc, &workspace, &agent_id, false, options.timeout).await?,
                    );
                }
            }
            if options.json {
                let mut out = json!({ "ok": true, "agentId": agent_id, "name": agent["name"], "worktree": agent["worktree"], "sent": sent });
                if let Some(finished) = &finished {
                    out["turn"] = finished_json(finished);
                }
                println!("{out}");
            } else {
                println!("{agent_id}");
                if let Some(finished) = &finished {
                    print_finished(finished);
                }
            }
            Ok(finished.map_or(EXIT_OK, |finished| finished.code))
        }
        ("agent", "send") => {
            let workspace = workspace(desc, &options).await?;
            let agent_id = need_target("an agent id or name")?;
            let message = match options.positional.get(2).or(options.prompt.as_ref()) {
                Some(text) => text_argument(text).map_err(|m| (EXIT_USAGE, m))?,
                None => {
                    return Err((
                        EXIT_USAGE,
                        format!("agent send needs a message\n\n{}", usage()),
                    ))
                }
            };
            let answer = call(
                desc,
                "agent_send",
                json!({ "workspace": workspace, "agentId": agent_id, "message": message, "timeout": 50_000 }),
            )
            .await?;
            let finished = if options.wait {
                Some(wait_for_turn(desc, &workspace, &agent_id, false, options.timeout).await?)
            } else {
                None
            };
            if options.json {
                let mut out = json!({ "ok": true, "agentId": agent_id, "delivery": answer["delivery"], "queued": answer["queued"] });
                if let Some(finished) = &finished {
                    out["turn"] = finished_json(finished);
                }
                println!("{out}");
            } else if let Some(finished) = &finished {
                print_finished(finished);
            }
            Ok(finished.map_or(EXIT_OK, |finished| finished.code))
        }
        ("agent", "wait") => {
            let workspace = workspace(desc, &options).await?;
            let agent_id = need_target("an agent id or name")?;
            let finished =
                wait_for_turn(desc, &workspace, &agent_id, true, options.timeout).await?;
            if options.json {
                println!(
                    "{}",
                    json!({ "ok": true, "agentId": agent_id, "turn": finished_json(&finished) })
                );
            } else {
                print_finished(&finished);
            }
            Ok(finished.code)
        }
        ("agent", "show") => {
            let workspace = workspace(desc, &options).await?;
            let agent_id = need_target("an agent id or name")?;
            let status = call(
                desc,
                "agent_status",
                json!({ "workspace": workspace, "agentId": agent_id }),
            )
            .await?;
            let reply = call(
                desc,
                "agent_reply",
                json!({ "workspace": workspace, "agentId": agent_id }),
            )
            .await
            .ok()
            .and_then(|answer| answer["reply"].as_str().map(str::to_string));
            let agent = &status["agent"];
            if options.json {
                println!("{}", json!({ "ok": true, "agent": agent, "reply": reply }));
            } else {
                println!(
                    "{} ({}) {}",
                    agent["name"].as_str().unwrap_or(&agent_id),
                    agent["cli"].as_str().unwrap_or(""),
                    agent["phase"]
                        .as_str()
                        .or(agent["status"].as_str())
                        .unwrap_or("")
                );
                if let Some(reply) = reply {
                    println!("\n{reply}");
                }
            }
            Ok(EXIT_OK)
        }
        ("agent", "read") => {
            let workspace = workspace(desc, &options).await?;
            let agent_id = need_target("an agent id or name")?;
            let mut params = json!({ "workspace": workspace, "agentId": agent_id });
            if let Some(cursor) = &options.cursor {
                params["cursor"] = json!(cursor);
            }
            let answer = call(desc, "agent_read", params).await?;
            if options.json {
                println!(
                    "{}",
                    json!({ "ok": true, "output": answer["output"], "cursor": answer["cursor"], "reset": answer["reset"] })
                );
            } else {
                println!("{}", answer["output"].as_str().unwrap_or(""));
                if let Some(cursor) = answer["cursor"].as_str() {
                    eprintln!("cursor: {cursor}");
                }
            }
            Ok(EXIT_OK)
        }
        ("task", "list") => {
            let workspace = workspace(desc, &options).await?;
            let answer = call(desc, "schedule_list", json!({ "workspace": workspace })).await?;
            if options.json {
                println!("{}", json!({ "ok": true, "tasks": answer["tasks"] }));
            } else {
                for task in answer["tasks"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{}\t{}\t{}\t{}",
                        task["taskId"].as_str().unwrap_or(""),
                        if task["enabled"] == true { "on" } else { "off" },
                        task["nextRunAt"].as_str().unwrap_or("-"),
                        task["when"].as_str().unwrap_or(""),
                        task["title"].as_str().unwrap_or("")
                    );
                }
            }
            Ok(EXIT_OK)
        }
        ("task", "run" | "enable" | "disable" | "delete") => {
            let workspace = workspace(desc, &options).await?;
            let task_id = need_target("a task id (see task list)")?;
            let (method, params) = match action {
                "run" => (
                    "schedule_run",
                    json!({ "workspace": workspace, "taskId": task_id }),
                ),
                "delete" => (
                    "schedule_delete",
                    json!({ "workspace": workspace, "taskId": task_id }),
                ),
                _ => (
                    "schedule_update",
                    json!({ "workspace": workspace, "taskId": task_id, "enabled": action == "enable" }),
                ),
            };
            let answer = call(desc, method, params).await?;
            if options.json {
                println!("{}", json!({ "ok": true, "result": answer }));
            } else {
                println!("{}", answer["message"].as_str().unwrap_or("Done."));
            }
            Ok(EXIT_OK)
        }
        _ => {
            eprintln!("{}", usage());
            Ok(EXIT_USAGE)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn options_and_positionals_are_read_in_any_order() {
        let options = parse(&args(&[
            "start",
            "codex",
            "--worktree",
            "--prompt",
            "fix it",
            "--wait",
            "--timeout",
            "90",
            "--json",
        ]))
        .unwrap();
        assert_eq!(options.positional, ["start", "codex"]);
        assert!(options.worktree && options.wait && options.json);
        assert_eq!(options.prompt.as_deref(), Some("fix it"));
        assert_eq!(options.timeout, Some(Duration::from_secs(90)));
        let options = parse(&args(&[
            "send",
            "Atlas",
            "now fix it",
            "--workspace",
            "D:/repo",
        ]))
        .unwrap();
        assert_eq!(options.positional, ["send", "Atlas", "now fix it"]);
        assert_eq!(options.workspace.as_deref(), Some("D:/repo"));
    }

    #[test]
    fn bad_options_are_refused() {
        assert!(parse(&args(&["list", "--nope"])).is_err());
        assert!(parse(&args(&["wait", "x", "--timeout"])).is_err());
        assert!(parse(&args(&["wait", "x", "--timeout", "soon"])).is_err());
        assert!(parse(&args(&["wait", "x", "--timeout", "0"])).is_err());
    }

    #[test]
    fn a_folder_anbo_has_not_open_is_told_apart_from_other_errors() {
        assert!(not_open(
            "[workspace_not_found] workspace is not open in Anbo: D:/x"
        ));
        assert!(!not_open(
            "[timeout] Anbo UI did not complete the agent operation in time"
        ));
    }
}
