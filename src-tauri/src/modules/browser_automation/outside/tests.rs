use super::oauth::{admit, Admitted};
use super::*;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Request, StatusCode};
use sha2::Digest;

const HOST: &str = "mcp.example.com";
const CLAUDE: &str = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER: &str = "a-verifier-long-enough-for-the-specification-0123456789";

/// The list is one for the whole process, so the tests that use it take turns.
fn turn() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    let turn = lock(&TURN);
    *lock(&BOOK) = Book {
        enabled: true,
        loaded: true,
        ..Book::default()
    };
    lock(&CODES).clear();
    oauth::forget_grants();
    turn
}

fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in pairs {
        headers.append(
            hyper::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
            value.parse().unwrap(),
        );
    }
    headers
}

struct Got {
    status: StatusCode,
    headers: HeaderMap,
    body: String,
    client: Option<ClientView>,
}

impl Got {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }

    /// The answer in the address it sends the browser on to.
    fn sent_on(&self) -> (String, std::collections::HashMap<String, String>) {
        let to = url::Url::parse(self.headers["location"].to_str().unwrap()).unwrap();
        let answer = to.query_pairs().into_owned().collect();
        let mut bare = to;
        bare.set_query(None);
        (bare.to_string(), answer)
    }
}

/// A request as cloudflared passes it on.
async fn ask(method: &str, path: &str, extra: &[(&str, &str)], body: &str) -> Got {
    let mut request = Request::builder().method(method).uri(path);
    for (name, value) in [
        ("host", HOST),
        ("x-forwarded-proto", "https"),
        ("cf-connecting-ip", "203.0.113.7"),
    ]
    .iter()
    .chain(extra)
    {
        request = request.header(*name, *value);
    }
    let request = request
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap();
    assert!(came_from_outside(request.headers()));
    match admit(request, || {}).await {
        Admitted::Client(_, client) => Got {
            status: StatusCode::OK,
            headers: HeaderMap::new(),
            body: String::new(),
            client: Some(client),
        },
        Admitted::Answered(reply) => {
            let (parts, body) = reply.into_parts();
            let body = body.collect().await.unwrap().to_bytes();
            Got {
                status: parts.status,
                headers: parts.headers,
                body: String::from_utf8(body.to_vec()).unwrap(),
                client: None,
            }
        }
    }
}

fn form(pairs: &[(&str, &str)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish()
}

async fn register(name: &str, redirect: &str) -> String {
    let body = json!({ "client_name": name, "redirect_uris": [redirect] }).to_string();
    let got = ask("POST", "/oauth/mcp/register", &[], &body).await;
    assert_eq!(got.status, StatusCode::CREATED, "{}", got.body);
    got.json()["client_id"].as_str().unwrap().to_string()
}

fn authorize(client_id: &str, redirect: &str, change: &[(&str, &str)]) -> String {
    let challenge = URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(VERIFIER.as_bytes()));
    let resource = format!("https://{HOST}/mcp");
    let mut asked = vec![
        ("response_type", "code"),
        ("client_id", client_id),
        ("redirect_uri", redirect),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("state", "s t&a=te"),
        ("resource", &resource),
    ];
    for (name, value) in change {
        asked.retain(|(known, _)| known != name);
        if !value.is_empty() {
            asked.push((name, value));
        }
    }
    format!("/oauth/mcp/authorize?{}", form(&asked))
}

fn offer(access: Access) -> String {
    lock(&CODES).offer(access, now_ms()).unwrap().0
}

async fn allow(page: &str, code: &str) -> Got {
    ask(
        "POST",
        page,
        &[],
        &form(&[("answer", "allow"), ("code", code)]),
    )
    .await
}

async fn trade(client_id: &str, redirect: &str, code: &str, verifier: &str) -> Got {
    let body = form(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect),
        ("client_id", client_id),
        ("code_verifier", verifier),
    ]);
    ask("POST", "/oauth/mcp/token", &[], &body).await
}

async fn mcp(token: Option<&str>) -> Got {
    let bearer = token.map(|token| format!("Bearer {token}"));
    let extra: Vec<(&str, &str)> = bearer
        .iter()
        .map(|bearer| ("authorization", bearer.as_str()))
        .collect();
    ask("POST", "/mcp", &extra, "{}").await
}

async fn sign_in(access: Access) -> String {
    let client_id = register("Claude", CLAUDE).await;
    let done = allow(&authorize(&client_id, CLAUDE, &[]), &offer(access)).await;
    let (_, answer) = done.sent_on();
    let got = trade(&client_id, CLAUDE, &answer["code"], VERIFIER).await;
    got.json()["access_token"].as_str().unwrap().to_string()
}

