//! The remote server's HTTP side (round 180): the page, pairing, the event
//! stream and the calls a device makes.
//!
//! Every request has to name a host Anbo can be reached by (an IP address,
//! localhost, this computer's name or a Tailscale name), so a page on some
//! other site cannot reach it through DNS rebinding. Everything under `/api`
//! but `/api/me` and `/api/pair` needs the device's cookie, which is
//! HttpOnly and SameSite=Strict; a POST that says where it comes from has to
//! come from this server's own page.

use std::collections::HashMap;
use std::convert::Infallible;
use std::io::{Read, Seek, SeekFrom};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{header, HeaderMap, Method, Request, Response, StatusCode};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, watch};

use super::devices::{self, DeviceView, RedeemError};
use super::{CLIENTS_EVENT, DEVICE_GONE_EVENT, REQUEST_EVENT, STATUS_EVENT};
use crate::modules::browser_automation::ui_answer::Answer;

type Body = BoxBody<Bytes, Infallible>;

/// A call carries a file the device saves in the editor, so a large one.
const CALL_LIMIT: usize = 16 * 1024 * 1024;
const PAIR_LIMIT: usize = 4 * 1024;
const UPLOAD_LIMIT: usize = 50 * 1024 * 1024;
const PING_EVERY: Duration = Duration::from_secs(20);
const DEFAULT_CALL_MS: u64 = 30_000;
/// A device runs everything the window does (round 185), a long push too.
const MAX_CALL_MS: u64 = 600_000;
/// The most of a media file one ranged answer carries.
const FILE_CHUNK: u64 = 4 * 1024 * 1024;
/// Without a range, a file larger than this is refused rather than read
/// whole into memory: the page's media asks for ranges anyway.
const WHOLE_FILE_LIMIT: u64 = 64 * 1024 * 1024;
/// What the page may ask the desktop: each namespace's methods are checked
/// again, one by one, by the desktop.
const CALL_NAMESPACES: &[&str] = &[
    "state", "view", "invoke", "thread", "actions", "store", "schedule", "agent", "client",
    "event", "spaces", "host", "tabs", "term",
];
const PAGE_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; \
font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; worker-src 'self' blob:; \
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

struct Running {
    cancel: Option<oneshot::Sender<()>>,
    port: u16,
    /// The accept loop: it holds the port until it ends.
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}

static RUNNING: LazyLock<Mutex<Option<Running>>> = LazyLock::new(Default::default);
/// The folders whose files a device may fetch: the workspaces and agent
/// folders the page lists, as the main window sets them. None until it does.
static ROOTS: LazyLock<Mutex<Vec<PathBuf>>> = LazyLock::new(Default::default);
/// Whether Tailscale Serve brings devices in, and this computer's name on
/// the tailnet when Tailscale told it.
static TAILNET_ON: AtomicBool = AtomicBool::new(false);
static TAILNET_NAME: LazyLock<Mutex<Option<String>>> = LazyLock::new(Default::default);

/// The folders a device may fetch files from; those that do not exist drop.
pub fn set_roots(roots: Vec<PathBuf>) {
    let mut kept: Vec<PathBuf> = roots
        .into_iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .filter(|root| root.is_dir())
        .collect();
    kept.sort();
    kept.dedup();
    *lock(&ROOTS) = kept;
}

