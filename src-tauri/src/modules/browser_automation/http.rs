//! Streamable HTTP MCP server (single `/mcp` endpoint), hosted inside the app.
//! Lets external clients (e.g. Claude Code) drive browser automation with a
//! static URL config, with no external binary. Calls `handle_action` in-process.
//!
//! Spec: one MCP endpoint supporting POST (+ optional GET); a JSON-RPC *request*
//! may be answered with a plain `application/json` object (no SSE needed for our
//! non-streaming tools). Bounded sessions retain display-only client identity;
//! legacy sessionless calls remain supported. Bound to loopback with Origin validation.
//! What a tunnel on this computer passes on is not local, whatever its address
//! says: `outside` decides about it before anything else here.

use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::net::TcpListener;

use super::caller::{self, Caller};
use super::outside::{self, oauth::Admitted};
use crate::modules::browser_automation::actions::handle_action_as;
use crate::modules::browser_automation::mcp::{self, PROTOCOL_VERSION, SERVER_NAME};
use crate::modules::browser_automation::protocol::MAX_REQUEST_SIZE;

const BIND_ADDR: &str = "127.0.0.1:7331";
/// Added to the usual port, in this order, while that port cannot be taken.
/// Far from it on purpose: a range Windows has set aside around the usual
/// port would hold a neighbour too.
const FALLBACK_STEPS: [u16; 2] = [10_000, 20_000];
/// Raised each time the endpoint takes a port or fails to.
pub const STATUS_EVENT: &str = "anbo://mcp-status";

static HTTP_RUNNING: AtomicBool = AtomicBool::new(false);
static HTTP_CANCEL_TX: Mutex<Option<tokio::sync::oneshot::Sender<()>>> = Mutex::new(None);
static HTTP_STATE: Mutex<Endpoint> = Mutex::new(Endpoint {
    state: McpState::Off,
    port: None,
    failure: None,
});
/// The port the endpoint last listened on in this run, 0 before the first.
static LAST_PORT: AtomicU16 = AtomicU16::new(0);

/// Held by each test that changes the endpoint's shared state.
#[cfg(test)]
pub(super) static STATE_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpState {
    Off,
    Starting,
    Listening,
    Failed,
}

/// The process holding the port the endpoint could not take.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PortHolder {
    pub pid: u32,
    pub name: Option<String>,
}

/// Why the usual port is not the one in use.
#[derive(Clone, Debug)]
struct BindFailure {
    error: Option<String>,
    in_use: bool,
    holder: Option<PortHolder>,
}

#[derive(Clone, Debug)]
struct Endpoint {
    state: McpState,
    /// Where it listens, while it does.
    port: Option<u16>,
    failure: Option<BindFailure>,
}

/// What the UI is told. `url` is where agents reach Anbo: the port it listens
/// on, which is another one than usual while some other app holds that (the
/// agents Anbo sets up are configured with it at their start), and the usual
/// URL while it listens nowhere. The failure fields say why the usual port
/// could not be taken, also when another one could.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub state: McpState,
    pub url: String,
    pub usual_url: String,
    pub error: Option<String>,
    pub in_use: bool,
    pub holder: Option<PortHolder>,
}

struct Bound {
    listener: TcpListener,
    port: u16,
}

fn usual_addr() -> SocketAddrV4 {
    BIND_ADDR
        .parse()
        .expect("BIND_ADDR is an IPv4 address with a port")
}

fn url_for(port: u16) -> String {
    format!("http://{}:{port}/mcp", usual_addr().ip())
}

fn fallback_ports(usual: u16) -> impl Iterator<Item = u16> {
    FALLBACK_STEPS
        .iter()
        .filter_map(move |step| usual.checked_add(*step))
}

