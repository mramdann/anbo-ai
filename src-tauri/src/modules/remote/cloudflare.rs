//! The user's own Cloudflare account, for the public addresses of their
//! computers (round 217). `cloudflared tunnel login` leaves a certificate in
//! the user's home that may make tunnels and names under the one domain they
//! picked; Anbo makes a tunnel per computer with it and hands the computer
//! only that tunnel's own key. The certificate never leaves this computer.

use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

const API: &str = "https://api.cloudflare.com/client/v4";
const TIMEOUT: Duration = Duration::from_secs(30);
const PEM_START: &str = "-----BEGIN ARGO TUNNEL TOKEN-----";
const PEM_END: &str = "-----END ARGO TUNNEL TOKEN-----";

#[derive(Deserialize, Clone)]
pub struct SignIn {
    #[serde(rename = "zoneID")]
    zone: String,
    #[serde(rename = "accountID")]
    account: String,
    #[serde(rename = "apiToken")]
    token: String,
}

/// A tunnel made for one computer: its key lets that computer run this
/// tunnel and nothing else.
#[derive(Clone)]
pub struct Made {
    pub id: String,
    pub key: String,
}

pub fn certificate() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".cloudflared").join("cert.pem"))
}

/// The sign-in cloudflared keeps, if there is one.
pub fn sign_in() -> Option<SignIn> {
    read(&std::fs::read_to_string(certificate()?).ok()?)
}

fn read(pem: &str) -> Option<SignIn> {
    let body = pem.split_once(PEM_START)?.1.split_once(PEM_END)?.0;
    let packed: String = body.split_whitespace().collect();
    let raw = base64::engine::general_purpose::STANDARD
        .decode(packed)
        .ok()?;
    let found: SignIn = serde_json::from_slice(&raw).ok()?;
    let plain = |id: &str| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric());
    (plain(&found.zone) && plain(&found.account) && !found.token.is_empty()).then_some(found)
}

/// A name for a computer's address: letters, digits and dashes of its own
/// name, and a few random ones so that nobody guesses it.
pub fn slug(name: &str, random: [u8; 4]) -> String {
    const LETTERS: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let mut plain = String::new();
    for c in name.chars().map(|c| c.to_ascii_lowercase()) {
        if c.is_ascii_alphanumeric() {
            plain.push(c);
        } else if !plain.is_empty() && !plain.ends_with('-') {
            plain.push('-');
        }
        if plain.len() >= 24 {
            break;
        }
    }
    let plain = plain.trim_matches('-');
    let tail: String = random
        .iter()
        .map(|byte| LETTERS[usize::from(*byte) % LETTERS.len()] as char)
        .collect();
    format!("{}-{tail}", if plain.is_empty() { "anbo" } else { plain })
}