/// Tailscale Serve on or off, and the tailnet name it serves.
pub fn set_tailnet(on: bool, name: Option<String>) {
    *lock(&TAILNET_NAME) = name.map(|name| name.to_ascii_lowercase());
    TAILNET_ON.store(on, Ordering::Relaxed);
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn port() -> Option<u16> {
    lock(&RUNNING).as_ref().map(|running| running.port)
}

/// Listens on the first free port of `ports`: on this computer only, or with
/// `lan` on every address it has. A restart (a setting changed) gets the
/// port back that it just let go of, so open pages and links keep working.
pub async fn start(app: AppHandle, lan: bool, ports: &[u16]) -> Result<u16, String> {
    stop_and_wait().await;
    let ip = if lan {
        Ipv4Addr::UNSPECIFIED
    } else {
        Ipv4Addr::LOCALHOST
    };
    let mut refused = Vec::new();
    let mut bound = None;
    'ports: for (index, &port) in ports.iter().enumerate() {
        // The instance's own port may take a moment to come free.
        let tries = if index == 0 { 5 } else { 1 };
        for attempt in 0..tries {
            match TcpListener::bind((ip, port)).await {
                Ok(listener) => {
                    bound = Some((listener, port));
                    break 'ports;
                }
                Err(error) if attempt + 1 == tries => refused.push(format!("{port}: {error}")),
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }
    // Device cookies are named after the first port of the range, so a move
    // to the next one keeps every device signed in.
    let cookie_key = ports.first().copied().unwrap_or_default();
    let Some((listener, port)) = bound else {
        return Err(format!(
            "no free port for remote access ({})",
            refused.join("; ")
        ));
    };
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    let (closing_tx, closing_rx) = watch::channel(false);
    log::info!("[remote] listening on {ip}:{port}");
    let task = tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = closing_tx.send(true);
                    break;
                }
                accepted = listener.accept() => {
                    let Ok((stream, peer)) = accepted else { continue };
                    let app = app.clone();
                    let mut closing = closing_rx.clone();
                    tauri::async_runtime::spawn(async move {
                        let io = hyper_util::rt::TokioIo::new(stream);
                        let service = hyper::service::service_fn(move |req| {
                            let app = app.clone();
                            async move { handle(req, app, cookie_key, peer).await }
                        });
                        let connection = hyper::server::conn::http1::Builder::new()
                            .serve_connection(io, service);
                        tokio::pin!(connection);
                        tokio::select! {
                            _ = connection.as_mut() => {}
                            _ = closing.changed() => {
                                connection.as_mut().graceful_shutdown();
                                let _ = connection.await;
                            }
                        }
                    });
                }
            }
        }
        log::info!("[remote] stopped listening on {port}");
    });
    *lock(&RUNNING) = Some(Running {
        cancel: Some(cancel_tx),
        port,
        task: Some(task),
    });
    Ok(port)
}

/// Stops listening at once; the port comes free a moment later.
pub fn stop() {
    let _ = take_running();
}

/// Stops listening and waits (up to 2 s) until the port is free again.
pub async fn stop_and_wait() {
    if let Some(task) = take_running() {
        let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
    }
}

fn take_running() -> Option<tauri::async_runtime::JoinHandle<()>> {
    let task = lock(&RUNNING).take().and_then(|mut running| {
        if let Some(cancel) = running.cancel.take() {
            let _ = cancel.send(());
        }
        running.task.take()
    });
    // Ends every open event stream, so the pages see the server go.
    lock(&CLIENTS).clear();
    task
}

// ---- Connected pages ------------------------------------------------------

struct Client {
    device_id: String,
    label: String,
    since_ms: u64,
    generation: u64,
    sender: mpsc::UnboundedSender<Bytes>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClientView {
    pub client_id: String,
    pub device_id: String,
    pub label: String,
    pub since_ms: u64,
}

static CLIENTS: LazyLock<Mutex<HashMap<String, Client>>> = LazyLock::new(Default::default);
static GENERATION: AtomicU64 = AtomicU64::new(1);

pub fn clients() -> Vec<ClientView> {
    let mut list: Vec<ClientView> = lock(&CLIENTS)
        .iter()
        .map(|(id, client)| ClientView {
            client_id: id.clone(),
            device_id: client.device_id.clone(),
            label: client.label.clone(),
            since_ms: client.since_ms,
        })
        .collect();
    list.sort_by_key(|client| client.since_ms);
    list
}

fn announce_clients(app: &AppHandle) {
    let _ = app.emit(CLIENTS_EVENT, json!({ "clients": clients() }));
}

/// Whether Anbo's window listens yet. The server starts before it (1 to 3 s,
/// longer in a debug build), and what a page asked before then was lost: a
/// page that came back as Anbo restarted showed its old tabs for good.
static WINDOW_LISTENS: LazyLock<watch::Sender<bool>> = LazyLock::new(|| watch::channel(false).0);

pub fn window_listens(app: &AppHandle) {
    WINDOW_LISTENS.send_replace(true);
    if !lock(&CLIENTS).is_empty() {
        announce_clients(app);
    }
}

async fn listening(mut state: watch::Receiver<bool>, limit: Duration) -> bool {
    matches!(
        tokio::time::timeout(limit, state.wait_for(|on| *on)).await,
        Ok(Ok(_))
    )
}

fn sse(message: &Value) -> Bytes {
    Bytes::from(format!("data: {message}\n\n"))
}

/// Sends a message to one page, or to every page when `client` is `None`.
/// Returns how many it reached.
pub fn push(client: Option<&str>, message: &Value) -> usize {
    let frame = sse(message);
    let clients = lock(&CLIENTS);
    match client {
        Some(id) => clients
            .get(id)
            .is_some_and(|client| client.sender.send(frame).is_ok())
            .into(),
        None => clients
            .values()
            .filter(|client| client.sender.send(frame.clone()).is_ok())
            .count(),
    }
}

/// Closes the streams of a device that was revoked.
pub fn drop_device(app: &AppHandle, device_id: &str) {
    let _ = app.emit(DEVICE_GONE_EVENT, json!({ "deviceId": device_id }));
    let changed = {
        let mut clients = lock(&CLIENTS);
        let before = clients.len();
        clients.retain(|_, client| client.device_id != device_id);
        clients.len() != before
    };
    if changed {
        announce_clients(app);
    }
}

/// Takes a page off the list when its stream ends, unless the same page has
/// connected again meanwhile.
struct ClientGuard {
    id: String,
    generation: u64,
    app: AppHandle,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        let removed = {
            let mut clients = lock(&CLIENTS);
            if clients
                .get(&self.id)
                .is_some_and(|client| client.generation == self.generation)
            {
                clients.remove(&self.id);
                true
            } else {
                false
            }
        };
        if removed {
            announce_clients(&self.app);
        }
    }
}

