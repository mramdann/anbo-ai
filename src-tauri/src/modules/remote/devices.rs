//! The devices that may use Anbo remotely, and the one-time codes that let a
//! new one in.
//!
//! A code is twelve characters from an alphabet without look-alikes, good for
//! ten minutes and one device. Redeeming it gives the device its own token;
//! only the token's SHA-256 is kept, in `remote-devices.json`, so a copy of
//! that file lets nobody in. Wrong codes are counted: after a few in a minute
//! every code is refused for a minute, which leaves a guesser about 60 bits
//! to search at a handful of tries a minute.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::Digest;

const FILE: &str = "remote-devices.json";
const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LEN: usize = 12;
pub const CODE_TTL_MS: u64 = 10 * 60 * 1000;
const OPEN_OFFERS: usize = 5;
/// Wrong codes one address may try in a minute; all addresses together get
/// more, so one device guessing does not lock the others out.
const FAILURES_ALLOWED: usize = 5;
const FAILURES_ALLOWED_ALL: usize = 30;
const FAILURE_WINDOW_MS: u64 = 60 * 1000;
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

struct Offer {
    expires_ms: u64,
    label: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum RedeemError {
    /// Too many wrong codes lately: nothing is checked for a while.
    Locked,
    /// No such code, or it ran out.
    Refused,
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
static OFFERS: LazyLock<Mutex<HashMap<String, Offer>>> = LazyLock::new(Default::default);
/// Wrong codes in the last minute: when, and from which address.
static FAILURES: LazyLock<Mutex<VecDeque<(u64, String)>>> = LazyLock::new(Default::default);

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

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes)
}

fn hash(token: &str) -> String {
    sha2::Sha256::digest(token.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The code as typed: case, spaces and dashes do not matter.
pub fn normalize_code(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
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

/// A new one-time code. Older ones stay good until they run out, up to a few.
pub fn offer(label: Option<&str>) -> Result<PairOffer, String> {
    let now = now_ms();
    let mut offers = lock(&OFFERS);
    offers.retain(|_, offer| offer.expires_ms > now);
    if offers.len() >= OPEN_OFFERS {
        // The oldest gives way: a user pressing "Pair" again wants a new one.
        if let Some(oldest) = offers
            .iter()
            .min_by_key(|(_, offer)| offer.expires_ms)
            .map(|(code, _)| code.clone())
        {
            offers.remove(&oldest);
        }
    }
    let bytes = random_bytes::<CODE_LEN>()?;
    let code: String = bytes
        .iter()
        .map(|byte| CODE_ALPHABET[usize::from(*byte) % CODE_ALPHABET.len()] as char)
        .collect();
    let expires_ms = now + CODE_TTL_MS;
    offers.insert(
        code.clone(),
        Offer {
            expires_ms,
            label: clean_label(label),
        },
    );
    Ok(PairOffer {
        code: format!("{}-{}-{}", &code[0..4], &code[4..8], &code[8..12]),
        expires_ms,
    })
}

pub fn cancel(code: &str) {
    lock(&OFFERS).remove(&normalize_code(code));
}

/// Lets a device in with a code: its view and the token only it will hold.
pub fn redeem(
    code: &str,
    label: Option<&str>,
    user_agent: Option<&str>,
    address: Option<String>,
) -> Result<(DeviceView, String), RedeemError> {
    let now = now_ms();
    let from = address.clone().unwrap_or_default();
    {
        let mut failures = lock(&FAILURES);
        while failures
            .front()
            .is_some_and(|(at, _)| now.saturating_sub(*at) > FAILURE_WINDOW_MS)
        {
            failures.pop_front();
        }
        let own = failures.iter().filter(|(_, by)| *by == from).count();
        if own >= FAILURES_ALLOWED || failures.len() >= FAILURES_ALLOWED_ALL {
            return Err(RedeemError::Locked);
        }
    }
    let offer = {
        let mut offers = lock(&OFFERS);
        offers.retain(|_, offer| offer.expires_ms > now);
        offers.remove(&normalize_code(code))
    };
    let Some(offer) = offer else {
        lock(&FAILURES).push_back((now, from));
        return Err(RedeemError::Refused);
    };
    let token = random_bytes::<32>()
        .map(|bytes| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
        .map_err(|_| RedeemError::Refused)?;
    let id = random_bytes::<8>()
        .map(|bytes| bytes.iter().map(|byte| format!("{byte:02x}")).collect())
        .map_err(|_| RedeemError::Refused)?;
    let device = Device {
        id,
        label: offer
            .label
            .or_else(|| clean_label(label))
            .unwrap_or_else(|| "Device".into()),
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
        let devices = book.devices.clone();
        drop(book);
        save(&devices);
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
    lock(&OFFERS).clear();
    lock(&FAILURES).clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    // One test, since the book is process-wide.
    #[test]
    fn codes_let_one_device_in_once_and_wrong_codes_lock() {
        reset_for_test();
        let offer = offer(Some("Phone")).unwrap();
        assert_eq!(offer.code.len(), 14);
        assert!(offer
            .code
            .chars()
            .all(|c| c == '-' || CODE_ALPHABET.contains(&(c as u8))));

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

        // Four more wrong ones lock every code for that address, a good
        // one too; another address still gets in.
        for _ in 0..4 {
            assert_eq!(
                redeem("AAAA-AAAA-AAAA", None, None, None).unwrap_err(),
                RedeemError::Refused
            );
        }
        let fresh = super::offer(None).unwrap();
        assert_eq!(
            redeem(&fresh.code, None, None, None).unwrap_err(),
            RedeemError::Locked
        );
        let (other, _) = redeem(&fresh.code, None, None, Some("100.64.0.9".into())).unwrap();
        assert!(is_paired(&other.id));
        assert!(revoke(&other.id));
        assert!(!is_paired(&other.id));

        assert!(revoke(&view.id));
        assert!(authenticate(&token, None).is_none());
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
        assert_eq!(normalize_code(" k7qm-4xwd tp9h "), "K7QM4XWDTP9H");
    }
}
