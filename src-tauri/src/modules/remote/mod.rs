//! Remote access (round 180): Anbo's threads in a browser on the user's
//! phone or another computer, as T3 Code offers.
//!
//! Off until the user turns it on in Settings, and then a small HTTP server
//! (`server`) serves the remote page and forwards what it asks to Anbo's
//! main window, which answers with the same state and actions its own
//! Threads view uses. Nothing listens while it is off. Devices get in with a
//! one-time code (`devices`); Tailscale Serve (`tailscale`) carries the
//! tailnet's connections to it without a firewall rule, and with "this
//! network" on it listens on the LAN as well.
//!
//! With a public address (round 217) a Cloudflare tunnel (`tunnel`) carries
//! the internet's connections to it too, and the user's other computers join
//! this Anbo from any network (`computers`).

pub mod cloudflare;
pub mod codes;
pub mod computers;
pub mod devices;
pub mod server;
pub mod tailscale;
pub mod tunnel;

use std::net::{IpAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

/// A device asked the main window something: `{requestId, clientId,
/// deviceId, method, params}`, answered through `ui_reply`.
pub const REQUEST_EVENT: &str = "anbo://remote-request";
/// The pages connected now changed: `{clients}`.
pub const CLIENTS_EVENT: &str = "anbo://remote-clients";
/// Something Settings shows changed (paired, revoked, started, stopped).
pub const STATUS_EVENT: &str = "anbo://remote-status";
/// A device was disconnected for good (revoked, or it signed out):
/// `{deviceId}`. The main window closes the terminals it opened.
pub const DEVICE_GONE_EVENT: &str = "anbo://remote-device-gone";

/// Other computers' Anbos that watch this one changed: `{count}`. The main
/// window writes its summary only while there are any.
pub const WATCHERS_EVENT: &str = "anbo://remote-watchers";

const FILE: &str = "remote.json";

/// The installed Anbo's usual port, then a few more if it is taken. Dev
/// keeps its own, so the two never take each other's address.
fn ports() -> Vec<u16> {
    let base = if cfg!(debug_assertions) { 7355 } else { 7345 };
    (base..base + 5).collect()
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteSettings {
    pub enabled: bool,
    /// Listen on this computer's network too, not only for Tailscale.
    pub lan: bool,
    pub tailscale: bool,
    /// Reach it from the internet, by this computer's own address.
    pub public: bool,
}

struct Live {
    /// The port served on the tailnet, to take away again.
    served: Option<u16>,
    error: Option<String>,
}

static LIVE: LazyLock<Mutex<Live>> = LazyLock::new(|| {
    Mutex::new(Live {
        served: None,
        error: None,
    })
});
/// One change at a time: Settings' toggles must not start two servers.
static APPLYING: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

fn live() -> MutexGuard<'static, Live> {
    LIVE.lock().unwrap_or_else(PoisonError::into_inner)
}

fn settings_file() -> Option<PathBuf> {
    crate::modules::app_data::local_data_root()
        .ok()
        .map(|root| root.join(FILE))
}

pub fn load_settings() -> RemoteSettings {
    settings_file()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_settings(settings: &RemoteSettings) -> Result<(), String> {
    let path = settings_file().ok_or("no data folder")?;
    let json = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

/// The address this computer uses on its network: where a route out
/// leaves. Nothing is sent; a UDP socket only picks its route.
fn lan_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind(("0.0.0.0", 0)).ok()?;
    socket.connect(("192.0.2.1", 9)).ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUrl {
    /// `public`, `tailscale`, `lan` or `local`.
    pub kind: &'static str,
    pub url: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub settings: RemoteSettings,
    pub running: bool,
    pub port: Option<u16>,
    pub urls: Vec<RemoteUrl>,
    pub tailscale: tailscale::TailscaleState,
    pub devices: Vec<devices::DeviceView>,
    pub clients: Vec<server::ClientView>,
    pub error: Option<String>,
    pub public: PublicState,
    pub computers: Vec<computers::ComputerView>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PublicState {
    pub host: Option<String>,
    /// The computer that made the address and controls this one.
    pub joined: Option<String>,
    pub tunnel: tunnel::TunnelState,
    pub error: Option<String>,
    /// This computer holds a Cloudflare sign-in, so it can give addresses.
    pub signed_in: bool,
}

fn public_state() -> PublicState {
    let address = computers::address();
    let (tunnel, error) = tunnel::state();
    PublicState {
        host: address.as_ref().map(|address| address.host.clone()),
        joined: address.and_then(|address| address.joined),
        tunnel,
        error,
        signed_in: cloudflare::sign_in().is_some(),
    }
}

async fn status() -> RemoteStatus {
    let settings = load_settings();
    let port = server::port();
    let tailscale = tauri::async_runtime::spawn_blocking(move || tailscale::state(port))
        .await
        .unwrap_or_default();
    let mut urls = Vec::new();
    let public = public_state();
    if let Some(port) = port {
        if let (true, Some(host)) = (settings.public, &public.host) {
            urls.push(RemoteUrl {
                kind: "public",
                url: format!("https://{host}/"),
            });
        }
        // By name only: Tailscale Serve answers for this machine's tailnet
        // name and sends "404 page not found" for its 100.x address.
        if settings.tailscale && tailscale.serving {
            if let Some(name) = &tailscale.dns_name {
                urls.push(RemoteUrl {
                    kind: "tailscale",
                    url: format!("http://{name}:{port}/"),
                });
            }
        }
        if settings.lan {
            if let Some(ip) = lan_ip() {
                urls.push(RemoteUrl {
                    kind: "lan",
                    url: format!("http://{ip}:{port}/"),
                });
            }
        }
        urls.push(RemoteUrl {
            kind: "local",
            url: format!("http://127.0.0.1:{port}/"),
        });
    }
    RemoteStatus {
        running: port.is_some(),
        port,
        urls,
        tailscale,
        devices: devices::list(),
        clients: server::clients(),
        error: live().error.clone(),
        public,
        computers: computers::list(),
        settings,
    }
}

fn announce(app: &AppHandle, reason: &str) {
    let _ = app.emit(STATUS_EVENT, json!({ "reason": reason }));
}

/// Takes the tailnet rule away, if Anbo put one there.
fn unserve() {
    let served = live().served.take();
    if let Some(port) = served {
        if let Err(error) = tailscale::serve_off(port) {
            log::warn!("[remote] could not stop serving {port} on Tailscale: {error}");
        }
    }
}

/// Starts, changes or stops the server to match `settings`.
async fn apply(app: &AppHandle, settings: &RemoteSettings) {
    let _one = APPLYING.lock().await;
    tunnel::stop();
    server::set_public(None);
    server::stop_and_wait().await;
    let _ = tauri::async_runtime::spawn_blocking(unserve).await;
    server::set_tailnet(false, None);
    live().error = None;
    if !settings.enabled {
        announce(app, "stopped");
        return;
    }
    let port = match server::start(app.clone(), settings.lan, &ports()).await {
        Ok(port) => port,
        Err(error) => {
            log::warn!("[remote] {error}");
            live().error = Some(error);
            announce(app, "failed");
            return;
        }
    };
    if settings.tailscale {
        let served = tauri::async_runtime::spawn_blocking(move || tailscale::serve_on(port))
            .await
            .unwrap_or_else(|e| Err(e.to_string()));
        match served {
            Ok(()) => {
                live().served = Some(port);
                let name = tauri::async_runtime::spawn_blocking(|| tailscale::state(None).dns_name)
                    .await
                    .unwrap_or_default();
                server::set_tailnet(true, name);
            }
            Err(error) => {
                log::warn!("[remote] Tailscale Serve failed: {error}");
                live().error = Some(format!("Tailscale: {error}"));
            }
        }
    }
    if settings.public {
        match computers::tunnel_to_run(app).await {
            Some((host, key)) => {
                server::set_public(Some(host));
                tunnel::start(app, key, port);
            }
            None => live().error = Some("This computer has no public address yet".into()),
        }
    }
    announce(app, "started");
}

/// Saves the settings as `change` leaves them and goes by them.
async fn change_settings(app: &AppHandle, change: impl FnOnce(&mut RemoteSettings)) {
    let mut settings = load_settings();
    change(&mut settings);
    if let Err(error) = save_settings(&settings) {
        log::warn!("[remote] the settings could not be saved: {error}");
    }
    apply(app, &settings).await;
}

/// The public address is gone: nothing of the internet reaches this computer.
async fn public_off(app: &AppHandle) {
    change_settings(app, |settings| settings.public = false).await;
}

/// At Anbo's start: remote access comes back if the user left it on.
pub fn restore(app: &AppHandle) {
    computers::restore(app);
    let settings = load_settings();
    if !settings.enabled {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if computers::opened().is_some() {
            // Anbo ended while a code waited: codes do not outlive it.
            close_after_code(&app).await;
        } else {
            apply(&app, &settings).await;
        }
    });
}

/// One code, or the end of one, at a time.
static OPENING: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);
const CODE_LOOK: std::time::Duration = std::time::Duration::from_secs(2);
/// So many looks without a code: the answer to the computer that joined has
/// long gone out by then.
const CODE_LOOKS: u32 = 3;

/// Only the computer that joins needs this one's address, and only then: what
/// a code opened closes once it is typed, cancelled or run out.
fn close_when_joined(app: &AppHandle) {
    static WATCHED: AtomicBool = AtomicBool::new(false);
    if computers::opened().is_none() || WATCHED.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut quiet = 0;
        while quiet < CODE_LOOKS {
            tokio::time::sleep(CODE_LOOK).await;
            quiet = if computers::code_in_use() {
                0
            } else {
                quiet + 1
            };
        }
        WATCHED.store(false, Ordering::SeqCst);
        close_after_code(&app).await;
    });
}