// ---- Requests ---------------------------------------------------------------

fn respond(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> Response<Body> {
    let mut response = Response::new(Full::new(body.into()).boxed());
    *response.status_mut() = status;
    let headers = response.headers_mut();
    if let Ok(value) = content_type.parse() {
        headers.insert(header::CONTENT_TYPE, value);
    }
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert("x-frame-options", "SAMEORIGIN".parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}

fn json_response(status: StatusCode, value: &Value) -> Response<Body> {
    respond(status, "application/json", value.to_string())
}

fn refuse(status: StatusCode, message: &str) -> Response<Body> {
    json_response(status, &json!({ "error": message }))
}

fn host_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
}

fn host_name(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split(']').next().unwrap_or_default();
    }
    host.rsplit_once(':').map_or(host, |(name, _)| name)
}

fn computer_name() -> Option<String> {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|name| name.to_ascii_lowercase())
        .filter(|name| !name.is_empty())
}

/// A host the user can reach Anbo by. Anything else is a page elsewhere
/// that pointed its own name at this computer.
fn host_ok(headers: &HeaderMap) -> bool {
    let Some(host) = host_header(headers) else {
        return false;
    };
    let name = host_name(host).to_ascii_lowercase();
    if name == "localhost" || name.parse::<IpAddr>().is_ok() {
        return true;
    }
    if name.ends_with(".ts.net") {
        // This computer's own tailnet name; any, if Tailscale did not say it.
        return TAILNET_ON.load(Ordering::Relaxed)
            && lock(&TAILNET_NAME).as_deref().is_none_or(|own| own == name);
    }
    computer_name().is_some_and(|computer| local_name_ok(&name, &computer))
}

/// The computer's name, bare or with a home network's own suffix: never
/// under a public domain, which a page elsewhere could point here.
fn local_name_ok(name: &str, computer: &str) -> bool {
    const LOCAL: &[&str] = &[
        "local",
        "lan",
        "home",
        "internal",
        "localdomain",
        "home.arpa",
    ];
    name == computer
        || name
            .strip_prefix(computer)
            .and_then(|rest| rest.strip_prefix('.'))
            .is_some_and(|suffix| LOCAL.contains(&suffix))
}

/// A POST from a browser names its page's origin: it has to be this server,
/// as the device asked for it (tailscaled may pass the name it was asked by
/// as `X-Forwarded-Host`).
fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let Some((_, origin_host)) = origin.split_once("://") else {
        return false;
    };
    [header::HOST.as_str(), "x-forwarded-host"]
        .iter()
        .filter_map(|name| headers.get(*name).and_then(|v| v.to_str().ok()))
        .any(|host| origin_host.eq_ignore_ascii_case(host))
}

fn cookie_name(key: u16) -> String {
    // Dev and the installed Anbo share the hosts, and cookies do not tell
    // ports apart: each is named after the first port of its own range.
    format!("anbo_remote_{key}")
}

fn cookie_token(headers: &HeaderMap, port: u16) -> Option<String> {
    let name = cookie_name(port);
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|pair| {
            let (key, value) = pair.trim().split_once('=')?;
            (key == name).then(|| value.to_string())
        })
}

