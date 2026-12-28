//! Runs cloudflared for this computer's public address (round 217): one child
//! of Anbo's own with the key of this computer's tunnel, which it gets through
//! its environment, never on its command line. It ends with Anbo.
//!
//! An installed cloudflared is used where there is one; otherwise Anbo gets
//! the release named here once and checks it against its published SHA-256.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use futures_util::StreamExt;
use serde::Serialize;
use sha2::Digest;
use tauri::AppHandle;

use crate::modules::proc::{hide_console, ManagedChild};

const VERSION: &str = "2026.12.2";
const RELEASES: &str = "https://github.com/cloudflare/cloudflared/releases/download";
const SIZE_LIMIT: u64 = 120 * 1024 * 1024;
const SIGN_IN_LIMIT: Duration = Duration::from_secs(10 * 60);
const LONGEST_WAIT: Duration = Duration::from_secs(120);

/// The release's file for this platform and its SHA-256.
fn release() -> Option<(&'static str, &'static str)> {
    Some(match (std::env::consts::OS, std::env::consts::ARCH) {
        // cloudflared has no build for Windows on ARM, which runs this one.
        ("windows", _) => (
            "cloudflared-windows-amd64.exe",
            "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264",
        ),
        ("macos", "aarch64") => (
            "cloudflared-darwin-arm64.tgz",
            "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3",
        ),
        ("macos", _) => (
            "cloudflared-darwin-amd64.tgz",
            "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97",
        ),
        ("linux", "aarch64") => (
            "cloudflared-linux-arm64",
            "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947",
        ),
        ("linux", "x86_64") => (
            "cloudflared-linux-amd64",
            "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
        ),
        _ => return None,
    })
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum TunnelState {
    #[default]
    Off,
    /// Getting cloudflared, or connecting.
    Starting,
    Online,
    /// Not connected; it is tried again by itself.
    Failed,
}

#[derive(Default)]
struct Live {
    state: TunnelState,
    error: Option<String>,
    child: Option<Arc<ManagedChild>>,
}

static LIVE: LazyLock<Mutex<Live>> = LazyLock::new(Default::default);
/// Each start is a run of its own: one that is over changes nothing more.
static RUN: AtomicU64 = AtomicU64::new(0);

fn live() -> MutexGuard<'static, Live> {
    LIVE.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn state() -> (TunnelState, Option<String>) {
    let live = live();
    (live.state, live.error.clone())
}

fn set(app: &AppHandle, run: u64, state: TunnelState, error: Option<String>) {
    {
        let mut live = live();
        if RUN.load(Ordering::SeqCst) != run {
            return;
        }
        if live.state == state && live.error == error {
            return;
        }
        live.state = state;
        live.error = error;
    }
    super::announce(app, "tunnel");
}

fn folder() -> Result<PathBuf, String> {
    Ok(crate::modules::app_data::local_data_root()?.join("cloudflared"))
}

fn own_program() -> Result<PathBuf, String> {
    Ok(folder()?.join(VERSION).join(if cfg!(windows) {
        "cloudflared.exe"
    } else {
        "cloudflared"
    }))
}

fn installed() -> Option<PathBuf> {
    let own = own_program().ok().filter(|path| path.is_file());
    let programs = ["ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|root| {
            PathBuf::from(root)
                .join("cloudflared")
                .join("cloudflared.exe")
        });
    let brew = [
        "/opt/homebrew/bin/cloudflared",
        "/usr/local/bin/cloudflared",
    ]
    .into_iter()
    .map(PathBuf::from);
    own.or_else(|| programs.chain(brew).find(|path| path.is_file()))
}

/// The cloudflared to run, fetched the first time where none is installed.
async fn program() -> Result<PathBuf, String> {
    if let Some(found) = installed() {
        return Ok(found);
    }
    static ONE: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);
    let _one = ONE.lock().await;
    if let Some(found) = installed() {
        return Ok(found);
    }
    let (file, wanted) = release().ok_or("cloudflared has no build for this computer")?;
    let target = own_program()?;
    let dir = target.parent().ok_or("no folder")?.to_path_buf();
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let staged = dir.join(format!("{file}.part"));
    let fetched = fetch(&format!("{RELEASES}/{VERSION}/{file}"), &staged).await;
    let checked = fetched.and_then(|sum| {
        if sum == wanted {
            place(&staged, &target, file.ends_with(".tgz"))
        } else {
            Err("cloudflared came changed on the way; it was not used".into())
        }
    });
    let _ = std::fs::remove_file(&staged);
    checked?;
    log::info!("[remote] cloudflared {VERSION} is in place");
    Ok(target)
}

