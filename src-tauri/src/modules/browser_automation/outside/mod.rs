//! Agents outside this computer (round 200): Claude or ChatGPT in the cloud,
//! reaching the MCP endpoint through a tunnel the user runs (Cloudflare
//! Tunnel, Tailscale Funnel and the like), let in the way T3 Code does it.
//!
//! The endpoint listens on loopback and asks local callers for nothing. A
//! tunnel ends on this computer, so what it carries comes from loopback as
//! well: before this module, whoever knew a tunnel's address had every tool,
//! the terminal included. So a request that shows it was passed on (a public
//! `Host`, or any header a proxy adds) is held to its own rules:
//!
//! - refused while the user has not turned this on, which is the default;
//! - otherwise it needs a token of its own. Anbo is its own OAuth server
//!   (`oauth`): the app sends the user to a page here, the user types a
//!   one-time code read off Anbo's Settings, and the app gets a token for 30
//!   days that Settings can revoke;
//! - and it gets only the tools of the access its code was made for.
//!
//! What this cannot see: a proxy that rewrites `Host` to localhost and adds
//! no header at all. cloudflared, tailscaled and ngrok all add theirs.

pub mod oauth;

use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use hyper::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use super::caller;
use crate::modules::remote::codes::{Codes, RedeemError};
use crate::modules::remote::devices::{hash, now_ms, random_bytes};

/// Something Settings shows changed: an app came in, or was used again.
pub const EVENT: &str = "anbo://mcp-outside";
const FILE: &str = "mcp-outside.json";
/// How long an app stays signed in.
const TOKEN_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
/// How often an app's last use is written down.
const SEEN_WRITE_MS: u64 = 60 * 1000;

/// What an outside agent may do. Each level has the tools of the one before.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    /// Sees pages, terminals and agents, and changes nothing.
    Read,
    /// Works in the browser as well: opens pages, clicks, types.
    Browser,
    /// Every tool: terminals, agents, schedules, files in and out.
    Full,
}

/// The tools that only look.
const READ_TOOLS: &[&str] = &[
    "workspace_list",
    "skills_list",
    "skills_read",
    "browser_tabs",
    "browser_get_url",
    "browser_snapshot",
    "browser_find",
    "browser_wait",
    "browser_screenshot",
    "browser_get_text",
    "browser_get_property",
    "browser_page_info",
    "browser_console_logs",
    "browser_network_requests",
    "browser_download_status",
    "browser_download_wait",
    "agent_list",
    "agent_status",
    "agent_read",
    "agent_wait",
    "schedule_list",
    "terminal_list",
    "terminal_read",
    "terminal_wait",
];
/// The tools that act in a page. Upload and download are not among them:
/// they move files between the workspace and a site.
const BROWSER_TOOLS: &[&str] = &[
    "browser_open",
    "browser_close",
    "browser_show",
    "browser_navigate",
    "browser_emulate",
    "browser_reload",
    "browser_back",
    "browser_forward",
    "browser_stop",
    "browser_click",
    "browser_double_click",
    "browser_focus",
    "browser_check",
    "browser_drag",
    "browser_type",
    "browser_fill_form",
    "browser_press",
    "browser_key",
    "browser_scroll",
    "browser_dialog",
    "browser_select_option",
    "browser_hover",
    "browser_scroll_to_element",
];

/// The access a tool takes. One that is on neither list takes full access, so
/// a new tool is closed to the lower levels until somebody places it.
pub fn needed(tool: &str) -> Access {
    if READ_TOOLS.contains(&tool) {
        Access::Read
    } else if BROWSER_TOOLS.contains(&tool) {
        Access::Browser
    } else {
        Access::Full
    }
}

/// An app that signed in.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Client {
    id: String,
    /// The name it gave itself.
    label: String,
    /// Where its sign-in went back to, such as `claude.ai`: unlike the name,
    /// not something another app can claim.
    host: String,
    access: Access,
    token_hash: String,
    created_ms: u64,
    last_seen_ms: u64,
    expires_ms: u64,
}

/// An app as Settings sees it: never its token's hash.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClientView {
    pub id: String,
    pub label: String,
    pub host: String,
    pub access: Access,
    pub created_ms: u64,
    pub last_seen_ms: u64,
    pub expires_ms: u64,
}

