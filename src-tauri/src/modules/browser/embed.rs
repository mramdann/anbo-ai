use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use tauri::webview::{Color, DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, Rect, WebviewUrl};
use url::Url;

use crate::modules::browser_automation::registry::{get_tab_lock, remove_tab_lock};
use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

#[cfg(windows)]
use base64::Engine;
#[cfg(windows)]
use webview2_com::{
    BrowserProcessExitedEventHandler, CapturePreviewCompletedHandler, FocusChangedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment, ICoreWebView2Environment5, ICoreWebView2ProcessFailedEventArgs2,
        ICoreWebView2_22, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_REASON, COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY,
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    },
    ProcessFailedEventHandler, SourceChangedEventHandler,
};
#[cfg(windows)]
use windows::Win32::{
    Foundation::{HGLOBAL, RECT},
    Graphics::Gdi::{
        CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, HRGN, RGN_DIFF,
        RGN_ERROR,
    },
    System::Com::{
        IStream, StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET,
    },
    UI::WindowsAndMessaging::{
        DestroyWindow, GetClientRect, GetPropW, IsWindow, SetPropW, SetWindowPos, ShowWindow,
        HWND_BOTTOM, HWND_TOP, SET_WINDOW_POS_FLAGS, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SW_SHOWNOACTIVATE,
    },
};

const BROWSER_NAV_EVENT: &str = "anbo:browser-nav";
/// Raised when a tab's page takes keyboard focus. A click inside the page lands
/// in a native child window the host document never hears about, so this is
/// the only way the shell can tell that the panel is the one being used.
#[cfg(windows)]
const BROWSER_FOCUS_EVENT: &str = "anbo:browser-focus";
pub(crate) const BROWSER_POPUP_REQUEST_EVENT: &str = "anbo:browser-popup-request";
const MAX_ACTIVE_EMBEDS: usize = 256;
const MAX_CLOSED_EMBEDS: usize = 16 * 1024;
const MAX_RELEASED_OWNERS: usize = 32 * 1024;
const MAX_VOICE_TEXT_BYTES: usize = 32 * 1024;
// Matches MAX_FLOATING_SURFACES in nativeVisibility.ts.
const MAX_PUNCH_HOLES: usize = 16;
/// No surface Anbo draws reaches this far past its browser, in physical pixels.
const PUNCH_HOLE_LIMIT: i32 = 1 << 15;

#[cfg(any(target_os = "linux", test))]
const fn browser_child_transparent() -> bool {
    cfg!(target_os = "linux")
}

#[cfg(windows)]
#[derive(Clone, serde::Serialize)]
struct BrowserFocusEvent {
    #[serde(rename = "tabId")]
    tab_id: i64,
    #[serde(rename = "ownerId")]
    owner_id: String,
}

#[derive(Clone, serde::Serialize)]
struct BrowserNavEvent {
    #[serde(rename = "tabId")]
    tab_id: i64,
    #[serde(rename = "ownerId")]
    owner_id: String,
    kind: &'static str,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

#[derive(Clone, serde::Serialize)]
struct BrowserPopupRequest {
    #[serde(rename = "sourceTabId")]
    source_tab_id: i64,
    url: String,
    /// Opens behind its opener (`new_tab`): not the user's own plain click.
    background: bool,
}

#[derive(serde::Deserialize)]
pub struct EmbedBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// A hole to punch out of the embedded browser's window region for a floating
/// HTML surface (the AI mini window, the voice orb, a toast), in physical
/// pixels relative to the webview's own top-left corner. It may reach past the
/// webview; that part is ignored. `radius` is the surface's corner radius, so
/// a rounded surface does not open its unpainted corners onto whatever lies
/// under Anbo's transparent window. Holes let such surfaces show through and
/// remain interactive over the browser without sinking the whole webview
/// behind the app layer; an empty list restores the full window region.
#[derive(serde::Deserialize, Clone, Copy, Debug)]
pub struct PunchHole {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    #[serde(default)]
    radius: i32,
}

/// Where a tab's browser stands among Anbo's own surfaces, as the frontend last
/// asked. While an overlay covers the page the browser is sunk below the main
/// webview, and a sunk browser carries no punch holes: Anbo draws above all of
/// it then, and a hole cut for a surface that has since moved would open onto
/// the desktop behind Anbo's transparent window. Holes asked for meanwhile are
/// kept for the raise.
#[cfg(windows)]
#[derive(Default)]
struct Layering {
    /// The main webview's host window the browser sits right below, if sunk.
    sunk_below: Option<isize>,
    holes: Vec<PunchHole>,
}

#[cfg(windows)]
impl Layering {
    /// The holes the browser is cut around now: none while it is sunk.
    fn cut(&self) -> &[PunchHole] {
        if self.sunk_below.is_some() {
            &[]
        } else {
            &self.holes
        }
    }
}

type EmbedKey = (i64, String);

#[derive(Clone)]
struct ActiveEmbed {
    #[cfg(windows)]
    network: Arc<crate::modules::browser_automation::network::NetworkState>,
    #[cfg(windows)]
    layering: Arc<Mutex<Layering>>,
    instance_id: String,
    owner_id: String,
    local_root: Arc<Mutex<Option<PathBuf>>>,
    loading: Arc<AtomicBool>,
    pending_url: Arc<Mutex<Option<String>>>,
    navigation_generation: Arc<AtomicU64>,
    /// Host HWND of this child, captured at spawn. Closing only queues the
    /// destroy, so this handle is the one thing that can prove it happened.
    host_window: Arc<AtomicIsize>,
    startup_reservation: Option<Arc<crate::modules::resource_guard::Reservation>>,
}

/// Lock order contract for this module. The global registry and the per-embed
/// handles inside `ActiveEmbed` are never held at the same time: read a handle
/// out of the registry, drop the registry guard, then lock the handle. Holding
/// a `local_root` guard while taking the registry, or the reverse, is what
/// deadlocked a local file preview between the page-load callback and an embed
/// update. Among the globals the order is closed_embeds, released_owners,
/// active_embeds.
static CLOSED_EMBEDS: OnceLock<Mutex<HashSet<EmbedKey>>> = OnceLock::new();
static ACTIVE_EMBEDS: OnceLock<Mutex<HashMap<i64, ActiveEmbed>>> = OnceLock::new();
static RELEASED_OWNERS: OnceLock<Mutex<HashSet<(i64, String, String)>>> = OnceLock::new();
static CURRENT_INSTANCE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LIFECYCLE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn closed_embeds() -> &'static Mutex<HashSet<EmbedKey>> {
    CLOSED_EMBEDS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn active_embeds() -> &'static Mutex<HashMap<i64, ActiveEmbed>> {
    ACTIVE_EMBEDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn released_owners() -> &'static Mutex<HashSet<(i64, String, String)>> {
    RELEASED_OWNERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn current_instance() -> &'static Mutex<Option<String>> {
    CURRENT_INSTANCE.get_or_init(|| Mutex::new(None))
}

/// Why each tab's last native browser start failed, until it starts or closes.
/// browser_open reads it, so an agent hears the reason (memory, the tab limit)
/// instead of a bare readiness timeout. Never held with another lock.
static SPAWN_FAILURES: OnceLock<Mutex<HashMap<i64, String>>> = OnceLock::new();
/// Tabs whose stray child a reconcile pass already warned about. Every change
/// of the tab set retries every stray, so one stuck child wrote a warning each
/// time and rotated the log away within minutes. Never held with another lock.
static RECONCILE_WARNED: OnceLock<Mutex<HashSet<i64>>> = OnceLock::new();

fn spawn_failures() -> &'static Mutex<HashMap<i64, String>> {
    SPAWN_FAILURES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn note_spawn_failure(tab_id: i64, reason: &str) {
    if let Ok(mut failures) = spawn_failures().lock() {
        if !failures.contains_key(&tab_id) && failures.len() >= MAX_ACTIVE_EMBEDS {
            if let Some(oldest) = failures.keys().next().copied() {
                failures.remove(&oldest);
            }
        }
        failures.insert(tab_id, reason.to_string());
    }
}

fn clear_spawn_failure(tab_id: i64) {
    if let Ok(mut failures) = spawn_failures().lock() {
        failures.remove(&tab_id);
    }
}

/// The reason this tab's native browser last failed to start, if it has not
/// started since.
pub fn spawn_failure(tab_id: i64) -> Option<String> {
    spawn_failures().lock().ok()?.get(&tab_id).cloned()
}

/// Whether this is the first failed reconcile of `tab_id` since Anbo started.
fn first_reconcile_failure(tab_id: i64) -> bool {
    RECONCILE_WARNED
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .map(|mut warned| {
            let first = !warned.contains(&tab_id);
            bounded_insert(&mut warned, tab_id, MAX_CLOSED_EMBEDS);
            first
        })
        .unwrap_or(true)
}

fn bounded_insert<T: Clone + Eq + Hash>(set: &mut HashSet<T>, value: T, limit: usize) {
    if !set.contains(&value) && set.len() >= limit {
        if let Some(oldest) = set.iter().next().cloned() {
            set.remove(&oldest);
        }
    }
    set.insert(value);
}

fn validate_voice_text(text: &str) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("voice transcript is empty".to_string());
    }
    if text.len() > MAX_VOICE_TEXT_BYTES {
        return Err(format!(
            "voice transcript exceeds {MAX_VOICE_TEXT_BYTES} bytes"
        ));
    }
    if text.contains('\0') {
        return Err("voice transcript contains a null byte".to_string());
    }
    Ok(())
}

fn validate_punch_holes(holes: &[PunchHole]) -> Result<(), String> {
    if holes.len() > MAX_PUNCH_HOLES {
        return Err(format!(
            "browser punch-hole count exceeds {MAX_PUNCH_HOLES}"
        ));
    }
    let offset = -PUNCH_HOLE_LIMIT..=PUNCH_HOLE_LIMIT;
    let size = 0..=PUNCH_HOLE_LIMIT;
    if holes.iter().any(|hole| {
        !offset.contains(&hole.x)
            || !offset.contains(&hole.y)
            || !size.contains(&hole.width)
            || !size.contains(&hole.height)
            || !size.contains(&hole.radius)
    }) {
        return Err("browser punch-hole geometry is out of range".to_string());
    }
    Ok(())
}

pub fn embed_label(tab_id: i64) -> String {
    format!("browser-embed-{tab_id}")
}

/// Inverse of `embed_label`. A strict prefix plus an i64 parse is what keeps the
/// reconciliation sweep away from "main", "settings" and the voice window.
fn parse_embed_label(label: &str) -> Option<i64> {
    label.strip_prefix("browser-embed-")?.parse::<i64>().ok()
}

pub fn list_active_tab_ids() -> Vec<i64> {
    active_embeds()
        .lock()
        .map(|active| active.keys().copied().collect())
        .unwrap_or_default()
}

pub fn is_embed_tab_active(tab_id: i64) -> bool {
    active_embeds()
        .lock()
        .map(|active| active.contains_key(&tab_id))
        .unwrap_or(false)
}

/// Canonical workspace root attached to a live native browser tab. Automation
/// file operations use this instead of the foreground workspace so background
/// tabs cannot cross workspace boundaries.
pub fn active_local_root(tab_id: i64) -> Option<PathBuf> {
    let root = active_embeds()
        .lock()
        .ok()?
        .get(&tab_id)?
        .local_root
        .clone();
    let resolved = root.lock().ok()?.clone();
    resolved
}

pub fn active_loading(tab_id: i64) -> Option<bool> {
    active_embeds()
        .lock()
        .ok()?
        .get(&tab_id)
        .map(|entry| entry.loading.load(Ordering::Acquire))
}

#[cfg(windows)]
pub(crate) fn active_network(
    tab_id: i64,
) -> Option<Arc<crate::modules::browser_automation::network::NetworkState>> {
    active_embeds()
        .lock()
        .ok()?
        .get(&tab_id)
        .map(|entry| entry.network.clone())
}

/// A live tab's layering, or a fresh one (on top, uncut) for a tab the
/// registry no longer knows.
#[cfg(windows)]
fn tab_layering(tab_id: i64) -> Arc<Mutex<Layering>> {
    active_embeds()
        .lock()
        .ok()
        .and_then(|active| active.get(&tab_id).map(|entry| entry.layering.clone()))
        .unwrap_or_default()
}

pub fn active_pending_url(tab_id: i64) -> Option<String> {
    let pending = active_embeds()
        .lock()
        .ok()?
        .get(&tab_id)?
        .pending_url
        .clone();
    let resolved = pending.lock().ok()?.clone();
    resolved
}

pub fn active_navigation_generation(tab_id: i64) -> Option<u64> {
    active_embeds()
        .lock()
        .ok()?
        .get(&tab_id)
        .map(|entry| entry.navigation_generation.load(Ordering::Acquire))
}

pub fn set_active_pending_url(tab_id: i64, pending_url: Option<String>) {
    let pending = active_embeds()
        .lock()
        .ok()
        .and_then(|active| active.get(&tab_id).map(|entry| entry.pending_url.clone()));
    if let Some(pending) = pending {
        if let Ok(mut current) = pending.lock() {
            *current = pending_url;
        }
    }
}

pub fn set_active_loading(tab_id: i64, loading: bool) {
    if let Ok(active) = active_embeds().lock() {
        if let Some(entry) = active.get(&tab_id) {
            entry.loading.store(loading, Ordering::Release);
        }
    }
    if !loading {
        set_active_pending_url(tab_id, None);
    }
}

pub fn clear_lifecycle_state() {
    if let Ok(mut active) = active_embeds().lock() {
        active.clear();
    }
    if let Ok(mut closed) = closed_embeds().lock() {
        closed.clear();
    }
    if let Ok(mut released) = released_owners().lock() {
        released.clear();
    }
    if let Ok(mut current) = current_instance().lock() {
        *current = None;
    }
    if let Ok(mut failures) = spawn_failures().lock() {
        failures.clear();
    }
    #[cfg(windows)]
    if let Ok(mut gone) = gone_pages().lock() {
        gone.clear();
    }
}

/// Whether this tab's page process ended by itself and no page has loaded in
/// the tab since: the tab is there, with no page in it.
#[cfg(windows)]
pub fn page_process_ended(tab_id: i64) -> bool {
    page_is_gone(tab_id)
}

#[cfg(not(windows))]
pub fn page_process_ended(_tab_id: i64) -> bool {
    false
}

fn validate_tab_id(tab_id: i64) -> Result<(), String> {
    if tab_id <= 0 {
        return Err("invalid browser tab id".into());
    }
    Ok(())
}

fn validate_token(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("invalid browser lifecycle token".into());
    }
    Ok(())
}

fn ensure_current_instance(instance_id: &str) -> Result<(), String> {
    let current = current_instance()
        .lock()
        .map_err(|_| "browser renderer state is unavailable".to_string())?;
    if current.as_deref() != Some(instance_id) {
        return Err("stale browser renderer session".into());
    }
    Ok(())
}

fn resolve_local_root(
    registry: &WorkspaceRegistry,
    workspace_root: Option<&str>,
    workspace: &WorkspaceEnv,
) -> Result<Option<PathBuf>, String> {
    let Some(root) = workspace_root
        .map(str::trim)
        .filter(|root| !root.is_empty())
    else {
        return Ok(None);
    };
    let canonical = authorize_existing_path(registry, root, workspace)?;
    if !canonical.is_dir() {
        return Err("browser workspace root is not a directory".into());
    }
    Ok(Some(canonical))
}

