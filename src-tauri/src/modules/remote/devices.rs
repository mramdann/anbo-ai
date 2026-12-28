//! The devices that may use Anbo remotely. A one-time code (`codes`) lets a
//! new one in and gives it its own token; only the token's SHA-256 is kept, in
//! `remote-devices.json`, so a copy of that file lets nobody in.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::Digest;

use super::codes::Codes;
pub use super::codes::RedeemError;

const FILE: &str = "remote-devices.json";
/// How often a device's last use is written down: every request would write
/// the file all the time.
const SEEN_WRITE_MS: u64 = 60 * 1000;
const LABEL_MAX: usize = 60;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    label: String,
    token_hash: String,
    created_ms: u64,
    last_seen_ms: u64,
    #[serde(default)]
    user_agent: Option<String>,
    #[serde(default)]
    address: Option<String>,
}

/// A device as Settings and the page see it: never its token's hash.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub label: String,
    pub created_ms: u64,
    pub last_seen_ms: u64,
    pub user_agent: Option<String>,
    pub address: Option<String>,
}

impl From<&Device> for DeviceView {
    fn from(device: &Device) -> Self {
        Self {
            id: device.id.clone(),
            label: device.label.clone(),
            created_ms: device.created_ms,
            last_seen_ms: device.last_seen_ms,
            user_agent: device.user_agent.clone(),
            address: device.address.clone(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PairOffer {
    /// Shown as `XXXX-XXXX-XXXX`.
    pub code: String,
    pub expires_ms: u64,
}

struct Book {
    devices: Vec<Device>,
    loaded: bool,
    seen_written: HashMap<String, u64>,
}

static BOOK: LazyLock<Mutex<Book>> = LazyLock::new(|| {
    Mutex::new(Book {
        devices: Vec::new(),
        loaded: false,
        seen_written: HashMap::new(),
    })
});
/// What a code lets in.
#[derive(Clone, Debug, PartialEq)]
pub enum Grant {
    /// A device's page, by the name it was given beforehand.
    Device(Option<String>),
    /// Another computer's Anbo, which gives this one access (`computers`).
    Computer,
}

/// The codes open now.
static CODES: LazyLock<Mutex<Codes<Grant>>> = LazyLock::new(Default::default);

const TICKET_MS: u64 = 60 * 1000;
/// Frames another Anbo shows this computer's page in: a ticket is good once
/// and for a minute, the session it becomes until Anbo ends or the device is
/// taken off. By hash, each with its device.
#[derive(Default)]
struct Frames {
    tickets: HashMap<String, (u64, String)>,
    sessions: HashMap<String, String>,
}
static FRAMES: LazyLock<Mutex<Frames>> = LazyLock::new(Default::default);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn file() -> Option<PathBuf> {
    crate::modules::app_data::local_data_root()
        .ok()
        .map(|root| root.join(FILE))
}

fn book() -> MutexGuard<'static, Book> {
    let mut book = lock(&BOOK);
    if !book.loaded {
        book.loaded = true;
        book.devices = file()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
    }
    book
}

fn save(devices: &[Device]) {
    let Some(path) = file() else { return };
    let Ok(json) = serde_json::to_vec_pretty(devices) else {
        return;
    };
    // Written beside and moved over, so a crash leaves the old list whole.
    let staged = path.with_extension("json.tmp");
    if std::fs::write(&staged, json).is_ok() {
        if let Err(error) = std::fs::rename(&staged, &path) {
            log::warn!("[remote] could not save the device list: {error}");
        }
    }
}

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes)
}

pub(crate) fn hash(token: &str) -> String {
    sha2::Sha256::digest(token.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn clean_label(label: Option<&str>) -> Option<String> {
    let label: String = label?
        .chars()
        .filter(|c| !c.is_control())
        .take(LABEL_MAX)
        .collect();
    let label = label.trim();
    (!label.is_empty()).then(|| label.to_string())
}

/// A new one-time code.
pub fn offer(label: Option<&str>) -> Result<PairOffer, String> {
    offer_grant(Grant::Device(clean_label(label)))
}

pub fn offer_grant(grant: Grant) -> Result<PairOffer, String> {
    let (code, expires_ms) = lock(&CODES).offer(grant, now_ms())?;
    Ok(PairOffer { code, expires_ms })
}

/// Spends a code another computer joins with.
pub fn redeem_computer(code: &str, from: &str) -> Result<(), RedeemError> {
    match lock(&CODES).redeem(code, from, now_ms())? {
        Grant::Computer => Ok(()),
        Grant::Device(_) => Err(RedeemError::Refused),
    }
}

/// Whether a code for another computer still waits to be typed.
pub fn computer_code_waits() -> bool {
    lock(&CODES).waits(now_ms(), |grant| *grant == Grant::Computer)
}

pub fn cancel(code: &str) {
    lock(&CODES).cancel(code);
}

/// Lets a device in with a code: its view and the token only it will hold.
pub fn redeem(
    code: &str,
    label: Option<&str>,
    user_agent: Option<&str>,
    address: Option<String>,
) -> Result<(DeviceView, String), RedeemError> {
    let offered =
        match lock(&CODES).redeem(code, address.as_deref().unwrap_or_default(), now_ms())? {
            Grant::Device(label) => label,
            Grant::Computer => return Err(RedeemError::Refused),
        };
    let label = offered
        .or_else(|| clean_label(label))
        .unwrap_or_else(|| "Device".into());
    add(label, user_agent, address).map_err(|_| RedeemError::Refused)
}

/// Access for an Anbo elsewhere, without a code: the user typed that Anbo's.
pub fn grant(label: &str) -> Result<(DeviceView, String), String> {
    let label = clean_label(Some(label)).unwrap_or_else(|| "Another Anbo".into());
    add(label, Some("Anbo"), None)
}

fn add(
    label: String,
    user_agent: Option<&str>,
    address: Option<String>,
) -> Result<(DeviceView, String), String> {
    let now = now_ms();
    let token = random_bytes::<32>()
        .map(|bytes| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))?;
    let id = random_bytes::<8>()
        .map(|bytes| bytes.iter().map(|byte| format!("{byte:02x}")).collect())?;
    let device = Device {
        id,
        label,
        token_hash: hash(&token),
        created_ms: now,
        last_seen_ms: now,
        user_agent: user_agent.map(|agent| agent.chars().take(300).collect()),
        address,
    };
    let view = DeviceView::from(&device);
    let mut book = book();
    book.devices.push(device);
    save(&book.devices);
    Ok((view, token))
}

pub fn rename(id: &str, label: &str) {
    let Some(label) = clean_label(Some(label)) else {
        return;
    };
    let mut book = book();
    if let Some(device) = book.devices.iter_mut().find(|device| device.id == id) {
        device.label = label;
        save(&book.devices);
    }
}

/// A ticket for one frame of a device's own Anbo.
pub fn ticket(device: &str) -> Result<String, String> {
    let word = super::computers::word()?;
    let now = now_ms();
    let mut frames = lock(&FRAMES);
    frames.tickets.retain(|_, (expires, _)| *expires > now);
    frames
        .tickets
        .insert(hash(&word), (now + TICKET_MS, device.to_string()));
    Ok(word)
}

/// The session a ticket becomes, once.
pub fn enter(ticket: &str) -> Option<String> {
    let word = super::computers::word().ok()?;
    let mut frames = lock(&FRAMES);
    let (expires, device) = frames.tickets.remove(&hash(ticket))?;
    if expires <= now_ms() {
        return None;
    }
    frames.sessions.insert(hash(&word), device);
    Some(word)
}

/// The device a frame's session belongs to, while it is on the list.
pub fn framed(session: &str) -> Option<DeviceView> {
    let device = lock(&FRAMES).sessions.get(&hash(session)).cloned()?;
    book()
        .devices
        .iter()
        .find(|known| known.id == device)
        .map(DeviceView::from)
}

/// The device a token belongs to, noting that it was used now.
pub fn authenticate(token: &str, address: Option<String>) -> Option<DeviceView> {
    if token.is_empty() {
        return None;
    }
    let wanted = hash(token);
    let now = now_ms();
    let mut book = book();
    let index = book
        .devices
        .iter()
        .position(|device| device.token_hash == wanted)?;
    let device = &mut book.devices[index];
    device.last_seen_ms = now;
    if address.is_some() {
        device.address = address;
    }
    let view = DeviceView::from(&*device);
    let id = view.id.clone();
    let written = book.seen_written.get(&id).copied().unwrap_or(0);
    if now.saturating_sub(written) > SEEN_WRITE_MS {
        book.seen_written.insert(id, now);
        // With the list still held: written after it was let go, an old copy
        // could put back a device revoked meanwhile.
        save(&book.devices);
    }
    Some(view)
}

pub fn list() -> Vec<DeviceView> {
    let mut views: Vec<DeviceView> = book().devices.iter().map(DeviceView::from).collect();
    views.sort_by_key(|device| std::cmp::Reverse(device.last_seen_ms));
    views
}

/// Whether a device is still on the list: one taken off while its request
/// was on the way gets no answer.
pub fn is_paired(id: &str) -> bool {
    book().devices.iter().any(|device| device.id == id)
}

/// Takes a device off the list. Its token stops working at once.
pub fn revoke(id: &str) -> bool {
    {
        let mut frames = lock(&FRAMES);
        frames.tickets.retain(|_, (_, device)| device != id);
        frames.sessions.retain(|_, device| device != id);
    }
    let mut book = book();
    let before = book.devices.len();
    book.devices.retain(|device| device.id != id);
    let removed = book.devices.len() != before;
    if removed {
        save(&book.devices);
    }
    removed
}

#[cfg(test)]
pub(crate) fn reset_for_test() {
    let mut book = lock(&BOOK);
    book.devices.clear();
    book.loaded = true;
    book.seen_written.clear();
    lock(&CODES).clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    // One test, since the book is process-wide.
    #[test]
    fn codes_let_one_device_in_once_and_wrong_codes_lock() {
        reset_for_test();
        let offer = offer(Some("Phone")).unwrap();

        // Typed loosely: lower case and spaces.
        let typed = offer.code.to_lowercase().replace('-', " ");
        let (view, token) = redeem(&typed, None, Some("UA"), None).unwrap();
        assert_eq!(view.label, "Phone");
        assert_eq!(authenticate(&token, None).unwrap().id, view.id);
        assert!(authenticate("not-a-token", None).is_none());
        // Used once only.
        assert_eq!(
            redeem(&offer.code, None, None, None).unwrap_err(),
            RedeemError::Refused
        );
        assert!(!book().devices.iter().any(|d| d.token_hash == token));

        // Five wrong ones while a code is open lock every code for that
        // address, a good one too; another address still gets in.
        let fresh = super::offer(None).unwrap();
        for _ in 0..5 {
            assert_eq!(
                redeem("AAAA-AAAA-AAAA", None, None, None).unwrap_err(),
                RedeemError::Refused
            );
        }
        assert_eq!(
            redeem(&fresh.code, None, None, None).unwrap_err(),
            RedeemError::Locked
        );
        let (other, _) = redeem(&fresh.code, None, None, Some("100.64.0.9".into())).unwrap();
        assert!(is_paired(&other.id));
        assert!(revoke(&other.id));
        assert!(!is_paired(&other.id));

        // A frame gets in by a ticket, once, and goes with its device.
        let word = ticket(&view.id).unwrap();
        let session = enter(&word).unwrap();
        assert!(enter(&word).is_none());
        assert_eq!(framed(&session).unwrap().id, view.id);
        assert!(framed(&word).is_none());

        assert!(revoke(&view.id));
        assert!(authenticate(&token, None).is_none());
        assert!(framed(&session).is_none());

        // A code for a computer lets no page in, nor the other way round.
        let from = || Some("100.64.0.7".to_string());
        let computer = offer_grant(Grant::Computer).unwrap();
        assert_eq!(
            redeem(&computer.code, None, None, from()).unwrap_err(),
            RedeemError::Refused
        );
        let page = super::offer(None).unwrap();
        assert_eq!(
            redeem_computer(&page.code, "100.64.0.8"),
            Err(RedeemError::Refused)
        );
        assert!(!computer_code_waits());
        let computer = offer_grant(Grant::Computer).unwrap();
        assert!(computer_code_waits());
        assert_eq!(redeem_computer(&computer.code, "100.64.0.8"), Ok(()));
        assert!(!computer_code_waits());
        reset_for_test();
    }

    #[test]
    fn labels_lose_control_characters_and_length() {
        assert_eq!(clean_label(Some("  a\u{7}b  ")), Some("ab".into()));
        assert_eq!(clean_label(Some("   ")), None);
        assert_eq!(
            clean_label(Some(&"x".repeat(200))).unwrap().len(),
            LABEL_MAX
        );
    }
}