/// The ports to try, in order. One the endpoint had earlier in this run comes
/// first: the agents started since are configured with it, and going back to
/// the usual port under them would cut them off.
fn candidate_ports(usual: u16, last: Option<u16>) -> Vec<u16> {
    let mut ports: Vec<u16> = last.into_iter().collect();
    for port in std::iter::once(usual).chain(fallback_ports(usual)) {
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports
}

fn last_port() -> Option<u16> {
    match LAST_PORT.load(Ordering::SeqCst) {
        0 => None,
        port => Some(port),
    }
}

pub fn usual_url() -> String {
    url_for(usual_addr().port())
}

/// Whether a URL is one this Anbo may listen on, the usual one or a fallback:
/// what tells an agent's entry that Anbo wrote from one somebody else did.
pub fn is_own_url(url: &str) -> bool {
    let usual = usual_addr().port();
    std::iter::once(usual)
        .chain(fallback_ports(usual))
        .any(|port| url == url_for(port))
}

/// The URL to set an agent up with: where the endpoint listens, else where it
/// would be tried first. A bind under way is waited for, since it may end on
/// another port than the usual one.
pub async fn agent_url() -> String {
    settle().await;
    let current = status();
    if current.state == McpState::Listening {
        return current.url;
    }
    last_port().map_or(current.usual_url, url_for)
}

async fn settle() {
    // A bind resolves in milliseconds; the limit only bounds a stuck runtime.
    // Looks are counted, not time: on a machine that stood still for two
    // seconds the wait was over before the bind could go on, and the agent got
    // the usual port while the endpoint took another.
    for _ in 0..100 {
        if status().state != McpState::Starting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub fn is_running() -> bool {
    HTTP_RUNNING.load(Ordering::SeqCst)
}

pub fn status() -> McpStatus {
    status_of(&HTTP_STATE.lock().unwrap_or_else(|error| error.into_inner()))
}

fn status_of(endpoint: &Endpoint) -> McpStatus {
    let usual = usual_addr().port();
    let failure = endpoint.failure.as_ref();
    McpStatus {
        state: endpoint.state,
        url: url_for(endpoint.port.unwrap_or(usual)),
        usual_url: url_for(usual),
        error: failure.and_then(|failure| failure.error.clone()),
        in_use: failure.is_some_and(|failure| failure.in_use),
        holder: failure.and_then(|failure| failure.holder.clone()),
    }
}

fn set_state(state: McpState, port: Option<u16>, failure: Option<BindFailure>) {
    *HTTP_STATE.lock().unwrap_or_else(|error| error.into_inner()) = Endpoint {
        state,
        port,
        failure,
    };
}

pub fn announce(app: &AppHandle) {
    if let Err(error) = app.emit(STATUS_EVENT, status()) {
        log::warn!("[browser_automation] http: could not announce the endpoint state: {error}");
    }
}

/// The first of `ports` that can be taken, and what the ones before it gave.
async fn bind_first(ip: Ipv4Addr, ports: &[u16]) -> (Option<Bound>, Vec<(u16, std::io::Error)>) {
    let mut refused = Vec::new();
    for &port in ports {
        match TcpListener::bind(SocketAddrV4::new(ip, port)).await {
            Ok(listener) => {
                let port = listener.local_addr().map_or(port, |addr| addr.port());
                return (Some(Bound { listener, port }), refused);
            }
            Err(error) => refused.push((port, error)),
        }
    }
    (None, refused)
}

/// Why the usual port is not the one in use. `refusal` is what binding it
/// gave; without one it was not tried (the endpoint went back to the port it
/// had earlier in this run), and only a holder seen now counts.
async fn usual_port_failure(
    usual: SocketAddrV4,
    refusal: Option<&std::io::Error>,
    listening_on: Option<u16>,
) -> Option<BindFailure> {
    if let Some(error) = refusal {
        let in_use = error.kind() == std::io::ErrorKind::AddrInUse;
        return Some(BindFailure {
            error: Some(error.to_string()),
            in_use,
            holder: if in_use {
                port_holder(usual).await
            } else {
                None
            },
        });
    }
    if listening_on.is_none_or(|port| port == usual.port()) {
        return None;
    }
    let holder = port_holder(usual).await?;
    Some(BindFailure {
        error: None,
        in_use: true,
        holder: Some(holder),
    })
}

/// Who holds a port: pid and executable name, where the platform says.
async fn port_holder(addr: SocketAddrV4) -> Option<PortHolder> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let pid = super::peer::listener_pid(addr)?;
            let name = crate::modules::browser_external::browser_process::image_path(pid)
                .and_then(|path| Some(path.file_name()?.to_string_lossy().into_owned()));
            Some(PortHolder { pid, name })
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(not(windows))]
    {
        let _ = addr;
        None
    }
}

/// Try the ports again, for after the user closed whatever held them. Only a
/// failed endpoint restarts: one that is off was turned off on purpose.
pub async fn retry(app: AppHandle) -> McpStatus {
    if status().state == McpState::Failed {
        let _ = start(app);
    }
    settle().await;
    status()
}

/// Start the HTTP MCP server alongside the named-pipe server. While another
/// app holds the usual port it takes the first fallback that is free, so the
/// agents started from here on reach Anbo all the same. A start that finds no
/// port does not disable the named-pipe path; it is logged and announced,
/// naming the process that holds the usual port.
pub fn start(app: AppHandle) -> Result<(), String> {
    if is_running() {
        return Ok(());
    }
    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
    if let Ok(mut guard) = HTTP_CANCEL_TX.lock() {
        *guard = Some(cancel_tx);
    }
    HTTP_RUNNING.store(true, Ordering::SeqCst);
    set_state(McpState::Starting, None, None);

    tauri::async_runtime::spawn(async move {
        let usual = usual_addr();
        let ports = candidate_ports(usual.port(), last_port());
        let (bound, refused) = bind_first(*usual.ip(), &ports).await;
        let refusal = refused
            .iter()
            .find(|(port, _)| *port == usual.port())
            .map(|(_, error)| error);
        let failure =
            usual_port_failure(usual, refusal, bound.as_ref().map(|bound| bound.port)).await;
        // A lost port is an error only when no other could be taken.
        let level = if bound.is_some() {
            log::Level::Warn
        } else {
            log::Level::Error
        };
        for (port, error) in &refused {
            log::log!(
                level,
                "[browser_automation] http: failed to bind {}:{port}: {error}",
                usual.ip()
            );
        }
        if let Some(holder) = failure.as_ref().and_then(|failure| failure.holder.as_ref()) {
            log::log!(
                level,
                "[browser_automation] http: {usual} is held by pid {} ({})",
                holder.pid,
                holder.name.as_deref().unwrap_or("image unknown")
            );
        }
        let Some(Bound { listener, port }) = bound else {
            HTTP_RUNNING.store(false, Ordering::SeqCst);
            if let Ok(mut guard) = HTTP_CANCEL_TX.lock() {
                *guard = None;
            }
            set_state(McpState::Failed, None, failure);
            announce(&app);
            return;
        };
        // A stop that came while the ports were tried stands: it has set the
        // state already, and listening now would undo it.
        if !matches!(
            cancel_rx.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ) {
            return;
        }
        LAST_PORT.store(port, Ordering::SeqCst);
        log::info!(
            "[browser_automation] http: MCP endpoint listening at {}",
            url_for(port)
        );
        set_state(McpState::Listening, Some(port), failure);
        announce(&app);

        // Every open connection watches this, so a stop reaches the agents
        // already connected and not only the next ones.
        let (closing_tx, closing_rx) = tokio::sync::watch::channel(false);
        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    log::info!("[browser_automation] http: received stop signal");
                    let _ = closing_tx.send(true);
                    break;
                }
                accept = listener.accept() => {
                    let (stream, peer) = match accept {
                        Ok(s) => s,
                        Err(e) => {
                            log::warn!("[browser_automation] http: accept failed: {e}");
                            continue;
                        }
                    };
                    let app = app.clone();
                    let closing = closing_rx.clone();
                    tauri::async_runtime::spawn(async move {
                        let local = stream.local_addr().ok();
                        let owner = std::sync::Arc::new(tokio::sync::OnceCell::new());
                        let io = hyper_util::rt::TokioIo::new(stream);
                        let svc = hyper::service::service_fn(move |req| {
                            let app = app.clone();
                            let owner = owner.clone();
                            async move { handle(req, app, peer, local, owner).await }
                        });
                        if let Err(e) = serve_until_closed(io, svc, closing).await {
                            log::warn!("[browser_automation] http: connection error: {e}");
                        }
                    });
                }
            }
        }

        HTTP_RUNNING.store(false, Ordering::SeqCst);
    });

    Ok(())
}