fn parse_pane_url(value: &str, local_root: Option<&Path>) -> Result<Url, String> {
    let target = Url::parse(value).map_err(|error| format!("invalid URL: {error}"))?;
    if matches!(target.scheme(), "http" | "https") {
        return Ok(target);
    }
    if target.scheme() != "file" {
        return Err("only HTTP(S) URLs and workspace files can load in the browser".into());
    }
    let root = local_root.ok_or_else(|| "local files require an active workspace".to_string())?;
    let requested = target
        .to_file_path()
        .map_err(|_| "invalid local file URL".to_string())?;
    let canonical = std::fs::canonicalize(&requested)
        .map_err(|error| format!("local file is not accessible: {error}"))?;
    if !canonical.is_file() {
        return Err("local browser target is not a file".into());
    }
    if !canonical.starts_with(root) {
        return Err("local file is outside the active workspace".into());
    }
    Url::from_file_path(&canonical).map_err(|_| "could not create local file URL".into())
}

fn navigation_allowed(target: &Url, app_url: Option<&Url>, local_root: Option<&Path>) -> bool {
    if target.scheme() == "file" {
        let Some(root) = local_root else {
            return false;
        };
        let Ok(requested) = target.to_file_path() else {
            return false;
        };
        let Ok(canonical) = std::fs::canonicalize(requested) else {
            return false;
        };
        return canonical.is_file() && canonical.starts_with(root);
    }
    if !matches!(target.scheme(), "http" | "https") {
        return false;
    }
    !app_url.is_some_and(|app| {
        matches!(app.scheme(), "http" | "https") && target.origin() == app.origin()
    })
}

fn is_active(tab_id: i64, instance_id: &str, owner_id: Option<&str>) -> bool {
    active_embeds()
        .lock()
        .map(|active| {
            active.get(&tab_id).is_some_and(|entry| {
                entry.instance_id == instance_id
                    && owner_id.is_none_or(|owner| entry.owner_id == owner)
            })
        })
        .unwrap_or(false)
}

fn active_owner(tab_id: i64) -> Option<String> {
    active_embeds()
        .lock()
        .ok()?
        .get(&tab_id)
        .map(|entry| entry.owner_id.clone())
}

/// Local-file policy check followed by the owner lookup, with the policy guard
/// released before the registry is touched. Webview callbacks must go through
/// here: holding `local_root` across `active_owner` inverts the lock order
/// against `prepare_active_embed` and hangs the whole app.
fn page_load_owner(
    local_root: &Mutex<Option<PathBuf>>,
    url: &Url,
    app_url: Option<&Url>,
    tab_id: i64,
) -> Option<String> {
    // Copy the root out instead of validating under the guard: the file branch
    // of navigation_allowed canonicalizes on disk, and no lock here may be held
    // across blocking I/O. That hold is why a local file preview, not an http
    // page, is what surfaced the original deadlock.
    let root = local_root.lock().ok().and_then(|root| root.clone());
    if !navigation_allowed(url, app_url, root.as_deref()) {
        return None;
    }
    active_owner(tab_id)
}

fn physical_rect(
    bounds: &EmbedBounds,
) -> Result<(PhysicalPosition<i32>, PhysicalSize<i32>), String> {
    let values = [bounds.x, bounds.y, bounds.width, bounds.height];
    if values.iter().any(|value| !value.is_finite()) {
        return Err("browser bounds must be finite".into());
    }
    if bounds.x < 0.0 || bounds.y < 0.0 || bounds.width < 1.0 || bounds.height < 1.0 {
        return Err("browser bounds must have a non-negative position and positive size".into());
    }
    if values.iter().any(|value| *value > i32::MAX as f64) {
        return Err("browser bounds are too large".into());
    }
    Ok((
        PhysicalPosition::new(bounds.x.round() as i32, bounds.y.round() as i32),
        PhysicalSize::new(bounds.width.round() as i32, bounds.height.round() as i32),
    ))
}

fn should_process_update(bounds: &EmbedBounds, _visible: bool) -> bool {
    bounds.width >= 1.0 && bounds.height >= 1.0
}

fn ensure_main_window(window: &tauri::Window) -> Result<(), String> {
    ensure_main_window_label(window.label())
}

fn ensure_main_window_label(label: &str) -> Result<(), String> {
    if label != "main" {
        return Err("browser panes can only be controlled by the main window".into());
    }
    Ok(())
}

#[cfg(test)]
mod privilege_tests {
    use super::ensure_main_window_label;

    #[test]
    fn privileged_browser_ipc_rejects_non_main_windows() {
        assert!(ensure_main_window_label("main").is_ok());
        assert!(ensure_main_window_label("settings").is_err());
        assert!(ensure_main_window_label("browser-embed-7").is_err());
    }
}

/// A tab whose pages have no pagehide, visibilitychange or beforeunload
/// listener has its processes ended the quick way when it closes or moves to
/// another site, and WebView2's browser then copies one more handle of its
/// network service into this process that nothing closes: one for every
/// process of the tab (round 127, R124-1; WebView2 159). A listener that does
/// nothing takes the tab off that way.
#[cfg(windows)]
const ORDERLY_CLOSE_SCRIPT: &str = "window.addEventListener('pagehide',()=>{});";

/// What runs in every new document of a tab's main frame, ahead of the page.
const TAB_DOCUMENT_SCRIPTS: &[&str] = &[
    include_str!("consoleCapture.js"),
    #[cfg(windows)]
    ORDERLY_CLOSE_SCRIPT,
];

/// How long a closing tab's page may take to answer `hear_page_out`. The answer
/// came in 1 ms at the median and 13 ms at the 95th percentile; with every
/// core busy 26 of 140 pages took longer than this, and none of those tabs
/// left a handle either.
#[cfg(windows)]
const ORDERLY_CLOSE_WAIT: std::time::Duration = std::time::Duration::from_millis(300);

/// Has the page answer one script before its tab closes. WebView2's browser
/// hears of the page's listener (`ORDERLY_CLOSE_SCRIPT`) from the page's
/// process, and a tab closed the moment it had opened could be ahead of that
/// news: on a busy machine 21 of 120 such tabs still left a handle, and none
/// of 140 whose close waited for this answer first (round 127).
#[cfg(windows)]
async fn hear_page_out(webview: &tauri::Webview) -> bool {
    crate::modules::browser_automation::cdp::execute_script_with_timeout(
        &webview.clone().into(),
        "0",
        ORDERLY_CLOSE_WAIT,
    )
    .await
    .is_ok()
}

/// Tabs whose page process ended by itself (a crash, the system taking it for
/// memory) and that have loaded no page since. Never held with another lock.
#[cfg(windows)]
static GONE_PAGES: OnceLock<Mutex<HashSet<i64>>> = OnceLock::new();

#[cfg(windows)]
fn gone_pages() -> &'static Mutex<HashSet<i64>> {
    GONE_PAGES.get_or_init(|| Mutex::new(HashSet::new()))
}

#[cfg(windows)]
fn page_is_gone(tab_id: i64) -> bool {
    gone_pages().lock().is_ok_and(|gone| gone.contains(&tab_id))
}

#[cfg(windows)]
fn note_page_back(tab_id: i64) {
    if let Ok(mut gone) = gone_pages().lock() {
        gone.remove(&tab_id);
    }
}

/// The one page a tab may load that is neither a web page nor a workspace
/// file: an empty one, into a tab whose own page process has ended.
#[cfg(any(windows, test))]
fn empty_page_for_gone_tab(target: &Url, page_gone: bool) -> bool {
    page_gone && target.as_str() == "about:blank"
}

#[cfg(windows)]
pub(crate) fn page_end_reason(reason: COREWEBVIEW2_PROCESS_FAILED_REASON) -> &'static str {
    match reason {
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "crashed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "out of memory",
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "terminated",
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "unresponsive",
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "launch failed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "profile deleted",
        _ => "unexpected",
    }
}

/// Notes when this tab's page process ends by itself. Nothing else tells Anbo:
/// the tab stays, with no page in it. The registration token is dropped on
/// purpose, as the focus handler's.
#[cfg(windows)]
fn register_page_gone_handler(webview: &tauri::Webview, tab_id: i64) {
    let _ = webview.with_webview(move |platform| {
        let register = || -> windows::core::Result<()> {
            use windows::core::Interface;
            let core = unsafe { platform.controller().CoreWebView2()? };
            let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                unsafe { args.ProcessFailedKind(&mut kind)? };
                if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                    return Ok(());
                }
                let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                let mut exit_code = 0;
                if let Ok(more) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    unsafe {
                        let _ = more.Reason(&mut reason);
                        let _ = more.ExitCode(&mut exit_code);
                    }
                }
                if let Ok(mut gone) = gone_pages().lock() {
                    bounded_insert(&mut gone, tab_id, MAX_ACTIVE_EMBEDS);
                }
                log::warn!(
                    "browser embed {tab_id}: its page process ended ({}, exit code {exit_code:#x})",
                    page_end_reason(reason)
                );
                Ok(())
            }));
            let mut token = 0;
            unsafe { core.add_ProcessFailed(&handler, &mut token) }
        };
        if let Err(error) = register() {
            log::warn!("browser page process observer could not be registered: {error}");
        }
    });
}

