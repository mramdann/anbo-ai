//! Anbo as the OAuth server of its own MCP endpoint, for agents outside this
//! computer: discovery, registration, the page the user types a code on, and
//! the token. After T3 Code's `McpOAuth`: public clients with PKCE only, a
//! `client_id` that carries its own registration, so asking for one leaves
//! nothing behind here, and one token for 30 days without a refresh token.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{header, HeaderMap, Method, Request, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest;
use url::Url;

use super::{hash, lock, now_ms, random_bytes, Access, ClientView, RedeemError, CODES};

type Reply = Response<Full<Bytes>>;

const AUTHORIZE: &str = "/oauth/mcp/authorize";
const TOKEN: &str = "/oauth/mcp/token";
const REGISTER: &str = "/oauth/mcp/register";
const REVOKE: &str = "/oauth/mcp/revoke";
const RESOURCE_METADATA: &str = "/.well-known/oauth-protected-resource";
const SERVER_METADATA: &str = "/.well-known/oauth-authorization-server";

/// How long the app has to turn its code into a token.
const GRANT_TTL_MS: u64 = 60 * 1000;
const MAX_BODY: usize = 64 * 1024;
const MAX_NAME: usize = 60;
const MAX_REDIRECTS: usize = 10;
const MAX_REDIRECT: usize = 512;
/// The `client_id` rides in the authorize URL, which Cloudflare cuts at 16 KB.
const MAX_CLIENT_ID: usize = 10 * 1024;

/// An approved sign-in the app has not turned into a token yet.
struct Grant {
    client_id: String,
    redirect: String,
    challenge: String,
    label: String,
    host: String,
    access: Access,
    expires_ms: u64,
}

/// By the SHA-256 of the code the app was sent.
static GRANTS: LazyLock<Mutex<HashMap<String, Grant>>> = LazyLock::new(Default::default);

/// What came through the tunnel: an MCP request of a signed-in app, or
/// something answered here.
pub enum Admitted<B> {
    Client(Request<B>, ClientView),
    Answered(Reply),
}

/// Decides about a request that came from outside. `changed` is called when
/// an app signed in or out.
pub async fn admit<B>(request: Request<B>, changed: impl Fn()) -> Admitted<B>
where
    B: hyper::body::Body,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    if !super::enabled() {
        return Admitted::Answered(text(
            StatusCode::FORBIDDEN,
            "Anbo does not answer requests from outside this computer. Turn it on in Anbo: Settings, Remote access, Agents outside this computer.",
        ));
    }
    let origin = match public_origin(request.headers()) {
        Ok(origin) => origin,
        Err(why) => return Admitted::Answered(text(StatusCode::FORBIDDEN, why)),
    };
    if request.uri().path() == "/mcp" {
        // Apps ask from their servers or a terminal; a page elsewhere has no
        // business here, token or not.
        if request
            .headers()
            .get(header::ORIGIN)
            .is_some_and(|by| by.as_bytes() != origin.as_bytes())
        {
            return Admitted::Answered(text(StatusCode::FORBIDDEN, "foreign origin"));
        }
        let token = bearer(request.headers());
        return match token.and_then(super::authenticate) {
            Some(client) => Admitted::Client(request, client),
            None => Admitted::Answered(challenge(&origin, token.is_some())),
        };
    }
    Admitted::Answered(route(request, &origin, changed).await)
}

