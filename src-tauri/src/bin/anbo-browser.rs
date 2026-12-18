use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::exit;
#[cfg(windows)]
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

// Kept out of src/bin itself: the Tauri bundler takes every file there for a
// binary of its own, whatever autobins says.
#[path = "anbo-browser/agent_cli.rs"]
mod agent_cli;
#[cfg(windows)]
#[path = "anbo-browser/browser_native_host.rs"]
mod browser_native_host;

/// What `statusline-tap --probe` prints. The app waits for this exact line
/// (`modules/anbo/transcript.rs`) before it wires the tap into a statusline.
const STATUSLINE_TAP_PROBE: &str = "anbo-statusline-tap-1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceDescriptor {
    pub version: u32,
    pub pid: u32,
    pub pipe: String,
    pub token: String,
    #[serde(rename = "startedAt")]
    pub started_at: u64,
}

/// Opens the instance's pipe and checks that the process the descriptor names
/// serves it before any token is written: a pipe of that name served by another
/// program would otherwise get the token, and through the native host it could
/// drive a signed-in browser profile.
#[cfg(windows)]
pub fn open_instance_pipe(
    desc: &InstanceDescriptor,
) -> Result<tokio::net::windows::named_pipe::NamedPipeClient, String> {
    use std::os::windows::io::AsRawHandle;
    let client = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(&desc.pipe)
        .map_err(|e| format!("failed to connect to named pipe {}: {e}", desc.pipe))?;
    let mut server = 0u32;
    // SAFETY: the handle belongs to `client`, which outlives the call.
    let ok = unsafe {
        windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId(
            client.as_raw_handle(),
            &mut server,
        )
    };
    if ok == 0 {
        return Err(format!(
            "could not tell which process serves {}: {}",
            desc.pipe,
            std::io::Error::last_os_error()
        ));
    }
    if server != desc.pid {
        return Err(format!(
            "{} is served by process {server}, not by Anbo (process {})",
            desc.pipe, desc.pid
        ));
    }
    Ok(client)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserRequest {
    pub version: u32,
    pub id: String,
    pub token: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(
        default,
        rename = "clientInfo",
        skip_serializing_if = "Option::is_none"
    )]
    pub client_info: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserResponse {
    pub version: u32,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<BrowserError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserError {
    pub code: String,
    pub message: String,
}

fn descriptor_path() -> Option<PathBuf> {
    // Another Anbo than the installed one, such as a development build: the
    // path of its instance.json (round 179).
    if let Some(path) = std::env::var_os("ANBO_INSTANCE").map(PathBuf::from) {
        return path.exists().then_some(path);
    }
    let local_data = dirs::data_local_dir()?;
    let path = local_data
        .join("com.anbo.desktop")
        .join("runtime")
        .join("browser")
        .join("instance.json");
    if path.exists() {
        Some(path)
    } else {
        None
    }
}

fn read_descriptor() -> Result<InstanceDescriptor, (i32, String)> {
    let path = descriptor_path().ok_or_else(|| {
        (
            3,
            "Anbo is not running or Browser Automation is disabled (instance.json not found)"
                .to_string(),
        )
    })?;
    let content = fs::read_to_string(&path).map_err(|e| {
        (
            3,
            format!("failed to read descriptor {}: {e}", path.display()),
        )
    })?;
    serde_json::from_str::<InstanceDescriptor>(&content)
        .map_err(|e| (3, format!("invalid descriptor format: {e}")))
}

/// `anbo-browser statusline-tap --out <dir> [--pass]`: Claude Code runs it as
/// the statusline of a session Anbo started. It records the plan limits, the
/// model and the effort in the statusline input under
/// `<dir>/<session id>.json`, and with `--pass`
/// hands that input on unchanged to the user's own statusline after the pipe.
/// It never fails the statusline: every error only skips the record.
/// `--probe` only answers [`STATUSLINE_TAP_PROBE`], so Anbo can tell a tap
/// that knows this command from an older file in the same place.
fn statusline_tap(args: &[String]) {
    use std::io::{Read, Write};
    if args.iter().any(|argument| argument == "--probe") {
        println!("{STATUSLINE_TAP_PROBE}");
        return;
    }
    let mut out = None;
    let mut pass = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--out" => {
                out = args.get(index + 1).map(PathBuf::from);
                index += 1;
            }
            "--pass" => pass = true,
            _ => {}
        }
        index += 1;
    }
    let mut input = Vec::new();
    let _ = std::io::stdin().take(1024 * 1024).read_to_end(&mut input);
    if pass {
        let mut stdout = std::io::stdout();
        let _ = stdout.write_all(&input);
        let _ = stdout.flush();
    }
    if let Some(dir) = out {
        let _ = record_claude_limits(&dir, &input);
    }
}