/// How long a tab whose page process has ended may take to bring an empty
/// page up before its close.
#[cfg(windows)]
const GONE_TAB_PAGE_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Gives a tab whose page process has ended an empty page before its close.
/// Such a tab has no page that could listen (`ORDERLY_CLOSE_SCRIPT`), so its
/// close went the quick way again and left a handle, 4 of 4 (round 128,
/// R128-1). The empty page comes with a new page process and the listener;
/// once it answers, the close is the orderly one.
#[cfg(windows)]
async fn give_gone_tab_a_page(webview: &tauri::Webview, tab_id: i64) {
    let started = std::time::Instant::now();
    let asked = webview.with_webview(|platform| {
        if let Ok(core) = unsafe { platform.controller().CoreWebView2() } {
            let _ = unsafe { core.Navigate(&windows::core::HSTRING::from("about:blank")) };
        }
    });
    if asked.is_err() {
        return;
    }
    while started.elapsed() < GONE_TAB_PAGE_WAIT {
        if hear_page_out(webview).await {
            log::info!(
                "browser embed {tab_id}: its page process had ended; an empty page answered after {} ms, before the close",
                started.elapsed().as_millis()
            );
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    log::info!("browser embed {tab_id}: its page process had ended, and no page came back before the close");
}

#[allow(clippy::too_many_arguments)] // One call site; splitting it would only hide the wiring.
async fn spawn_browser_child(
    window: &tauri::Window,
    tab_id: i64,
    target: Url,
    position: PhysicalPosition<i32>,
    size: PhysicalSize<i32>,
    visible: bool,
    local_root: Arc<Mutex<Option<PathBuf>>>,
    host_window: Arc<AtomicIsize>,
) -> Result<(), String> {
    let app = window.app_handle();
    let reservation = Arc::new(crate::modules::resource_guard::reserve(
        crate::modules::resource_guard::Workload::Browser,
    )?);
    let app_url = app
        .get_webview(window.label())
        .and_then(|webview| webview.url().ok());
    let navigation_app_url = app_url.clone();
    let popup_app_url = app_url.clone();
    let event_app_url = app_url.clone();
    let title_app_url = app_url.clone();
    let navigation_app = app.clone();
    let popup_app = app.clone();
    let title_app = app.clone();
    let browser_data_dir = super::data::profile_dir(app)?;
    #[cfg(windows)]
    let profile_data_dir = browser_data_dir.clone();
    let navigation_local_root = local_root.clone();
    let popup_local_root = local_root.clone();
    let event_local_root = local_root.clone();
    let title_local_root = local_root.clone();
    let loading = active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state is unavailable".to_string())?
        .get(&tab_id)
        .map(|entry| entry.loading.clone())
        .ok_or_else(|| "browser lifecycle state is unavailable".to_string())?;
    let event_loading = loading;
    let event_pending_url = active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state is unavailable".to_string())?
        .get(&tab_id)
        .map(|entry| entry.pending_url.clone())
        .ok_or_else(|| "browser lifecycle state is unavailable".to_string())?;
    let event_navigation_generation = active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state is unavailable".to_string())?
        .get(&tab_id)
        .map(|entry| entry.navigation_generation.clone())
        .ok_or_else(|| "browser lifecycle state is unavailable".to_string())?;
    #[cfg(windows)]
    let initial_url = Url::parse("about:blank").map_err(|error| error.to_string())?;
    #[cfg(not(windows))]
    let initial_url = target;
    let builder = WebviewBuilder::new(embed_label(tab_id), WebviewUrl::External(initial_url))
        // Wry 0.55.1 can fail creation when MoveFocus targets an unfocusable host.
        .focused(false)
        .data_directory(browser_data_dir)
        // Opaque background so a not-yet-painted webview (new tab, mid-load) shows
        // a solid color instead of a transparent hole through to the desktop.
        .background_color(Color(255, 255, 255, 255));
    let builder = TAB_DOCUMENT_SCRIPTS
        .iter()
        .fold(builder, |builder, script| {
            builder.initialization_script(*script)
        });
    // Tauri's drop handler is for the shell's own page; nothing listens to a
    // tab's. With it on, wry registers a drop target with OLE for each of the
    // four windows WebView2 gives a webview and revokes none, so every one of
    // those windows that went (all four at a close, the page's own at a move
    // to another origin) left its target and the COM stub that serves it in
    // this process for good: about 4 KB a tab (round 95, R94-3). Those targets
    // also took every drag away from the page: a file dropped on an upload
    // field went nowhere, and a page's own drag and drop never got its drop.
    // Without the handler WebView2 handles drops itself, as any browser does
    // (round 96, tried with the real mouse).
    #[cfg(windows)]
    let builder = builder.disable_drag_drop_handler();
    // Joins the browser that already holds the profile (see ProfileEnvironment).
    // The environment goes straight into the builder: held on its own it is
    // not Send, and this future waits after the tab exists.
    #[cfg(windows)]
    let (builder, joined_profile) = match profile_environment(&profile_data_dir) {
        Some(environment) => (builder.with_environment(environment), true),
        None => (builder, false),
    };
    #[cfg(target_os = "linux")]
    let builder = builder.transparent(browser_child_transparent());
    #[cfg(not(target_os = "linux"))]
    let builder = builder;
    let builder = builder
        .on_navigation(move |target| {
            // A move to another site ends the old page's process, and on a
            // busy machine that one needs help to leave (R98-1, host.rs).
            #[cfg(windows)]
            super::host::note_leaving();
            #[cfg(windows)]
            if empty_page_for_gone_tab(target, page_is_gone(tab_id)) {
                return true;
            }
            let root = navigation_local_root
                .lock()
                .ok()
                .and_then(|root| root.clone());
            navigation_allowed(target, navigation_app_url.as_ref(), root.as_deref())
        })
        .on_new_window(move |target, _features| {
            let root = popup_local_root.lock().ok().and_then(|root| root.clone());
            if navigation_allowed(&target, popup_app_url.as_ref(), root.as_deref()) {
                let app = popup_app.clone();
                let url = target.to_string();
                // Now, while the click or key that asked is still running: its
                // answer waits for the tab the UI makes and names it. The UI
                // opens only web pages so, and a tab for every ask it gets:
                // the same link asked for again within a second (WebView2
                // asks twice for one at times) is judged here and goes no
                // further.
                if matches!(target.scheme(), "http" | "https")
                    && !crate::modules::browser_automation::activity::note_open_asked(
                        tab_id,
                        crate::modules::browser_automation::activity::OpeningKey::Url(url.clone()),
                    )
                {
                    log::info!(
                        "[browser_new_tab] tab {tab_id}: its page asked for the same tab again within a second"
                    );
                    return NewWindowResponse::Deny;
                }
                tauri::async_runtime::spawn(async move {
                    let background = super::new_tab::opens_behind(&app, tab_id).await;
                    log::info!(
                        "[browser_new_tab] tab {tab_id}: its page opened a tab, {}",
                        if background { "behind it" } else { "in front" }
                    );
                    let _ = app.emit(
                        BROWSER_POPUP_REQUEST_EVENT,
                        BrowserPopupRequest {
                            source_tab_id: tab_id,
                            url,
                            background,
                        },
                    );
                });
            } else {
                log::info!(
                    "[browser_new_tab] tab {tab_id}: refused a new window for a {} page",
                    target.scheme()
                );
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |webview, payload| {
            // A page is loading, so the tab has a page process again.
            #[cfg(windows)]
            if matches!(payload.event(), PageLoadEvent::Started) {
                note_page_back(tab_id);
            }
            let Some(owner_id) = page_load_owner(
                &event_local_root,
                payload.url(),
                event_app_url.as_ref(),
                tab_id,
            ) else {
                return;
            };
            let kind = match payload.event() {
                PageLoadEvent::Started => {
                    crate::modules::browser_automation::activity::navigation(
                        &webview.clone().into(),
                    );
                    crate::modules::browser_automation::design::navigation(&webview.clone().into());
                    event_loading.store(true, Ordering::Release);
                    event_navigation_generation.fetch_add(1, Ordering::AcqRel);
                    crate::modules::browser_automation::snapshot::invalidate_document(tab_id);
                    crate::modules::browser_automation::ref_context::note_layout_change(
                        &webview.clone().into(),
                    );
                    if let Ok(mut pending_url) = event_pending_url.lock() {
                        *pending_url = Some(payload.url().to_string());
                    }
                    "navigated"
                }
                PageLoadEvent::Finished => {
                    crate::modules::browser_automation::activity::navigation(
                        &webview.clone().into(),
                    );
                    crate::modules::browser_automation::activity::restore(&webview.clone().into());
                    crate::modules::browser_automation::design::restore(&webview.clone().into());
                    crate::modules::browser_automation::ref_context::note_layout_change(
                        &webview.clone().into(),
                    );
                    // Its clicks say whether a tab it opens shows at once. A new
                    // tab's first about:blank has none, and the context this
                    // makes for it, off the tab lock, could be cached as the
                    // page's that replaced it (round 78).
                    if payload.url().as_str() != "about:blank" {
                        super::new_tab::prepare(webview.clone());
                    }
                    event_loading.store(false, Ordering::Release);
                    if let Ok(mut pending_url) = event_pending_url.lock() {
                        *pending_url = None;
                    }
                    "loaded"
                }
            };
            let _ = navigation_app.emit(
                BROWSER_NAV_EVENT,
                BrowserNavEvent {
                    tab_id,
                    owner_id,
                    kind,
                    url: payload.url().to_string(),
                    title: None,
                },
            );
        })
        .on_document_title_changed(move |webview, title| {
            let Ok(url) = webview.url() else {
                return;
            };
            let Some(owner_id) =
                page_load_owner(&title_local_root, &url, title_app_url.as_ref(), tab_id)
            else {
                return;
            };
            let _ = title_app.emit(
                BROWSER_NAV_EVENT,
                BrowserNavEvent {
                    tab_id,
                    owner_id,
                    kind: "title",
                    url: url.to_string(),
                    title: Some(title),
                },
            );
        })
        .on_download(move |_webview, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    return crate::modules::browser_automation::download::on_download_requested(
                        tab_id,
                        url.as_str(),
                        destination,
                    );
                }
                DownloadEvent::Finished { url, path, success } => {
                    crate::modules::browser_automation::download::on_download_finished(
                        tab_id,
                        url.as_str(),
                        path,
                        success,
                    );
                }
                _ => {}
            }
            true
        });

    window.add_child(builder, position, size).map_err(|error| {
        // The browser that environment belonged to would not take the
        // tab; the next one starts a browser of its own.
        #[cfg(windows)]
        if joined_profile {
            forget_profile_environment(app);
        }
        error.to_string()
    })?;
    if let Some(entry) = active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state unavailable")?
        .get_mut(&tab_id)
    {
        entry.startup_reservation = Some(reservation);
    }
    if let Some(webview) = window.app_handle().get_webview(&embed_label(tab_id)) {
        // The host process is shared by every tab, so this only does work once.
        #[cfg(windows)]
        super::host::adopt_from_webview(&webview);
        #[cfg(windows)]
        remember_profile_environment(&webview, profile_data_dir);
        // Record the child window while it certainly exists. Closing later only
        // queues the destroy, so this handle is the only way to observe that it
        // actually happened.
        #[cfg(windows)]
        if let Ok(hwnd) = webview_parent_hwnd(&webview) {
            mark_child_window(hwnd, &host_window);
            host_window.store(hwnd, Ordering::Release);
        }
        #[cfg(not(windows))]
        let _ = &host_window;
        #[cfg(windows)]
        register_focus_handler(&webview, tab_id);
        #[cfg(windows)]
        register_source_handler(&webview, tab_id, app_url, local_root);
        #[cfg(windows)]
        {
            // A note left by an earlier page of this tab id says nothing of this one.
            note_page_back(tab_id);
            register_page_gone_handler(&webview, tab_id);
        }
        #[cfg(windows)]
        drop_app_protocol_filters(&webview);
        set_embed_presentation(&webview, visible)?;
        #[cfg(windows)]
        {
            if let Some(network) = active_network(tab_id) {
                crate::modules::browser_automation::network::install(&webview, network).await;
            }
            webview
                .navigate(target)
                .map_err(|error| error.to_string())?;
        }
    }
    #[cfg(windows)]
    {
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            // Out of the way of the tab that was just opened.
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            keep_host_warm(&window);
        });
    }
    Ok(())
}

/// The browser profile's WebView2 environment while its browser process runs,
/// so every tab and the warm host join that process. WebView2 updates itself
/// in the background, and a tab that asked for an environment of its own
/// afterwards got the newer runtime, which cannot join the browser that still
/// holds the profile: every new tab then never became ready until Anbo
/// restarted. Only the main thread, where the shell creates webviews, calls
/// into the environment; elsewhere it is cloned and dropped, which only counts
/// references, as Tauri does when it hands one to a webview.
#[cfg(windows)]
struct ProfileEnvironment {
    data_dir: PathBuf,
    generation: u64,
    environment: ICoreWebView2Environment,
}

#[cfg(windows)]
unsafe impl Send for ProfileEnvironment {}
#[cfg(windows)]
unsafe impl Sync for ProfileEnvironment {}

#[cfg(windows)]
static PROFILE_ENVIRONMENT: Mutex<Option<ProfileEnvironment>> = Mutex::new(None);
#[cfg(windows)]
static PROFILE_GENERATION: AtomicU64 = AtomicU64::new(0);

/// The environment of the browser that holds `data_dir`, while it runs.
#[cfg(windows)]
fn profile_environment(data_dir: &Path) -> Option<ICoreWebView2Environment> {
    let slot = PROFILE_ENVIRONMENT.lock().ok()?;
    slot.as_ref()
        .filter(|kept| kept.data_dir == data_dir)
        .map(|kept| kept.environment.clone())
}

/// Lets go of the kept environment, so the next webview starts a browser of
/// its own. It is a UI-thread COM object, so the release that may be its last
/// runs on the main thread, not on the worker that gave up on it.
#[cfg(windows)]
fn forget_profile_environment(app: &tauri::AppHandle) {
    let kept = PROFILE_ENVIRONMENT
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    if let Some(kept) = kept {
        let _ = app.run_on_main_thread(move || drop(kept));
    }
}

/// Keeps a new profile webview's environment until its browser process exits.
/// The handler forgets only the environment it was registered for, so an old
/// browser's exit cannot drop the one that replaced it.
#[cfg(windows)]
fn remember_profile_environment(webview: &tauri::Webview, data_dir: PathBuf) {
    let _ = webview.with_webview(move |platform| {
        use windows::core::Interface;
        if PROFILE_ENVIRONMENT
            .lock()
            .is_ok_and(|slot| slot.as_ref().is_some_and(|kept| kept.data_dir == data_dir))
        {
            return;
        }
        let environment = platform.environment();
        let Ok(events) = environment.cast::<ICoreWebView2Environment5>() else {
            return;
        };
        let generation = PROFILE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        let handler = BrowserProcessExitedEventHandler::create(Box::new(move |_sender, _args| {
            if let Ok(mut slot) = PROFILE_ENVIRONMENT.lock() {
                if slot
                    .as_ref()
                    .is_some_and(|kept| kept.generation == generation)
                {
                    *slot = None;
                }
            }
            Ok(())
        }));
        let mut token: i64 = 0;
        if unsafe { events.add_BrowserProcessExited(&handler, &mut token) }.is_ok() {
            if let Ok(mut slot) = PROFILE_ENVIRONMENT.lock() {
                *slot = Some(ProfileEnvironment {
                    data_dir,
                    generation,
                    environment,
                });
            }
        }
    });
}

/// A parked about:blank child that keeps the WebView2 host alive between tabs.
/// WebView2 shuts the host down with the last tab and starts a fresh one for the
/// next: an agent that closed its only tab and opened another waited 550 to 700
/// ms more for the child, then loaded the page in a cold renderer, about 1.5 s
/// per open across the benchmark sites. Let go after five minutes without a tab.
#[cfg(windows)]
const WARM_HOST_LABEL: &str = "browser-host-warm";
#[cfg(windows)]
const WARM_HOST_IDLE: std::time::Duration = std::time::Duration::from_secs(5 * 60);
#[cfg(windows)]
static WARM_HOST_SWEEP: AtomicBool = AtomicBool::new(false);
/// When a tab of Anbo's own browser was last open. Idle minutes counted at the
/// sweep's looks missed a tab opened and closed between two of them, so the
/// warm host went as soon as 165 s after its last tab (round 65) and the next
/// open started a cold one: on a busy machine that held every post to the page
/// for 2 to 4 s (round 64, R64-9).
#[cfg(windows)]
static LAST_TAB_AT: Mutex<Option<std::time::Instant>> = Mutex::new(None);

#[cfg(windows)]
fn note_tab_seen() {
    if let Ok(mut last) = LAST_TAB_AT.lock() {
        *last = Some(std::time::Instant::now());
    }
}

/// Whether the warm host has had no tab for `WARM_HOST_IDLE`.
#[cfg(any(windows, test))]
fn warm_host_expired(
    last_tab: Option<std::time::Instant>,
    now: std::time::Instant,
    tabs_open: bool,
    idle: std::time::Duration,
) -> bool {
    !tabs_open && last_tab.is_none_or(|last| now.saturating_duration_since(last) >= idle)
}

/// Whether making the warm host failed only because another tab's call is
/// already making it. Under a full CPU load the warm host takes seconds to
/// come up, `get_webview` does not see it until then, and every tab opened
/// meanwhile asks for it again. A freshly started Anbo logged that at WARN and
/// let go of the shared environment, which nothing was wrong with (R100-1:
/// once on 0.39.1 and twice on the 0.39.2 candidate in the release test).
#[cfg(any(windows, test))]
fn warm_host_already_coming(error: &tauri::Error) -> bool {
    matches!(error, tauri::Error::WebviewLabelAlreadyExists(_))
}

/// Whether closing tab `closing` leaves the profile's WebView2 browser with no
/// webview at all: no warm host yet, and no other tab of Anbo's own browser.
/// WebView2 then ends that browser, and the next tab starts a cold one.
#[cfg(any(windows, test))]
fn leaves_browser_empty(
    warm_host: bool,
    open: impl IntoIterator<Item = i64>,
    closing: i64,
) -> bool {
    !warm_host && open.into_iter().all(|tab| tab == closing)
}

#[cfg(windows)]
fn keep_host_warm(window: &tauri::Window) {
    note_tab_seen();
    let app = window.app_handle().clone();
    if app.get_webview(WARM_HOST_LABEL).is_none() {
        let (Ok(profile), Ok(blank)) = (super::data::profile_dir(&app), Url::parse("about:blank"))
        else {
            return;
        };
        // Moved into the builder rather than cloned: a copy kept here would be
        // released on this worker thread.
        let shared_environment = profile_environment(&profile);
        let joined_profile = shared_environment.is_some();
        let builder = WebviewBuilder::new(WARM_HOST_LABEL, WebviewUrl::External(blank))
            .focused(false)
            // As for a tab: its drop targets would stay when it goes.
            .disable_drag_drop_handler()
            .data_directory(profile.clone());
        let builder = match shared_environment {
            Some(environment) => builder.with_environment(environment),
            None => builder,
        };
        let (x, y) = super::presentation::background_origin(64);
        match window.add_child(
            builder,
            PhysicalPosition::new(x, y),
            PhysicalSize::new(64, 64),
        ) {
            Ok(webview) => {
                let _ = webview.hide();
                super::host::adopt_from_webview(&webview);
                remember_profile_environment(&webview, profile);
            }
            Err(error) if warm_host_already_coming(&error) => {}
            Err(error) => {
                if joined_profile {
                    forget_profile_environment(&app);
                }
                log::warn!("could not keep the browser host warm: {error}");
                return;
            }
        }
    }
    if WARM_HOST_SWEEP.swap(true, Ordering::AcqRel) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let tick = std::time::Duration::from_secs(60);
        loop {
            tokio::time::sleep(tick).await;
            let tabs_open = !list_active_tab_ids().is_empty();
            if tabs_open {
                note_tab_seen();
            }
            let last = LAST_TAB_AT.lock().ok().and_then(|last| *last);
            if warm_host_expired(last, std::time::Instant::now(), tabs_open, WARM_HOST_IDLE) {
                if let Some(webview) = app.get_webview(WARM_HOST_LABEL) {
                    let _ = webview.close();
                    super::host::note_leaving();
                }
            }
        }
    });
}

/// Have WebView2 tell the shell whenever this tab's page takes focus.
///
/// The registration token is dropped on purpose: the handler should live as
/// long as the controller does, and removing it early would only bring back
/// the silence this exists to end.
#[cfg(windows)]
fn register_focus_handler(webview: &tauri::Webview, tab_id: i64) {
    let app = webview.app_handle().clone();
    let _ = webview.with_webview(move |platform| {
        let handler = FocusChangedEventHandler::create(Box::new(move |_sender, _args| {
            if let Some(owner_id) = active_owner(tab_id) {
                let _ = app.emit(BROWSER_FOCUS_EVENT, BrowserFocusEvent { tab_id, owner_id });
            }
            Ok(())
        }));
        let mut token: i64 = 0;
        let _ = unsafe { platform.controller().add_GotFocus(&handler, &mut token) };
    });
}

