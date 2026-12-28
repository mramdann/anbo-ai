//! The user's other computers in this Anbo, as T3 Code's environments (round
//! 217). Each computer runs its own Anbo and serves its own page; this one
//! keeps a small line to each for its workspaces and agents, and shows its
//! page in a frame when the user opens one.
//!
//! A computer joins with a one-time code made here. It sends along the access
//! it grants this Anbo (a paired device of its own), and gets back the key of
//! a tunnel made for it alone, so it is reached from any network without a
//! Cloudflare sign-in there. Access goes one way: the computer that made the
//! code controls the one that typed it.
//!
//! What lets one in (tokens, tunnel keys) is kept in the system's keychain;
//! `remote-computers.json` holds the names and addresses.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::cloudflare::{self, plain, SignIn};
use super::devices::{self, now_ms, random_bytes, Grant};
use super::tunnel;
use crate::modules::secrets::SERVICE;

/// The other computers as they are now: `{computers}`.
pub const COMPUTERS_EVENT: &str = "anbo://computers";
const FILE: &str = "remote-computers.json";
const NAME_MAX: usize = 60;
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Making a tunnel takes Cloudflare a few seconds.
const JOIN_TIMEOUT: Duration = Duration::from_secs(90);
/// How long joining goes on when the address is not found: one made a moment
/// ago takes seconds to be known everywhere.
const JOIN_LOOKS: u32 = 10;
const JOIN_LOOK_GAP: Duration = Duration::from_secs(2);
/// The status `post` gives when no connection came about, so nothing was sent.
const UNREACHED: u16 = 0;
/// A line says something every 20 s; one quiet for this long is gone.
const LINE_QUIET: Duration = Duration::from_secs(55);
const LINE_RETRY: Duration = Duration::from_secs(3);
const LINE_RETRY_MAX: Duration = Duration::from_secs(60);
const LINE_MESSAGE_LIMIT: usize = 512 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Address {
    pub host: String,
    /// The tunnel's id when this computer's own sign-in made it.
    pub tunnel_id: Option<String>,
    /// The computer that made it and controls this one, and the device it is
    /// here.
    pub joined: Option<String>,
    pub joined_device: Option<String>,
}

/// The internet reaches this computer only so that another one can join, and
/// what goes back once it has: the user turned nothing on.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Opened {
    /// The address was made for the code, too.
    pub made: bool,
    /// Remote access was on already.
    pub enabled: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Computer {
    id: String,
    name: String,
    host: String,
    /// The tunnel made for it here, to take away with it.
    #[serde(default)]
    tunnel_id: Option<String>,
    added_ms: u64,
    #[serde(default)]
    last_seen_ms: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    address: Option<Address>,
    opened: Option<Opened>,
    computers: Vec<Computer>,
}

/// What a line knows of its computer now.
#[derive(Clone, Default)]
struct Seen {
    online: bool,
    error: Option<String>,
    version: Option<String>,
    summary: Value,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ComputerView {
    pub id: String,
    pub name: String,
    pub host: String,
    pub online: bool,
    pub error: Option<String>,
    pub last_seen_ms: u64,
    pub version: Option<String>,
    /// Its workspaces and agents, as it last told them.
    pub summary: Value,
}

#[derive(Default)]
struct Book {
    saved: Saved,
    loaded: bool,
    seen: HashMap<String, Seen>,
    /// The line each computer has, by number: an older one ends itself.
    lines: HashMap<String, u64>,
}

static BOOK: LazyLock<Mutex<Book>> = LazyLock::new(Default::default);
static LINE: AtomicU64 = AtomicU64::new(1);
/// Computers that typed their code and wait for the answer.
static JOINING: AtomicUsize = AtomicUsize::new(0);
/// One change to the address at a time.
static CHANGING: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

fn file() -> Option<PathBuf> {
    crate::modules::app_data::local_data_root()
        .ok()
        .map(|root| root.join(FILE))
}

fn book() -> MutexGuard<'static, Book> {
    let mut book = BOOK.lock().unwrap_or_else(PoisonError::into_inner);
    if !book.loaded {
        book.loaded = true;
        book.saved = file()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
    }
    book
}