async fn close_after_code(app: &AppHandle) {
    let _one = OPENING.lock().await;
    if computers::code_in_use() {
        return; // A new code came in between, with a watch of its own.
    }
    // None: the user wants the address kept.
    let Some(before) = computers::opened() else {
        return;
    };
    computers::set_opened(None);
    if before.made {
        if let Err(error) = computers::drop_address(app).await {
            log::warn!("[remote] the address made for a code could not be taken away: {error}");
        }
    }
    change_settings(app, |settings| {
        settings.public = false;
        settings.enabled &= before.enabled;
    })
    .await;
    log::info!("[remote] the address opened for a code is closed again");
}

/// At Anbo's exit: the port closes with the process; the tailnet rule would
/// stay and answer the phone with an error, so it goes, within a few seconds.
pub fn on_exit() {
    tunnel::stop();
    server::stop();
    if live().served.is_none() {
        return;
    }
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        unserve();
        let _ = done_tx.send(());
    });
    let _ = done_rx.recv_timeout(std::time::Duration::from_secs(3));
}

fn settings_window(webview: &tauri::Webview) -> Result<(), String> {
    match webview.label() {
        "main" | "settings" => Ok(()),
        _ => Err("only Anbo's own windows change remote access".into()),
    }
}

#[tauri::command]
pub async fn remote_status(webview: tauri::Webview) -> Result<RemoteStatus, String> {
    settings_window(&webview)?;
    Ok(status().await)
}