#[cfg(windows)]
fn register_source_handler(
    webview: &tauri::Webview,
    tab_id: i64,
    app_url: Option<Url>,
    local_root: Arc<Mutex<Option<PathBuf>>>,
) {
    let app = webview.app_handle().clone();
    let _ = webview.with_webview(move |platform| {
        let register = || -> windows::core::Result<()> {
            let core = unsafe { platform.controller().CoreWebView2()? };
            let handler = SourceChangedEventHandler::create(Box::new(move |sender, _args| {
                let (Some(core), Some(owner_id)) = (sender, active_owner(tab_id)) else {
                    return Ok(());
                };
                let mut source = windows::core::PWSTR::null();
                unsafe { core.Source(&mut source)? };
                let source = webview2_com::take_pwstr(source);
                let Ok(url) = Url::parse(&source) else {
                    return Ok(());
                };
                let allowed = local_root.lock().ok().is_some_and(|root| {
                    navigation_allowed(&url, app_url.as_ref(), root.as_deref())
                });
                if allowed {
                    let _ = app.emit(
                        BROWSER_NAV_EVENT,
                        BrowserNavEvent {
                            tab_id,
                            owner_id,
                            kind: "source",
                            url: url.to_string(),
                            title: None,
                        },
                    );
                }
                Ok(())
            }));
            let mut token = 0;
            unsafe { core.add_SourceChanged(&handler, &mut token) }
        };
        if let Err(error) = register() {
            log::warn!("browser source observer could not be registered: {error}");
        }
    });
}

#[cfg(windows)]
const APP_PROTOCOLS: [&str; 3] = ["tauri", "ipc", "asset"];

/// Tauri gives every webview its own protocols, which wry serves through
/// WebResourceRequested filters. A tab never loads them (pages are HTTP(S) or
/// workspace files, and the app origin is refused), yet the filters route every
/// request of the page and its workers through WebView2's DevTools URL loader
/// interceptor. Since WebView2 155 a YouTube live stream makes it report a
/// duplicate request id: the browser kills its network service, spins at about
/// 160% CPU, and every tab stays at about:blank until the host is released.
#[cfg(windows)]
fn drop_app_protocol_filters(webview: &tauri::Webview) {
    let _ = webview.with_webview(|platform| {
        use windows::core::{Interface, HSTRING};
        let core = match unsafe { platform.controller().CoreWebView2() } {
            Ok(core) => core,
            Err(error) => {
                log::warn!("browser tab kept the app protocol filters: {error}");
                return;
            }
        };
        let with_sources = core.cast::<ICoreWebView2_22>().ok();
        for protocol in APP_PROTOCOLS {
            // The prefix wry registers for a custom protocol without the https scheme.
            let filter = HSTRING::from(format!("http://{protocol}.*"));
            let removed = match &with_sources {
                Some(core) => unsafe {
                    core.RemoveWebResourceRequestedFilterWithRequestSourceKinds(
                        &filter,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                    )
                },
                None => unsafe {
                    core.RemoveWebResourceRequestedFilter(
                        &filter,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    )
                },
            };
            if let Err(error) = removed {
                log::warn!("browser tab kept the {protocol} protocol filter: {error}");
            }
        }
    });
}

#[cfg(windows)]
type SnapshotResult = Result<Vec<u8>, String>;

#[cfg(windows)]
const MAX_PREVIEW_BYTES: usize = 8 * 1024 * 1024;

#[cfg(windows)]
type SnapshotSender = Arc<Mutex<Option<tokio::sync::oneshot::Sender<SnapshotResult>>>>;

#[cfg(windows)]
fn finish_snapshot(sender: &SnapshotSender, result: SnapshotResult) {
    if let Ok(mut sender) = sender.lock() {
        if let Some(sender) = sender.take() {
            let _ = sender.send(result);
        }
    }
}

#[cfg(windows)]
fn read_snapshot_stream(stream: &IStream) -> SnapshotResult {
    unsafe {
        let mut size = 0_u64;
        stream
            .Seek(0, STREAM_SEEK_END, Some(&mut size))
            .map_err(|error| error.to_string())?;
        stream
            .Seek(0, STREAM_SEEK_SET, None)
            .map_err(|error| error.to_string())?;
        let size =
            usize::try_from(size).map_err(|_| "browser snapshot is too large".to_string())?;
        if size > MAX_PREVIEW_BYTES {
            return Err("browser snapshot exceeds 8 MiB limit".to_string());
        }
        let mut bytes = vec![0_u8; size];
        let mut read = 0_u32;
        stream
            .Read(
                bytes.as_mut_ptr().cast(),
                u32::try_from(size).map_err(|_| "browser snapshot is too large".to_string())?,
                Some(&mut read),
            )
            .ok()
            .map_err(|error| error.to_string())?;
        bytes.truncate(read as usize);
        Ok(bytes)
    }
}

#[cfg(windows)]
async fn capture_preview_with_timeout(
    webview: tauri::Webview,
    timeout: std::time::Duration,
) -> Result<String, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel::<SnapshotResult>();
    let sender = Arc::new(Mutex::new(Some(sender)));
    let platform_sender = sender.clone();

    webview
        .with_webview(move |platform| {
            let capture = (|| -> Result<(), String> {
                let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }
                    .map_err(|error| error.to_string())?;
                let callback_stream = stream.clone();
                let callback_sender = platform_sender.clone();
                let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                    let capture = result
                        .map_err(|error| error.to_string())
                        .and_then(|_| read_snapshot_stream(&callback_stream));
                    finish_snapshot(&callback_sender, capture);
                    Ok(())
                }));
                let controller = platform.controller();
                let core =
                    unsafe { controller.CoreWebView2() }.map_err(|error| error.to_string())?;
                unsafe {
                    core.CapturePreview(
                        COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                        &stream,
                        &handler,
                    )
                }
                .map_err(|error| error.to_string())
            })();
            if let Err(error) = capture {
                finish_snapshot(&platform_sender, Err(error));
            }
        })
        .map_err(|error| error.to_string())?;

    let bytes = tokio::time::timeout(timeout, receiver)
        .await
        .map_err(|_| "browser snapshot timed out".to_string())?
        .map_err(|_| "browser snapshot was cancelled".to_string())??;
    Ok(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[cfg(windows)]
async fn capture_preview(webview: tauri::Webview) -> Result<String, String> {
    capture_preview_with_timeout(webview, std::time::Duration::from_millis(500)).await
}

#[cfg(windows)]
fn overlay_insert_after(active: bool, main_webview: isize) -> isize {
    if active {
        main_webview
    } else {
        HWND_TOP.0 as isize
    }
}

#[cfg(windows)]
fn webview_parent_hwnd(webview: &tauri::Webview) -> Result<isize, String> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    webview
        .with_webview(move |platform| {
            let mut hwnd = windows::Win32::Foundation::HWND::default();
            let result = unsafe { platform.controller().ParentWindow(&mut hwnd) }
                .map(|_| hwnd.0 as isize)
                .map_err(|error| error.to_string());
            let _ = sender.send(result);
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(1))
        .map_err(|_| "timed out reading browser host window".to_string())?
}

#[cfg(windows)]
fn set_ui_overlay_z_order(
    webview: &tauri::Webview,
    main_webview: &tauri::Webview,
    active: bool,
    layering: Arc<Mutex<Layering>>,
) -> Result<(), String> {
    let main = webview_parent_hwnd(main_webview)?;
    layering
        .lock()
        .map_err(|_| "browser layering state is unavailable".to_string())?
        .sunk_below = active.then_some(main);
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    webview
        .with_webview(move |platform| {
            let result = (|| {
                let controller = platform.controller();
                let mut hwnd = windows::Win32::Foundation::HWND::default();
                unsafe { controller.ParentWindow(&mut hwnd) }.map_err(|error| error.to_string())?;
                // Whatever is wanted by the time this runs: a later call may
                // already have changed it.
                let state = layering
                    .lock()
                    .map_err(|_| "browser layering state is unavailable".to_string())?;
                let sunk = state.sunk_below.is_some();
                let insert_after = overlay_insert_after(sunk, main);
                let place = || {
                    unsafe {
                        SetWindowPos(
                            hwnd,
                            Some(windows::Win32::Foundation::HWND(
                                insert_after as *mut std::ffi::c_void,
                            )),
                            0,
                            0,
                            0,
                            0,
                            SWP_ASYNCWINDOWPOS
                                | SWP_NOACTIVATE
                                | SWP_NOMOVE
                                | SWP_NOOWNERZORDER
                                | SWP_NOSIZE,
                        )
                    }
                    .map_err(|error| error.to_string())
                };
                // Windows may compose a frame between the two steps, so each
                // order leaves one Anbo can show: sunk while the old holes are
                // still cut, where Anbo draws every surface they were cut for,
                // or cut for the current surfaces while still below.
                if sunk {
                    place()?;
                    set_browser_region(hwnd, state.cut())
                } else {
                    set_browser_region(hwnd, state.cut())?;
                    place()
                }
            })();
            let _ = sender.send(result);
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(1))
        .map_err(|_| "timed out updating browser z-order".to_string())?
}

/// Where a presented browser goes in the z-order: on top, or right below the
/// main webview while an overlay has it sunk. A parked one goes to the bottom.
#[cfg(windows)]
fn embed_insert_after(
    visible: bool,
    sunk_below: Option<isize>,
) -> windows::Win32::Foundation::HWND {
    match (visible, sunk_below) {
        (false, _) => HWND_BOTTOM,
        (true, Some(main)) => windows::Win32::Foundation::HWND(main as *mut std::ffi::c_void),
        (true, None) => HWND_TOP,
    }
}

#[cfg(windows)]
fn embed_window_pos_flags(visible: bool) -> SET_WINDOW_POS_FLAGS {
    let flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOSIZE;
    if visible {
        flags | SWP_NOMOVE
    } else {
        flags
    }
}

#[cfg(windows)]
fn set_embed_z_order(webview: &tauri::Webview, visible: bool) -> Result<(), String> {
    let layering = parse_embed_label(webview.label()).map(tab_layering);
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    webview
        .with_webview(move |platform| {
            let result = (|| {
                let controller = platform.controller();
                let mut hwnd = windows::Win32::Foundation::HWND::default();
                unsafe { controller.ParentWindow(&mut hwnd) }.map_err(|error| error.to_string())?;
                // The region is made whole below. Holes cut before were
                // measured for bounds this update may change, so they go too;
                // the frontend sends fresh ones once it completes.
                let sunk_below = match &layering {
                    Some(layering) => {
                        let mut state = layering
                            .lock()
                            .map_err(|_| "browser layering state is unavailable".to_string())?;
                        state.holes.clear();
                        state.sunk_below
                    }
                    None => None,
                };
                let (x, y) = if visible {
                    (0, 0)
                } else {
                    let mut bounds = RECT::default();
                    unsafe { GetClientRect(hwnd, &mut bounds) }
                        .map_err(|error| error.to_string())?;
                    super::presentation::background_origin(bounds.right.saturating_sub(bounds.left))
                };
                unsafe {
                    SetWindowPos(
                        hwnd,
                        Some(embed_insert_after(visible, sunk_below)),
                        x,
                        y,
                        0,
                        0,
                        embed_window_pos_flags(visible),
                    )
                }
                .map_err(|error| error.to_string())?;
                if unsafe { SetWindowRgn(hwnd, None, true) } == 0 {
                    return Err("failed to clear browser presentation region".to_string());
                }
                let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
                if let Err(error) = unsafe { controller.NotifyParentWindowPositionChanged() } {
                    log::warn!("could not refresh browser presentation: {error}");
                }
                Ok(())
            })();
            let _ = sender.send(result);
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(1))
        .map_err(|_| "timed out updating browser presentation".to_string())?
}

#[cfg(windows)]
fn set_embed_presentation(webview: &tauri::Webview, visible: bool) -> Result<(), String> {
    // Hiding or empty-clipping the host can stall native input even while its
    // controller is visible. Park it outside the parent's client area instead.
    webview.show().map_err(|error| error.to_string())?;
    set_embed_z_order(webview, visible)?;
    crate::modules::browser_automation::activity::presentation(&webview.clone().into(), visible);
    Ok(())
}

#[cfg(windows)]
pub fn refresh_webview_presentation(webview: &tauri::Webview) -> Result<(), String> {
    webview
        .with_webview(|platform| {
            let controller = platform.controller();
            if let Err(error) = unsafe { controller.NotifyParentWindowPositionChanged() } {
                log::warn!("could not refresh WebView2 presentation: {error}");
            }
        })
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
pub fn refresh_webview_presentation(_webview: &tauri::Webview) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
fn set_embed_presentation(webview: &tauri::Webview, visible: bool) -> Result<(), String> {
    if visible {
        webview.show().map_err(|error| error.to_string())
    } else {
        webview.hide().map_err(|error| error.to_string())
    }
}

/// The browser's window region: its client area minus every hole. A rounded
/// hole is cut as a rounded rectangle. GDI keeps that curve inside the true
/// circle, so no corner pixel the surface leaves unpainted opens, and it leaves
/// out the last column and row of the rectangle it is given, hence the extra
/// pixel.
#[cfg(windows)]
fn punched_region(width: i32, height: i32, holes: &[PunchHole]) -> Result<HRGN, String> {
    let full = unsafe { CreateRectRgn(0, 0, width, height) };
    if full.is_invalid() {
        return Err("failed to create the browser region".to_string());
    }
    for hole in holes {
        if hole.width <= 0 || hole.height <= 0 {
            continue;
        }
        let right = hole.x + hole.width;
        let bottom = hole.y + hole.height;
        let radius = hole.radius.min(hole.width / 2).min(hole.height / 2);
        let cut = if radius > 0 {
            unsafe {
                CreateRoundRectRgn(
                    hole.x,
                    hole.y,
                    right + 1,
                    bottom + 1,
                    radius * 2,
                    radius * 2,
                )
            }
        } else {
            unsafe { CreateRectRgn(hole.x, hole.y, right, bottom) }
        };
        let kind = if cut.is_invalid() {
            RGN_ERROR
        } else {
            let kind = unsafe { CombineRgn(Some(full), Some(full), Some(cut), RGN_DIFF) };
            let _ = unsafe { DeleteObject(cut.into()) };
            kind
        };
        if kind == RGN_ERROR {
            let _ = unsafe { DeleteObject(full.into()) };
            return Err("failed to compute browser punch-hole region".to_string());
        }
    }
    Ok(full)
}

/// Cuts the browser's host window around `holes`, or makes it whole again
/// when there are none.
#[cfg(windows)]
fn set_browser_region(
    hwnd: windows::Win32::Foundation::HWND,
    holes: &[PunchHole],
) -> Result<(), String> {
    let region = if holes.is_empty() {
        None
    } else {
        let mut client = RECT::default();
        unsafe { GetClientRect(hwnd, &mut client) }.map_err(|e| e.to_string())?;
        Some(punched_region(client.right, client.bottom, holes)?)
    };

    // SetWindowRgn returns nonzero on success and then takes ownership of
    // the region. On failure we still own it and must free it ourselves.
    // No redraw: the page and Anbo under a hole both draw through
    // DirectComposition, so the next composed frame shows the new clip
    // by itself. A redraw sends synchronous paint messages into the
    // browser's own process, and a hole then reached the screen two or
    // three frames after the toast it follows had moved.
    let ok = unsafe { SetWindowRgn(hwnd, region, false) };
    if ok == 0 {
        if let Some(r) = region {
            let _ = unsafe { DeleteObject(r.into()) };
        }
        return Err("SetWindowRgn rejected the browser punch-hole region".to_string());
    }
    Ok(())
}

/// Clips the embedded browser's window region around floating HTML surfaces.
/// Hole coordinates use physical pixels relative to the webview's origin. An
/// empty list restores the complete browser region. A sunk browser only keeps
/// them for its raise.
#[cfg(windows)]
async fn apply_punch_holes(
    webview: &tauri::Webview,
    holes: Vec<PunchHole>,
    layering: Arc<Mutex<Layering>>,
) -> Result<(), String> {
    layering
        .lock()
        .map_err(|_| "browser layering state is unavailable".to_string())?
        .holes = holes;
    // Await the webview-thread result on a tokio oneshot instead of blocking a
    // worker thread with a synchronous mpsc recv. This command runs per-frame
    // while a floating surface is dragged, so it must not stall the runtime.
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    webview
        .with_webview(move |platform| {
            let result = (|| {
                let controller = platform.controller();
                let mut hwnd = windows::Win32::Foundation::HWND::default();
                unsafe { controller.ParentWindow(&mut hwnd) }.map_err(|e| e.to_string())?;
                // The newest holes, whichever request stored them.
                let state = layering
                    .lock()
                    .map_err(|_| "browser layering state is unavailable".to_string())?;
                set_browser_region(hwnd, state.cut())
            })();
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    match tokio::time::timeout(std::time::Duration::from_secs(1), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("browser punch-hole channel closed".to_string()),
        Err(_) => Err("timed out applying browser punch-hole".to_string()),
    }
}

#[tauri::command]
pub async fn browser_embed_set_ui_overlay(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    active: bool,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let webview = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(());
        }
        let Some(webview) = app.get_webview(&embed_label(tab_id)) else {
            return Ok(());
        };
        webview
    };

    #[cfg(windows)]
    {
        let main_webview = app
            .get_webview(window.label())
            .ok_or_else(|| "main webview is unavailable".to_string())?;
        set_ui_overlay_z_order(&webview, &main_webview, active, tab_layering(tab_id))
    }

    #[cfg(not(windows))]
    {
        let _ = (webview, active);
        Ok(())
    }
}

#[tauri::command]
pub async fn browser_embed_set_punch_hole(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    holes: Vec<PunchHole>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    validate_punch_holes(&holes)?;
    let webview = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(());
        }
        let Some(webview) = app.get_webview(&embed_label(tab_id)) else {
            return Ok(());
        };
        webview
    };

    #[cfg(windows)]
    return apply_punch_holes(&webview, holes, tab_layering(tab_id)).await;

    #[cfg(not(windows))]
    {
        let _ = (webview, holes);
        Ok(())
    }
}

#[tauri::command]
pub async fn browser_embed_set_zoom(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    zoom: f64,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    ensure_current_instance(&instance_id)?;
    if !is_active(tab_id, &instance_id, Some(&owner_id)) {
        return Ok(());
    }
    let Some(webview) = app.get_webview(&embed_label(tab_id)) else {
        return Ok(());
    };
    // `set_zoom` scales the native WebView2 surface directly. Applying
    // `document.body.style.zoom` on top of it would compound the scale
    // (1.1 -> ~1.21x), so we rely on the native zoom alone.
    webview.set_zoom(zoom).map_err(|e| e.to_string())?;
    Ok(())
}

/// Emulate a device viewport, or clear the emulation when `width` is zero.
///
/// This overrides what the page believes it is being shown in rather than
/// resizing the native child. A site's own breakpoints, `matchMedia` and
/// `visualViewport` all follow the override, which is the whole point: a
/// letterboxed child window would look the same and prove nothing.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewportRequest {
    /// Zero clears the emulation and hands the page back its real size.
    width: u32,
    height: u32,
    scale: f64,
    mobile: bool,
    /// Shrinks the rendered result so a viewport wider than the pane is shown
    /// whole instead of cropped. 1.0 renders at full size.
    fit_scale: Option<f64>,
}

#[tauri::command]
pub async fn browser_embed_set_viewport(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    viewport: ViewportRequest,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let ViewportRequest {
        width,
        height,
        scale,
        mobile,
        fit_scale,
    } = viewport;
    let fit_scale = fit_scale.unwrap_or(1.0);
    if !(0.05..=1.0).contains(&fit_scale) {
        return Err("viewport fit is outside the supported range".to_string());
    }
    if width > 0 && (height == 0 || width > MAX_VIEWPORT_EDGE || height > MAX_VIEWPORT_EDGE) {
        return Err("viewport is outside the supported range".to_string());
    }
    if !(0.1..=4.0).contains(&scale) {
        return Err("viewport scale is outside the supported range".to_string());
    }
    let webview = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(());
        }
        let Some(webview) = app.get_webview(&embed_label(tab_id)) else {
            return Ok(());
        };
        webview
    };
    apply_viewport(&webview, width, height, scale, mobile, fit_scale).await
}