async fn fetch(url: &str, to: &Path) -> Result<String, String> {
    use std::io::Write;
    let failed = |error: reqwest::Error| {
        format!(
            "cloudflared could not be downloaded: {}",
            super::cloudflare::plain(&error)
        )
    };
    let response = crate::modules::net::client_builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|error| error.to_string())?
        .get(url)
        .send()
        .await
        .map_err(failed)?;
    if !response.status().is_success() {
        return Err(format!(
            "cloudflared could not be downloaded ({})",
            response.status()
        ));
    }
    let mut out = std::fs::File::create(to).map_err(|error| error.to_string())?;
    let mut sum = sha2::Sha256::new();
    let mut size = 0u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(failed)?;
        size += chunk.len() as u64;
        if size > SIZE_LIMIT {
            return Err("cloudflared's download is far too large; it was not used".into());
        }
        sum.update(&chunk);
        out.write_all(&chunk).map_err(|error| error.to_string())?;
    }
    out.sync_all().map_err(|error| error.to_string())?;
    Ok(sum
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn place(staged: &Path, target: &Path, packed: bool) -> Result<(), String> {
    if packed {
        let dir = target.parent().ok_or("no folder")?;
        let status = Command::new("tar")
            .arg("-xzf")
            .arg(staged)
            .arg("-C")
            .arg(dir)
            .arg("cloudflared")
            .status()
            .map_err(|error| error.to_string())?;
        if !status.success() || !target.is_file() {
            return Err("cloudflared could not be unpacked".into());
        }
    } else {
        std::fs::rename(staged, target).map_err(|error| error.to_string())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o755))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// A key is base64 of the tunnel's own small record: nothing else is handed
/// to cloudflared.
pub fn key_ok(key: &str) -> bool {
    use base64::Engine;
    key.len() < 2048
        && base64::engine::general_purpose::STANDARD
            .decode(key)
            .ok()
            .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
            .is_some_and(|record| {
                record["t"]
                    .as_str()
                    .is_some_and(super::cloudflare::tunnel_id_ok)
            })
}

pub fn stop() {
    RUN.fetch_add(1, Ordering::SeqCst);
    let mut live = live();
    live.state = TunnelState::Off;
    live.error = None;
    if let Some(child) = live.child.take() {
        child.kill_tree();
    }
}

/// Connects the tunnel to `port` and keeps it connected until `stop` or the
/// next start.
pub fn start(app: &AppHandle, key: String, port: u16) {
    stop();
    let run = RUN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut wait = Duration::from_secs(2);
        while RUN.load(Ordering::SeqCst) == run {
            set(&app, run, TunnelState::Starting, None);
            let ended = match program().await {
                Ok(program) => {
                    let (app, key) = (app.clone(), key.clone());
                    tauri::async_runtime::spawn_blocking(move || {
                        once(&app, run, &program, &key, port)
                    })
                    .await
                    .unwrap_or_else(|error| Err(error.to_string()))
                }
                Err(error) => Err(error),
            };
            if RUN.load(Ordering::SeqCst) != run {
                return;
            }
            // One that had been connected starts over at once, not after the
            // long wait an earlier trouble left.
            let (was_online, reason) = match ended {
                Ok(was_online) => (was_online, "cloudflared ended".to_string()),
                Err(error) => (false, error),
            };
            if was_online {
                wait = Duration::from_secs(2);
            }
            log::warn!("[remote] the public address is down: {reason}");
            set(&app, run, TunnelState::Failed, Some(reason));
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(LONGEST_WAIT);
        }
    });
}