/// Where the request came from: the peer, or behind tailscaled (which talks
/// to Anbo from this computer) the address it forwards.
fn address(headers: &HeaderMap, peer: SocketAddr) -> String {
    if peer.ip().is_loopback() {
        if let Some(forwarded) = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(',').next())
        {
            return forwarded.trim().to_string();
        }
    }
    peer.ip().to_string()
}

fn device_of(headers: &HeaderMap, port: u16, peer: SocketAddr) -> Option<DeviceView> {
    let token = cookie_token(headers, port)?;
    devices::authenticate(&token, Some(address(headers, peer)))
}

fn query(req: &Request<Incoming>, key: &str) -> Option<String> {
    url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

/// The request's body, up to `limit` bytes; a larger one is refused (413).
async fn body_of(req: Request<Incoming>, limit: usize) -> Option<Bytes> {
    if req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > limit)
    {
        return None;
    }
    Limited::new(req.into_body(), limit)
        .collect()
        .await
        .ok()
        .map(|collected| collected.to_bytes())
}

async fn handle(
    req: Request<Incoming>,
    app: AppHandle,
    port: u16,
    peer: SocketAddr,
) -> Result<Response<Body>, Infallible> {
    if !host_ok(req.headers()) {
        return Ok(refuse(StatusCode::FORBIDDEN, "unknown host"));
    }
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if method == Method::POST && !same_origin(req.headers()) {
        return Ok(refuse(StatusCode::FORBIDDEN, "foreign origin"));
    }
    let response = match (&method, path.as_str()) {
        (&Method::GET, "/") | (&Method::GET, "/remote.html") => page_asset(&app, "remote.html"),
        (&Method::GET, other) if is_page_file(other) => page_asset(&app, &other[1..]),
        (&Method::POST, "/api/pair") => pair(req, &app, port, peer).await,
        _ if !path.starts_with("/api/") => refuse(StatusCode::NOT_FOUND, "not found"),
        _ => {
            let Some(device) = device_of(req.headers(), port, peer) else {
                return Ok(if path == "/api/me" {
                    me(None)
                } else {
                    refuse(StatusCode::UNAUTHORIZED, "this device is not paired")
                });
            };
            match (&method, path.as_str()) {
                (&Method::GET, "/api/me") => me(Some(device)),
                (&Method::GET, "/api/events") => events(&req, &app, device),
                (&Method::POST, "/api/call") => call(req, &app, &device).await,
                (&Method::POST, "/api/upload") => upload(req, &app).await,
                (&Method::GET, "/api/file") => file(&req, &app),
                (&Method::POST, "/api/logout") => logout(&app, &device, port),
                _ => refuse(StatusCode::NOT_FOUND, "not found"),
            }
        }
    };
    Ok(response)
}

// ---- The page ---------------------------------------------------------------