#[tauri::command]
pub async fn remote_configure(
    webview: tauri::Webview,
    app: AppHandle,
    settings: RemoteSettings,
) -> Result<RemoteStatus, String> {
    settings_window(&webview)?;
    if settings.public && !load_settings().public {
        computers::set_opened(None); // The user's own wish now.
    } else if let (true, Some(before)) = (settings.enabled, computers::opened()) {
        // Whatever else they turned on stays on when the address closes.
        computers::set_opened(Some(computers::Opened {
            enabled: true,
            ..before
        }));
    }
    if settings.enabled && settings.public {
        // Its first time makes the address; a refusal leaves all as it was.
        computers::ensure_address(&app).await?;
    }
    save_settings(&settings)?;
    apply(&app, &settings).await;
    Ok(status().await)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairStart {
    pub code: String,
    pub expires_ms: u64,
    /// The page with the code in its fragment, per address: what the QR
    /// holds. The fragment never reaches a server or a log.
    pub links: Vec<RemoteUrl>,
}

#[tauri::command]
pub async fn remote_pair_start(
    webview: tauri::Webview,
    label: Option<String>,
) -> Result<PairStart, String> {
    settings_window(&webview)?;
    if server::port().is_none() {
        return Err("Turn remote access on first".into());
    }
    // The device keeps the address it comes by.
    computers::set_opened(None);
    let offer = devices::offer(label.as_deref())?;
    let links = status()
        .await
        .urls
        .into_iter()
        .map(|url| RemoteUrl {
            kind: url.kind,
            url: format!("{}#pair={}", url.url, offer.code),
        })
        .collect();
    Ok(PairStart {
        code: offer.code,
        expires_ms: offer.expires_ms,
        links,
    })
}

#[tauri::command]
pub fn remote_pair_cancel(webview: tauri::Webview, code: String) -> Result<(), String> {
    settings_window(&webview)?;
    devices::cancel(&code);
    Ok(())
}

#[tauri::command]
pub fn remote_revoke(
    webview: tauri::Webview,
    app: AppHandle,
    device_id: String,
) -> Result<Vec<devices::DeviceView>, String> {
    settings_window(&webview)?;
    devices::revoke(&device_id);
    server::drop_device(&app, &device_id);
    announce(&app, "revoked");
    Ok(devices::list())
}

/// Opens Cloudflare's page for the user to sign in with, and waits for it.
#[tauri::command]
pub async fn remote_cloudflare_sign_in(webview: tauri::Webview) -> Result<RemoteStatus, String> {
    settings_window(&webview)?;
    tunnel::sign_in().await?;
    Ok(status().await)
}

/// Gives this computer's address up: nothing reaches it from the internet,
/// and a computer that controls it has to be joined again.
#[tauri::command]
pub async fn remote_address_drop(
    webview: tauri::Webview,
    app: AppHandle,
) -> Result<RemoteStatus, String> {
    settings_window(&webview)?;
    let dropped = computers::drop_address(&app).await;
    public_off(&app).await;
    dropped?;
    Ok(status().await)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinStart {
    pub code: String,
    pub expires_ms: u64,
    pub host: String,
    /// Address and code in one, to paste on the other computer.
    pub link: String,
}

/// A code another computer joins this Anbo with. The public address it needs
/// is made and turned on by the way.
#[tauri::command]
pub async fn remote_computer_code(
    webview: tauri::Webview,
    app: AppHandle,
) -> Result<JoinStart, String> {
    settings_window(&webview)?;
    let _one = OPENING.lock().await;
    let made = computers::address().is_none();
    computers::ensure_address(&app).await?;
    let settings = load_settings();
    if !settings.public {
        computers::set_opened(Some(computers::Opened {
            made,
            enabled: settings.enabled,
        }));
    }
    if !settings.enabled || !settings.public || server::port().is_none() {
        change_settings(&app, |settings| {
            settings.enabled = true;
            settings.public = true;
        })
        .await;
    }
    let offer = computers::offer();
    close_when_joined(&app);
    let (offer, host) = offer?;
    Ok(JoinStart {
        link: format!("https://{host}/#join={}", offer.code),
        code: offer.code,
        expires_ms: offer.expires_ms,
        host,
    })
}

/// This computer joins another Anbo, which controls it from then on.
#[tauri::command]
pub async fn remote_join(
    webview: tauri::Webview,
    app: AppHandle,
    address: String,
    code: String,
) -> Result<String, String> {
    settings_window(&webview)?;
    let name = computers::join(&app, &address, &code).await?;
    computers::set_opened(None);
    change_settings(&app, |settings| {
        settings.enabled = true;
        settings.public = true;
    })
    .await;
    Ok(name)
}

#[tauri::command]
pub fn remote_computers(webview: tauri::Webview) -> Result<Vec<computers::ComputerView>, String> {
    settings_window(&webview)?;
    Ok(computers::list())
}

#[tauri::command]
pub fn remote_computer_rename(
    webview: tauri::Webview,
    app: AppHandle,
    id: String,
    name: String,
) -> Result<(), String> {
    settings_window(&webview)?;
    computers::rename(&app, &id, &name)
}

#[tauri::command]
pub async fn remote_computer_remove(
    webview: tauri::Webview,
    app: AppHandle,
    id: String,
) -> Result<(), String> {
    settings_window(&webview)?;
    computers::remove(&app, &id).await
}

/// The page of a computer, signed in once: what the main window's frame loads.
#[tauri::command]
pub async fn remote_computer_open(
    webview: tauri::Webview,
    app: AppHandle,
    id: String,
) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("only Anbo's main window shows other computers".into());
    }
    computers::open(&app, &id).await
}

