//! Tailscale Serve for the remote server (round 180), as T3 Code uses it.
//!
//! Anbo listens on this machine only, and `tailscale serve --http=<port>`
//! has tailscaled take the tailnet's connections on that port and hand them
//! to it. tailscaled already has its firewall rule, so Windows asks nothing,
//! and the traffic is WireGuard-encrypted between the user's devices. Anbo
//! adds that one port's rule when remote access starts with Tailscale on and
//! takes it away when it stops or Anbo quits; the user's other Serve rules
//! stay as they are.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

const CLI_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleState {
    pub installed: bool,
    /// Signed in and connected.
    pub running: bool,
    /// This machine's MagicDNS name, without the final dot.
    pub dns_name: Option<String>,
    pub ip: Option<String>,
    /// Anbo's port is served on the tailnet.
    pub serving: bool,
    pub error: Option<String>,
}

fn cli() -> Option<PathBuf> {
    for var in ["ProgramFiles", "ProgramW6432"] {
        if let Some(root) = std::env::var_os(var) {
            let path = PathBuf::from(root).join("Tailscale").join("tailscale.exe");
            if path.is_file() {
                return Some(path);
            }
        }
    }
    let name = if cfg!(windows) {
        "tailscale.exe"
    } else {
        "tailscale"
    };
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|dir| dir.join(name))
            .find(|path| path.is_file())
    })
}

struct Output {
    ok: bool,
    stdout: String,
    stderr: String,
}

/// Runs the CLI with a deadline: a tailscaled that does not answer must not
/// hold Settings or Anbo's exit.
fn run(args: &[&str]) -> Result<Output, String> {
    let cli = cli().ok_or("Tailscale is not installed")?;
    let mut command = Command::new(cli);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::modules::proc::hide_console(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let out = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(pipe) = stdout.as_mut() {
            let _ = pipe.read_to_string(&mut text);
        }
        text
    });
    let err = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(pipe) = stderr.as_mut() {
            let _ = pipe.read_to_string(&mut text);
        }
        text
    });
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if started.elapsed() > CLI_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Tailscale did not answer in time".into());
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    Ok(Output {
        ok: status.success(),
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
    })
}

/// What `tailscale serve status --json` says about one port.
fn serves(config: &Value, port: u16) -> bool {
    let target = format!("127.0.0.1:{port}");
    let tcp = config["TCP"][port.to_string()]["HTTP"].as_bool() == Some(true);
    let web = config["Web"].as_object().is_some_and(|web| {
        web.iter().any(|(host, entry)| {
            host.ends_with(&format!(":{port}"))
                && entry["Handlers"].as_object().is_some_and(|handlers| {
                    handlers.values().any(|handler| {
                        handler["Proxy"]
                            .as_str()
                            .is_some_and(|proxy| proxy.ends_with(&target))
                    })
                })
        })
    });
    tcp && web
}

pub fn state(port: Option<u16>) -> TailscaleState {
    if cli().is_none() {
        return TailscaleState::default();
    }
    let mut state = TailscaleState {
        installed: true,
        ..Default::default()
    };
    match run(&["status", "--json"]) {
        Ok(output) => {
            let status: Value = serde_json::from_str(&output.stdout).unwrap_or_default();
            state.running = status["BackendState"].as_str() == Some("Running");
            state.dns_name = status["Self"]["DNSName"]
                .as_str()
                .map(|name| name.trim_end_matches('.').to_string())
                .filter(|name| !name.is_empty());
            state.ip = status["Self"]["TailscaleIPs"].as_array().and_then(|ips| {
                ips.iter()
                    .filter_map(Value::as_str)
                    .find(|ip| !ip.contains(':'))
                    .map(str::to_string)
            });
            if !state.running {
                state.error = Some("Tailscale is not connected on this computer".into());
            }
        }
        Err(error) => state.error = Some(error),
    }
    if let (Some(port), true) = (port, state.running) {
        if let Ok(output) = run(&["serve", "status", "--json"]) {
            let config: Value = serde_json::from_str(&output.stdout).unwrap_or_default();
            state.serving = serves(&config, port);
        }
    }
    state
}

fn first_line(output: &Output) -> String {
    let text = if output.stderr.trim().is_empty() {
        &output.stdout
    } else {
        &output.stderr
    };
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ")
}

/// Serves Anbo's port on the tailnet over plain HTTP: the tunnel is already
/// encrypted, and HTTPS needs certificates the tailnet may not have on.
pub fn serve_on(port: u16) -> Result<(), String> {
    let http = format!("--http={port}");
    let target = format!("http://127.0.0.1:{port}");
    let output = run(&["serve", "--bg", "--yes", &http, &target])
        .or_else(|_| run(&["serve", "--bg", &http, &target]))?;
    if output.ok {
        Ok(())
    } else {
        Err(first_line(&output))
    }
}

pub fn serve_off(port: u16) -> Result<(), String> {
    let http = format!("--http={port}");
    let output = run(&["serve", &http, "off"])?;
    if output.ok {
        Ok(())
    } else {
        Err(first_line(&output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_port_is_served_only_with_its_tcp_and_web_entries() {
        let config = json!({
            "TCP": { "7345": { "HTTP": true } },
            "Web": { "box.tail1.ts.net:7345": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:7345" } } } }
        });
        assert!(serves(&config, 7345));
        assert!(!serves(&config, 7346));
        assert!(!serves(&json!({}), 7345));
        let other_target = json!({
            "TCP": { "7345": { "HTTP": true } },
            "Web": { "box.tail1.ts.net:7345": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3000" } } } }
        });
        assert!(!serves(&other_target, 7345));
    }
}