/// Serves one connection until the client leaves or the endpoint stops. On a
/// stop the request in flight finishes and the connection closes: turning
/// browser automation off used to leave a kept-alive client free to initialize
/// again on its open socket and go on driving the browser.
async fn serve_until_closed<S>(
    io: hyper_util::rt::TokioIo<tokio::net::TcpStream>,
    service: S,
    mut closing: tokio::sync::watch::Receiver<bool>,
) -> Result<(), hyper::Error>
where
    S: hyper::service::HttpService<hyper::body::Incoming>,
    S::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
    S::ResBody: 'static,
    <S::ResBody as hyper::body::Body>::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let connection = hyper::server::conn::http1::Builder::new().serve_connection(io, service);
    tokio::pin!(connection);
    tokio::select! {
        result = connection.as_mut() => result,
        // A dropped sender means the endpoint is gone as well.
        _ = closing.changed() => {
            connection.as_mut().graceful_shutdown();
            connection.await
        }
    }
}

pub fn stop() {
    caller::clear_sessions();
    if let Ok(mut guard) = HTTP_CANCEL_TX.lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(());
        }
    }
    HTTP_RUNNING.store(false, Ordering::SeqCst);
    set_state(McpState::Off, None, None);
}

/// Reject foreign `Origin` (DNS-rebinding guard). Absent Origin (CLI clients
/// like Claude Code) and localhost/127.0.0.1 origins are allowed.
fn origin_ok(headers: &hyper::HeaderMap) -> bool {
    let Some(origin) = headers
        .get(hyper::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return true;
    };
    let Ok(url) = url::Url::parse(origin) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }

    matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    )
}