fn record_claude_limits(dir: &std::path::Path, input: &[u8]) -> Option<()> {
    let value: Value = serde_json::from_slice(input).ok()?;
    let session = value["session_id"].as_str()?;
    if session.is_empty()
        || session.len() > 64
        || !session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    let number = |value: &Value| {
        value
            .as_f64()
            .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
    };
    let mut limits = Vec::new();
    for (key, minutes) in [("five_hour", 300), ("seven_day", 10080)] {
        let entry = &value["rate_limits"][key];
        if let Some(used) = number(&entry["used_percentage"]) {
            limits.push(json!({
                "windowMinutes": minutes,
                "usedPercent": used,
                "resetsAt": number(&entry["resets_at"]).map(|at| at as i64),
            }));
        }
    }
    // Short plain names only: they are shown as they are.
    let name = |value: &Value| {
        value
            .as_str()
            .map(str::trim)
            .filter(|text| {
                !text.is_empty()
                    && text.len() <= 80
                    && text
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "-_.[] ".contains(c))
            })
            .map(str::to_string)
    };
    let model = name(&value["model"]["id"]);
    let effort = name(&value["effort"]["level"]);
    if limits.is_empty() && model.is_none() && effort.is_none() {
        return None;
    }
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    fs::create_dir_all(dir).ok()?;
    let target = dir.join(format!("{session}.json"));
    let temporary = dir.join(format!("{session}.json.{}.tmp", std::process::id()));
    fs::write(
        &temporary,
        json!({ "limits": limits, "at": at, "model": model, "effort": effort }).to_string(),
    )
    .ok()?;
    if fs::rename(&temporary, &target).is_err() {
        let _ = fs::remove_file(&temporary);
        return None;
    }
    Some(())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args
        .get(1)
        .is_some_and(|argument| argument == "statusline-tap")
    {
        statusline_tap(&args[2..]);
        return;
    }
    if args
        .get(1)
        .is_some_and(|argument| argument == "--native-host-version")
    {
        println!("anbo-native-host-2");
        return;
    }
    #[cfg(windows)]
    if let Some(origin) = args
        .get(1)
        .filter(|value| value.starts_with("chrome-extension://"))
    {
        match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime.block_on(browser_native_host::run(origin)),
            Err(error) => eprintln!("Native browser host runtime failed: {error}"),
        }
        return;
    }
    run_cli(args);
}