/// Widest viewport we will ask a page to lay out at. Well past any real device,
/// and low enough that a typo cannot ask WebView2 for a surface it will refuse.
const MAX_VIEWPORT_EDGE: u32 = 10_000;

#[cfg(windows)]
pub(crate) async fn apply_viewport(
    webview: &tauri::Webview,
    width: u32,
    height: u32,
    scale: f64,
    mobile: bool,
    fit_scale: f64,
) -> Result<(), String> {
    use crate::modules::browser_automation::cdp::call_devtools_protocol_method;
    const CDP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

    let (method, params) = if width == 0 {
        ("Emulation.clearDeviceMetricsOverride", "{}".to_string())
    } else {
        (
            "Emulation.setDeviceMetricsOverride",
            serde_json::json!({
                // Zoom divides the override, so the page ends up laying out at
                // `width / fit`. Pre-multiplying by the same factor lands it
                // back on exactly `width`: a full desktop layout, painted small
                // enough to be seen whole in a narrow pane.
                "width": ((width as f64) * fit_scale).round().max(1.0) as u32,
                "height": ((height as f64) * fit_scale).round().max(1.0) as u32,
                "deviceScaleFactor": scale,
                "mobile": mobile,
            })
            .to_string(),
        )
    };
    call_devtools_protocol_method(&webview.clone().into(), method, &params, CDP_TIMEOUT).await?;
    // WebView2's own zoom control fights the fit: a Ctrl+scroll or Ctrl+minus
    // rewrites the zoom this function just set, and nothing re-asserts it until
    // the next resize or navigation. Take the control away while emulating and
    // hand it back when the emulation is cleared.
    set_zoom_control(webview, width == 0);
    // WebView2 honours neither the metrics override's own `scale` field nor
    // Emulation.setPageScaleFactor; both were measured leaving cssVisualViewport
    // at scale 1. Native zoom is the one control that does shrink the painted
    // result, and because the override pins the layout width the page still
    // lays out as the device while being drawn small enough to be seen whole.
    let _ = webview.set_zoom(if width > 0 { fit_scale } else { 1.0 });
    // Touch has to follow the device, or a phone viewport keeps answering
    // hover-only media queries and sites serve their desktop behaviour anyway.
    let touch = serde_json::json!({
        "enabled": width > 0 && mobile,
        "maxTouchPoints": if mobile { 5 } else { 1 },
    })
    .to_string();
    let _ = call_devtools_protocol_method(
        &webview.clone().into(),
        "Emulation.setTouchEmulationEnabled",
        &touch,
        CDP_TIMEOUT,
    )
    .await;
    crate::modules::browser_automation::ref_context::note_layout_change(&webview.clone().into());
    Ok(())
}

/// Tabs whose built-in zoom is currently switched off.
#[cfg(windows)]
static ZOOM_DISABLED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

/// Enable or disable the browser's built-in Ctrl+scroll / Ctrl+/- zoom.
///
/// `with_webview` queues onto the main thread, and this runs on every re-fit,
/// which includes every settled resize. Repeating a setting that already holds
/// would put main-thread work on the path that once turned a workspace switch
/// into a whole-desktop stall, so only an actual change is worth dispatching.
#[cfg(windows)]
fn set_zoom_control(webview: &tauri::Webview, enabled: bool) {
    let label = webview.label().to_string();
    {
        let disabled = ZOOM_DISABLED.get_or_init(|| Mutex::new(HashSet::new()));
        let Ok(mut disabled) = disabled.lock() else {
            return;
        };
        let changed = if enabled {
            disabled.remove(&label)
        } else {
            disabled.insert(label)
        };
        if !changed {
            return;
        }
    }
    let _ = webview.with_webview(move |platform| {
        let controller = platform.controller();
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        let Ok(settings) = (unsafe { core.Settings() }) else {
            return;
        };
        // Losing this is a papercut, never a reason to refuse the emulation.
        let _ = unsafe { settings.SetIsZoomControlEnabled(enabled) };
    });
}

#[cfg(not(windows))]
pub(crate) async fn apply_viewport(
    _webview: &tauri::Webview,
    _width: u32,
    _height: u32,
    _scale: f64,
    _mobile: bool,
    _fit_scale: f64,
) -> Result<(), String> {
    Err("device emulation requires WebView2".to_string())
}

type PreparedEmbed = (
    Arc<Mutex<Option<PathBuf>>>,
    Arc<AtomicBool>,
    Arc<Mutex<Option<String>>>,
    Arc<AtomicIsize>,
);

/// Registry side of an update: reuse this tab's shared handles when they exist,
/// otherwise create them, and record the entry. Caller holds LIFECYCLE_LOCK.
fn prepare_active_embed(
    tab_id: i64,
    instance_id: &str,
    owner_id: &str,
    resolved_local_root: Option<PathBuf>,
) -> Result<PreparedEmbed, String> {
    let active = active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state is unavailable".to_string())?;
    if !active.contains_key(&tab_id) && active.len() >= MAX_ACTIVE_EMBEDS {
        return Err(format!(
            "resource_exhausted: {MAX_ACTIVE_EMBEDS} browser tabs are already open in Anbo; close some and retry"
        ));
    }
    let mine = |entry: &&ActiveEmbed| entry.instance_id == instance_id;
    let local_root = active
        .get(&tab_id)
        .filter(mine)
        .map(|entry| entry.local_root.clone())
        .unwrap_or_else(|| Arc::new(Mutex::new(None)));
    let loading = active
        .get(&tab_id)
        .filter(mine)
        .map(|entry| entry.loading.clone())
        .unwrap_or_else(|| Arc::new(AtomicBool::new(true)));
    let pending_url = active
        .get(&tab_id)
        .filter(mine)
        .map(|entry| entry.pending_url.clone())
        .unwrap_or_else(|| Arc::new(Mutex::new(None)));
    let navigation_generation = active
        .get(&tab_id)
        .filter(mine)
        .map(|entry| entry.navigation_generation.clone())
        .unwrap_or_else(|| Arc::new(AtomicU64::new(0)));
    let host_window = active
        .get(&tab_id)
        .filter(mine)
        .map(|entry| entry.host_window.clone())
        .unwrap_or_else(|| Arc::new(AtomicIsize::new(0)));
    let startup_reservation = active
        .get(&tab_id)
        .filter(mine)
        .and_then(|entry| entry.startup_reservation.clone());
    #[cfg(windows)]
    let network = active
        .get(&tab_id)
        .filter(mine)
        .map(|entry| entry.network.clone())
        .unwrap_or_default();
    // A pane that mounted again starts its browser on top and uncut. Whatever
    // the old one left sunk it can no longer undo: its calls stop counting
    // once this update records the new owner.
    #[cfg(windows)]
    let layering = active
        .get(&tab_id)
        .filter(mine)
        .filter(|entry| entry.owner_id == owner_id)
        .map(|entry| entry.layering.clone())
        .unwrap_or_default();
    // Release the registry before writing the local-file policy. Holding both
    // is the lock-order inversion that hung a local preview: the page-load
    // callback takes the policy lock first and the registry second. The caller
    // holds LIFECYCLE_LOCK, so re-taking the registry cannot interleave with
    // another prepare for this tab, and the policy is still written before the
    // entry becomes visible.
    drop(active);
    *local_root
        .lock()
        .map_err(|_| "browser local-file policy is unavailable".to_string())? = resolved_local_root;
    active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state is unavailable".to_string())?
        .insert(
            tab_id,
            ActiveEmbed {
                #[cfg(windows)]
                network,
                #[cfg(windows)]
                layering,
                instance_id: instance_id.to_string(),
                owner_id: owner_id.to_string(),
                local_root: local_root.clone(),
                loading: loading.clone(),
                pending_url: pending_url.clone(),
                navigation_generation,
                host_window: host_window.clone(),
                startup_reservation,
            },
        );
    Ok((local_root, loading, pending_url, host_window))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri exposes these as named invoke arguments.
pub async fn browser_embed_update(
    app: tauri::AppHandle,
    window: tauri::Window,
    registry: tauri::State<'_, WorkspaceRegistry>,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    url: String,
    workspace_root: Option<String>,
    workspace: Option<WorkspaceEnv>,
    bounds: EmbedBounds,
    visible: bool,
    effects_enabled: Option<bool>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    // Per tab, the way browser_embed_navigate and browser_embed_close already do
    // it, and always taken before LIFECYCLE_LOCK so the order stays consistent.
    let tab_lock = get_tab_lock(tab_id);
    let _tab_lock = tab_lock.lock().await;
    let label = embed_label(tab_id);

    let workspace = WorkspaceEnv::from_option(workspace);
    let resolved_local_root = resolve_local_root(&registry, workspace_root.as_deref(), &workspace)?;

    // LIFECYCLE_LOCK guards the registries and nothing else. It used to be held
    // across the main-thread round trips further down, which turned one busy
    // main thread into an app-wide stall: every browser and automation command
    // queues behind this single mutex. Switching workspace flips visibility on
    // every mounted pane at once, which is exactly when that convoy forms.
    // Scoped so the std MutexGuard is provably gone before any await below:
    // the command future has to stay Send.
    let prepared = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;

        if closed_embeds()
            .lock()
            .map(|closed| closed.contains(&(tab_id, instance_id.clone())))
            .unwrap_or(true)
        {
            return Ok(());
        }
        if released_owners()
            .lock()
            .map(|released| released.contains(&(tab_id, instance_id.clone(), owner_id.clone())))
            .unwrap_or(true)
        {
            return Ok(());
        }

        if !should_process_update(&bounds, visible) {
            None
        } else {
            Some(
                prepare_active_embed(tab_id, &instance_id, &owner_id, resolved_local_root)
                    .inspect_err(|error| note_spawn_failure(tab_id, error))?,
            )
        }
    };

    let Some((local_root, loading, pending_url, host_window)) = prepared else {
        if is_active(tab_id, &instance_id, Some(&owner_id)) {
            if let Some(webview) = app.get_webview(&label) {
                set_embed_presentation(&webview, false)?;
            }
        }
        return Ok(());
    };
    crate::modules::browser_automation::activity::set_enabled(
        &app,
        tab_id,
        effects_enabled.unwrap_or(true),
    );

    let target = if url.is_empty() {
        None
    } else {
        let root = local_root
            .lock()
            .map_err(|_| "browser local-file policy is unavailable".to_string())?;
        Some(parse_pane_url(&url, root.as_deref())?)
    };

    let (position, size) = physical_rect(&bounds)?;
    #[cfg(windows)]
    let position = if visible {
        position
    } else {
        let (x, y) = super::presentation::background_origin(size.width);
        PhysicalPosition::new(x, y)
    };
    if let Some(webview) = app.get_webview(&label) {
        webview
            .set_bounds(Rect {
                position: position.into(),
                size: size.into(),
            })
            .map_err(|error| error.to_string())?;
        set_embed_presentation(&webview, visible)?;
        return Ok(());
    }

    let Some(target) = target else {
        return Ok(());
    };
    loading.store(true, Ordering::Release);
    *pending_url
        .lock()
        .map_err(|_| "browser navigation state is unavailable".to_string())? =
        Some(target.to_string());
    let result = spawn_browser_child(
        &window,
        tab_id,
        target,
        position,
        size,
        visible,
        local_root,
        host_window,
    )
    .await;
    match &result {
        Ok(()) => clear_spawn_failure(tab_id),
        Err(error) => {
            note_spawn_failure(tab_id, error);
            loading.store(false, Ordering::Release);
            if let Ok(mut pending) = pending_url.lock() {
                *pending = None;
            }
        }
    }
    result
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri exposes these as named invoke arguments.
pub async fn browser_embed_navigate(
    app: tauri::AppHandle,
    window: tauri::Window,
    registry: tauri::State<'_, WorkspaceRegistry>,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    url: String,
    workspace_root: Option<String>,
    workspace: Option<WorkspaceEnv>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let tab_lock = get_tab_lock(tab_id);
    let _tab_lock = tab_lock.lock().await;
    let workspace = WorkspaceEnv::from_option(workspace);
    let resolved_local_root = resolve_local_root(&registry, workspace_root.as_deref(), &workspace)?;
    let (webview, local_root) = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(());
        }
        let local_root = active_embeds()
            .lock()
            .map_err(|_| "browser lifecycle state is unavailable".to_string())?
            .get(&tab_id)
            .map(|entry| entry.local_root.clone())
            .ok_or_else(|| "browser lifecycle state is unavailable".to_string())?;
        *local_root
            .lock()
            .map_err(|_| "browser local-file policy is unavailable".to_string())? =
            resolved_local_root;
        (app.get_webview(&embed_label(tab_id)), local_root)
    };
    let target = {
        let root = local_root
            .lock()
            .map_err(|_| "browser local-file policy is unavailable".to_string())?;
        parse_pane_url(&url, root.as_deref())?
    };
    if let Some(webview) = webview {
        set_active_loading(tab_id, true);
        set_active_pending_url(tab_id, Some(target.to_string()));
        if let Err(error) = webview.navigate(target) {
            set_active_loading(tab_id, false);
            set_active_pending_url(tab_id, None);
            return Err(error.to_string());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_embed_dispatch(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    action: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let tab_lock = get_tab_lock(tab_id);
    let _tab_lock = tab_lock.lock().await;
    let webview = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(());
        }
        app.get_webview(&embed_label(tab_id))
    };
    let Some(webview) = webview else {
        return Ok(());
    };
    if action == "reload" {
        set_active_loading(tab_id, true);
        set_active_pending_url(
            tab_id,
            webview.url().ok().map(|current| current.to_string()),
        );
        if let Err(error) = webview.reload() {
            set_active_loading(tab_id, false);
            return Err(error.to_string());
        }
        return Ok(());
    }
    let script = match action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "stop" => "window.stop()",
        other => return Err(format!("unknown browser action: {other}")),
    };
    if action == "stop" {
        set_active_loading(tab_id, false);
    } else {
        set_active_loading(tab_id, true);
    }
    if let Err(error) = webview.eval(script) {
        set_active_loading(tab_id, false);
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_embed_url(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
) -> Result<Option<String>, String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    ensure_current_instance(&instance_id)?;
    if !is_active(tab_id, &instance_id, Some(&owner_id)) {
        return Ok(None);
    }
    app.get_webview(&embed_label(tab_id))
        .map(|webview| webview.url().map(|url| url.to_string()))
        .transpose()
        .map_err(|error| error.to_string())
}