impl From<&Client> for ClientView {
    fn from(client: &Client) -> Self {
        Self {
            id: client.id.clone(),
            label: client.label.clone(),
            host: client.host.clone(),
            access: client.access,
            created_ms: client.created_ms,
            last_seen_ms: client.last_seen_ms,
            expires_ms: client.expires_ms,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
struct Book {
    enabled: bool,
    clients: Vec<Client>,
    #[serde(skip)]
    loaded: bool,
    #[serde(skip)]
    seen_written: u64,
}

static BOOK: LazyLock<Mutex<Book>> = LazyLock::new(Default::default);
/// The codes open now, each with the access it gives.
static CODES: LazyLock<Mutex<Codes<Access>>> = LazyLock::new(Default::default);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(not(test))]
fn file() -> Result<PathBuf, String> {
    crate::modules::app_data::local_data_root().map(|root| root.join(FILE))
}

#[cfg(test)]
fn file() -> Result<PathBuf, String> {
    static DIR: LazyLock<tempfile::TempDir> =
        LazyLock::new(|| tempfile::tempdir().expect("a folder for the test's list"));
    Ok(DIR.path().join(FILE))
}

fn book() -> MutexGuard<'static, Book> {
    let mut book = lock(&BOOK);
    if !book.loaded {
        // A file that cannot be read leaves this off, with nobody signed in.
        *book = file()
            .ok()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        book.loaded = true;
    }
    book
}

fn save(book: &Book) -> Result<(), String> {
    let path = file()?;
    let json = serde_json::to_vec_pretty(book).map_err(|error| error.to_string())?;
    // Written beside and moved over, so a crash leaves the old list whole.
    let staged = path.with_extension("json.tmp");
    std::fs::write(&staged, json)
        .and_then(|()| std::fs::rename(&staged, &path))
        .map_err(|error| format!("could not save {FILE}: {error}"))
}

pub fn enabled() -> bool {
    book().enabled
}

/// The app a token belongs to, noting that it was used now.
fn authenticate(token: &str) -> Option<ClientView> {
    let wanted = hash(token);
    let now = now_ms();
    let mut book = book();
    let client = book
        .clients
        .iter_mut()
        .find(|client| client.token_hash == wanted && client.expires_ms > now)?;
    client.last_seen_ms = now;
    let view = ClientView::from(&*client);
    if now.saturating_sub(book.seen_written) > SEEN_WRITE_MS {
        book.seen_written = now;
        if let Err(error) = save(&book) {
            log::warn!("[browser_automation] outside: {error}");
        }
    }
    Some(view)
}

/// Signs an app in: the token only it will hold.
fn admit_client(label: &str, host: &str, access: Access) -> Result<String, String> {
    use base64::Engine;
    let now = now_ms();
    let token =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<32>()?.as_slice());
    let id = random_bytes::<8>()?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let mut book = book();
    book.clients.retain(|client| client.expires_ms > now);
    book.clients.push(Client {
        id,
        label: label.to_string(),
        host: host.to_string(),
        access,
        token_hash: hash(&token),
        created_ms: now,
        last_seen_ms: now,
        expires_ms: now + TOKEN_TTL_MS,
    });
    if let Err(error) = save(&book) {
        // Signed in only until Anbo closes would be a surprise later.
        book.clients.pop();
        return Err(error);
    }
    log::info!("[browser_automation] outside: {label} ({host}) signed in with {access:?} access");
    Ok(token)
}

/// Takes the apps `gone` picks off the list. Their tokens stop working at
/// once, also when the list cannot be written.
fn remove_clients(gone: impl Fn(&Client) -> bool) -> (Vec<String>, Result<(), String>) {
    let mut book = book();
    let ids: Vec<String> = book
        .clients
        .iter()
        .filter(|client| gone(client))
        .map(|client| client.id.clone())
        .collect();
    if ids.is_empty() {
        return (ids, Ok(()));
    }
    book.clients.retain(|client| !ids.contains(&client.id));
    let saved = save(&book);
    (ids, saved)
}

/// Whether a request was passed on to this computer rather than made on it.
pub fn came_from_outside(headers: &HeaderMap) -> bool {
    let passed_on = headers.keys().any(|name| {
        let name = name.as_str();
        name.starts_with("cf-")
            || name.starts_with("x-forwarded-")
            || name.starts_with("tailscale-")
            || name.starts_with("ngrok-")
            || matches!(
                name,
                "forwarded" | "via" | "x-real-ip" | "true-client-ip" | "cdn-loop"
            )
    });
    passed_on || !local_host(headers)
}