async fn route<B>(request: Request<B>, origin: &str, changed: impl Fn()) -> Reply
where
    B: hyper::body::Body,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let path = request.uri().path().to_string();
    let get = matches!(*request.method(), Method::GET | Method::HEAD);
    let post = request.method() == Method::POST;
    // Clients look for either document with and without the resource's path.
    match path.strip_suffix("/mcp").unwrap_or(&path) {
        RESOURCE_METADATA if get => return data(StatusCode::OK, resource_metadata(origin)),
        SERVER_METADATA if get => return data(StatusCode::OK, server_metadata(origin)),
        _ => {}
    }
    if path == AUTHORIZE && get {
        return match Asked::read(request.uri().query(), origin) {
            Ok(asked) => page(StatusCode::OK, &asked.form(None)),
            Err(refusal) => refusal.reply(origin),
        };
    }
    if !post || ![AUTHORIZE, TOKEN, REGISTER, REVOKE].contains(&path.as_str()) {
        return text(StatusCode::NOT_FOUND, "not found");
    }
    let query = request.uri().query().map(str::to_string);
    let from = visitor(request.headers());
    let Ok(body) = Limited::new(request.into_body(), MAX_BODY).collect().await else {
        return text(StatusCode::PAYLOAD_TOO_LARGE, "too large");
    };
    let body = body.to_bytes();
    match path.as_str() {
        REGISTER => match register(&body) {
            Ok(client) => data(StatusCode::CREATED, client),
            Err(why) => oauth_error("invalid_redirect_uri", why),
        },
        AUTHORIZE => match Asked::read(query.as_deref(), origin) {
            Ok(asked) => decide(&asked, &fields(&body), &from, origin),
            Err(refusal) => refusal.reply(origin),
        },
        TOKEN => {
            let reply = exchange(&fields(&body), origin);
            if reply.status().is_success() {
                changed();
            }
            reply
        }
        _ => {
            // RFC 7009: an unknown token gets the same answer as a known one.
            if let Some(token) = fields(&body).get("token") {
                let wanted = hash(token);
                let (gone, saved) = super::remove_clients(|client| client.token_hash == wanted);
                if let Err(error) = saved {
                    log::warn!("[browser_automation] outside: {error}");
                }
                if !gone.is_empty() {
                    changed();
                }
            }
            data(StatusCode::OK, json!({}))
        }
    }
}

/// The address the app reached Anbo at, such as `https://mcp.example.com`.
/// Tokens and codes travel on it, so it has to be an encrypted one.
fn public_origin(headers: &HeaderMap) -> Result<String, &'static str> {
    const NO_HOST: &str = "The tunnel did not say which address was asked for.";
    let encrypted = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|proto| proto.split(',').next())
        .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"));
    if !encrypted {
        return Err("Anbo answers from outside over https only.");
    }
    // A tunnel may be set up to say localhost to what it ends at, and then
    // names the address in a header of its own.
    let host = if super::local_host(headers) {
        headers.get("x-forwarded-host")
    } else {
        headers.get(header::HOST)
    };
    let host = host.and_then(|value| value.to_str().ok()).ok_or(NO_HOST)?;
    if host.is_empty()
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-:[]".contains(&byte))
    {
        return Err(NO_HOST);
    }
    let url = Url::parse(&format!("https://{host}/")).map_err(|_| NO_HOST)?;
    Ok(url.origin().ascii_serialization())
}