fn save(saved: &Saved) {
    let (Some(path), Ok(json)) = (file(), serde_json::to_vec_pretty(saved)) else {
        return;
    };
    let staged = path.with_extension("json.tmp");
    if std::fs::write(&staged, json).is_ok() {
        if let Err(error) = std::fs::rename(&staged, &path) {
            log::warn!("[remote] could not save the computers: {error}");
        }
    }
}

fn clean_name(name: &str) -> Option<String> {
    let name: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(NAME_MAX)
        .collect();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// A public DNS name, spelled plainly: what a URL's host may be made of.
pub fn host_name_ok(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && !host.ends_with(".localhost")
        && host.split('.').all(|part| {
            !part.is_empty()
                && part.len() <= 63
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
        // An IP address is no name.
        && host.parse::<std::net::IpAddr>().is_err()
}

/// The host in what the user typed or pasted: a name, or a whole link.
fn typed_host(text: &str) -> Option<String> {
    let text = text.trim();
    let rest = text
        .strip_prefix("https://")
        .or_else(|| text.strip_prefix("http://"))
        .unwrap_or(text);
    let host = rest
        .split(['/', '#', '?'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    host_name_ok(&host).then_some(host)
}

/// A link carries its code after `#join=`.
fn typed_code(text: &str) -> Option<String> {
    text.split_once("#join=")
        .map(|(_, code)| code.trim().to_string())
        .filter(|code| !code.is_empty())
}

// ---- Secrets ----------------------------------------------------------------

const TUNNEL_KEY: &str = "tunnel";

/// Dev and the installed Anbo share the system's keychain, not their
/// computers.
fn account(app: &AppHandle, what: &str) -> String {
    format!("remote:{}:{what}", app.config().identifier)
}

async fn secret(app: &AppHandle, what: &str) -> Option<String> {
    crate::modules::secrets::secrets_get(
        app.clone(),
        app.state(),
        SERVICE.into(),
        account(app, what),
    )
    .await
    .ok()
    .flatten()
}

async fn keep_secret(app: &AppHandle, what: &str, value: String) -> Result<(), String> {
    crate::modules::secrets::secrets_set(
        app.clone(),
        app.state(),
        SERVICE.into(),
        account(app, what),
        value,
    )
    .await
}

async fn drop_secret(app: &AppHandle, what: &str) {
    let _ = crate::modules::secrets::secrets_delete(
        app.clone(),
        app.state(),
        SERVICE.into(),
        account(app, what),
    )
    .await;
}

fn token_name(id: &str) -> String {
    format!("computer:{id}")
}

// ---- This computer's own address --------------------------------------------

pub fn address() -> Option<Address> {
    book().saved.address.clone()
}

fn set_address(address: Option<Address>) {
    let mut book = book();
    book.saved.address = address;
    save(&book.saved);
}

pub fn opened() -> Option<Opened> {
    book().saved.opened.clone()
}

pub fn set_opened(opened: Option<Opened>) {
    let mut book = book();
    if book.saved.opened.is_some() || opened.is_some() {
        book.saved.opened = opened;
        save(&book.saved);
    }
}

/// Whether a code still waits, or a computer that typed one for its answer.
pub fn code_in_use() -> bool {
    JOINING.load(Ordering::SeqCst) > 0 || devices::computer_code_waits()
}

/// The key this computer's tunnel runs with, and its address.
pub async fn tunnel_to_run(app: &AppHandle) -> Option<(String, String)> {
    let address = address()?;
    let key = secret(app, TUNNEL_KEY).await?;
    Some((address.host, key))
}

async fn made_for(sign_in: &SignIn, name: &str) -> Result<(String, cloudflare::Made), String> {
    let domain = sign_in.domain().await?;
    let slug = cloudflare::slug(name, random_bytes::<4>()?);
    let host = format!("{slug}.{domain}");
    if !host_name_ok(&host) {
        return Err(format!("{host} is no address"));
    }
    let made = sign_in.make(&format!("anbo-{slug}"), &host).await?;
    Ok((host, made))
}

/// Gives this computer an address of its own, unless it has one.
pub async fn ensure_address(app: &AppHandle) -> Result<Address, String> {
    let _one = CHANGING.lock().await;
    if tunnel_to_run(app).await.is_some() {
        if let Some(address) = address() {
            return Ok(address);
        }
    }
    let sign_in = cloudflare::sign_in().ok_or("Sign in to Cloudflare first")?;
    let (host, made) = made_for(&sign_in, &super::server::computer_label()).await?;
    if let Err(error) = keep_secret(app, TUNNEL_KEY, made.key.clone()).await {
        let _ = sign_in.remove(&made.id, &host).await;
        return Err(error);
    }
    let address = Address {
        host,
        tunnel_id: Some(made.id),
        ..Default::default()
    };
    set_address(Some(address.clone()));
    log::info!("[remote] this computer has a public address now");
    Ok(address)
}

/// Gives up this computer's address: its own tunnel is taken away, and a
/// computer that controls it through one loses its access.
pub async fn drop_address(app: &AppHandle) -> Result<(), String> {
    let _one = CHANGING.lock().await;
    let Some(address) = address() else {
        return Ok(());
    };
    if let Some(device) = &address.joined_device {
        devices::revoke(device);
        super::server::drop_device(app, device);
    }
    set_address(None);
    drop_secret(app, TUNNEL_KEY).await;
    if let (Some(id), Some(sign_in)) = (&address.tunnel_id, cloudflare::sign_in()) {
        sign_in.remove(id, &address.host).await?;
    }
    Ok(())
}

// ---- Joining ----------------------------------------------------------------

fn client(limit: Duration) -> Result<reqwest::Client, String> {
    crate::modules::net::client_builder()
        .timeout(limit)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())
}

async fn post(
    host: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
    limit: Duration,
) -> Result<Value, (u16, String)> {
    let mut request = client(limit)
        .map_err(|error| (1, error))?
        .post(format!("https://{host}{path}"))
        .header("content-type", "application/json")
        .body(body.to_string());
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|error| {
        let status = if error.is_connect() { UNREACHED } else { 1 };
        (
            status,
            format!("That computer could not be reached: {}", plain(&error)),
        )
    })?;
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let answer: Value = serde_json::from_str(&text).unwrap_or_default();
    if (200..300).contains(&status) && answer["error"].is_null() {
        return Ok(answer);
    }
    let said = answer["error"].as_str().map(str::to_string);
    Err((
        status,
        said.unwrap_or_else(|| match status {
            502 | 530 => "That computer is not online now".into(),
            _ => format!("That computer answered {status}"),
        }),
    ))
}

/// This computer joins the Anbo at `typed`: that one controls it from now on.
pub async fn join(app: &AppHandle, typed: &str, code: &str) -> Result<String, String> {
    let host = typed_host(typed).ok_or("That is not an address")?;
    let code = typed_code(typed).unwrap_or_else(|| code.trim().to_string());
    if code.is_empty() {
        return Err("Type the code the other computer shows".into());
    }
    let own = address();
    if own.as_ref().is_some_and(|own| own.host == host) && !cfg!(debug_assertions) {
        return Err("That is this computer's own address".into());
    }
    let (device, token) = devices::grant(&format!("Anbo at {host}"))?;
    let request = json!({
        "code": code,
        "name": super::server::computer_label(),
        "version": env!("CARGO_PKG_VERSION"),
        "token": token,
        // A computer with an address already needs none made.
        "host": own.as_ref().map(|own| &own.host),
    });
    let mut looks = 1;
    let answer = loop {
        let answer = post(
            &host,
            "/api/computers/join",
            None,
            request.clone(),
            JOIN_TIMEOUT,
        )
        .await;
        if looks == JOIN_LOOKS || !matches!(answer, Err((UNREACHED, _))) {
            break answer;
        }
        looks += 1;
        tokio::time::sleep(JOIN_LOOK_GAP).await;
    };
    let taken = match answer {
        Ok(answer) => take_answer(app, own, &device.id, &answer).await,
        Err((_, error)) => Err(error),
    };
    if taken.is_err() {
        devices::revoke(&device.id);
    }
    let name = taken?;
    devices::rename(&device.id, &name);
    Ok(name)
}

async fn take_answer(
    app: &AppHandle,
    own: Option<Address>,
    device: &str,
    answer: &Value,
) -> Result<String, String> {
    let name = answer["name"]
        .as_str()
        .and_then(clean_name)
        .unwrap_or_else(|| "Another Anbo".into());
    if own.is_some() {
        return Ok(name);
    }
    let host = answer["host"].as_str().unwrap_or_default();
    let key = answer["key"].as_str().unwrap_or_default();
    if !host_name_ok(host) || !tunnel::key_ok(key) {
        return Err("The other computer sent no address for this one".into());
    }
    keep_secret(app, TUNNEL_KEY, key.to_string()).await?;
    set_address(Some(Address {
        host: host.to_string(),
        tunnel_id: None,
        joined: Some(name.clone()),
        joined_device: Some(device.to_string()),
    }));
    Ok(name)
}

/// A computer joins this one: `code` was made here and is spent by now.
pub async fn joined(app: &AppHandle, request: &Value) -> Result<Value, String> {
    struct Waits;
    impl Drop for Waits {
        fn drop(&mut self) {
            JOINING.fetch_sub(1, Ordering::SeqCst);
        }
    }
    JOINING.fetch_add(1, Ordering::SeqCst);
    let _waits = Waits;
    let name = request["name"]
        .as_str()
        .and_then(clean_name)
        .unwrap_or_else(|| "Computer".into());
    let token = request["token"].as_str().unwrap_or_default();
    if !(32..=128).contains(&token.len()) || !token.is_ascii() {
        return Err("That computer sent no access".into());
    }
    let id: String = random_bytes::<8>()?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let (host, made) = match request["host"].as_str() {
        Some(host) if host_name_ok(host) => (host.to_string(), None),
        Some(_) => return Err("That computer's address is not one".into()),
        None => {
            let sign_in =
                cloudflare::sign_in().ok_or("This Anbo is not signed in to Cloudflare")?;
            let (host, made) = made_for(&sign_in, &name).await?;
            (host, Some(made))
        }
    };
    keep_secret(app, &token_name(&id), token.to_string()).await?;
    {
        let mut book = book();
        book.saved.computers.push(Computer {
            id: id.clone(),
            name,
            host: host.clone(),
            tunnel_id: made.as_ref().map(|made| made.id.clone()),
            added_ms: now_ms(),
            last_seen_ms: 0,
        });
        save(&book.saved);
    }
    log::info!("[remote] a computer joined");
    announce(app);
    follow(app, &id);
    Ok(json!({
        "name": super::server::computer_label(),
        "host": made.as_ref().map(|_| host),
        "key": made.map(|made| made.key),
    }))
}

/// A code another computer joins with, and the address it types.
pub fn offer() -> Result<(devices::PairOffer, String), String> {
    let address = address().ok_or("Give this computer an address first")?;
    let offer = devices::offer_grant(Grant::Computer)?;
    Ok((offer, address.host))
}

// ---- The list ---------------------------------------------------------------

pub fn list() -> Vec<ComputerView> {
    let book = book();
    book.saved
        .computers
        .iter()
        .map(|computer| {
            let seen = book.seen.get(&computer.id).cloned().unwrap_or_default();
            ComputerView {
                id: computer.id.clone(),
                name: computer.name.clone(),
                host: computer.host.clone(),
                online: seen.online,
                error: seen.error,
                last_seen_ms: computer.last_seen_ms,
                version: seen.version,
                summary: seen.summary,
            }
        })
        .collect()
}

pub fn announce(app: &AppHandle) {
    let _ = app.emit(COMPUTERS_EVENT, json!({ "computers": list() }));
}

pub fn rename(app: &AppHandle, id: &str, name: &str) -> Result<(), String> {
    let name = clean_name(name).ok_or("A computer needs a name")?;
    {
        let mut book = book();
        let Some(computer) = book.saved.computers.iter_mut().find(|c| c.id == id) else {
            return Err("That computer is not on the list".into());
        };
        computer.name = name;
        save(&book.saved);
    }
    announce(app);
    Ok(())
}

/// Takes a computer off the list: it is told, so it ends this Anbo's access,
/// and the tunnel made for it goes.
pub async fn remove(app: &AppHandle, id: &str) -> Result<(), String> {
    let computer = {
        let mut book = book();
        let Some(at) = book.saved.computers.iter().position(|c| c.id == id) else {
            return Ok(());
        };
        let computer = book.saved.computers.remove(at);
        book.seen.remove(id);
        book.lines.remove(id);
        save(&book.saved);
        computer
    };
    announce(app);
    if let Some(token) = secret(app, &token_name(id)).await {
        // One that is off cannot be told: without its tunnel it is out of
        // reach all the same.
        let _ = post(
            &computer.host,
            "/api/computers/leave",
            Some(&token),
            json!({}),
            Duration::from_secs(8),
        )
        .await;
    }
    drop_secret(app, &token_name(id)).await;
    if let Some(tunnel) = &computer.tunnel_id {
        cloudflare::sign_in()
            .ok_or("Not signed in to Cloudflare: its tunnel is still there")?
            .remove(tunnel, &computer.host)
            .await?;
    }
    Ok(())
}

/// The other side of `remove`: the Anbo that controls this computer let it go.
/// Boxed: the server starts it, and it restarts the server.
pub fn left(app: AppHandle, device: String) -> futures_util::future::BoxFuture<'static, ()> {
    Box::pin(async move {
        let was_its =
            address().is_some_and(|own| own.joined_device.as_deref() == Some(device.as_str()));
        devices::revoke(&device);
        super::server::drop_device(&app, &device);
        if was_its {
            let _ = drop_address(&app).await;
            super::public_off(&app).await;
        }
        super::announce(&app, "left");
    })
}

/// The page of a computer, signed in for one frame of this window.
pub async fn open(app: &AppHandle, id: &str) -> Result<String, String> {
    let host = book()
        .saved
        .computers
        .iter()
        .find(|computer| computer.id == id)
        .map(|computer| computer.host.clone())
        .ok_or("That computer is not on the list")?;
    let token = secret(app, &token_name(id))
        .await
        .ok_or("This Anbo's access to that computer is gone: remove it and add it again")?;
    let answer = post(
        &host,
        "/api/computers/ticket",
        Some(&token),
        json!({}),
        CALL_TIMEOUT,
    )
    .await
    .map_err(|(_, error)| error)?;
    let ticket = answer["ticket"].as_str().unwrap_or_default();
    if ticket.is_empty()
        || !ticket
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
    {
        return Err("That computer did not let this Anbo in".into());
    }
    Ok(format!("https://{host}/#enter={ticket}"))
}

/// A random word for a ticket or a session.
pub fn word() -> Result<String, String> {
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<32>()?))
}