async fn handle(
    req: hyper::Request<hyper::body::Incoming>,
    app: AppHandle,
    peer: std::net::SocketAddr,
    local: Option<std::net::SocketAddr>,
    owner: std::sync::Arc<tokio::sync::OnceCell<Option<u32>>>,
) -> Result<hyper::Response<Full<Bytes>>, Infallible> {
    let (req, visitor) = if outside::came_from_outside(req.headers()) {
        let changed = || {
            let _ = app.emit(outside::EVENT, ());
        };
        match outside::oauth::admit(req, changed).await {
            Admitted::Client(req, client) => (req, Some(client)),
            Admitted::Answered(answer) => return Ok(answer),
        }
    } else if req.uri().path() != "/mcp" {
        return Ok(empty(404));
    } else if !origin_ok(req.headers()) {
        return Ok(empty(403));
    } else {
        (req, None)
    };
    let from = visitor.as_ref().map(|client| client.id.as_str());
    let session_id = req
        .headers()
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    if req.method() == hyper::Method::DELETE {
        if let Some(id) = session_id {
            if let Some(caller) = caller::remove_session(&id, from) {
                super::activity::end_owner(&app, &caller);
            }
        }
        return Ok(empty(204));
    }
    if req.method() != hyper::Method::POST {
        return Ok(empty(405));
    }

    // Cap the body via Content-Length up front, then read it.
    if let Some(cl) = content_length(req.headers()) {
        if cl > MAX_REQUEST_SIZE {
            return Ok(empty(413));
        }
    }
    let body_bytes = match Limited::new(req.into_body(), MAX_REQUEST_SIZE)
        .collect()
        .await
    {
        Ok(b) => b.to_bytes(),
        Err(_) => return Ok(empty(413)),
    };
    if body_bytes.len() > MAX_REQUEST_SIZE {
        return Ok(empty(413));
    }

    let req_obj: Value = match serde_json::from_slice(&body_bytes) {
        Ok(v) => v,
        Err(e) => {
            return Ok(json_ok(rpc_error(
                Value::Null,
                -32700,
                &format!("Parse error: {e}"),
            )))
        }
    };

    // Notifications have no `id` → 202 Accepted, no body.
    let id = req_obj.get("id").cloned();
    if id.is_none() {
        return Ok(empty(202));
    }
    let id = id.unwrap_or(Value::Null);

    let method = req_obj.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req_obj.get("params").cloned().unwrap_or(json!({}));
    let mut new_session = None;
    let actor = if method == "initialize" {
        let pty_id = owner
            .get_or_init(|| async {
                match local {
                    // What connects for an app outside is the tunnel. Started
                    // in one of Anbo's terminals, it would lend it that name.
                    Some(local) if from.is_none() => {
                        super::peer::http_owner(app.clone(), peer, local).await
                    }
                    _ => None,
                }
            })
            .await;
        let pty_id = if from.is_none() { *pty_id } else { None };
        match caller::create_session(&params["clientInfo"], pty_id, from) {
            Ok(id) => new_session = Some(id),
            Err(_) => return Ok(empty(503)),
        }
        Caller::default()
    } else if let Some(id) = session_id {
        match caller::session_caller(&id, from) {
            Some(actor) => actor,
            None => return Ok(empty(404)),
        }
    } else if method == "tools/call" {
        // A tool call is an action on the user's screen, so it has to say who
        // is acting. Serving one without the session id from initialize meant
        // Anbo drove a real browser for a caller it could not name, and the tab
        // it opened then showed that anonymity as if it were an identity.
        // Discovery stays open: initialize, ping and tools/list need no session.
        return Ok(json_ok(rpc_error(
            id,
            -32600,
            "missing Mcp-Session-Id: send the session id returned by initialize on every tools/call",
        )));
    } else {
        Caller::default()
    };
    let access = visitor.as_ref().map(|client| client.access);
    let outcome = dispatch(&app, method, &params, actor, access).await;
    let resp = match outcome {
        Ok(result) => rpc_success(id, result),
        Err((code, msg)) => rpc_error(id, code, &msg),
    };
    let mut response = json_ok(resp);
    if let Some(id) = new_session {
        if let Ok(value) = id.parse() {
            response.headers_mut().insert("mcp-session-id", value);
        }
    }
    Ok(response)
}