/// Whether the one `Host` a request names is this computer's loopback.
fn local_host(headers: &HeaderMap) -> bool {
    let mut hosts = headers.get_all(hyper::header::HOST).iter();
    let (Some(host), None) = (hosts.next(), hosts.next()) else {
        return false;
    };
    let Ok(host) = host.to_str() else {
        return false;
    };
    if host.contains(['@', '/', '\\', '?', '#']) {
        return false;
    }
    match url::Url::parse(&format!("http://{host}/"))
        .ok()
        .as_ref()
        .and_then(url::Url::host)
    {
        Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// The tools an outside agent is told of: those its access covers, and the
/// one only it needs, since nobody told it which folders are open here.
pub fn tools(all: Value, access: Access) -> Value {
    let mut kept = vec![json!({
        "name": "workspace_list",
        "description": "List the workspaces open in Anbo on the user's computer: name, folder and space id. Every other tool asks for one of them; start here.",
        "annotations": { "readOnlyHint": true },
        "inputSchema": { "type": "object", "properties": {} }
    })];
    if let Value::Array(all) = all {
        kept.extend(all.into_iter().filter(|tool| {
            tool["name"]
                .as_str()
                .is_some_and(|name| needed(name) <= access)
        }));
    }
    Value::Array(kept)
}

/// What an outside agent is told on connect, after what every agent is told.
pub fn instructions(access: Access) -> String {
    let may = match access {
        Access::Read => "You may look, not act: the tools you have only read.",
        Access::Browser => "You may use the browser; terminals and agents you can only read.",
        Access::Full => "You have every tool.",
    };
    format!(
        "You reach Anbo from outside the user's computer. Call workspace_list first and pass one of its folders as workspace. {may}"
    )
}

/// Refuses a tool the caller's access does not cover.
pub fn check(tool: &str, access: Access) -> Result<(), String> {
    let needed = needed(tool);
    if needed <= access {
        return Ok(());
    }
    let level = match needed {
        Access::Read => "read-only",
        Access::Browser => "browser",
        Access::Full => "full",
    };
    Err(format!(
        "{tool} needs {level} access, which the user did not give this app. They can connect it again with a new code from Anbo's Settings, Remote access"
    ))
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OutsideStatus {
    pub enabled: bool,
    /// Where a tunnel has to end, while the endpoint listens.
    pub target: Option<String>,
    pub clients: Vec<ClientView>,
}

fn status() -> OutsideStatus {
    let endpoint = super::http::status();
    let now = now_ms();
    let book = book();
    let mut clients: Vec<ClientView> = book
        .clients
        .iter()
        .filter(|client| client.expires_ms > now)
        .map(ClientView::from)
        .collect();
    clients.sort_by_key(|client| std::cmp::Reverse(client.last_seen_ms));
    OutsideStatus {
        enabled: book.enabled,
        target: (endpoint.state == super::http::McpState::Listening)
            .then(|| endpoint.url.trim_end_matches("/mcp").to_string()),
        clients,
    }
}

fn announce(app: &AppHandle) {
    let _ = app.emit(EVENT, ());
}

/// Ends what outside agents had going: all of them, or one app.
fn end_sessions(app: &AppHandle, client: Option<&str>) {
    for caller in caller::remove_outside_sessions(client) {
        super::activity::end_owner(app, &caller);
    }
}

fn own_window(webview: &tauri::Webview) -> Result<(), String> {
    match webview.label() {
        "main" | "settings" => Ok(()),
        _ => Err("only Anbo's own windows change outside access".into()),
    }
}

#[tauri::command]
pub fn mcp_outside_status(webview: tauri::Webview) -> Result<OutsideStatus, String> {
    own_window(&webview)?;
    Ok(status())
}

/// Turning it off keeps the apps signed in for the next time; none of them
/// gets an answer until then.
#[tauri::command]
pub fn mcp_outside_enable(
    webview: tauri::Webview,
    app: AppHandle,
    enabled: bool,
) -> Result<OutsideStatus, String> {
    own_window(&webview)?;
    let saved = {
        let mut book = book();
        let before = book.enabled;
        book.enabled = enabled;
        let saved = save(&book);
        if saved.is_err() && enabled {
            book.enabled = before;
        }
        saved
    };
    if !enabled {
        lock(&CODES).clear();
        oauth::forget_grants();
        end_sessions(&app, None);
    }
    announce(&app);
    saved?;
    Ok(status())
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CodeOffer {
    pub code: String,
    pub expires_ms: u64,
}

/// A one-time code for one app, and the access it gives.
#[tauri::command]
pub fn mcp_outside_code(webview: tauri::Webview, access: Access) -> Result<CodeOffer, String> {
    own_window(&webview)?;
    if !enabled() {
        return Err("Turn outside access on first".into());
    }
    let (code, expires_ms) = lock(&CODES).offer(access, now_ms())?;
    Ok(CodeOffer { code, expires_ms })
}

#[tauri::command]
pub fn mcp_outside_cancel(webview: tauri::Webview, code: String) -> Result<(), String> {
    own_window(&webview)?;
    lock(&CODES).cancel(&code);
    Ok(())
}

#[tauri::command]
pub fn mcp_outside_revoke(
    webview: tauri::Webview,
    app: AppHandle,
    client_id: String,
) -> Result<OutsideStatus, String> {
    own_window(&webview)?;
    let (gone, saved) = remove_clients(|client| client.id == client_id);
    for id in &gone {
        end_sessions(&app, Some(id));
    }
    announce(&app);
    saved?;
    Ok(status())
}

#[cfg(test)]
mod tests;