/// Puts the keyboard into the tab's page, for a user who answered an ask from
/// it: their press on the answer took the keyboard into the shell's document
/// (round 157). WebView2 then says that the page took the focus, as it does
/// for their own click into it. False when the page is not this pane's.
#[tauri::command]
pub async fn browser_embed_focus(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
) -> Result<bool, String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let webview = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(false);
        }
        app.get_webview(&embed_label(tab_id))
    };
    let Some(webview) = webview else {
        return Ok(false);
    };
    webview.set_focus().map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn browser_embed_insert_text(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
    text: String,
) -> Result<bool, String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    validate_voice_text(&text)?;
    let tab_lock = get_tab_lock(tab_id);
    let _tab_lock = tab_lock.lock().await;
    let webview = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(false);
        }
        app.get_webview(&embed_label(tab_id))
    };
    let Some(webview) = webview else {
        return Ok(false);
    };

    #[cfg(windows)]
    {
        let focused = crate::modules::browser_automation::cdp::execute_script_with_timeout(
            &webview.clone().into(),
            include_str!("focusedInput.js"),
            std::time::Duration::from_secs(2),
        )
        .await?;
        let focused = serde_json::from_str::<String>(&focused).unwrap_or_default();
        match focused.as_str() {
            "password" => {
                return Err("AnboVoice does not insert text into password fields".to_string())
            }
            "editable" => {}
            "frame" => return Ok(false),
            _ => return Ok(false),
        }
        webview.set_focus().map_err(|error| error.to_string())?;
        let params = serde_json::json!({ "text": text }).to_string();
        crate::modules::browser_automation::cdp::call_devtools_protocol_method(
            &webview.clone().into(),
            "Input.insertText",
            &params,
            std::time::Duration::from_secs(2),
        )
        .await?;
        Ok(true)
    }

    #[cfg(not(windows))]
    {
        let text = serde_json::to_string(&text).map_err(|error| error.to_string())?;
        let script = format!(
            r#"(() => {{
                const el = document.activeElement;
                if (!el || (el instanceof HTMLInputElement && el.type === "password")) return;
                const text = {text};
                if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {{
                    const start = el.selectionStart ?? el.value.length;
                    const end = el.selectionEnd ?? start;
                    el.setRangeText(text, start, end, "end");
                    el.dispatchEvent(new InputEvent("input", {{ bubbles: true, data: text, inputType: "insertText" }}));
                }} else if (el.isContentEditable) {{
                    document.execCommand("insertText", false, text);
                }}
            }})()"#
        );
        webview.eval(&script).map_err(|error| error.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
pub async fn browser_embed_snapshot(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
) -> Result<Option<String>, String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        if !is_active(tab_id, &instance_id, Some(&owner_id)) {
            return Ok(None);
        }
    }
    let Some(webview) = app.get_webview(&embed_label(tab_id)) else {
        return Ok(None);
    };

    #[cfg(windows)]
    return capture_preview(webview).await.map(Some);

    #[cfg(not(windows))]
    {
        let _ = webview;
        Ok(None)
    }
}