/// Resolve a JSON-RPC method to its MCP result. Tool execution errors come back
/// as an `isError` result (per MCP), not a JSON-RPC error.
async fn dispatch(
    app: &AppHandle,
    method: &str,
    params: &Value,
    caller: Caller,
    // What an app outside this computer may do; None for one on it.
    outside: Option<outside::Access>,
) -> Result<Value, (i32, String)> {
    match method {
        "initialize" => Ok(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": { "tools": {} },
            "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
            // Every MCP client shows this to its model on connect, whichever
            // CLI it is. Without it the skills sit there unread: a tool nothing
            // points at is a tool nobody calls. Kept short, because it is
            // prepended to a context window that has work to do.
            "instructions": match outside {
                None => format!("{} {}", mcp::SERVER_INSTRUCTIONS, mcp::BROWSER_SESSION_INSTRUCTIONS),
                Some(access) => format!(
                    "{} {} {}",
                    outside::instructions(access),
                    mcp::SERVER_INSTRUCTIONS,
                    mcp::BROWSER_SESSION_INSTRUCTIONS
                ),
            }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => {
            let tools = mcp::tool_definitions();
            Ok(json!({ "tools": match outside {
                None => tools,
                Some(access) => outside::tools(tools, access),
            } }))
        }
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or((-32602, "tools/call requires a 'name'".to_string()))?;
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            let action_method = match outside {
                Some(_) if name == "workspace_list" => "agent_workspaces",
                _ => mcp::tool_name_to_method(name)
                    .ok_or_else(|| (-32601, format!("unknown tool '{name}'")))?,
            };
            if let Some(access) = outside {
                if let Err(why) = outside::check(name, access) {
                    return Ok(json!({
                        "isError": true,
                        "content": [{ "type": "text", "text": format!("Error: [access_denied] {why}") }]
                    }));
                }
            }
            match handle_action_as(app, action_method, arguments, caller).await {
                Ok(val) => Ok(tool_result(val)),
                Err((code, msg)) => Ok(json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": format!("Error: [{code}] {msg}") }]
                })),
            }
        }
        _ => Err((-32601, format!("Method not found: {method}"))),
    }
}