/// `remote.html`, a hashed file under `assets/`, an icon at the root, or
/// one of the icon folders the components draw from.
fn asset_path_ok(path: &str) -> bool {
    let plain = |name: &str| {
        !name.is_empty()
            && !name.starts_with('.')
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if path == "remote.html" {
        return true;
    }
    for folder in [
        "assets/",
        "agent-icons/",
        "browser-icons/",
        "material-icons/",
    ] {
        if let Some(name) = path.strip_prefix(folder) {
            return plain(name);
        }
    }
    plain(path)
        && [".svg", ".png", ".ico", ".webmanifest"]
            .iter()
            .any(|ext| path.ends_with(ext))
}

fn mime_for(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "txt" | "md" | "log" | "csv" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// A GET for one of the page's files rather than for the API.
fn is_page_file(path: &str) -> bool {
    path.len() > 1 && !path.starts_with("/api/")
}

/// Where a page file is in the app's files: the page and its scripts are
/// built on their own, into `remote/`; the icons are the app's.
fn stored_path(path: &str) -> String {
    if path == "remote.html" || path.starts_with("assets/") {
        format!("remote/{path}")
    } else {
        path.to_string()
    }
}

fn page_asset(app: &AppHandle, path: &str) -> Response<Body> {
    if !asset_path_ok(path) {
        return refuse(StatusCode::NOT_FOUND, "not found");
    }
    let Some(asset) = app.asset_resolver().get(stored_path(path)) else {
        return refuse(StatusCode::NOT_FOUND, "not found");
    };
    let mime = mime_for(path);
    // The resolver answers a file it lacks with the app's own index page,
    // which must never stand in for the remote page or one of its files.
    let html = asset.mime_type.starts_with("text/html");
    let is_page = path == "remote.html";
    if html != is_page || (is_page && !page_is_remote(&asset.bytes)) {
        return refuse(
            StatusCode::NOT_FOUND,
            "The remote page is not in this build of Anbo",
        );
    }
    let mut response = respond(StatusCode::OK, mime, asset.bytes);
    let headers = response.headers_mut();
    if path == "remote.html" {
        headers.insert("content-security-policy", PAGE_CSP.parse().unwrap());
    } else if path.starts_with("assets/") {
        headers.insert(
            header::CACHE_CONTROL,
            "public, max-age=31536000, immutable".parse().unwrap(),
        );
    }
    response
}

fn page_is_remote(bytes: &[u8]) -> bool {
    bytes
        .windows(b"id=\"remote-root\"".len())
        .any(|w| w == b"id=\"remote-root\"")
}

fn me(device: Option<DeviceView>) -> Response<Body> {
    json_response(
        StatusCode::OK,
        &json!({
            "paired": device.is_some(),
            // The computer's name only to a device it knows.
            "host": device.as_ref().and(computer_name()),
            "device": device,
            "version": env!("CARGO_PKG_VERSION"),
        }),
    )
}

async fn pair(
    req: Request<Incoming>,
    app: &AppHandle,
    port: u16,
    peer: SocketAddr,
) -> Response<Body> {
    let user_agent = req
        .headers()
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let from = address(req.headers(), peer);
    let body = match body_of(req, PAIR_LIMIT).await {
        Some(body) => body,
        None => return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too large"),
    };
    let request: Value = serde_json::from_slice(&body).unwrap_or_default();
    let code = request["code"].as_str().unwrap_or_default();
    match devices::redeem(
        code,
        request["label"].as_str(),
        user_agent.as_deref(),
        Some(from),
    ) {
        Ok((device, token)) => {
            let _ = app.emit(STATUS_EVENT, json!({ "reason": "paired" }));
            let mut response = json_response(StatusCode::OK, &json!({ "device": device }));
            let cookie = format!(
                "{}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000",
                cookie_name(port)
            );
            if let Ok(value) = cookie.parse() {
                response.headers_mut().insert(header::SET_COOKIE, value);
            }
            response
        }
        Err(RedeemError::Locked) => refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many wrong codes. Wait a minute, then make a new code in Anbo.",
        ),
        Err(RedeemError::Refused) => refuse(
            StatusCode::FORBIDDEN,
            "That code is wrong or has run out. Make a new one in Anbo.",
        ),
    }
}

fn logout(app: &AppHandle, device: &DeviceView, port: u16) -> Response<Body> {
    devices::revoke(&device.id);
    drop_device(app, &device.id);
    let _ = app.emit(STATUS_EVENT, json!({ "reason": "revoked" }));
    let mut response = json_response(StatusCode::OK, &json!({ "ok": true }));
    let cookie = format!(
        "{}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0",
        cookie_name(port)
    );
    if let Ok(value) = cookie.parse() {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

fn client_id_ok(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn events(req: &Request<Incoming>, app: &AppHandle, device: DeviceView) -> Response<Body> {
    let client_id = query(req, "client")
        .filter(|id| client_id_ok(id))
        .unwrap_or_else(|| format!("c{}", GENERATION.fetch_add(1, Ordering::Relaxed)));
    let (sender, receiver) = mpsc::unbounded_channel::<Bytes>();
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let _ = sender.send(sse(&json!({
        "type": "hello",
        "clientId": client_id,
        "device": device,
    })));
    lock(&CLIENTS).insert(
        client_id.clone(),
        Client {
            device_id: device.id.clone(),
            label: device.label.clone(),
            since_ms: devices::now_ms(),
            generation,
            sender,
        },
    );
    // Taken off the list while this stream was starting: it ends now.
    if !devices::is_paired(&device.id) {
        lock(&CLIENTS).remove(&client_id);
    }
    announce_clients(app);

    // A comment every so often keeps proxies and phones from closing an idle
    // stream, and finds a stream whose page is gone.
    let ping_id = client_id.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(PING_EVERY).await;
            let alive = lock(&CLIENTS).get(&ping_id).is_some_and(|client| {
                client.generation == generation
                    && client
                        .sender
                        .send(Bytes::from_static(b": ping\n\n"))
                        .is_ok()
            });
            if !alive {
                break;
            }
        }
    });

    let guard = ClientGuard {
        id: client_id,
        generation,
        app: app.clone(),
    };
    let stream =
        futures_util::stream::unfold((receiver, guard), |(mut receiver, guard)| async move {
            let bytes = receiver.recv().await?;
            Some((Ok::<_, Infallible>(Frame::data(bytes)), (receiver, guard)))
        });
    let mut response = Response::new(StreamBody::new(stream).boxed());
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, "text/event-stream".parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert("x-accel-buffering", "no".parse().unwrap());
    response
}

fn method_ok(method: &str) -> bool {
    let namespace = method.split('.').next().unwrap_or_default();
    method.len() <= 64
        && method
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
        && CALL_NAMESPACES.contains(&namespace)
}

async fn call(req: Request<Incoming>, app: &AppHandle, device: &DeviceView) -> Response<Body> {
    let body = match body_of(req, CALL_LIMIT).await {
        Some(body) => body,
        None => return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too large"),
    };
    let Ok(request) = serde_json::from_slice::<Value>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "not JSON");
    };
    let method = request["method"].as_str().unwrap_or_default();
    if !method_ok(method) {
        return refuse(StatusCode::BAD_REQUEST, "unknown method");
    }
    let wait = request["timeoutMs"]
        .as_u64()
        .unwrap_or(DEFAULT_CALL_MS)
        .clamp(1_000, MAX_CALL_MS);
    if !listening(WINDOW_LISTENS.subscribe(), Duration::from_millis(wait)).await {
        return refuse(StatusCode::GATEWAY_TIMEOUT, "Anbo is still starting");
    }
    let mut answer = Answer::expect();
    if let Err(error) = app.emit(
        REQUEST_EVENT,
        json!({
            "requestId": answer.request_id(),
            "clientId": request["client"],
            "deviceId": device.id,
            "method": method,
            "params": request["params"],
        }),
    ) {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, &error.to_string());
    }
    match tokio::time::timeout(Duration::from_millis(wait), answer.receiver()).await {
        Ok(Ok(_)) if !devices::is_paired(&device.id) => {
            refuse(StatusCode::UNAUTHORIZED, "this device is not paired")
        }
        Ok(Ok(text)) => respond(StatusCode::OK, "application/json", text),
        Ok(Err(_)) => refuse(StatusCode::SERVICE_UNAVAILABLE, "Anbo dropped the request"),
        Err(_) => refuse(
            StatusCode::GATEWAY_TIMEOUT,
            "Anbo did not answer in time. Is its window still open?",
        ),
    }
}