/// Who typed a code, for counting wrong ones. Only as good as the header, so
/// the limit for everybody together is the one that holds.
fn visitor(headers: &HeaderMap) -> String {
    ["cf-connecting-ip", "x-forwarded-for"]
        .iter()
        .find_map(|name| headers.get(*name)?.to_str().ok())
        .map(|value| value.chars().take(64).collect())
        .unwrap_or_default()
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    let token = token.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

fn challenge(origin: &str, presented: bool) -> Reply {
    let mut value = format!("Bearer resource_metadata=\"{origin}{RESOURCE_METADATA}/mcp\"");
    if presented {
        value.push_str(", error=\"invalid_token\"");
    }
    let mut reply = data(
        StatusCode::UNAUTHORIZED,
        json!({ "error": "invalid_token", "error_description": "Sign in to use Anbo's tools." }),
    );
    if let Ok(value) = value.parse() {
        reply.headers_mut().insert(header::WWW_AUTHENTICATE, value);
    }
    reply
}

fn resource_metadata(origin: &str) -> Value {
    json!({
        "resource": format!("{origin}/mcp"),
        "authorization_servers": [origin],
        "bearer_methods_supported": ["header"],
        "resource_name": "Anbo",
    })
}

fn server_metadata(origin: &str) -> Value {
    json!({
        "issuer": origin,
        "authorization_endpoint": format!("{origin}{AUTHORIZE}"),
        "token_endpoint": format!("{origin}{TOKEN}"),
        "registration_endpoint": format!("{origin}{REGISTER}"),
        "revocation_endpoint": format!("{origin}{REVOKE}"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "authorization_response_iss_parameter_supported": true,
    })
}

/// A registration, whole in the `client_id` it is given. Not signed: anybody
/// may register, so one made up is worth what a registered one is. What
/// protects the user is the page, which names where the sign-in goes.
#[derive(Serialize, Deserialize)]
struct Registration {
    v: u8,
    n: String,
    r: Vec<String>,
}

impl Registration {
    fn read(client_id: &str) -> Option<Self> {
        if client_id.len() > MAX_CLIENT_ID {
            return None;
        }
        let json = URL_SAFE_NO_PAD.decode(client_id).ok()?;
        let mut client: Self = serde_json::from_slice(&json).ok()?;
        client.n = clean_name(&client.n);
        (client.v == 1).then_some(client)
    }
}

/// A name fit for a page and a list: one line, without the marks that turn
/// the text around them.
fn clean_name(name: &str) -> String {
    let name: String = name
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
        .take(MAX_NAME)
        .collect();
    match name.trim() {
        "" => "An app".into(),
        name => name.into(),
    }
}

fn register(body: &[u8]) -> Result<Value, &'static str> {
    let asked: Value = serde_json::from_slice(body).map_err(|_| "The registration is not JSON.")?;
    let redirects: Vec<String> = asked["redirect_uris"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|uri| uri.as_str().unwrap_or_default().to_string())
        .collect();
    if redirects.is_empty() || redirects.len() > MAX_REDIRECTS {
        return Err("Register between 1 and 10 redirect URIs.");
    }
    if redirects.iter().any(|uri| redirect(uri).is_none()) {
        return Err("Redirect URIs must be https, or http on localhost, 127.0.0.1 or [::1].");
    }
    let name = clean_name(asked["client_name"].as_str().unwrap_or_default());
    let client = Registration {
        v: 1,
        n: name.clone(),
        r: redirects.clone(),
    };
    let client_id = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&client).unwrap_or_default());
    if client_id.len() > MAX_CLIENT_ID {
        return Err("The redirect URIs are too long.");
    }
    Ok(json!({
        "client_id": client_id,
        "client_name": name,
        "redirect_uris": redirects,
        "grant_types": ["authorization_code"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }))
}

/// An address a sign-in may go back to: https, or this computer's loopback
/// for a CLI.
fn redirect(uri: &str) -> Option<Url> {
    if uri.len() > MAX_REDIRECT || uri.contains('#') {
        return None;
    }
    let url = Url::parse(uri).ok()?;
    let allowed = match url.scheme() {
        "https" => url.host_str().is_some(),
        "http" => matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")),
        _ => false,
    };
    (allowed && url.username().is_empty() && url.password().is_none()).then_some(url)
}

/// A loopback address counts whatever its port, which a CLI picks anew each
/// time (RFC 8252); every other one has to be the one registered.
fn same_redirect(registered: &str, asked: &Url) -> bool {
    let Some(registered) = redirect(registered) else {
        return false;
    };
    if registered.scheme() == "https" || asked.scheme() == "https" {
        return registered == *asked;
    }
    registered.host_str() == asked.host_str()
        && registered.path() == asked.path()
        && registered.query() == asked.query()
}

/// Whether the app asks for a token for this endpoint (RFC 8707). Leaving it
/// out is fine: there is no other one here.
fn same_resource(asked: Option<&String>, origin: &str) -> bool {
    asked.is_none_or(|asked| asked.trim_end_matches('/') == format!("{origin}/mcp"))
}