impl SignIn {
    async fn ask(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let client = crate::modules::net::client_builder()
            .timeout(TIMEOUT)
            .build()
            .map_err(|error| error.to_string())?;
        let mut request = client
            .request(method, format!("{API}{path}"))
            .bearer_auth(&self.token);
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body.to_string());
        }
        let response = request
            .send()
            .await
            .map_err(|error| format!("Cloudflare could not be reached: {}", plain(&error)))?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let answer: Value = serde_json::from_str(&text).unwrap_or_default();
        if status.is_success() && answer["success"].as_bool() == Some(true) {
            return Ok(answer["result"].clone());
        }
        let said = answer["errors"][0]["message"]
            .as_str()
            .unwrap_or("no reason given");
        Err(format!("Cloudflare refused ({status}): {said}"))
    }

    /// The domain the user picked at sign-in.
    pub async fn domain(&self) -> Result<String, String> {
        self.ask(reqwest::Method::GET, &format!("/zones/{}", self.zone), None)
            .await?["name"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "Cloudflare did not name the domain".into())
    }

    /// A tunnel and the address that leads to it. What was made is taken away
    /// again when a later step fails.
    pub async fn make(&self, name: &str, host: &str) -> Result<Made, String> {
        let secret = super::devices::random_bytes::<32>()?;
        let made = self
            .ask(
                reqwest::Method::POST,
                &format!("/accounts/{}/cfd_tunnel", self.account),
                Some(json!({
                    "name": name,
                    "tunnel_secret": base64::engine::general_purpose::STANDARD.encode(secret),
                    // The port is the computer's to know: its cloudflared is
                    // told on its own command line.
                    "config_src": "local",
                })),
            )
            .await?;
        let id = made["id"].as_str().unwrap_or_default().to_string();
        if !tunnel_id_ok(&id) {
            return Err("Cloudflare made a tunnel without an id".into());
        }
        let finish = async {
            let key = self
                .ask(
                    reqwest::Method::GET,
                    &format!("/accounts/{}/cfd_tunnel/{id}/token", self.account),
                    None,
                )
                .await?
                .as_str()
                .map(str::to_string)
                .ok_or("Cloudflare gave no key for the tunnel")?;
            self.ask(
                reqwest::Method::POST,
                &format!("/zones/{}/dns_records", self.zone),
                Some(json!({
                    "type": "CNAME",
                    "name": host,
                    "content": format!("{id}.cfargotunnel.com"),
                    "proxied": true,
                    "comment": "Made by Anbo",
                })),
            )
            .await?;
            Ok::<_, String>(key)
        };
        match finish.await {
            Ok(key) => Ok(Made { id, key }),
            Err(error) => {
                let _ = self.remove(&id, host).await;
                Err(error)
            }
        }
    }

    /// Takes a computer's address and tunnel away. Only a name that leads to
    /// this very tunnel goes: the user's other records are theirs.
    pub async fn remove(&self, id: &str, host: &str) -> Result<(), String> {
        if !tunnel_id_ok(id) || !super::computers::host_name_ok(host) {
            return Err("not an address Anbo made".into());
        }
        let records = self
            .ask(
                reqwest::Method::GET,
                &format!("/zones/{}/dns_records?type=CNAME&name={host}", self.zone),
                None,
            )
            .await?;
        let target = format!("{id}.cfargotunnel.com");
        for record in records.as_array().into_iter().flatten() {
            if record["content"].as_str() != Some(&target) {
                continue;
            }
            if let Some(record) = record["id"].as_str() {
                self.ask(
                    reqwest::Method::DELETE,
                    &format!("/zones/{}/dns_records/{record}", self.zone),
                    None,
                )
                .await?;
            }
        }
        self.ask(
            reqwest::Method::DELETE,
            &format!("/accounts/{}/cfd_tunnel/{id}?cascade=true", self.account),
            None,
        )
        .await
        .map(|_| ())
    }
}

pub fn tunnel_id_ok(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// A request's failure without its address, which may hold more than a log
/// should.
pub fn plain(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "no answer in time"
    } else if error.is_connect() {
        "no connection"
    } else {
        "the connection broke"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_certificate_is_read_and_a_strange_one_is_not() {
        let packed = base64::engine::general_purpose::STANDARD
            .encode(r#"{"zoneID":"z1","accountID":"a1","apiToken":"t"}"#);
        let (one, two) = packed.split_at(20);
        let pem = format!("{PEM_START}\n{one}\n{two}\n{PEM_END}\n");
        let found = read(&pem).unwrap();
        assert_eq!((found.zone.as_str(), found.account.as_str()), ("z1", "a1"));
        assert!(read("nothing here").is_none());
        let bad = base64::engine::general_purpose::STANDARD
            .encode(r#"{"zoneID":"../x","accountID":"a1","apiToken":"t"}"#);
        assert!(read(&format!("{PEM_START}\n{bad}\n{PEM_END}")).is_none());
    }

    #[test]
    fn an_address_is_a_plain_name_with_a_random_end() {
        assert_eq!(slug("KANTOR PC_2", [0, 1, 2, 3]), "kantor-pc-2-abcd");
        assert_eq!(slug("--", [0, 0, 0, 0]), "anbo-aaaa");
        let long = slug(&"x".repeat(80), [9, 9, 9, 9]);
        assert!(long.len() <= 29 && super::super::computers::host_name_ok(&format!("{long}.a.id")));
    }

    #[test]
    fn only_a_tunnels_own_id_is_taken() {
        assert!(tunnel_id_ok("341740b9-5725-4020-89cf-7f073393f263"));
        assert!(!tunnel_id_ok("341740b9-5725-4020-89cf-7f073393f26/"));
        assert!(!tunnel_id_ok(""));
    }
}