async fn upload(req: Request<Incoming>, app: &AppHandle) -> Response<Body> {
    let name = req
        .headers()
        .get("x-name")
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            url::form_urlencoded::parse(format!("n={value}").as_bytes())
                .next()
                .map(|(_, name)| name.into_owned())
                .unwrap_or_default()
        })
        .unwrap_or_default();
    let body = match body_of(req, UPLOAD_LIMIT).await {
        Some(body) => body,
        None => return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too large"),
    };
    match crate::modules::anbo::chat::save_attachment(app, &body, &name) {
        Ok(path) => json_response(StatusCode::OK, &json!({ "path": path })),
        Err(error) => refuse(StatusCode::BAD_REQUEST, &error),
    }
}

/// A file the desktop let through for the page (the thread's images, media
/// and PDFs), as the asset protocol serves it to the desktop.
fn file(req: &Request<Incoming>, app: &AppHandle) -> Response<Body> {
    let Some(path) = query(req, "path") else {
        return refuse(StatusCode::BAD_REQUEST, "no path");
    };
    let Ok(path) = std::fs::canonicalize(PathBuf::from(&path)) else {
        return refuse(StatusCode::NOT_FOUND, "no such file");
    };
    let attachments = app
        .path()
        .app_local_data_dir()
        .ok()
        .and_then(|dir| std::fs::canonicalize(dir.join("attachments")).ok());
    let shared =
        attachments.is_some_and(|dir| path.starts_with(dir)) || under_roots(&path, &lock(&ROOTS));
    if !path.is_file() || !shared || !app.asset_protocol_scope().is_allowed(&path) {
        return refuse(StatusCode::FORBIDDEN, "not shared with this page");
    }
    let Ok(mut opened) = std::fs::File::open(&path) else {
        return refuse(StatusCode::NOT_FOUND, "no such file");
    };
    let size = opened.metadata().map(|meta| meta.len()).unwrap_or(0);
    let mut mime = mime_for(&path.to_string_lossy());
    // A ".pdf" that is not one would run as a page in the viewer's frame.
    let real_pdf = mime == "application/pdf" && starts_with(&mut opened, b"%PDF-");
    if mime == "application/pdf" && !real_pdf {
        mime = "application/octet-stream";
    }
    let range = req
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_range(value, size));
    let Some((start, end)) = range else {
        if size > WHOLE_FILE_LIMIT {
            return refuse(StatusCode::PAYLOAD_TOO_LARGE, "ask for a range");
        }
        let mut bytes = Vec::with_capacity(size as usize);
        if opened.read_to_end(&mut bytes).is_err() {
            return refuse(StatusCode::INTERNAL_SERVER_ERROR, "could not read the file");
        }
        let mut response = respond(StatusCode::OK, mime, bytes);
        response
            .headers_mut()
            .insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
        sandbox_file(&mut response, real_pdf);
        return response;
    };
    let end = end.min(start + FILE_CHUNK - 1);
    let mut bytes = vec![0u8; (end - start + 1) as usize];
    if opened.seek(SeekFrom::Start(start)).is_err() || opened.read_exact(&mut bytes).is_err() {
        return refuse(StatusCode::INTERNAL_SERVER_ERROR, "could not read the file");
    }
    let mut response = respond(StatusCode::PARTIAL_CONTENT, mime, bytes);
    let headers = response.headers_mut();
    headers.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    if let Ok(value) = format!("bytes {start}-{end}/{size}").parse() {
        headers.insert(header::CONTENT_RANGE, value);
    }
    sandbox_file(&mut response, real_pdf);
    response
}