/// One run of cloudflared, to its end. Whether it was ever connected.
fn once(app: &AppHandle, run: u64, program: &Path, key: &str, port: u16) -> Result<bool, String> {
    let dir = folder()?;
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    // Its own settings, empty: the user's config.yml may hold a tunnel of
    // theirs with other rules.
    let config = dir.join("anbo.yml");
    std::fs::write(&config, "{}\n").map_err(|error| error.to_string())?;
    let mut command = Command::new(program);
    command
        .arg("--config")
        .arg(&config)
        .args(["--no-autoupdate", "--metrics", "127.0.0.1:0", "tunnel"])
        .arg("--url")
        .arg(format!("http://127.0.0.1:{port}"))
        .arg("run")
        .env("TUNNEL_TOKEN", key)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    hide_console(&mut command);
    let child = ManagedChild::spawn(&mut command).map_err(|error| error.to_string())?;
    let lines = child.take_stderr();
    {
        let mut live = live();
        if RUN.load(Ordering::SeqCst) != run {
            child.kill_tree();
            return Ok(false);
        }
        live.child = Some(child.clone());
    }
    let mut links = std::collections::HashSet::new();
    let mut was_online = false;
    let mut last_error = None;
    for line in lines
        .into_iter()
        .flat_map(|pipe| BufReader::new(pipe).lines().map_while(Result::ok))
    {
        match heard(&line) {
            Heard::Up(link) => {
                links.insert(link);
                was_online = true;
                last_error = None;
                set(app, run, TunnelState::Online, None);
            }
            Heard::Down(link) => {
                links.remove(&link);
                if links.is_empty() {
                    set(app, run, TunnelState::Starting, None);
                }
            }
            Heard::Error(error) => last_error = Some(error),
            Heard::Nothing => {}
        }
    }
    let _ = child.wait();
    match last_error {
        Some(error) if !was_online => Err(error),
        _ => Ok(was_online),
    }
}

#[derive(Debug, PartialEq)]
enum Heard {
    /// One of its four connections, by number.
    Up(u8),
    Down(u8),
    Error(String),
    Nothing,
}

/// What a line of cloudflared's log says about the connection.
fn heard(line: &str) -> Heard {
    let link = || {
        line.split_once("connIndex=")
            .and_then(|(_, rest)| rest.split_whitespace().next()?.parse().ok())
            .unwrap_or(0)
    };
    if line.contains("Registered tunnel connection") {
        return Heard::Up(link());
    }
    // "Lost connection" and "Connection terminated" come with or without the
    // line that it was unregistered.
    if [
        "Unregistered tunnel connection",
        "Lost connection",
        "Connection terminated",
    ]
    .iter()
    .any(|said| line.contains(said))
    {
        return Heard::Down(link());
    }
    let Some((_, said)) = line.split_once(" ERR ") else {
        return Heard::Nothing;
    };
    if said.contains("Unauthorized") || said.contains("Tunnel not found") {
        return Heard::Error("this address was removed on the computer that made it".into());
    }
    Heard::Error(said.chars().take(160).collect())
}

/// Opens Cloudflare's own page in the browser for the user to sign in and
/// pick a domain, and waits until the certificate is there.
pub async fn sign_in() -> Result<(), String> {
    if super::cloudflare::sign_in().is_some() {
        return Ok(());
    }
    let program = program().await?;
    let mut command = Command::new(program);
    command
        .args(["tunnel", "login"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console(&mut command);
    let child = ManagedChild::spawn(&mut command).map_err(|error| error.to_string())?;
    let started = std::time::Instant::now();
    loop {
        if super::cloudflare::sign_in().is_some() {
            return Ok(());
        }
        let ended = child.try_wait().ok().flatten().is_some();
        if ended || started.elapsed() > SIGN_IN_LIMIT {
            child.kill_tree();
            // The certificate is written just before it ends.
            return if super::cloudflare::sign_in().is_some() {
                Ok(())
            } else {
                Err("The Cloudflare sign-in was not finished".into())
            };
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    #[test]
    fn the_log_tells_up_from_down() {
        assert_eq!(
            heard("2026-12-28T07:02:58Z INF Registered tunnel connection connIndex=2 ip=1.2.3.4"),
            Heard::Up(2)
        );
        assert_eq!(
            heard("2026-12-28T07:02:58Z INF Unregistered tunnel connection connIndex=0"),
            Heard::Down(0)
        );
        assert_eq!(
            heard("2026-12-28T07:02:58Z ERR Register tunnel error from server side error=\"Unauthorized: Tunnel not found\""),
            Heard::Error("this address was removed on the computer that made it".into())
        );
        assert_eq!(
            heard("2026-12-28T07:02:58Z INF Starting tunnel"),
            Heard::Nothing
        );
    }

    #[test]
    fn only_a_tunnels_key_is_run() {
        let pack = |text: &str| base64::engine::general_purpose::STANDARD.encode(text);
        assert!(key_ok(&pack(
            r#"{"a":"x","t":"341740b9-5725-4020-89cf-7f073393f263","s":"y"}"#
        )));
        assert!(!key_ok(&pack(r#"{"a":"x"}"#)));
        assert!(!key_ok("--config=evil"));
    }

    #[test]
    fn every_platform_anbo_ships_for_has_a_release() {
        assert!(release().is_some());
    }
}