fn fields(form: &[u8]) -> HashMap<String, String> {
    url::form_urlencoded::parse(form).into_owned().collect()
}

/// A sign-in as the app asked for it, checked.
struct Asked {
    client_id: String,
    name: String,
    redirect: Url,
    /// As the app wrote it: it has to repeat it when it takes its token.
    redirect_text: String,
    challenge: String,
    state: Option<String>,
}

enum Refusal {
    /// Told to the user here: the address to go back to is not to be trusted.
    Page(&'static str),
    /// Told to the app, at its own checked address.
    App(Box<Asked>, &'static str, &'static str),
}

impl Refusal {
    fn reply(self, origin: &str) -> Reply {
        match self {
            Self::Page(why) => page(
                StatusCode::BAD_REQUEST,
                &format!("<h1>This sign-in cannot go on</h1><p>{}</p>", escape(why)),
            ),
            Self::App(asked, error, why) => {
                go(asked.back(origin, &[("error", error), ("error_description", why)]))
            }
        }
    }
}

impl Asked {
    fn read(query: Option<&str>, origin: &str) -> Result<Self, Refusal> {
        let mut query = fields(query.unwrap_or_default().as_bytes());
        let client_id = query.remove("client_id").unwrap_or_default();
        let Some(client) = Registration::read(&client_id) else {
            return Err(Refusal::Page(
                "The link names an unknown app. Start again from the app.",
            ));
        };
        let redirect_text = query.remove("redirect_uri").unwrap_or_default();
        let Some(target) = redirect(&redirect_text)
            .filter(|asked| client.r.iter().any(|known| same_redirect(known, asked)))
        else {
            return Err(Refusal::Page(
                "The link goes back to an address the app did not register.",
            ));
        };
        let asked = Self {
            client_id,
            name: client.n,
            redirect: target,
            redirect_text,
            challenge: query.remove("code_challenge").unwrap_or_default(),
            state: query.remove("state"),
        };
        if query.get("response_type").map(String::as_str) != Some("code") {
            return Err(Refusal::App(
                Box::new(asked),
                "unsupported_response_type",
                "Only response_type=code is supported.",
            ));
        }
        let challenge_ok = asked.challenge.len() == 43
            && asked
                .challenge
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte));
        if query.get("code_challenge_method").map(String::as_str) != Some("S256") || !challenge_ok {
            return Err(Refusal::App(
                Box::new(asked),
                "invalid_request",
                "PKCE with code_challenge_method=S256 is required.",
            ));
        }
        if !same_resource(query.get("resource"), origin) {
            return Err(Refusal::App(
                Box::new(asked),
                "invalid_target",
                "This server only signs in for its own address.",
            ));
        }
        Ok(asked)
    }

    /// The address to go back to, with an answer.
    fn back(&self, origin: &str, answer: &[(&str, &str)]) -> Url {
        let mut url = self.redirect.clone();
        {
            let mut pairs = url.query_pairs_mut();
            pairs.extend_pairs(answer);
            if let Some(state) = &self.state {
                pairs.append_pair("state", state);
            }
            pairs.append_pair("iss", origin);
        }
        url
    }

    fn host(&self) -> &str {
        self.redirect.host_str().unwrap_or_default()
    }

    /// The page's form. It posts to the address it was opened at.
    fn form(&self, problem: Option<&str>) -> String {
        let here = matches!(self.host(), "localhost" | "127.0.0.1" | "[::1]");
        let goes = if here {
            "an app on the computer this page is open on".to_string()
        } else {
            format!("<b>{}</b>", escape(self.host()))
        };
        let problem = problem
            .map(|problem| format!("<p class=\"bad\" role=\"alert\">{}</p>", escape(problem)))
            .unwrap_or_default();
        format!(
            "<h1>Let {name} use Anbo?</h1>\
<p>The sign-in goes to {goes}. Go on only if you started it there yourself.</p>\
<form method=\"post\">{problem}\
<label for=\"code\">Code from Anbo</label>\
<input id=\"code\" name=\"code\" autocomplete=\"off\" autocapitalize=\"characters\" spellcheck=\"false\" maxlength=\"40\" placeholder=\"XXXX-XXXX-XXXX\" autofocus required>\
<p class=\"dim\">In Anbo on your computer: Settings, Remote access, Agents outside this computer, New code. The code also sets what the app may do.</p>\
<div class=\"row\"><button name=\"answer\" value=\"allow\">Allow</button>\
<button name=\"answer\" value=\"deny\" class=\"plain\" formnovalidate>Cancel</button></div></form>",
            name = escape(&self.name),
        )
    }
}