#[tokio::main]
async fn run_cli(args: Vec<String>) {
    if args.len() < 2 {
        print_usage();
        exit(2);
    }

    let subcommand = args[1].as_str();
    if matches!(subcommand, "help" | "--help" | "-h") {
        print_usage();
        return;
    }
    if matches!(subcommand, "version" | "--version" | "-V") {
        println!("anbo-browser {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if subcommand == "mcp" && args.get(2).map(|s| s.as_str()) == Some("--stdio") {
        run_mcp_stdio().await;
        return;
    }
    if matches!(subcommand, "agent" | "task")
        && (args.len() == 2
            || args[2..]
                .iter()
                .any(|a| matches!(a.as_str(), "--help" | "-h" | "help")))
    {
        print!("{}", agent_cli::usage());
        return;
    }

    let is_json = args.iter().any(|a| a == "--json");
    let desc = match read_descriptor() {
        Ok(d) => d,
        Err((code, msg)) => {
            if is_json {
                println!(
                    "{}",
                    json!({ "ok": false, "error": { "code": "automation_disabled", "message": msg } })
                );
            } else {
                eprintln!("Error: {msg}");
            }
            exit(code);
        }
    };

    if matches!(subcommand, "agent" | "task") {
        exit(agent_cli::run(&desc, subcommand, &args[2..]).await);
    }

    let (method, params) = match parse_cli_args(subcommand, &args[2..]) {
        Ok(res) => res,
        Err(msg) => {
            if is_json {
                println!(
                    "{}",
                    json!({ "ok": false, "error": { "code": "invalid_request", "message": msg } })
                );
            } else {
                eprintln!("Invalid arguments: {msg}");
            }
            exit(2);
        }
    };

    match execute_ipc_command(&desc, &method, params, None).await {
        Ok(res) => {
            if is_json {
                println!("{}", serde_json::to_string(&res).unwrap());
            } else if res.get("snapshot").is_some() {
                println!("{}", res.get("snapshot").unwrap().as_str().unwrap_or(""));
            } else {
                println!("{}", serde_json::to_string_pretty(&res).unwrap());
            }
            exit(0);
        }
        Err((code, err_msg)) => {
            if is_json {
                println!(
                    "{}",
                    json!({ "ok": false, "error": { "code": "command_failed", "message": err_msg } })
                );
            } else {
                eprintln!("Command failed: {err_msg}");
            }
            exit(code);
        }
    }
}

fn print_usage() {
    eprintln!("Usage: anbo-browser <command> [options] [--json]");
    eprintln!("Commands:");
    eprintln!("  open --url <url> [--workspace <root>] Open a background browser tab");
    eprintln!("  tabs                                  List active browser tabs");
    eprintln!("  get-url --tab <id>                    Get tab's current URL");
    eprintln!("  navigate --tab <id> --url <url>       Navigate tab to URL");
    eprintln!("  reload --tab <id>                     Reload tab");
    eprintln!("  back --tab <id>                       Navigate back");
    eprintln!("  forward --tab <id>                    Navigate forward");
    eprintln!("  stop --tab <id>                       Stop page load");
    eprintln!("  snapshot --tab <id> [--max-chars <n>] Get bounded snapshot with stable refs");
    eprintln!("  click --tab <id> --ref <ref>          Click element by ref (e.g. g3-e12)");
    eprintln!("  type --tab <id> --ref <ref> --text \"msg\" [--append]");
    eprintln!("  press --tab <id> --key <key>          Press keyboard key");
    eprintln!("  scroll --tab <id> [--x 0] [--y 600]   Scroll page");
    eprintln!("  wait --tab <id> --text \"msg\" [--timeout 10000]");
    eprintln!("  screenshot --tab <id> [--context <task>] [--label <step>] [--workspace <root>]");
    eprintln!("  mcp --stdio                           Run Model Context Protocol stdio server");
    eprintln!("  agent list|start|send|wait|show|read  Drive agents (anbo-browser agent --help)");
    eprintln!("  task list|run|enable|disable|delete   Scheduled tasks of the workspace");
}

fn parse_cli_args(subcommand: &str, args: &[String]) -> Result<(String, Value), String> {
    let mut tab_id = None;
    let mut url = None;
    let mut ref_id = None;
    let mut text = None;
    let mut key = None;
    let mut append = false;
    let mut x = 0.0;
    let mut y = 0.0;
    let mut timeout = 10000u64;
    let mut max_chars = None;
    let mut workspace = None;
    let mut context = None;
    let mut label = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--tab" => {
                i += 1;
                tab_id = Some(
                    args.get(i)
                        .ok_or("missing value for --tab")?
                        .parse::<i64>()
                        .map_err(|_| "invalid tab id")?,
                );
            }
            "--url" => {
                i += 1;
                url = Some(args.get(i).ok_or("missing value for --url")?.clone());
            }
            "--ref" => {
                i += 1;
                ref_id = Some(args.get(i).ok_or("missing value for --ref")?.clone());
            }
            "--text" => {
                i += 1;
                text = Some(args.get(i).ok_or("missing value for --text")?.clone());
            }
            "--key" => {
                i += 1;
                key = Some(args.get(i).ok_or("missing value for --key")?.clone());
            }
            "--append" => {
                append = true;
            }
            "--x" => {
                i += 1;
                x = args
                    .get(i)
                    .ok_or("missing value for --x")?
                    .parse::<f64>()
                    .map_err(|_| "invalid x")?;
            }
            "--y" => {
                i += 1;
                y = args
                    .get(i)
                    .ok_or("missing value for --y")?
                    .parse::<f64>()
                    .map_err(|_| "invalid y")?;
            }
            "--timeout" => {
                i += 1;
                timeout = args
                    .get(i)
                    .ok_or("missing value for --timeout")?
                    .parse::<u64>()
                    .map_err(|_| "invalid timeout")?;
            }
            "--max-chars" => {
                i += 1;
                max_chars = Some(
                    args.get(i)
                        .ok_or("missing value for --max-chars")?
                        .parse::<u64>()
                        .map_err(|_| "invalid max chars")?,
                );
            }
            "--workspace" => {
                i += 1;
                workspace = Some(args.get(i).ok_or("missing value for --workspace")?.clone());
            }
            "--json" => {}
            "--context" | "--label" if subcommand == "screenshot" => {
                let option = args[i].clone();
                i += 1;
                let value = args
                    .get(i)
                    .ok_or_else(|| format!("missing value for {option}"))?
                    .clone();
                if option == "--context" {
                    context = Some(value);
                } else {
                    label = Some(value);
                }
            }
            other => return Err(format!("unknown option '{other}'")),
        }
        i += 1;
    }

    match subcommand {
        "open" => Ok((
            "open".to_string(),
            json!({ "url": url.ok_or("missing --url")?, "workspace": workspace }),
        )),
        "tabs" | "list_tabs" | "list-tabs" => Ok(("list_tabs".to_string(), json!({}))),
        "get-url" => Ok((
            "get_url".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")? }),
        )),
        "navigate" => Ok((
            "navigate".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "url": url.ok_or("missing --url")? }),
        )),
        "reload" => Ok((
            "reload".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")? }),
        )),
        "back" => Ok((
            "back".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")? }),
        )),
        "forward" => Ok((
            "forward".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")? }),
        )),
        "stop" => Ok((
            "stop".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")? }),
        )),
        "snapshot" => Ok((
            "snapshot".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "maxChars": max_chars }),
        )),
        "click" => Ok((
            "click".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "ref": ref_id.ok_or("missing --ref")? }),
        )),
        "type" => Ok((
            "type_text".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "ref": ref_id.ok_or("missing --ref")?, "text": text.ok_or("missing --text")?, "append": append }),
        )),
        "press" => Ok((
            "press_key".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "key": key.ok_or("missing --key")? }),
        )),
        "scroll" => Ok((
            "scroll".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "x": x, "y": y }),
        )),
        "wait" => Ok((
            "wait".to_string(),
            json!({ "tabId": tab_id.ok_or("missing --tab")?, "text": text.ok_or("missing --text")?, "timeout": timeout }),
        )),
        "screenshot" => {
            let mut params = json!({ "tabId": tab_id.ok_or("missing --tab")? });
            for (key, value) in [
                ("workspace", workspace),
                ("context", context),
                ("label", label),
            ] {
                if let Some(value) = value {
                    params[key] = json!(value);
                }
            }
            Ok(("screenshot".into(), params))
        }
        other => Err(format!("unknown command '{other}'")),
    }
}