// ---- The lines ----------------------------------------------------------------

/// At Anbo's start: a line to every computer on the list.
pub fn restore(app: &AppHandle) {
    let ids: Vec<String> = book()
        .saved
        .computers
        .iter()
        .map(|computer| computer.id.clone())
        .collect();
    for id in ids {
        follow(app, &id);
    }
}

fn follow(app: &AppHandle, id: &str) {
    let line = LINE.fetch_add(1, Ordering::Relaxed);
    book().lines.insert(id.to_string(), line);
    let (app, id) = (app.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        let mut wait = LINE_RETRY;
        while current(&id, line) {
            let host = book()
                .saved
                .computers
                .iter()
                .find(|computer| computer.id == id)
                .map(|computer| computer.host.clone());
            let Some(host) = host else { return };
            let ended = match secret(&app, &token_name(&id)).await {
                Some(token) => listen(&app, &id, line, &host, &token).await,
                None => Err("This Anbo's access to it is gone".to_string()),
            };
            if !current(&id, line) {
                return;
            }
            let error = match ended {
                // It had been up: try again soon.
                Ok(()) => {
                    wait = LINE_RETRY;
                    None
                }
                Err(error) => Some(error),
            };
            see(&app, &id, line, |seen| {
                seen.online = false;
                seen.error = error;
            });
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(LINE_RETRY_MAX);
        }
    });
}