#[test]
fn only_a_plain_loopback_request_is_local() {
    for host in [
        "127.0.0.1:7331",
        "localhost:7331",
        "LOCALHOST",
        "[::1]:7331",
    ] {
        assert!(!came_from_outside(&headers(&[("host", host)])), "{host}");
    }
    for host in [
        "mcp.example.com",
        "localhost.evil.example",
        "127.0.0.1.evil.example",
        "evil.example@localhost",
        "192.168.1.5:7331",
        "box.tail1a2b.ts.net",
        "",
    ] {
        assert!(came_from_outside(&headers(&[("host", host)])), "{host}");
    }
    assert!(came_from_outside(&HeaderMap::new()));
    assert!(came_from_outside(&headers(&[
        ("host", "localhost"),
        ("host", "mcp.example.com"),
    ])));
    // A tunnel told to say localhost still says that it passed it on.
    for name in [
        "cf-ray",
        "CF-Connecting-IP",
        "x-forwarded-for",
        "x-forwarded-proto",
        "forwarded",
        "via",
        "tailscale-user-login",
        "ngrok-trace-id",
    ] {
        let passed_on = headers(&[("host", "127.0.0.1:7331"), (name, "x")]);
        assert!(came_from_outside(&passed_on), "{name}");
    }
}

#[test]
fn every_tool_has_a_place_and_the_lower_levels_only_what_they_may() {
    let all = super::super::mcp::tool_definitions();
    let all = all.as_array().unwrap();
    // Placed by hand: a new tool is closed to the lower levels until then,
    // and this says so.
    const FULL: &[&str] = &[
        "browser_upload",
        "browser_download",
        "agent_spawn",
        "agent_send",
        "schedule_create",
        "schedule_update",
        "schedule_delete",
        "terminal_open",
        "terminal_close",
        "terminal_insert",
        "terminal_execute",
        "terminal_interrupt",
    ];
    for tool in all {
        let name = tool["name"].as_str().unwrap();
        let placed = [READ_TOOLS, BROWSER_TOOLS, FULL]
            .iter()
            .filter(|list| list.contains(&name))
            .count();
        assert_eq!(placed, 1, "{name} belongs on exactly one list");
        if tool["annotations"]["readOnlyHint"] == true {
            assert_eq!(needed(name), Access::Read, "{name} only reads");
        }
    }
    let told = |access| -> Vec<String> {
        tools(Value::Array(all.clone()), access)
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(told(Access::Full).len(), all.len() + 1);
    for access in [Access::Read, Access::Browser] {
        let told = told(access);
        assert!(told.contains(&"workspace_list".into()));
        assert!(told.iter().all(|name| check(name, access).is_ok()));
        for name in FULL {
            assert!(!told.contains(&name.to_string()));
            assert!(check(name, access).is_err(), "{name}");
        }
    }
    assert!(check("browser_click", Access::Read).is_err());
    assert!(check("browser_click", Access::Browser).is_ok());
    assert!(check("a_tool_of_tomorrow", Access::Browser).is_err());
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn nothing_is_answered_until_the_user_turns_it_on() {
    let _turn = turn();
    let token = sign_in(Access::Full).await;
    book().enabled = false;
    for (method, path) in [
        ("POST", "/mcp"),
        ("GET", "/.well-known/oauth-protected-resource/mcp"),
        ("GET", "/.well-known/oauth-authorization-server"),
        ("POST", "/oauth/mcp/register"),
        ("GET", "/oauth/mcp/authorize"),
        ("POST", "/oauth/mcp/token"),
    ] {
        let got = ask(method, path, &[], "{}").await;
        assert_eq!(got.status, StatusCode::FORBIDDEN, "{path}");
    }
    assert_eq!(mcp(Some(&token)).await.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn an_app_finds_its_way_from_the_first_refusal_to_a_token() {
    let _turn = turn();
    let refused = mcp(None).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
    let metadata = format!("https://{HOST}/.well-known/oauth-protected-resource/mcp");
    assert_eq!(
        refused.headers["www-authenticate"],
        format!("Bearer resource_metadata=\"{metadata}\"").as_str()
    );
    let path = "/.well-known/oauth-protected-resource/mcp";
    let resource = ask("GET", path, &[], "").await.json();
    assert_eq!(resource["resource"], format!("https://{HOST}/mcp"));
    assert_eq!(
        resource["authorization_servers"][0],
        format!("https://{HOST}")
    );
    let server = ask("GET", "/.well-known/oauth-authorization-server", &[], "").await;
    assert_eq!(
        server.json()["token_endpoint"],
        format!("https://{HOST}/oauth/mcp/token")
    );

    let client_id = register("Claude", CLAUDE).await;
    let page = authorize(&client_id, CLAUDE, &[]);
    let shown = ask("GET", &page, &[], "").await;
    assert_eq!(shown.status, StatusCode::OK);
    assert!(shown.body.contains("Let Claude use Anbo?"));
    assert!(shown.body.contains("claude.ai"));

    let code = offer(Access::Browser);
    let done = allow(&page, &code).await;
    assert_eq!(done.status, StatusCode::SEE_OTHER);
    let (to, answer) = done.sent_on();
    assert_eq!(to, CLAUDE);
    assert_eq!(answer["state"], "s t&a=te");
    assert_eq!(answer["iss"], format!("https://{HOST}"));
    let got = trade(&client_id, CLAUDE, &answer["code"], VERIFIER).await;
    assert_eq!(got.status, StatusCode::OK, "{}", got.body);
    assert_eq!(got.headers["cache-control"], "no-store");
    let token = got.json()["access_token"].as_str().unwrap().to_string();

    let client = mcp(Some(&token))
        .await
        .client
        .expect("the token lets it in");
    assert_eq!(client.access, Access::Browser);
    assert_eq!(client.host, "claude.ai");
    // The file keeps the hash and never the token.
    let kept = std::fs::read_to_string(file().unwrap()).unwrap();
    assert!(kept.contains(&hash(&token)) && !kept.contains(&token));
    let read: Book = serde_json::from_str(&kept).unwrap();
    assert!(read.enabled && read.clients[0].access == Access::Browser);

    // Each code once: the user's, and the app's.
    assert_eq!(allow(&page, &code).await.status, StatusCode::BAD_REQUEST);
    let again = trade(&client_id, CLAUDE, &answer["code"], VERIFIER).await;
    assert_eq!(again.json()["error"], "invalid_grant");

    // Taken off the list, it is out at once.
    let (gone, saved) = remove_clients(|known| known.id == client.id);
    assert_eq!(gone, [client.id]);
    saved.unwrap();
    assert_eq!(mcp(Some(&token)).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_token_ends_with_its_month_or_by_the_apps_own_word() {
    let _turn = turn();
    let token = sign_in(Access::Read).await;
    assert!(mcp(Some(&token)).await.client.is_some());
    book().clients[0].expires_ms = now_ms();
    let late = mcp(Some(&token)).await;
    assert_eq!(late.status, StatusCode::UNAUTHORIZED);
    assert!(late.headers["www-authenticate"]
        .to_str()
        .unwrap()
        .contains("invalid_token"));

    let token = sign_in(Access::Read).await;
    // The one that ran out left the list.
    assert_eq!(book().clients.len(), 1);
    let body = form(&[("token", &token)]);
    let revoked = ask("POST", "/oauth/mcp/revoke", &[], &body).await;
    assert_eq!(revoked.status, StatusCode::OK);
    assert_eq!(mcp(Some(&token)).await.status, StatusCode::UNAUTHORIZED);
    let unknown = ask("POST", "/oauth/mcp/revoke", &[], "token=unknown").await;
    assert_eq!(unknown.status, StatusCode::OK);
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_stolen_or_bent_sign_in_gets_no_token() {
    let _turn = turn();
    let client_id = register("Claude", CLAUDE).await;
    let page = authorize(&client_id, CLAUDE, &[]);
    let other = register("Other", "https://other.example/back").await;
    let wrong = "another-verifier-long-enough-for-the-specification-012";
    for (client, redirect, verifier) in [
        (&client_id, CLAUDE, wrong),
        (&other, CLAUDE, VERIFIER),
        (&client_id, "https://other.example/back", VERIFIER),
    ] {
        let done = allow(&page, &offer(Access::Full)).await;
        let code = done.sent_on().1["code"].clone();
        let got = trade(client, redirect, &code, verifier).await;
        assert_eq!(got.json()["error"], "invalid_grant");
        // Spent by the attempt: the right app does not get one either.
        let late = trade(&client_id, CLAUDE, &code, VERIFIER).await;
        assert_eq!(late.json()["error"], "invalid_grant");
    }
    assert!(book().clients.is_empty());

    // An address that was not registered is never gone to.
    for bent in [
        authorize(&client_id, "https://evil.example/back", &[]),
        authorize("made-up", CLAUDE, &[]),
        authorize(&client_id, "https://claude.ai/api/mcp/auth_callback2", &[]),
    ] {
        for method in ["GET", "POST"] {
            let got = ask(method, &bent, &[], "answer=allow&code=x").await;
            assert_eq!(got.status, StatusCode::BAD_REQUEST);
            assert!(!got.headers.contains_key("location"));
        }
    }
    // What the app itself asked wrongly is told to the app.
    for (change, error) in [
        (("code_challenge_method", "plain"), "invalid_request"),
        (("code_challenge", ""), "invalid_request"),
        (("response_type", "token"), "unsupported_response_type"),
        (("resource", "https://other.example/mcp"), "invalid_target"),
    ] {
        let got = ask("GET", &authorize(&client_id, CLAUDE, &[change]), &[], "").await;
        assert_eq!(got.sent_on().1["error"], error);
    }
    let denied = ask("POST", &page, &[], "answer=deny").await;
    assert_eq!(denied.sent_on().1["error"], "access_denied");
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn guessing_codes_is_stopped_after_a_few() {
    let _turn = turn();
    let client_id = register("Claude", CLAUDE).await;
    let page = authorize(&client_id, CLAUDE, &[]);
    let code = offer(Access::Full);
    for _ in 0..5 {
        let got = allow(&page, "AAAA-AAAA-AAAA").await;
        assert_eq!(got.status, StatusCode::BAD_REQUEST);
    }
    let got = allow(&page, &code).await;
    assert_eq!(got.status, StatusCode::TOO_MANY_REQUESTS);
    assert!(!got.headers.contains_key("location"));
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_cli_may_come_back_on_another_port_and_only_on_loopback() {
    let _turn = turn();
    let client_id = register("Claude Code", "http://localhost:4000/callback").await;
    let page = authorize(&client_id, "http://localhost:51234/callback", &[]);
    let shown = ask("GET", &page, &[], "").await;
    assert_eq!(shown.status, StatusCode::OK);
    assert!(shown.body.contains("an app on the computer"));
    let done = allow(&page, &offer(Access::Read)).await;
    let (to, answer) = done.sent_on();
    assert_eq!(to, "http://localhost:51234/callback");
    let got = trade(
        &client_id,
        "http://localhost:51234/callback",
        &answer["code"],
        VERIFIER,
    )
    .await;
    assert_eq!(got.status, StatusCode::OK);

    for uri in [
        "http://evil.example/back",
        "http://localhost.evil.example/back",
        "https://user:word@claude.ai/back",
        "https://claude.ai/back#part",
        "javascript:alert(1)",
        "",
    ] {
        let body = json!({ "client_name": "x", "redirect_uris": [uri] }).to_string();
        let got = ask("POST", "/oauth/mcp/register", &[], &body).await;
        assert_eq!(got.status, StatusCode::BAD_REQUEST, "{uri}");
    }
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn the_page_shows_an_apps_name_as_text_only() {
    let _turn = turn();
    let name = "<script>alert(1)</script>\u{202e}\n\"x\"";
    let client_id = register(name, "https://a.example/?q=%3Cb%3E").await;
    let page = authorize(&client_id, "https://a.example/?q=%3Cb%3E", &[]);
    for got in [
        ask("GET", &page, &[], "").await,
        allow(&page, "<b>wrong</b>").await,
    ] {
        assert!(!got.body.contains("<script") && !got.body.contains('\u{202e}'));
        assert!(!got.body.contains("<b>wrong"));
        assert!(got.body.contains("&lt;script&gt;"));
        let policy = got.headers["content-security-policy"].to_str().unwrap();
        assert!(policy.contains("default-src 'none'") && policy.contains("frame-ancestors 'none'"));
    }
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn plain_http_and_pages_elsewhere_are_refused() {
    let _turn = turn();
    let token = sign_in(Access::Full).await;
    let bearer = format!("Bearer {token}");
    let foreign = [
        ("authorization", bearer.as_str()),
        ("origin", "https://evil.example"),
    ];
    let got = ask("POST", "/mcp", &foreign, "{}").await;
    assert_eq!(got.status, StatusCode::FORBIDDEN);

    for (host, proto) in [(HOST, "http"), (HOST, ""), ("a b", "https"), ("", "https")] {
        let mut request = Request::builder()
            .uri("/.well-known/oauth-authorization-server")
            .header("host", host)
            .header("cf-ray", "1");
        if !proto.is_empty() {
            request = request.header("x-forwarded-proto", proto);
        }
        let request = request.body(Full::new(Bytes::new())).unwrap();
        let Admitted::Answered(reply) = admit(request, || {}).await else {
            panic!("let in over {proto} at {host}");
        };
        assert_eq!(reply.status(), StatusCode::FORBIDDEN, "{host} {proto}");
    }

    // A tunnel that says localhost here names the address in its own header.
    let request = Request::builder()
        .uri("/.well-known/oauth-authorization-server")
        .header("host", "localhost:7331")
        .header("x-forwarded-host", "anbo.example.org")
        .header("x-forwarded-proto", "https")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let Admitted::Answered(reply) = admit(request, || {}).await else {
        panic!("metadata is an answer");
    };
    let body = reply.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["issuer"], "https://anbo.example.org");
}