/// A file opened on its own (an SVG, a page) runs no script and has no
/// origin, so it cannot call Anbo with the device's cookie. A PDF is left
/// to the browser's viewer, which a sandbox would refuse to show.
fn sandbox_file(response: &mut Response<Body>, real_pdf: bool) {
    if real_pdf {
        return;
    }
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"
            .parse()
            .unwrap(),
    );
}

fn starts_with(file: &mut std::fs::File, magic: &[u8]) -> bool {
    let mut head = vec![0u8; magic.len()];
    let read = file.read_exact(&mut head).is_ok() && head == magic;
    let _ = file.seek(SeekFrom::Start(0));
    read
}

/// Inside one of `roots`, and in no hidden file or folder below it (a
/// `.env`, `.git`, `.ssh`).
fn under_roots(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| {
        path.strip_prefix(root).is_ok_and(|rest| {
            rest.components().all(|part| match part {
                Component::Normal(name) => !name.to_string_lossy().starts_with('.'),
                _ => false,
            })
        })
    })
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n` inside a file of `size` bytes.
fn parse_range(value: &str, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let spec = value.strip_prefix("bytes=")?.split(',').next()?.trim();
    let (from, to) = spec.split_once('-')?;
    let (start, end) = if from.is_empty() {
        let tail: u64 = to.parse().ok()?;
        (size.saturating_sub(tail), size - 1)
    } else {
        let start: u64 = from.parse().ok()?;
        let end = if to.is_empty() {
            size - 1
        } else {
            to.parse::<u64>().ok()?.min(size - 1)
        };
        (start, end)
    };
    (start <= end && start < size).then_some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(
                header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                value.parse().unwrap(),
            );
        }
        map
    }

    #[test]
    fn hosts_from_other_sites_are_refused() {
        set_tailnet(true, Some("box.tail1a2b.ts.net".into()));
        for host in [
            "127.0.0.1:7345",
            "localhost:7345",
            "192.168.76.128:7345",
            "[::1]:7345",
            "box.tail1a2b.ts.net:7345",
        ] {
            assert!(host_ok(&headers(&[("host", host)])), "{host}");
        }
        for host in [
            "evil.example:7345",
            "ts.net.evil.example",
            "rebind.attacker.test",
            "other.tail9z.ts.net:7345",
        ] {
            assert!(!host_ok(&headers(&[("host", host)])), "{host}");
        }
        assert!(!host_ok(&HeaderMap::new()));
        // With Tailscale off, no tailnet name gets in.
        set_tailnet(false, None);
        assert!(!host_ok(&headers(&[("host", "box.tail1a2b.ts.net")])));
    }

    #[test]
    fn the_computer_name_counts_only_on_a_home_network() {
        assert!(local_name_ok("desk", "desk"));
        assert!(local_name_ok("desk.local", "desk"));
        assert!(local_name_ok("desk.home.arpa", "desk"));
        assert!(!local_name_ok("desk.attacker.test", "desk"));
        assert!(!local_name_ok("desktop", "desk"));
        assert!(!local_name_ok("desk.", "desk"));
    }

    #[test]
    fn files_come_only_from_the_listed_folders_and_never_hidden_ones() {
        let root = std::env::temp_dir().join("anbo-remote-roots-test");
        let roots = vec![root.clone()];
        assert!(under_roots(&root.join("src").join("a.png"), &roots));
        assert!(!under_roots(&root.join(".env"), &roots));
        assert!(!under_roots(&root.join(".git").join("config"), &roots));
        assert!(!under_roots(
            &root.join("sub").join(".ssh").join("id"),
            &roots
        ));
        assert!(!under_roots(
            &std::env::temp_dir().join("other.png"),
            &roots
        ));
        assert!(!under_roots(&root.join("a.png"), &[]));
    }

    #[test]
    fn a_post_from_another_origin_is_refused() {
        assert!(same_origin(&headers(&[("host", "127.0.0.1:7345")])));
        assert!(same_origin(&headers(&[
            ("host", "box.tail1.ts.net:7345"),
            ("origin", "http://box.tail1.ts.net:7345"),
        ])));
        assert!(!same_origin(&headers(&[
            ("host", "127.0.0.1:7345"),
            ("origin", "http://evil.example"),
        ])));
    }

    #[test]
    fn the_device_cookie_is_read_per_port() {
        let map = headers(&[("cookie", "a=1; anbo_remote_7346=dev; anbo_remote_7345=prod")]);
        assert_eq!(cookie_token(&map, 7345).as_deref(), Some("prod"));
        assert_eq!(cookie_token(&map, 7346).as_deref(), Some("dev"));
        assert_eq!(cookie_token(&map, 7347), None);
    }

    #[test]
    fn only_page_files_are_served() {
        assert!(asset_path_ok("remote.html"));
        assert!(asset_path_ok("assets/remote-Ab12_c.js"));
        assert!(asset_path_ok("anbo.svg"));
        assert!(asset_path_ok("agent-icons/claude.svg"));
        assert!(is_page_file("/assets/remote-Ab.js"));
        assert!(is_page_file("/logo.svg"));
        for api in ["/api/me", "/api/events", "/api/file"] {
            assert!(!is_page_file(api), "{api} is the API's");
        }
        assert_eq!(stored_path("remote.html"), "remote/remote.html");
        assert_eq!(
            stored_path("assets/remote-Ab.js"),
            "remote/assets/remote-Ab.js"
        );
        assert_eq!(
            stored_path("agent-icons/claude.svg"),
            "agent-icons/claude.svg"
        );
        assert!(page_is_remote(b"<div id=\"remote-root\"></div>"));
        assert!(!page_is_remote(b"<div id=\"root\"></div>"));
        assert!(!asset_path_ok("agent-icons/../index.html"));
        assert!(!asset_path_ok("index.html"));
        assert!(!asset_path_ok("assets/../index.html"));
        assert!(!asset_path_ok("assets/a/b.js"));
        assert!(!asset_path_ok("settings.html"));
        assert!(!asset_path_ok(".env"));
    }

    #[test]
    fn methods_stay_in_their_namespaces() {
        assert!(method_ok("invoke"));
        assert!(method_ok("thread.send"));
        assert!(method_ok("store.meta.rename"));
        assert!(!method_ok("fs.write"));
        assert!(!method_ok("thread.send;rm"));
        assert!(!method_ok(""));
    }

    #[test]
    fn ranges_are_read_inside_the_file() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=90-500", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("items=0-1", 100), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[tokio::test]
    async fn a_call_waits_for_the_window_to_listen() {
        let (window, _) = watch::channel(false);
        assert!(!listening(window.subscribe(), Duration::from_millis(5)).await);
        let early = tokio::spawn(listening(window.subscribe(), Duration::from_secs(5)));
        tokio::task::yield_now().await;
        window.send_replace(true);
        assert!(early.await.unwrap());
        assert!(listening(window.subscribe(), Duration::from_millis(5)).await);
    }

    #[test]
    fn a_page_without_its_hello_is_not_counted() {
        let id = "test-client-1";
        assert!(client_id_ok(id));
        assert!(!client_id_ok("x"));
        assert!(!client_id_ok("bad id with spaces"));
        assert_eq!(push(Some(id), &json!({"type": "x"})), 0);
    }
}