fn current(id: &str, line: u64) -> bool {
    book().lines.get(id) == Some(&line)
}

/// Notes what a line learned, and tells the window when it is news.
fn see(app: &AppHandle, id: &str, line: u64, change: impl FnOnce(&mut Seen)) {
    let news = {
        let mut book = book();
        if book.lines.get(id) != Some(&line) {
            return;
        }
        let seen = book.seen.entry(id.to_string()).or_default();
        let before = (
            seen.online,
            seen.error.clone(),
            seen.version.clone(),
            seen.summary.clone(),
        );
        change(seen);
        let after = seen.clone();
        // When it was last there, for the list while it is away.
        if after.online != before.0 {
            if let Some(computer) = book.saved.computers.iter_mut().find(|c| c.id == id) {
                computer.last_seen_ms = now_ms();
            }
            save(&book.saved);
        }
        before != (after.online, after.error, after.version, after.summary)
    };
    if news {
        announce(app);
    }
}

/// One line to a computer, to its end. An error when it never came up.
async fn listen(
    app: &AppHandle,
    id: &str,
    line: u64,
    host: &str,
    token: &str,
) -> Result<(), String> {
    let response = crate::modules::net::client_builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(LINE_QUIET)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?
        .get(format!("https://{host}/api/computers/watch"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("Offline: {}", plain(&error)))?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 => return Err("It ended this Anbo's access".into()),
        502 | 530 => return Err("Offline".into()),
        other => return Err(format!("It answered {other}")),
    }
    let mut stream = response.bytes_stream();
    let mut lines = Lines::default();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else { break };
        if !current(id, line) {
            return Ok(());
        }
        for message in lines.take(&chunk)? {
            see(app, id, line, |seen| {
                seen.online = true;
                seen.error = None;
                match message["type"].as_str() {
                    Some("hello") => {
                        seen.version = message["version"].as_str().map(str::to_string);
                    }
                    Some("summary") => seen.summary = message["summary"].clone(),
                    _ => {}
                }
            });
        }
    }
    Ok(())
}