#[tauri::command]
pub async fn browser_embed_suspend_all_presentations(
    app: tauri::AppHandle,
    window: tauri::Window,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let tab_ids = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        active_embeds()
            .lock()
            .map_err(|_| "browser lifecycle state is unavailable".to_string())?
            .keys()
            .copied()
            .collect::<Vec<_>>()
    };
    for tab_id in tab_ids {
        let tab_lock = get_tab_lock(tab_id);
        let _tab_lock = tab_lock.lock().await;
        if let Some(webview) = app.get_webview(&embed_label(tab_id)) {
            if let Err(error) = set_embed_presentation(&webview, false) {
                log::error!("failed to suspend browser presentation {tab_id}: {error}");
                return Err(error);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_embed_release(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
    owner_id: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    validate_token(&owner_id)?;
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    ensure_current_instance(&instance_id)?;
    let mut released = released_owners()
        .lock()
        .map_err(|_| "browser owner state is unavailable".to_string())?;
    bounded_insert(
        &mut released,
        (tab_id, instance_id.clone(), owner_id.clone()),
        MAX_RELEASED_OWNERS,
    );
    drop(released);
    if is_active(tab_id, &instance_id, Some(&owner_id)) {
        if let Some(webview) = app.get_webview(&embed_label(tab_id)) {
            let _ = webview.hide();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_embed_begin_session(
    app: tauri::AppHandle,
    window: tauri::Window,
    instance_id: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_token(&instance_id)?;
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    let is_new_session;
    {
        let mut current = current_instance()
            .lock()
            .map_err(|_| "browser renderer state is unavailable".to_string())?;
        is_new_session = current.as_deref() != Some(&instance_id);
        *current = Some(instance_id.clone());
    }

    let stale_tabs = active_embeds()
        .lock()
        .map_err(|_| "browser lifecycle state is unavailable".to_string())?
        .iter()
        .filter(|(_, entry)| entry.instance_id != instance_id)
        .map(|(tab_id, _)| *tab_id)
        .collect::<Vec<_>>();
    for tab_id in stale_tabs {
        if let Some(webview) = app.get_webview(&embed_label(tab_id)) {
            let _ = webview.hide();
            // One that fails to close must not leave the old page's other tabs
            // open and tracked.
            if let Err(error) = webview.close() {
                log::warn!("could not close the old page's browser tab {tab_id}: {error}");
            }
            #[cfg(windows)]
            super::host::note_leaving();
        }
        active_embeds()
            .lock()
            .map_err(|_| "browser lifecycle state is unavailable".to_string())?
            .remove(&tab_id);
        crate::modules::browser_automation::download::remove_tab(tab_id);
        crate::modules::browser_automation::snapshot::remove_generation(tab_id);
        crate::modules::browser_automation::activity::remove(tab_id);
        crate::modules::browser_automation::design::remove(tab_id);
        super::new_tab::remove(tab_id);
        clear_spawn_failure(tab_id);
        remove_tab_lock(tab_id);
    }
    if is_new_session {
        closed_embeds()
            .lock()
            .map_err(|_| "browser close state is unavailable".to_string())?
            .clear();
        released_owners()
            .lock()
            .map_err(|_| "browser owner state is unavailable".to_string())?
            .clear();
        crate::modules::browser_external::forget_bindings(&app);
    }
    Ok(())
}

/// Wait for a browser child's host window to actually disappear.
///
/// `Webview::close()` returns as soon as the destroy is queued on the event
/// loop and drops the label from the manager immediately, so its `Ok` says
/// nothing about the child. The window handle does.
#[cfg(windows)]
async fn child_window_destroyed(raw_hwnd: isize, budget: std::time::Duration) -> bool {
    if raw_hwnd == 0 {
        // Never observed a handle, so nothing can be claimed either way.
        return false;
    }
    let deadline = tokio::time::Instant::now() + budget;
    loop {
        // Rebuilt per poll on purpose: a raw HWND is not Send and must never be
        // held across the await below.
        let alive = {
            let hwnd = windows::Win32::Foundation::HWND(raw_hwnd as *mut std::ffi::c_void);
            unsafe { IsWindow(Some(hwnd)) }.as_bool()
        };
        if !alive {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
}

#[cfg(not(windows))]
async fn child_window_destroyed(_raw_hwnd: isize, _budget: std::time::Duration) -> bool {
    true
}

/// Destroy a stranded child window directly.
///
/// Once `Webview::close()` has run, the label is gone from the Tauri manager and
/// no handle in the app can reach that child again. The window handle recorded
/// at spawn is the only remaining way to reach it, and `DestroyWindow` has to
/// run on the thread that owns the window, which is the main thread.
#[cfg(windows)]
fn mark_child_window(raw_hwnd: isize, owner: &Arc<AtomicIsize>) {
    // Properties disappear when Windows destroys the HWND. Keep the Arc alive
    // through close so its address cannot be reused while fallback is queued.
    let hwnd = windows::Win32::Foundation::HWND(raw_hwnd as *mut std::ffi::c_void);
    let marker = windows::Win32::Foundation::HANDLE(Arc::as_ptr(owner) as *mut std::ffi::c_void);
    if let Err(error) = unsafe {
        SetPropW(
            hwnd,
            windows::core::w!("Anbo.BrowserChildOwner"),
            Some(marker),
        )
    } {
        log::warn!("browser child ownership marker unavailable: {error}");
    }
}

#[cfg(windows)]
async fn force_destroy_child(
    app: &tauri::AppHandle,
    raw_hwnd: isize,
    owner: Option<Arc<AtomicIsize>>,
) -> bool {
    if raw_hwnd == 0 {
        return false;
    }
    let Some(owner) = owner else {
        return false;
    };
    let requested = app
        .run_on_main_thread(move || {
            let hwnd = windows::Win32::Foundation::HWND(raw_hwnd as *mut std::ffi::c_void);
            let marker = unsafe { GetPropW(hwnd, windows::core::w!("Anbo.BrowserChildOwner")) };
            if marker.0 == Arc::as_ptr(&owner) as *mut std::ffi::c_void
                && unsafe { IsWindow(Some(hwnd)) }.as_bool()
            {
                let _ = unsafe { DestroyWindow(hwnd) };
            }
        })
        .is_ok();
    if !requested {
        return false;
    }
    child_window_destroyed(raw_hwnd, std::time::Duration::from_secs(2)).await
}

#[cfg(not(windows))]
async fn force_destroy_child(
    _app: &tauri::AppHandle,
    _raw_hwnd: isize,
    _owner: Option<Arc<AtomicIsize>>,
) -> bool {
    true
}

fn child_is_absent(has_webview: bool, recorded_window: Option<isize>) -> bool {
    !has_webview && recorded_window.is_none()
}

/// A recorded tab with no webview under its label and no window handle: its
/// start was refused or never ran, and the tab's lock keeps one from running
/// during a close. Waiting on nothing kept such an entry forever, counted
/// toward the embed limit until every new tab was refused.
fn nothing_to_close(has_webview: bool, raw_window: isize) -> bool {
    !has_webview && raw_window == 0
}

/// How a tab's page ends. A closed tab is gone for good, so no late update
/// may start its page again. A suspended one stays in its paused space, and
/// the pane that shows it next starts the page again; only the pane that
/// showed it until now is shut out.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum EmbedEnd {
    Close,
    Suspend,
}

/// What an end leaves behind, before the page is gone: a close remembers the
/// tab and forgets its owners, a suspend only lets go of the owner that showed
/// the page, so its late updates cannot bring the page back.
fn record_embed_end(
    end: EmbedEnd,
    key: EmbedKey,
    owner: Option<String>,
    closed: &mut HashSet<EmbedKey>,
    released: &mut HashSet<(i64, String, String)>,
) {
    match end {
        EmbedEnd::Close => {
            let tab_id = key.0;
            bounded_insert(closed, key, MAX_CLOSED_EMBEDS);
            released.retain(|(id, _, _)| *id != tab_id);
        }
        EmbedEnd::Suspend => {
            if let Some(owner) = owner {
                bounded_insert(released, (key.0, key.1, owner), MAX_RELEASED_OWNERS);
            }
        }
    }
}

async fn close_embed_locked(
    app: &tauri::AppHandle,
    tab_id: i64,
    instance_id: &str,
    end: EmbedEnd,
) -> Result<bool, String> {
    let host_window = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(instance_id)?;
        let mut closed = closed_embeds()
            .lock()
            .map_err(|_| "browser close state is unavailable".to_string())?;
        let mut released = released_owners()
            .lock()
            .map_err(|_| "browser owner state is unavailable".to_string())?;
        let active = active_embeds()
            .lock()
            .map_err(|_| "browser lifecycle state is unavailable".to_string())?;
        let entry = active.get(&tab_id);
        record_embed_end(
            end,
            (tab_id, instance_id.to_string()),
            entry.map(|entry| entry.owner_id.clone()),
            &mut closed,
            &mut released,
        );
        entry.map(|entry| entry.host_window.clone())
    };
    let webview = app.get_webview(&embed_label(tab_id));
    let recorded = host_window.as_ref().map(|h| h.load(Ordering::Acquire));
    let existed = !child_is_absent(webview.is_some(), recorded);
    let outcome = async {
        if !existed {
            return Ok(());
        }
        let mut raw = recorded.unwrap_or(0);
        #[cfg(windows)]
        if raw == 0 {
            if let Some(webview) = &webview {
                raw = webview_parent_hwnd(webview)?;
                if let Some(handle) = &host_window {
                    mark_child_window(raw, handle);
                    handle.store(raw, Ordering::Release);
                }
            }
        }
        #[cfg(not(windows))]
        let _ = &mut raw;
        if nothing_to_close(webview.is_some(), raw) {
            log::info!("browser embed {tab_id} never got a window; forgot it");
            return Ok(());
        }
        // The last tab going before the warm host was there shut the WebView2
        // browser down (the warm host is made 2 s after a tab, and on a busy
        // machine its making takes seconds), and the next tab waited for a cold
        // browser: on a freshly started prod under a full load the third or
        // fourth tab did not become ready in its 10 s, each time right after a
        // second "browser host ... now terminates with Anbo" line (round 104:
        // 0.39.2 two starts of two, the 0.39.3 candidate one of two). The warm
        // host joins the browser first now, so the browser stays.
        #[cfg(windows)]
        if let Some(webview) = &webview {
            let open: Vec<i64> = active_embeds()
                .lock()
                .map(|active| active.keys().copied().collect())
                .unwrap_or_default();
            if leaves_browser_empty(app.get_webview(WARM_HOST_LABEL).is_some(), open, tab_id) {
                keep_host_warm(&webview.window());
            }
        }
        if let Some(webview) = webview {
            #[cfg(windows)]
            if !hear_page_out(&webview).await && page_is_gone(tab_id) {
                give_gone_tab_a_page(&webview, tab_id).await;
            }
            webview.close().map_err(|error| error.to_string())?;
        }
        // The host ends the tab's process next; on a busy machine that one
        // cannot leave by itself (R98-1, host.rs).
        #[cfg(windows)]
        super::host::note_leaving();
        if child_window_destroyed(raw, std::time::Duration::from_secs(3)).await
            || force_destroy_child(app, raw, host_window.clone()).await
        {
            Ok(())
        } else {
            Err(format!(
                "browser embed {tab_id} close did not destroy its window in time"
            ))
        }
    }
    .await;

    {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(instance_id)?;
        if outcome.is_ok() {
            active_embeds()
                .lock()
                .map_err(|_| "browser lifecycle state is unavailable".to_string())?
                .remove(&tab_id);
        } else if end == EmbedEnd::Close {
            if let Ok(mut closed) = closed_embeds().lock() {
                closed.remove(&(tab_id, instance_id.to_string()));
            }
        }
    }
    if outcome.is_ok() {
        crate::modules::browser_automation::download::remove_tab(tab_id);
        crate::modules::browser_automation::snapshot::remove_generation(tab_id);
        crate::modules::browser_automation::activity::remove(tab_id);
        crate::modules::browser_automation::design::remove(tab_id);
        super::new_tab::remove(tab_id);
        clear_spawn_failure(tab_id);
        #[cfg(windows)]
        note_page_back(tab_id);
    }
    outcome.map(|()| existed)
}

/// Receives all browser tabs across every workspace, with the allocator high-water mark.
#[tauri::command]
pub async fn browser_embed_reconcile(
    app: tauri::AppHandle,
    window: tauri::Window,
    instance_id: String,
    live_tab_ids: Vec<i64>,
    max_tab_id: i64,
) -> Result<usize, String> {
    ensure_main_window(&window)?;
    validate_token(&instance_id)?;
    let strays: Vec<i64> = {
        let _lifecycle = LIFECYCLE_LOCK.lock().await;
        ensure_current_instance(&instance_id)?;
        let live: HashSet<i64> = live_tab_ids.into_iter().collect();
        let closed = closed_embeds()
            .lock()
            .map_err(|_| "browser close state is unavailable".to_string())?;
        let active = active_embeds()
            .lock()
            .map_err(|_| "browser lifecycle state is unavailable".to_string())?;
        let mut candidates: HashSet<i64> = app
            .webviews()
            .keys()
            .filter_map(|label| parse_embed_label(label))
            .collect();
        candidates.extend(active.keys().copied());
        candidates
            .into_iter()
            .filter(|tab_id| {
                *tab_id <= max_tab_id
                    && !live.contains(tab_id)
                    && !closed.contains(&(*tab_id, instance_id.clone()))
            })
            .collect()
    };

    let mut reaped = 0;
    for tab_id in strays {
        let tab_lock = get_tab_lock(tab_id);
        let _tab_lock = tab_lock.lock().await;
        // Re-read current ownership and handle after queueing behind close/update.
        match close_embed_locked(&app, tab_id, &instance_id, EmbedEnd::Close).await {
            Ok(true) => {
                reaped += 1;
                log::info!("reconciled stray browser embed {tab_id}");
            }
            Ok(false) => {}
            Err(error) if first_reconcile_failure(tab_id) => {
                log::warn!("could not reconcile browser embed {tab_id}: {error}")
            }
            Err(error) => log::debug!("could not reconcile browser embed {tab_id} again: {error}"),
        }
    }
    Ok(reaped)
}

#[tauri::command]
pub async fn browser_embed_close(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    let tab_lock = get_tab_lock(tab_id);
    let result = {
        let _tab_lock = tab_lock.lock().await;
        close_embed_locked(&app, tab_id, &instance_id, EmbedEnd::Close).await
    };
    remove_tab_lock(tab_id);
    // The warm host's five minutes start when the last tab goes.
    #[cfg(windows)]
    note_tab_seen();
    result.map(|_| ())
}

/// Ends the page of a tab whose space was paused. The tab stays, cold, and
/// its page starts again once a pane shows it or a browser tool wakes it.
#[tauri::command]
pub async fn browser_embed_suspend(
    app: tauri::AppHandle,
    window: tauri::Window,
    tab_id: i64,
    instance_id: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    validate_tab_id(tab_id)?;
    validate_token(&instance_id)?;
    let tab_lock = get_tab_lock(tab_id);
    let result = {
        let _tab_lock = tab_lock.lock().await;
        close_embed_locked(&app, tab_id, &instance_id, EmbedEnd::Suspend).await
    };
    remove_tab_lock(tab_id);
    #[cfg(windows)]
    note_tab_seen();
    match &result {
        Ok(true) => log::info!("browser embed {tab_id} suspended with its paused space"),
        Ok(false) => {}
        Err(error) => log::warn!("could not suspend browser embed {tab_id}: {error}"),
    }
    result.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::{
        bounded_insert, browser_child_transparent, navigation_allowed, parse_pane_url,
        physical_rect, should_process_update, validate_punch_holes, validate_voice_text,
        EmbedBounds, PunchHole, MAX_PUNCH_HOLES, MAX_VOICE_TEXT_BYTES, PUNCH_HOLE_LIMIT,
    };
    use std::collections::HashSet;
    use url::Url;

    #[test]
    fn the_last_tab_going_before_the_warm_host_would_end_the_browser() {
        // Round 104: a freshly started prod under a full load; tabs open and
        // close one after another before the warm host is there.
        assert!(super::leaves_browser_empty(false, [6], 6));
        assert!(super::leaves_browser_empty(false, [], 6));
        // Another tab, or the warm host, keeps the browser.
        assert!(!super::leaves_browser_empty(false, [6, 7], 6));
        assert!(!super::leaves_browser_empty(true, [6], 6));
    }

    #[test]
    fn a_warm_host_that_another_call_is_making_is_no_failure() {
        // The words prod logged at WARN from a fresh start under a full load.
        let coming = tauri::Error::WebviewLabelAlreadyExists("browser-host-warm".into());
        assert_eq!(
            coming.to_string(),
            "a webview with label `browser-host-warm` already exists"
        );
        assert!(super::warm_host_already_coming(&coming));
        assert!(!super::warm_host_already_coming(
            &tauri::Error::WebviewNotFound
        ));
    }

    #[test]
    fn the_warm_host_waits_its_whole_idle_time_after_the_last_tab() {
        // Round 65: idle minutes counted at 60 s looks missed a tab opened and
        // closed in between, and the warm host went 165 s after that tab.
        use std::time::{Duration, Instant};
        let idle = Duration::from_secs(300);
        let closed = Instant::now();
        assert!(!super::warm_host_expired(
            Some(closed),
            closed + Duration::from_secs(165),
            false,
            idle
        ));
        assert!(!super::warm_host_expired(
            Some(closed),
            closed + Duration::from_secs(299),
            false,
            idle
        ));
        assert!(super::warm_host_expired(
            Some(closed),
            closed + idle,
            false,
            idle
        ));
        // Never while a tab is open, however long ago the last close was.
        assert!(!super::warm_host_expired(
            Some(closed),
            closed + Duration::from_secs(3_600),
            true,
            idle
        ));
        // A host warmed before any tab was recorded goes at the first idle look.
        assert!(super::warm_host_expired(None, closed, false, idle));
    }

    #[test]
    fn a_reconciled_child_is_absent_but_a_missing_handle_is_not_proof() {
        assert!(super::child_is_absent(false, None));
        assert!(!super::child_is_absent(false, Some(0)));
        assert!(!super::child_is_absent(false, Some(123)));
        assert!(!super::child_is_absent(true, None));
    }

    #[test]
    fn a_suspended_page_lets_only_its_last_pane_go() {
        // A paused space keeps its tab: the pane that showed the page may not
        // start it again with a late update, the next pane must.
        let mut closed = HashSet::new();
        let mut released = HashSet::new();
        released.insert((7, "inst".to_string(), "older".to_string()));
        super::record_embed_end(
            super::EmbedEnd::Suspend,
            (7, "inst".to_string()),
            Some("shown".to_string()),
            &mut closed,
            &mut released,
        );
        assert!(closed.is_empty());
        assert!(released.contains(&(7, "inst".to_string(), "shown".to_string())));
        assert!(released.contains(&(7, "inst".to_string(), "older".to_string())));

        // Without a page there is no owner to shut out.
        super::record_embed_end(
            super::EmbedEnd::Suspend,
            (8, "inst".to_string()),
            None,
            &mut closed,
            &mut released,
        );
        assert!(closed.is_empty());
        assert_eq!(released.len(), 2);
    }

    #[test]
    fn a_closed_tab_is_remembered_and_its_owners_forgotten() {
        let mut closed = HashSet::new();
        let mut released = HashSet::new();
        released.insert((7, "inst".to_string(), "older".to_string()));
        released.insert((9, "inst".to_string(), "other".to_string()));
        super::record_embed_end(
            super::EmbedEnd::Close,
            (7, "inst".to_string()),
            Some("shown".to_string()),
            &mut closed,
            &mut released,
        );
        assert!(closed.contains(&(7, "inst".to_string())));
        assert_eq!(
            released,
            HashSet::from([(9, "inst".to_string(), "other".to_string())])
        );
    }

    #[test]
    fn a_close_forgets_a_tab_whose_browser_never_started() {
        // A start the resource guard refused left no webview and no handle,
        // and every close of it failed until 256 such tabs blocked every open.
        assert!(super::nothing_to_close(false, 0));
        assert!(!super::nothing_to_close(true, 0));
        assert!(!super::nothing_to_close(false, 123));
        assert!(!super::nothing_to_close(true, 123));
    }

    static SPAWN_FAILURE_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn a_failed_start_keeps_its_reason_until_the_tab_starts_or_closes() {
        let _serial = SPAWN_FAILURE_TEST.lock().unwrap_or_else(|e| e.into_inner());
        let id = 991_350;
        assert_eq!(super::spawn_failure(id), None);
        super::note_spawn_failure(id, "resource_exhausted: not enough memory");
        assert_eq!(
            super::spawn_failure(id).as_deref(),
            Some("resource_exhausted: not enough memory")
        );
        super::note_spawn_failure(id, "the browser could not start");
        assert_eq!(
            super::spawn_failure(id).as_deref(),
            Some("the browser could not start")
        );
        super::clear_spawn_failure(id);
        assert_eq!(super::spawn_failure(id), None);
    }

    #[test]
    fn failed_start_reasons_stay_bounded() {
        let _serial = SPAWN_FAILURE_TEST.lock().unwrap_or_else(|e| e.into_inner());
        let ids = 992_000..992_000 + super::MAX_ACTIVE_EMBEDS as i64 + 10;
        for id in ids.clone() {
            super::note_spawn_failure(id, "resource_exhausted");
        }
        assert!(super::spawn_failures().lock().unwrap().len() <= super::MAX_ACTIVE_EMBEDS);
        for id in ids {
            super::clear_spawn_failure(id);
        }
    }

    #[test]
    fn a_stuck_stray_is_warned_about_once() {
        let id = 991_351;
        assert!(super::first_reconcile_failure(id));
        assert!(!super::first_reconcile_failure(id));
        assert!(!super::first_reconcile_failure(id));
    }

    #[test]
    fn renderer_owner_transfer_retains_live_native_handles_and_loading_state() {
        use std::sync::{atomic::Ordering, Arc};
        let id = 991_340;
        let first = super::prepare_active_embed(id, "same-instance", "old-owner", None).unwrap();
        first.1.store(false, Ordering::Release);
        first.3.store(123, Ordering::Release);
        *first.2.lock().unwrap() = Some("https://example.test/pending".into());
        let next = super::prepare_active_embed(id, "same-instance", "new-owner", None).unwrap();
        assert!(Arc::ptr_eq(&first.1, &next.1));
        assert!(Arc::ptr_eq(&first.2, &next.2));
        assert!(Arc::ptr_eq(&first.3, &next.3));
        assert!(!next.1.load(Ordering::Acquire));
        assert_eq!(next.3.load(Ordering::Acquire), 123);
        let fresh = super::prepare_active_embed(id, "new-instance", "new-owner", None).unwrap();
        assert!(!Arc::ptr_eq(&first.3, &fresh.3));
        super::active_embeds().lock().unwrap().remove(&id);
    }

    #[cfg(windows)]
    #[test]
    fn a_new_owner_starts_its_browser_on_top_and_uncut() {
        use std::sync::Arc;
        let id = 991_341;
        super::prepare_active_embed(id, "same-instance", "old-owner", None).unwrap();
        let old = super::tab_layering(id);
        old.lock().unwrap().sunk_below = Some(42);
        super::prepare_active_embed(id, "same-instance", "old-owner", None).unwrap();
        assert!(Arc::ptr_eq(&old, &super::tab_layering(id)));
        super::prepare_active_embed(id, "same-instance", "new-owner", None).unwrap();
        let new = super::tab_layering(id);
        assert!(!Arc::ptr_eq(&old, &new));
        assert!(new.lock().unwrap().sunk_below.is_none());
        super::active_embeds().lock().unwrap().remove(&id);
    }

    /// The two lock-order tests below deliberately hold one of the real locks,
    /// so they must not observe each other.
    static LOCK_ORDER_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Regression: an embed update used to keep the registry locked while it
    /// waited for `local_root`, which deadlocked against a page-load callback
    /// that held `local_root` and wanted the registry. Bounded, so a
    /// reintroduced inversion fails the test instead of hanging the runner.
    #[test]
    fn an_embed_update_never_holds_the_registry_while_waiting_for_local_root() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        let _serial = LOCK_ORDER_TEST.lock().unwrap_or_else(|e| e.into_inner());
        let id = 991_342;
        let prepared = super::prepare_active_embed(id, "iso", "owner", None).unwrap();
        let local_root = prepared.0.clone();
        // Stands in for a page-load callback sitting inside the policy lock.
        let held = local_root.lock().unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _ = started_tx.send(());
            let outcome = super::prepare_active_embed(id, "iso", "next-owner", None);
            let _ = done_tx.send(outcome.is_ok());
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        std::thread::sleep(Duration::from_millis(100));

        let mut registry_free = false;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if super::active_embeds().try_lock().is_ok() {
                registry_free = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let finished_early = done_rx.try_recv().is_ok();
        // Release before asserting so a regression fails this test alone rather
        // than poisoning the shared locks for every other test in the binary.
        drop(held);
        assert!(
            registry_free,
            "the embed update held the registry while waiting for local_root"
        );
        assert!(
            !finished_early,
            "the update finished early, so it never waited on the policy lock"
        );
        assert!(done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the update finished once the policy lock was released"));
        worker.join().unwrap();
        super::active_embeds().lock().unwrap().remove(&id);
    }

    /// Regression for the other half of the cycle: the page-load lookup must
    /// drop the policy guard before it asks the registry for the owner.
    #[test]
    fn the_page_load_lookup_releases_the_policy_lock_before_the_registry() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        let _serial = LOCK_ORDER_TEST.lock().unwrap_or_else(|e| e.into_inner());
        let id = 991_343;
        let prepared = super::prepare_active_embed(id, "iso", "owner", None).unwrap();
        let local_root = prepared.0.clone();
        // Stands in for an embed update sitting inside the registry.
        let held = super::active_embeds().lock().unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let probe_root = local_root.clone();
        let worker = std::thread::spawn(move || {
            let url = Url::parse("https://example.test/page").unwrap();
            let _ = started_tx.send(());
            let _ = done_tx.send(super::page_load_owner(&probe_root, &url, None, id));
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        std::thread::sleep(Duration::from_millis(100));

        let mut policy_free = false;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if local_root.try_lock().is_ok() {
                policy_free = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let finished_early = done_rx.try_recv().is_ok();
        // Release before asserting, same reason as the test above.
        drop(held);
        assert!(
            policy_free,
            "the page-load lookup held local_root while waiting for the registry"
        );
        assert!(
            !finished_early,
            "the lookup finished early, so it never waited on the registry"
        );
        let owner = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the lookup finished once the registry was released");
        assert_eq!(owner.as_deref(), Some("owner"));
        worker.join().unwrap();
        super::active_embeds().lock().unwrap().remove(&id);
    }

    #[test]
    fn accepts_http_and_https_urls() {
        assert!(parse_pane_url("http://localhost:3000", None).is_ok());
        assert!(parse_pane_url("https://example.com/path", None).is_ok());
    }

    #[test]
    fn native_browser_transparency_is_linux_only() {
        assert_eq!(browser_child_transparent(), cfg!(target_os = "linux"));
    }

    #[test]
    fn bounded_lifecycle_set_never_exceeds_its_limit() {
        let mut values = HashSet::new();
        bounded_insert(&mut values, 1, 2);
        bounded_insert(&mut values, 2, 2);
        bounded_insert(&mut values, 3, 2);
        assert_eq!(values.len(), 2);
        assert!(values.contains(&3));
    }

    #[test]
    fn voice_text_validation_is_bounded_and_rejects_null_bytes() {
        assert!(validate_voice_text("open ANBO.md").is_ok());
        assert!(validate_voice_text("   ").is_err());
        assert!(validate_voice_text("bad\0text").is_err());
        assert!(validate_voice_text(&"a".repeat(MAX_VOICE_TEXT_BYTES + 1)).is_err());
    }

    #[test]
    fn browser_punch_holes_are_bounded() {
        let hole = PunchHole {
            x: -20,
            y: 10,
            width: 40,
            height: 30,
            radius: 12,
        };
        assert!(validate_punch_holes(&vec![hole; MAX_PUNCH_HOLES]).is_ok());
        assert!(validate_punch_holes(&vec![hole; MAX_PUNCH_HOLES + 1]).is_err());
        for bad in [
            PunchHole {
                x: PUNCH_HOLE_LIMIT + 1,
                ..hole
            },
            PunchHole { width: -1, ..hole },
            PunchHole { radius: -1, ..hole },
        ] {
            assert!(validate_punch_holes(&[bad]).is_err());
        }
    }

    #[test]
    fn a_hole_sent_without_a_radius_is_square() {
        let hole: PunchHole =
            serde_json::from_str(r#"{"x":1,"y":2,"width":3,"height":4}"#).unwrap();
        assert_eq!(hole.radius, 0);
    }

    /// Whether the pixel at (x, y) has its center inside the rounded surface.
    #[cfg(windows)]
    fn paints(hole: PunchHole, x: i32, y: i32) -> bool {
        let radius = f64::from(hole.radius);
        let (px, py) = (f64::from(x) + 0.5, f64::from(y) + 0.5);
        let (left, top) = (f64::from(hole.x), f64::from(hole.y));
        let right = left + f64::from(hole.width);
        let bottom = top + f64::from(hole.height);
        if px < left || px > right || py < top || py > bottom {
            return false;
        }
        let cx = px.clamp(left + radius, right - radius);
        let cy = py.clamp(top + radius, bottom - radius);
        (px - cx).powi(2) + (py - cy).powi(2) <= radius * radius
    }

    #[cfg(windows)]
    #[test]
    fn a_rounded_hole_opens_only_what_its_surface_paints() {
        use windows::Win32::Graphics::Gdi::{DeleteObject, PtInRegion};

        // A toast, the round close button, the mini window and a square panel.
        for (width, height, radius) in [(356, 64, 10), (20, 20, 10), (120, 40, 16), (30, 30, 0)] {
            let hole = PunchHole {
                x: 7,
                y: 5,
                width,
                height,
                radius,
            };
            let region = super::punched_region(400, 100, &[hole]).unwrap();
            let open = |x: i32, y: i32| !unsafe { PtInRegion(region, x, y) }.as_bool();
            // The straight edges open exactly the surface, not the pixel beside it.
            let (mid_x, mid_y) = (hole.x + width / 2, hole.y + height / 2);
            assert!(open(hole.x, mid_y) && open(hole.x + width - 1, mid_y));
            assert!(!open(hole.x - 1, mid_y) && !open(hole.x + width, mid_y));
            assert!(open(mid_x, hole.y) && open(mid_x, hole.y + height - 1));
            assert!(!open(mid_x, hole.y - 1) && !open(mid_x, hole.y + height));
            for y in hole.y - 2..hole.y + height + 2 {
                for x in hole.x - 2..hole.x + width + 2 {
                    assert!(
                        !open(x, y) || paints(hole, x, y),
                        "({x}, {y}) opens outside {hole:?}"
                    );
                }
            }
            let _ = unsafe { DeleteObject(region.into()) };
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_hole_reaching_past_the_browser_cuts_only_what_is_inside() {
        use windows::Win32::Graphics::Gdi::{DeleteObject, PtInRegion};

        let hole = PunchHole {
            x: -30,
            y: 80,
            width: 60,
            height: 40,
            radius: 10,
        };
        let region = super::punched_region(400, 100, &[hole]).unwrap();
        let open = |x: i32, y: i32| !unsafe { PtInRegion(region, x, y) }.as_bool();
        assert!(open(0, 90) && open(29, 99));
        assert!(!open(30, 90) && !open(0, 79));
        let _ = unsafe { DeleteObject(region.into()) };
    }

    #[test]
    fn hidden_preview_with_bounds_still_processes_navigation() {
        let bounds = EmbedBounds {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        };
        assert!(should_process_update(&bounds, false));
    }

    #[cfg(windows)]
    #[test]
    fn ui_overlay_moves_preview_behind_then_restores_it() {
        use windows::Win32::UI::WindowsAndMessaging::HWND_TOP;

        let main_webview = 42;
        assert_eq!(
            super::overlay_insert_after(true, main_webview),
            main_webview
        );
        assert_eq!(
            super::overlay_insert_after(false, main_webview),
            HWND_TOP.0 as isize
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_sunk_browser_stays_below_anbo_uncut_and_keeps_its_holes_for_the_raise() {
        use windows::Win32::UI::WindowsAndMessaging::HWND_BOTTOM;

        let hole = PunchHole {
            x: 1,
            y: 2,
            width: 30,
            height: 40,
            radius: 4,
        };
        let mut layering = super::Layering {
            holes: vec![hole],
            ..Default::default()
        };
        assert_eq!(layering.cut().len(), 1);

        layering.sunk_below = Some(42);
        assert!(layering.cut().is_empty());
        // A presentation update while sunk keeps it right below the main webview.
        assert_eq!(
            super::embed_insert_after(true, layering.sunk_below).0 as isize,
            42
        );
        assert_eq!(
            super::embed_insert_after(false, layering.sunk_below),
            HWND_BOTTOM
        );

        layering.holes = vec![hole, PunchHole { x: 50, ..hole }];
        assert!(layering.cut().is_empty());
        layering.sunk_below = None;
        assert_eq!(layering.cut().len(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn background_embed_is_parked_without_activation_or_resize() {
        use windows::Win32::UI::WindowsAndMessaging::{
            HWND_BOTTOM, HWND_TOP, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        };

        assert_eq!(super::embed_insert_after(false, None), HWND_BOTTOM);
        assert_eq!(super::embed_insert_after(true, None), HWND_TOP);
        for visible in [false, true] {
            let flags = super::embed_window_pos_flags(visible).0;
            assert_eq!(flags & SWP_ASYNCWINDOWPOS.0, 0);
            assert_ne!(flags & SWP_NOACTIVATE.0, 0);
            assert_ne!(flags & SWP_NOSIZE.0, 0);
            assert_eq!(flags & SWP_NOMOVE.0 != 0, visible);
        }
    }

    #[cfg(windows)]
    #[test]
    fn every_tab_document_listens_for_pagehide() {
        // Measured without it: 20 tabs of a page with no such listener, opened
        // and closed in a workspace not in view, left 20 process handles.
        let scripts = super::TAB_DOCUMENT_SCRIPTS;
        assert_eq!(scripts.len(), 2);
        assert!(scripts[0].contains("__anboLogs"));
        assert_eq!(scripts[1], "window.addEventListener('pagehide',()=>{});");
    }

    #[test]
    fn only_a_tab_whose_page_process_ended_may_load_the_empty_page() {
        let empty = Url::parse("about:blank").unwrap();
        // The policy for every other tab stays: web pages and workspace files.
        assert!(!navigation_allowed(&empty, None, None));
        assert!(!super::empty_page_for_gone_tab(&empty, false));
        assert!(super::empty_page_for_gone_tab(&empty, true));
        for other in [
            "about:srcdoc",
            "data:text/html,x",
            "javascript:0",
            "https://example.com/",
        ] {
            let other = Url::parse(other).unwrap();
            assert!(!super::empty_page_for_gone_tab(&other, true), "{other}");
        }
    }

    #[test]
    fn rejects_active_content_schemes_and_unscoped_files() {
        assert!(parse_pane_url("javascript:alert(1)", None).is_err());
        assert!(parse_pane_url("data:text/html,hello", None).is_err());
        assert!(parse_pane_url("file:///tmp/report.html", None).is_err());
    }

    #[test]
    fn local_files_are_limited_to_the_workspace_root() {
        let root = tempfile::tempdir().expect("workspace root");
        let outside = tempfile::tempdir().expect("outside root");
        let inside_file = root.path().join("index.html");
        let outside_file = outside.path().join("secret.html");
        std::fs::write(&inside_file, "<h1>inside</h1>").expect("inside fixture");
        std::fs::write(&outside_file, "<h1>outside</h1>").expect("outside fixture");
        let canonical_root = std::fs::canonicalize(root.path()).expect("canonical root");
        let inside_url = Url::from_file_path(&inside_file).expect("inside URL");
        let outside_url = Url::from_file_path(&outside_file).expect("outside URL");

        assert!(parse_pane_url(inside_url.as_str(), Some(&canonical_root)).is_ok());
        assert!(parse_pane_url(outside_url.as_str(), Some(&canonical_root)).is_err());
        assert!(navigation_allowed(&inside_url, None, Some(&canonical_root)));
        assert!(!navigation_allowed(
            &outside_url,
            None,
            Some(&canonical_root)
        ));
    }

    #[test]
    fn navigation_rejects_non_web_and_app_origins() {
        let app = Url::parse("http://localhost:1420/app").unwrap();
        assert!(!navigation_allowed(
            &Url::parse("javascript:alert(1)").unwrap(),
            Some(&app),
            None,
        ));
        assert!(!navigation_allowed(
            &Url::parse("http://localhost:1420/recursive").unwrap(),
            Some(&app),
            None,
        ));
        assert!(navigation_allowed(
            &Url::parse("https://example.com").unwrap(),
            Some(&app),
            None,
        ));
    }

    #[test]
    fn popup_routing_rejects_blank_bootstrap_and_accepts_web_targets() {
        assert!(!navigation_allowed(
            &Url::parse("about:blank").unwrap(),
            None,
            None,
        ));
        assert!(navigation_allowed(
            &Url::parse("https://www.youtube.com/").unwrap(),
            None,
            None,
        ));
    }

    #[test]
    fn rejects_invalid_bounds() {
        assert!(physical_rect(&EmbedBounds {
            x: 0.0,
            y: 0.0,
            width: f64::NAN,
            height: 100.0,
        })
        .is_err());
        assert!(physical_rect(&EmbedBounds {
            x: -1.0,
            y: 0.0,
            width: 100.0,
            height: 100.0,
        })
        .is_err());
    }
}