/// One tool reply: the JSON as compact text, plus an image block when the
/// action produced one.
///
/// Compact rather than pretty: the indentation of a pretty-printed reply is
/// tokens the model pays for on every later turn and reads nothing from.
/// Measured over fifteen agent-driven tasks, tool replies were a third of the
/// text the model read. A screenshot travels as MCP image content so the agent
/// sees it in the same turn instead of spending another call reading the file.
fn tool_result(mut value: Value) -> Value {
    let image = value
        .as_object_mut()
        .and_then(|object| object.remove("inlineImage"));
    let mut content =
        vec![json!({ "type": "text", "text": serde_json::to_string(&value).unwrap_or_default() })];
    if let Some(image) = image {
        if let (Some(data), Some(mime)) = (
            image.get("data").and_then(Value::as_str),
            image.get("mimeType").and_then(Value::as_str),
        ) {
            content.push(json!({ "type": "image", "data": data, "mimeType": mime }));
        }
    }
    json!({ "content": content })
}

fn rpc_success(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn content_length(headers: &hyper::HeaderMap) -> Option<usize> {
    headers
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
}

fn json_ok(body: Value) -> hyper::Response<Full<Bytes>> {
    let bytes = serde_json::to_vec(&body).unwrap_or_default();
    hyper::Response::builder()
        .status(200)
        .header("content-type", "application/json; charset=utf-8")
        .header("content-length", bytes.len().to_string())
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

fn empty(status: u16) -> hyper::Response<Full<Bytes>> {
    hyper::Response::builder()
        .status(status)
        .body(Full::new(Bytes::new()))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_stop_closes_a_kept_alive_connection_after_its_request() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (closing_tx, closing_rx) = tokio::sync::watch::channel(false);
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let service = hyper::service::service_fn(|_request| async {
                Ok::<_, Infallible>(hyper::Response::new(Full::new(Bytes::from_static(b"ok"))))
            });
            serve_until_closed(hyper_util::rt::TokioIo::new(stream), service, closing_rx).await
        });

        let mut client = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = b"POST /mcp HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 0\r\n\r\n";
        let mut reply = [0u8; 512];
        client.write_all(request).await.unwrap();
        let read = client.read(&mut reply).await.unwrap();
        assert!(
            reply[..read].starts_with(b"HTTP/1.1 200"),
            "the open connection is served"
        );

        closing_tx.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("the connection ends once the endpoint stops")
            .unwrap()
            .unwrap();
        // Nothing answers on that socket any more, so a client can no longer
        // initialize again on it and go on.
        let _ = client.write_all(request).await;
        assert_eq!(client.read(&mut reply).await.unwrap_or(0), 0);
    }

    fn held_by_zeron() -> BindFailure {
        BindFailure {
            error: Some("Only one usage of each socket address is normally permitted.".into()),
            in_use: true,
            holder: Some(PortHolder {
                pid: 5688,
                name: Some("zeron.exe".into()),
            }),
        }
    }

    #[test]
    fn a_failed_bind_tells_the_ui_who_holds_the_port() {
        let usual = usual_url();
        assert_eq!(
            serde_json::to_value(status_of(&Endpoint {
                state: McpState::Failed,
                port: None,
                failure: Some(held_by_zeron()),
            }))
            .unwrap(),
            json!({
                "state": "failed",
                "url": usual,
                "usualUrl": usual,
                "error": "Only one usage of each socket address is normally permitted.",
                "inUse": true,
                "holder": { "pid": 5688, "name": "zeron.exe" },
            })
        );
        assert_eq!(
            serde_json::to_value(status_of(&Endpoint {
                state: McpState::Listening,
                port: Some(usual_addr().port()),
                failure: None,
            }))
            .unwrap(),
            json!({
                "state": "listening",
                "url": usual,
                "usualUrl": usual,
                "error": null,
                "inUse": false,
                "holder": null,
            })
        );
    }

    #[test]
    fn an_endpoint_on_a_fallback_says_where_it_is_and_who_holds_the_usual_port() {
        let fallback = fallback_ports(usual_addr().port()).next().unwrap();
        let status = status_of(&Endpoint {
            state: McpState::Listening,
            port: Some(fallback),
            failure: Some(held_by_zeron()),
        });
        assert_eq!(status.url, url_for(fallback));
        assert_ne!(status.url, status.usual_url);
        assert_eq!(status.usual_url, usual_url());
        assert!(status.in_use);
        assert_eq!(status.holder.unwrap().name.as_deref(), Some("zeron.exe"));
    }

    #[test]
    fn the_usual_port_is_tried_first_and_the_fallbacks_lie_far_from_it() {
        let usual = usual_addr();
        assert!(usual.ip().is_loopback());
        assert_eq!(BIND_ADDR, format!("127.0.0.1:{}", usual.port()));
        assert_eq!(
            candidate_ports(usual.port(), None),
            [usual.port(), usual.port() + 10_000, usual.port() + 20_000]
        );
        // A port near the top of the range has fewer fallbacks, never a wrapped one.
        assert_eq!(candidate_ports(50_000, None), [50_000, 60_000]);
        assert_eq!(candidate_ports(65_000, None), [65_000]);
    }

    #[test]
    fn an_endpoint_that_comes_back_in_the_same_run_tries_the_port_it_had() {
        assert_eq!(candidate_ports(7000, Some(17_000)), [17_000, 7000, 27_000]);
        assert_eq!(candidate_ports(7000, Some(7000)), [7000, 17_000, 27_000]);
        assert_eq!(candidate_ports(7000, Some(27_000)), [27_000, 7000, 17_000]);
    }

    #[test]
    fn only_urls_this_anbo_may_listen_on_are_its_own() {
        let usual = usual_addr().port();
        assert!(is_own_url(&usual_url()));
        for port in fallback_ports(usual) {
            assert!(is_own_url(&url_for(port)));
        }
        for foreign in [
            url_for(usual + 1),
            url_for(usual + 10),
            usual_url().replace("127.0.0.1", "localhost"),
            usual_url().replace("http://", "https://"),
            usual_url().replace("/mcp", "/"),
            format!("{}/", usual_url()),
            "https://example.com/mcp".to_string(),
            String::new(),
        ] {
            assert!(!is_own_url(&foreign), "not Anbo's: {foreign}");
        }
    }

    #[tokio::test]
    async fn an_agent_set_up_during_a_bind_gets_the_port_the_bind_ends_on() {
        let _alone = STATE_TEST.lock().await;
        let fallback = fallback_ports(usual_addr().port()).next().unwrap();
        assert_eq!(agent_url().await, usual_url());

        set_state(McpState::Starting, None, None);
        let bind = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            // A machine that stands still for longer than an agent waits (this
            // test has one thread): the time passed, the bind did not go on.
            std::thread::sleep(Duration::from_millis(2_300));
            tokio::time::sleep(Duration::from_millis(60)).await;
            LAST_PORT.store(fallback, Ordering::SeqCst);
            set_state(McpState::Listening, Some(fallback), None);
        });
        assert_eq!(agent_url().await, url_for(fallback));
        bind.await.unwrap();

        // Turned off: the next start tries this run's port first, so an agent
        // started meanwhile is set up for that one.
        set_state(McpState::Off, None, None);
        assert_eq!(agent_url().await, url_for(fallback));
        LAST_PORT.store(0, Ordering::SeqCst);
        assert_eq!(agent_url().await, usual_url());
    }

    #[tokio::test]
    async fn a_held_port_is_passed_over_for_the_next_one() {
        let holder = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let held = holder.local_addr().unwrap().port();

        // Port 0 stands for "any free port": the answer names the real one.
        let (bound, refused) = bind_first(Ipv4Addr::LOCALHOST, &[held, 0]).await;
        let bound = bound.expect("the second port is free");
        assert_ne!(bound.port, held);
        assert_ne!(bound.port, 0);
        assert_eq!(bound.listener.local_addr().unwrap().port(), bound.port);
        assert_eq!(refused.len(), 1);
        assert_eq!(refused[0].0, held);
        assert_eq!(refused[0].1.kind(), std::io::ErrorKind::AddrInUse);

        // With every port held nothing is taken, and each refusal is kept.
        let (none, refused) = bind_first(Ipv4Addr::LOCALHOST, &[held, bound.port]).await;
        assert!(none.is_none());
        assert_eq!(
            refused.iter().map(|(port, _)| *port).collect::<Vec<_>>(),
            [held, bound.port]
        );

        // A free first port is taken at once and nothing is refused.
        let (first, refused) = bind_first(Ipv4Addr::LOCALHOST, &[0, held]).await;
        assert!(first.is_some());
        assert!(refused.is_empty());
    }

    #[tokio::test]
    async fn the_usual_ports_failure_is_told_apart_from_a_port_kept_on_purpose() {
        let holder = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let held = SocketAddrV4::new(Ipv4Addr::LOCALHOST, holder.local_addr().unwrap().port());
        // No listener can have port 0, so nothing holds this one.
        let free = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0);
        let elsewhere = Some(held.port().wrapping_add(1).max(1));

        let in_use = std::io::Error::from(std::io::ErrorKind::AddrInUse);
        let failure = usual_port_failure(held, Some(&in_use), elsewhere)
            .await
            .unwrap();
        assert!(failure.in_use);
        assert!(failure.error.is_some());
        if cfg!(windows) {
            assert_eq!(failure.holder.unwrap().pid, std::process::id());
        }

        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let failure = usual_port_failure(held, Some(&denied), elsewhere)
            .await
            .unwrap();
        assert!(!failure.in_use);
        assert!(failure.holder.is_none());

        // Listening on the usual port, or nowhere without a refusal: nothing to say.
        assert!(usual_port_failure(held, None, Some(held.port()))
            .await
            .is_none());
        assert!(usual_port_failure(held, None, None).await.is_none());

        // Back on the fallback of earlier in the run without a try at the usual
        // port: its holder is named when there is one, and nothing is said
        // when the port is free again.
        let kept = usual_port_failure(held, None, elsewhere).await;
        if cfg!(windows) {
            let kept = kept.unwrap();
            assert!(kept.in_use);
            assert!(kept.error.is_none());
            assert_eq!(kept.holder.unwrap().pid, std::process::id());
        } else {
            assert!(kept.is_none());
        }
        assert!(usual_port_failure(free, None, elsewhere).await.is_none());
    }

    #[test]
    fn origin_allows_cli_and_loopback_hosts() {
        let mut h = hyper::HeaderMap::new();
        assert!(origin_ok(&h)); // no Origin (CLI)

        for origin in [
            "http://localhost:5173",
            "https://127.0.0.1",
            "http://[::1]:7331",
        ] {
            h.insert("origin", origin.parse().unwrap());
            assert!(origin_ok(&h), "expected loopback origin: {origin}");
        }
    }

    #[test]
    fn origin_rejects_foreign_and_deceptive_hosts() {
        let mut h = hyper::HeaderMap::new();
        for origin in [
            "https://evil.example",
            "https://localhost.evil.example",
            "https://127.0.0.1.evil.example",
            "not a url",
        ] {
            h.insert("origin", origin.parse().unwrap());
            assert!(!origin_ok(&h), "expected foreign origin: {origin}");
        }
    }
}