/// The user's answer on the page.
fn decide(asked: &Asked, form: &HashMap<String, String>, from: &str, origin: &str) -> Reply {
    if form.get("answer").map(String::as_str) != Some("allow") {
        return go(asked.back(origin, &[("error", "access_denied")]));
    }
    let typed = form.get("code").map(String::as_str).unwrap_or_default();
    let now = now_ms();
    let redeemed = lock(&CODES).redeem(typed, from, now);
    let access = match redeemed {
        Ok(access) => access,
        Err(why) => {
            let (status, why) = match why {
                RedeemError::Refused => (
                    StatusCode::BAD_REQUEST,
                    "That code is not valid. It may have run out or been used already.",
                ),
                RedeemError::Locked => (
                    StatusCode::TOO_MANY_REQUESTS,
                    "Too many wrong codes. Wait a minute, then try again.",
                ),
            };
            return page(status, &asked.form(Some(why)));
        }
    };
    let Ok(code) = random_bytes::<32>() else {
        return text(StatusCode::INTERNAL_SERVER_ERROR, "no random source");
    };
    let code = URL_SAFE_NO_PAD.encode(code);
    let mut grants = lock(&GRANTS);
    grants.retain(|_, grant| grant.expires_ms > now);
    grants.insert(
        hash(&code),
        Grant {
            client_id: asked.client_id.clone(),
            redirect: asked.redirect_text.clone(),
            challenge: asked.challenge.clone(),
            label: asked.name.clone(),
            host: asked.host().to_string(),
            access,
            expires_ms: now + GRANT_TTL_MS,
        },
    );
    go(asked.back(origin, &[("code", &code)]))
}

/// The app's side: its code for a token.
fn exchange(form: &HashMap<String, String>, origin: &str) -> Reply {
    const INVALID: &str = "The authorization code is invalid or has run out.";
    if form.get("grant_type").map(String::as_str) != Some("authorization_code") {
        return oauth_error(
            "unsupported_grant_type",
            "Only authorization_code is supported.",
        );
    }
    let (Some(code), Some(redirect), Some(client_id), Some(verifier)) = (
        form.get("code"),
        form.get("redirect_uri"),
        form.get("client_id"),
        form.get("code_verifier"),
    ) else {
        return oauth_error(
            "invalid_request",
            "code, redirect_uri, client_id and code_verifier are required.",
        );
    };
    // Spent by being shown, also when a check below fails (RFC 6749).
    let Some(grant) = lock(&GRANTS).remove(&hash(code)) else {
        return oauth_error("invalid_grant", INVALID);
    };
    let proof = URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier.as_bytes()));
    if grant.expires_ms <= now_ms()
        || grant.client_id != *client_id
        || grant.redirect != *redirect
        || proof != grant.challenge
        || !same_resource(form.get("resource"), origin)
        || !super::enabled()
    {
        return oauth_error("invalid_grant", INVALID);
    }
    match super::admit_client(&grant.label, &grant.host, grant.access) {
        Ok(token) => data(
            StatusCode::OK,
            json!({
                "access_token": token,
                "token_type": "Bearer",
                "expires_in": super::TOKEN_TTL_MS / 1000,
            }),
        ),
        Err(error) => {
            log::warn!("[browser_automation] outside: {error}");
            oauth_error("invalid_grant", "Anbo could not keep the sign-in.")
        }
    }
}