/// An event stream's messages out of the pieces it comes in.
#[derive(Default)]
struct Lines {
    rest: Vec<u8>,
}

impl Lines {
    fn take(&mut self, chunk: &[u8]) -> Result<Vec<Value>, String> {
        self.rest.extend_from_slice(chunk);
        let mut found = Vec::new();
        while let Some(end) = self.rest.windows(2).position(|pair| pair == b"\n\n") {
            let message: Vec<u8> = self.rest.drain(..end + 2).collect();
            if let Some(data) = message.strip_prefix(b"data: ") {
                if let Ok(value) = serde_json::from_slice(data) {
                    found.push(value);
                }
            }
        }
        if self.rest.len() > LINE_MESSAGE_LIMIT {
            return Err("It says more than this Anbo takes".into());
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_taken_as_typed_or_as_a_link() {
        assert_eq!(
            typed_host(" PC-ab12.example.com ").as_deref(),
            Some("pc-ab12.example.com")
        );
        let link = "https://pc-ab12.example.com/#join=K7QP-3XMD-9TRA";
        assert_eq!(typed_host(link).as_deref(), Some("pc-ab12.example.com"));
        assert_eq!(typed_code(link).as_deref(), Some("K7QP-3XMD-9TRA"));
        assert_eq!(typed_code("pc-ab12.example.com"), None);
        for bad in [
            "",
            "localhost",
            "127.0.0.1",
            "a.b@evil.example",
            "evil.example:8080",
            "-a.example",
            "a..example",
            "x.localhost",
        ] {
            assert_eq!(typed_host(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_line_is_read_across_its_pieces() {
        let mut lines = Lines::default();
        assert!(lines.take(b"data: {\"type\":\"hel").unwrap().is_empty());
        let got = lines
            .take(b"lo\"}\n\n: ping\n\ndata: {\"type\":\"summary\"}\n\nda")
            .unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0]["type"], "hello");
        assert_eq!(lines.take(b"ta: 1\n\n").unwrap(), vec![json!(1)]);
        assert!(lines.take(&vec![b'x'; LINE_MESSAGE_LIMIT + 1]).is_err());
    }

    #[test]
    fn names_lose_what_does_not_show() {
        assert_eq!(clean_name(" Kan\u{7}tor "), Some("Kantor".into()));
        assert_eq!(clean_name("  "), None);
    }
}