async fn execute_ipc_command(
    desc: &InstanceDescriptor,
    method: &str,
    params: Value,
    client_info: Option<Value>,
) -> Result<Value, (i32, String)> {
    #[cfg(windows)]
    {
        let client = open_instance_pipe(desc).map_err(|e| (3, e))?;

        let (reader, mut writer) = tokio::io::split(client);
        let mut buf_reader = BufReader::new(reader);

        let req = BrowserRequest {
            version: 1,
            id: format!(
                "cli-{}",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ),
            token: desc.token.clone(),
            method: method.to_string(),
            params,
            client_info,
        };

        let mut req_bytes = serde_json::to_vec(&req).map_err(|e| (4, e.to_string()))?;
        req_bytes.push(b'\n');

        writer
            .write_all(&req_bytes)
            .await
            .map_err(|e| (4, format!("pipe write error: {e}")))?;
        writer
            .flush()
            .await
            .map_err(|e| (4, format!("pipe flush error: {e}")))?;

        let mut line = String::new();
        buf_reader
            .read_line(&mut line)
            .await
            .map_err(|e| (4, format!("pipe read error: {e}")))?;

        let resp: BrowserResponse =
            serde_json::from_str(&line).map_err(|e| (4, format!("invalid response JSON: {e}")))?;

        if resp.ok {
            Ok(resp.result.unwrap_or(json!({})))
        } else {
            let err_msg = resp
                .error
                .map(|e| format!("[{}] {}", e.code, e.message))
                .unwrap_or_else(|| "unknown error".to_string());
            Err((4, err_msg))
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (desc, method, params, client_info);
        Err((
            3,
            "browser automation is only supported on Windows".to_string(),
        ))
    }
}

async fn run_mcp_stdio() {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin);
    let mut line = String::new();
    let mut client_info = None;
    let mut instance_bytes = [0u8; 32];
    if getrandom::fill(&mut instance_bytes).is_err() {
        return;
    }
    let instance = instance_bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();

    while let Ok(n) = reader.read_line(&mut line).await {
        if n == 0 {
            break;
        }
        let input_line = line.clone();
        line.clear();

        let Ok(req) = serde_json::from_str::<Value>(&input_line) else {
            continue;
        };

        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let id = req.get("id").cloned();

        match method {
            "initialize" => {
                client_info = req
                    .pointer("/params/clientInfo/name")
                    .and_then(Value::as_str)
                    .filter(|name| name.len() <= 128)
                    .map(|name| json!({"name": name, "instance":instance}))
                    .or_else(|| Some(json!({"instance":instance})));
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {
                            "tools": {}
                        },
                        "serverInfo": {
                            "name": "anbo-browser",
                            "version": env!("CARGO_PKG_VERSION")
                        },
                        "instructions": format!(
                            "{} {}",
                            anbo_lib::modules::browser_automation::mcp::SERVER_INSTRUCTIONS,
                            anbo_lib::modules::browser_automation::mcp::BROWSER_SESSION_INSTRUCTIONS
                        )
                    }
                });
                let _ = stdout
                    .write_all(format!("{}\n", serde_json::to_string(&resp).unwrap()).as_bytes())
                    .await;
                let _ = stdout.flush().await;
            }
            "tools/list" => {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": anbo_lib::modules::browser_automation::mcp::tool_definitions()
                    }
                });
                let _ = stdout
                    .write_all(format!("{}\n", serde_json::to_string(&resp).unwrap()).as_bytes())
                    .await;
                let _ = stdout.flush().await;
            }
            "tools/call" => {
                let params_obj = req.get("params").cloned().unwrap_or(json!({}));
                let name = params_obj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let tool_args = params_obj.get("arguments").cloned().unwrap_or(json!({}));

                let mapped_method =
                    anbo_lib::modules::browser_automation::mcp::tool_name_to_method(name)
                        .unwrap_or("");

                if mapped_method.is_empty() {
                    let resp = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } });
                    let _ = stdout
                        .write_all(
                            format!("{}\n", serde_json::to_string(&resp).unwrap()).as_bytes(),
                        )
                        .await;
                    let _ = stdout.flush().await;
                    continue;
                }

                let desc_res = read_descriptor();
                let result_val = match desc_res {
                    Ok(desc) => match execute_ipc_command(
                        &desc,
                        mapped_method,
                        tool_args,
                        client_info.clone(),
                    )
                    .await
                    {
                        Ok(val) => {
                            json!({ "content": [{ "type": "text", "text": serde_json::to_string_pretty(&val).unwrap() }] })
                        }
                        Err((_, err_msg)) => {
                            json!({ "isError": true, "content": [{ "type": "text", "text": format!("Error: {err_msg}") }] })
                        }
                    },
                    Err((_, err_msg)) => {
                        json!({ "isError": true, "content": [{ "type": "text", "text": format!("Automation disabled: {err_msg}") }] })
                    }
                };

                let resp = json!({ "jsonrpc": "2.0", "id": id, "result": result_val });
                let _ = stdout
                    .write_all(format!("{}\n", serde_json::to_string(&resp).unwrap()).as_bytes())
                    .await;
                let _ = stdout.flush().await;
            }
            _ => {
                if id.is_some() {
                    let resp = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } });
                    let _ = stdout
                        .write_all(
                            format!("{}\n", serde_json::to_string(&resp).unwrap()).as_bytes(),
                        )
                        .await;
                    let _ = stdout.flush().await;
                }
            }
        }
    }
    if let (Some(info), Ok(desc)) = (client_info, read_descriptor()) {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            execute_ipc_command(&desc, "end_client_session", json!({}), Some(info)),
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screenshot_cli_forwards_context_without_null_workspace() {
        let (_, minimal) = parse_cli_args("screenshot", &["--tab".into(), "1".into()]).unwrap();
        assert_eq!(minimal, json!({"tabId":1}));
        let args: Vec<String> = [
            "--tab",
            "1",
            "--context",
            "youtube playback",
            "--label",
            "after pause",
            "--workspace",
            "D:/work",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let (_, params) = parse_cli_args("screenshot", &args).unwrap();
        assert_eq!(
            params,
            json!({"tabId":1,"context":"youtube playback","label":"after pause","workspace":"D:/work"})
        );
    }

    #[test]
    fn test_parse_cli_args_tab_list_aliases() {
        for command in ["tabs", "list_tabs", "list-tabs"] {
            let (method, _) = parse_cli_args(command, &[]).unwrap();
            assert_eq!(method, "list_tabs");
        }
    }

    #[test]
    fn test_parse_cli_args_click() {
        let args = vec![
            "--tab".to_string(),
            "1".to_string(),
            "--ref".to_string(),
            "g3-e12".to_string(),
        ];
        let (method, params) = parse_cli_args("click", &args).unwrap();
        assert_eq!(method, "click");
        assert_eq!(params.get("tabId").unwrap().as_i64(), Some(1));
        assert_eq!(params.get("ref").unwrap().as_str(), Some("g3-e12"));
    }

    #[test]
    fn test_parse_cli_args_open_with_workspace() {
        let args = vec![
            "--url".to_string(),
            "https://example.com".to_string(),
            "--workspace".to_string(),
            "C:/work/alpha".to_string(),
        ];
        let (method, params) = parse_cli_args("open", &args).unwrap();
        assert_eq!(method, "open");
        assert_eq!(params["url"], "https://example.com");
        assert_eq!(params["workspace"], "C:/work/alpha");
    }

    #[test]
    fn test_parse_cli_args_snapshot_with_limit() {
        let args = vec![
            "--tab".to_string(),
            "7".to_string(),
            "--max-chars".to_string(),
            "4000".to_string(),
        ];
        let (method, params) = parse_cli_args("snapshot", &args).unwrap();
        assert_eq!(method, "snapshot");
        assert_eq!(params["tabId"], 7);
        assert_eq!(params["maxChars"], 4000);
    }
}