/// This window's workspaces and agents, for the computers that watch it.
#[tauri::command]
pub fn remote_publish(webview: tauri::Webview, summary: Value) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("only Anbo's main window tells what it holds".into());
    }
    server::publish(summary);
    Ok(())
}

/// The main window's message to one connected page, or to all of them
/// without `client_id`: state, a stream's batch. Returns how many it reached.
#[tauri::command]
pub fn remote_push(
    webview: tauri::Webview,
    client_id: Option<String>,
    message: Value,
) -> Result<usize, String> {
    if webview.label() != "main" {
        return Err("only Anbo's main window talks to remote pages".into());
    }
    Ok(server::push(client_id.as_deref(), &message))
}

/// The folders a device may fetch files from: the main window's remote host
/// names the workspaces and agent folders it lists.
#[tauri::command]
pub fn remote_set_roots(webview: tauri::Webview, roots: Vec<String>) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("only Anbo's main window talks to remote pages".into());
    }
    server::set_roots(roots.into_iter().map(std::path::PathBuf::from).collect());
    Ok(())
}

/// The main window listens for what pages ask. The server is up before it, so
/// the pages that connected first are named again (round 190).
#[tauri::command]
pub fn remote_window_ready(app: tauri::AppHandle, webview: tauri::Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("only Anbo's main window talks to remote pages".into());
    }
    server::window_listens(&app);
    Ok(())
}