/// Sign-ins under way end with the switch.
pub(super) fn forget_grants() {
    lock(&GRANTS).clear();
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn reply(status: StatusCode, kind: &str, body: String) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from(body)));
    *reply.status_mut() = status;
    let headers = reply.headers_mut();
    for (name, value) in [
        ("content-type", kind),
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
    ] {
        if let Ok(value) = value.parse() {
            headers.insert(name, value);
        }
    }
    reply
}

fn text(status: StatusCode, body: &str) -> Reply {
    reply(status, "text/plain; charset=utf-8", body.to_string())
}

fn data(status: StatusCode, body: Value) -> Reply {
    reply(status, "application/json", body.to_string())
}

fn oauth_error(error: &str, why: &str) -> Reply {
    data(
        StatusCode::BAD_REQUEST,
        json!({ "error": error, "error_description": why }),
    )
}

/// On to another address. 303, so the browser asks for it with a GET.
fn go(to: Url) -> Reply {
    let mut reply = text(StatusCode::SEE_OTHER, "");
    if let Ok(to) = to.as_str().parse() {
        reply.headers_mut().insert(header::LOCATION, to);
    }
    reply
        .headers_mut()
        .insert(header::REFERRER_POLICY, NO_REFERRER);
    reply
}

const NO_REFERRER: header::HeaderValue = header::HeaderValue::from_static("no-referrer");
/// No script and nothing from elsewhere. `form-action` is left out on
/// purpose: browsers hold it against every address the answer goes on to, and
/// an app's own address may send the user on once more.
const PAGE_CSP: header::HeaderValue = header::HeaderValue::from_static(
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
);
const PAGE_STYLE: &str = "\
:root{color-scheme:light dark;--bg:#f6f6f7;--card:#fff;--ink:#18181b;--dim:#62626b;--line:#d9d9de;--bad:#b42318}\
@media(prefers-color-scheme:dark){:root{--bg:#111113;--card:#1b1b1f;--ink:#f2f2f4;--dim:#a0a0aa;--line:#36363d;--bad:#ff9d92}}\
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}\
main{width:100%;max-width:420px;padding:24px;border:1px solid var(--line);border-radius:14px;background:var(--card);overflow-wrap:anywhere}\
h1{margin:0 0 8px;font-size:19px;line-height:1.3}p{margin:0 0 16px}label{display:block;margin-bottom:6px;font-weight:600}\
input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:9px;background:var(--bg);color:inherit;font:600 18px/1.2 ui-monospace,monospace;letter-spacing:.06em;text-transform:uppercase}\
.dim{margin-top:8px;color:var(--dim);font-size:13px}.bad{color:var(--bad)}.row{display:flex;gap:10px}\
button{flex:1;padding:11px;border:1px solid var(--ink);border-radius:9px;background:var(--ink);color:var(--card);font:600 15px/1.2 inherit;font-family:inherit;cursor:pointer}\
button.plain{border-color:var(--line);background:none;color:inherit}\
input:focus-visible,button:focus-visible{outline:2px solid #4c8dff;outline-offset:2px}";

fn page(status: StatusCode, body: &str) -> Reply {
    let mut reply = reply(
        status,
        "text/html; charset=utf-8",
        format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Anbo</title><style>{PAGE_STYLE}</style></head><body><main>{body}</main></body></html>"
        ),
    );
    let headers = reply.headers_mut();
    headers.insert(header::CONTENT_SECURITY_POLICY, PAGE_CSP);
    headers.insert(header::REFERRER_POLICY, NO_REFERRER);
    headers.insert(
        header::X_FRAME_OPTIONS,
        header::HeaderValue::from_static("DENY"),
    );
    reply
}
