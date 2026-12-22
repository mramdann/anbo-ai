//! How an agent acts in a Chrome or Edge page without taking the user's view.
//!
//! Which tab a panel shows is the user's (`tabs/lib/browserTabShow.ts`), so an
//! agent clicks, hovers, drags and captures behind whatever they look at. A
//! browser delivers no pointer input to a page it hides, unless its focus is
//! emulated: then the page runs and takes real input as if in front, also
//! behind another tab or in a minimized window. Its browser still slows one
//! that draws frames nobody shows to about one a second, which made a drag
//! take 8 s and a capture run out of time; a tiny screencast, whose frames
//! nobody reads, keeps it drawing at full speed (measured in Chrome 159 and
//! Edge 160, round 201).
//!
//! Until then Anbo brought the tab to the front of its panel before such input
//! and the dock, which shows one page, went from tab to tab: with three agents
//! in one workspace the panel left the page the user was watching 7 times in
//! 11 s. Only `browser_show`, the agent's own choice, brings a tab forward now.
//!
//! The page the dock shows is in front already. Input to it holds the turn, so
//! the dock takes no other page while the pointer is down; should the page
//! leave the dock first, nothing is sent and the action runs once more
//! (`actions.rs` `handle_action_inner`).

use super::protocol::error_codes;
use super::registry::get_embed_webview;
use super::target::BrowserTarget;
use super::ui_answer::Answer;
use crate::modules::browser_external::dock::{self, Standing};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const SHOW_REQUEST_EVENT: &str = "anbo:browser-show-request";
/// How long a second try at pointer input waits for a dock move under way.
const SETTLE_PATIENCE: Duration = Duration::from_secs(2);
/// How long pointer input waits for another agent's in the page the dock shows.
const TURN_PATIENCE: Duration = Duration::from_secs(30);
/// The UI hears which tab holds the turn, and docks no other page meanwhile.
const TURN_EVENT: &str = "anbo:browser-pointer-turn";
/// A tab an agent has just opened can still be on its way into the layout.
const SHOW_PATIENCE: Duration = Duration::from_secs(2);
/// How long a page goes on drawing after an agent's action. Actions that come
/// one right after another share one screencast.
const DRAW_ON: Duration = Duration::from_millis(1_500);
const DRAW_TIMEOUT: Duration = Duration::from_secs(2);
static TURN: LazyLock<Arc<tokio::sync::Mutex<()>>> =
    LazyLock::new(|| Arc::new(tokio::sync::Mutex::new(())));
/// Chrome and Edge run the timers of a page they are not showing about once a
/// second. A button that five chained 100 ms timers put on the page was found
/// after 4.7 s on such a tab, against 0.8 to 1.6 s docked (Oct 11 2026). A tab
/// an agent opened or acted in has its focus emulated and runs as if shown;
/// one of the user's own that an agent only reads is left as it is.
const HIDDEN_PAGE_NOTE: &str = "this Chrome/Edge tab is not shown, so its browser runs the page's timers about once a second and content that waits on them comes late: retry with a longer timeout; after a click, hover or key press on the tab, its page runs at full speed until your session ends";

/// Actions that reach the page as pointer input, or that a page must run as
/// if in front to take.
pub fn takes_pointer(method: &str) -> bool {
    matches!(
        method,
        "click" | "double_click" | "check" | "drag" | "hover" | "focus" | "dialog"
    )
}

/// Other actions that change the page. Their frames matter too: a list that
/// loads as it is scrolled into view needs them to notice.
fn takes_input(method: &str) -> bool {
    matches!(
        method,
        "type"
            | "type_text"
            | "fill_form"
            | "press_key"
            | "key"
            | "scroll"
            | "scroll_to_element"
            | "select_option"
            | "upload_files"
            | "download"
    )
}

/// One agent's turn at pointer input to the page the dock shows, until dropped.
pub struct PointerTurn {
    app: AppHandle,
    _turn: tokio::sync::OwnedMutexGuard<()>,
}

impl Drop for PointerTurn {
    fn drop(&mut self) {
        let _ = self.app.emit(TURN_EVENT, json!({ "tabId": Value::Null }));
    }
}

async fn take_turn(app: &AppHandle, tab_id: i64) -> Result<PointerTurn, (String, String)> {
    let turn = tokio::time::timeout(TURN_PATIENCE, TURN.clone().lock_owned())
        .await
        .map_err(|_| {
            (
                error_codes::INPUT_NOT_READY.to_string(),
                format!("another agent's input kept the page Anbo's browser panel shows busy for {} s. Nothing was done. Retry.", TURN_PATIENCE.as_secs()),
            )
        })?;
    let _ = app.emit(TURN_EVENT, json!({ "tabId": tab_id }));
    Ok(PointerTurn {
        app: app.clone(),
        _turn: turn,
    })
}

/// The pages that draw for an agent, and how many actions need each to.
static DRAWN: LazyLock<Mutex<HashMap<i64, Arc<Drawn>>>> = LazyLock::new(Mutex::default);

#[derive(Default)]
struct Drawn {
    actions: AtomicUsize,
    /// How many actions have begun. A stop is for the action it was set after
    /// alone: an earlier one's stopped the page 0.6 s after the next action,
    /// or in the middle of it, and a drag took 5 s in place of 0.5 (round 201).
    begun: AtomicUsize,
    /// Held while the screencast starts or stops, so an old stop never lands
    /// on a new start.
    changing: tokio::sync::Mutex<()>,
}

/// Keeps a page its browser does not show drawing until dropped.
pub struct Drawing {
    target: BrowserTarget,
    tab_id: i64,
    drawn: Arc<Drawn>,
}

impl Drawing {
    /// None, and a line in the log, when the browser would not: the action
    /// goes on, on a page that draws slowly.
    async fn start(target: &BrowserTarget, tab_id: i64) -> Option<Self> {
        let BrowserTarget::External { target: page, .. } = target else {
            return None;
        };
        let drawing = Self {
            target: target.clone(),
            tab_id,
            drawn: drawn_by_one_more(tab_id)?,
        };
        let changing = drawing.drawn.changing.lock().await;
        // Asked every time: a page that lost its debugger lost the screencast.
        let started = match page.call("Page.enable", json!({}), DRAW_TIMEOUT).await {
            Ok(_) => page
                .call(
                    "Page.startScreencast",
                    json!({ "format": "jpeg", "quality": 1, "maxWidth": 16, "maxHeight": 16, "everyNthFrame": 1 }),
                    DRAW_TIMEOUT,
                )
                .await
                .map(|_| ()),
            Err(error) => Err(error),
        };
        match started {
            Err(error) if !already_drawing(&error) => {
                log::warn!(
                    "[browser_automation] tab {tab_id}: its browser would not keep the page drawing ({error})"
                );
                None
            }
            _ => {
                drop(changing);
                Some(drawing)
            }
        }
    }
}

fn already_drawing(error: &str) -> bool {
    error.contains("already active")
}

fn drawn_by_one_more(tab_id: i64) -> Option<Arc<Drawn>> {
    let mut pages = DRAWN.lock().ok()?;
    let drawn = pages.entry(tab_id).or_default().clone();
    drawn.begun.fetch_add(1, Ordering::SeqCst);
    drawn.actions.fetch_add(1, Ordering::SeqCst);
    Some(drawn)
}

/// Forgets a page no action needs drawn; false while one still does.
fn forget_drawn(tab_id: i64, drawn: &Arc<Drawn>) -> bool {
    let Ok(mut pages) = DRAWN.lock() else {
        return false;
    };
    if drawn.actions.load(Ordering::SeqCst) > 0 {
        return false;
    }
    if pages
        .get(&tab_id)
        .is_some_and(|current| Arc::ptr_eq(current, drawn))
    {
        pages.remove(&tab_id);
    }
    true
}

impl Drawn {
    /// Whether no action has the page drawing, and none began since the
    /// `begun`th.
    fn idle_since(&self, begun: usize) -> bool {
        self.actions.load(Ordering::SeqCst) == 0 && self.begun.load(Ordering::SeqCst) == begun
    }
}

impl Drop for Drawing {
    fn drop(&mut self) {
        let begun = self.drawn.begun.load(Ordering::SeqCst);
        if self.drawn.actions.fetch_sub(1, Ordering::SeqCst) > 1 {
            return;
        }
        let (target, tab_id, drawn) = (self.target.clone(), self.tab_id, self.drawn.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(DRAW_ON).await;
            let _changing = drawn.changing.lock().await;
            if !drawn.idle_since(begun) {
                return;
            }
            if let BrowserTarget::External { target, .. } = &target {
                let _ = target
                    .call("Page.stopScreencast", json!({}), DRAW_TIMEOUT)
                    .await;
            }
            forget_drawn(tab_id, &drawn);
        });
    }
}

/// What an action in a Chrome or Edge page holds until it is done.
#[derive(Default)]
pub struct Ready {
    turn: Option<PointerTurn>,
    drawing: Option<Drawing>,
    /// The page takes input its browser does not show.
    pub unseen: bool,
}

impl Ready {
    /// Lets the dock take other pages again: the pointer input is done.
    pub fn end_turn(&mut self) {
        self.turn = None;
    }

    /// Whether the page draws although its browser does not show it.
    pub fn draws(&self) -> bool {
        self.drawing.is_some()
    }
}

/// Makes a Chrome or Edge page ready for an action, leaving what the user sees
/// as it is. Nothing to do for Anbo's own browser, and only the turn for the
/// page the dock shows, unless `hidden` says that page was found hidden all
/// the same.
pub async fn ready(
    app: &AppHandle,
    tab_id: i64,
    method: &str,
    params: &Value,
    hidden: bool,
) -> Result<Ready, (String, String)> {
    let Some(target) = get_embed_webview(app, tab_id)
        .ok()
        .filter(|target| target.embedded().is_err())
    else {
        // The action reports a missing tab itself.
        return Ok(Ready::default());
    };
    let mut ready = Ready::default();
    if method == "screenshot" {
        // A capture only reads: it leaves the page's focus as it is.
        if !in_front(&target).await {
            ready.drawing = Drawing::start(&target, tab_id).await;
        }
        return Ok(ready);
    }
    let pointer = takes_pointer(method);
    let acts = pointer || takes_input(method);
    if !acts && !(waits_on_page(method, params) && super::ref_context::focus_emulated(tab_id)) {
        return Ok(ready);
    }
    if pointer && dock::docked(tab_id).is_some() {
        // The page's layout changes while the dock brings it in.
        settle_dock().await;
        if docked_live(tab_id) {
            ready.turn = Some(take_turn(app, tab_id).await?);
        }
    }
    // It can have left while another agent had the turn.
    if docked_live(tab_id) && !hidden {
        return Ok(ready);
    }
    if acts {
        super::ref_context::ensure_focus(&target)
            .await
            .map_err(|error| (error_codes::CDP_FAILED.to_string(), error))?;
        ready.unseen = true;
    }
    ready.drawing = Drawing::start(&target, tab_id).await;
    Ok(ready)
}

/// Lets a Chrome or Edge tab an agent has just opened run as if in front. It
/// opens behind whatever its window shows, where its browser would run its
/// timers once a second.
pub async fn run_as_if_shown(app: &AppHandle, tab_id: i64) {
    let Some(target) = get_embed_webview(app, tab_id)
        .ok()
        .filter(|target| target.embedded().is_err())
    else {
        return;
    };
    if let Err(error) = super::ref_context::ensure_focus(&target).await {
        log::info!(
            "[browser_automation] tab {tab_id}: opened without its focus emulated ({error})"
        );
    }
}

/// Waits a moment for a dock move under way to finish, so the next look at a
/// page reads where that move left it.
pub async fn settle_dock() {
    let started = tokio::time::Instant::now();
    while dock::working() && started.elapsed() < SETTLE_PATIENCE {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// A page the dock shows in its panel is drawn there.
fn docked_live(tab_id: i64) -> bool {
    dock::docked(tab_id).is_some_and(|(live, _)| live)
}

/// Why a capture of a Chrome or Edge page its browser does not show is
/// refused.
pub const NOT_SHOWN_FOR_CAPTURE: &str = "this Chrome/Edge tab is not shown in its browser, and its page drew no frame for the capture in time; nothing was captured. Capturing again in a moment often works. Read the page with browser_snapshot or browser_get_text if the picture is not needed.";

/// Whether a capture of a Chrome or Edge page should answer at once: its
/// browser has it in front of a window that is not minimized. A hidden page an
/// agent's input left focus emulated reads as shown, and counting it shown
/// gave it the shown page's 10 s and then "show the browser tab" (round 72,
/// R72-2): it takes the hidden page's try too.
pub async fn capture_shown(target: &BrowserTarget) -> bool {
    !matches!(target, BrowserTarget::External { .. }) || in_front(target).await
}

/// Whether the browser has the tab in front in its window. While an agent's
/// focus emulation is on, a tab behind another one reads as visible and
/// draws, as the page does that has just handed the dock window to another
/// tab, yet the browser shows it nowhere. An extension too old to answer
/// leaves it to the drawing.
async fn in_front(target: &BrowserTarget) -> bool {
    let BrowserTarget::External { target, .. } = target else {
        return true;
    };
    target
        .call("anbo.tabState", json!({}), Duration::from_millis(600))
        .await
        .map_or(true, |state| shown_in_window(&state))
}

/// The tab and window state the extension reports, or why there is none: for
/// the log of a capture its browser did not draw.
pub async fn tab_state(target: &BrowserTarget) -> Value {
    let BrowserTarget::External { target, .. } = target else {
        return Value::Null;
    };
    target
        .call("anbo.tabState", json!({}), Duration::from_millis(600))
        .await
        .unwrap_or_else(|error| json!({ "error": error }))
}

/// A tab shares the front of its window with the other half of a split view.
fn shown_in_window(state: &serde_json::Value) -> bool {
    let flag = |name: &str, otherwise: bool| state[name].as_bool().unwrap_or(otherwise);
    (flag("active", true) || flag("split", false)) && !flag("minimized", false)
}

#[derive(Deserialize)]
struct ShowResponse {
    shown: bool,
    #[serde(default)]
    reason: Option<String>,
}

/// Brings a tab to the front of Anbo's browser panel because the agent chose
/// to show it (`browser_show`, or `show` on `browser_open`), Anbo's own
/// browser and Chrome or Edge alike. A tab that stays behind is an answer, not
/// an error: the agent's work in it goes on either way.
pub async fn show(app: &AppHandle, tab_id: i64) -> Result<Value, (String, String)> {
    // The page the dock shows gives way, but not under another agent's pointer.
    let _turn = take_turn(app, tab_id).await?;
    let started = tokio::time::Instant::now();
    loop {
        let answer = request_show(app, tab_id).await?;
        let missing = answer.reason.as_deref() == Some("missing");
        if !missing || started.elapsed() >= SHOW_PATIENCE {
            // `standing` counts the page the dock shows as another window.
            let standing = if dock::front(app).front {
                Standing::Front
            } else {
                dock::standing(app)
            };
            return Ok(show_answer(tab_id, &answer, standing));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn show_answer(tab_id: i64, answer: &ShowResponse, standing: Standing) -> Value {
    let mut result = json!({ "tabId": tab_id, "shown": answer.shown });
    let note = if answer.shown {
        match standing {
            Standing::Front => None,
            Standing::Minimized => {
                Some("Anbo is minimized; the user sees the tab once they restore it")
            }
            Standing::Behind => {
                Some("the user is in another window; they see the tab once they are back in Anbo")
            }
        }
    } else {
        Some(match answer.reason.as_deref() {
            Some("workspace") => "its workspace is not the one Anbo shows, and Anbo switches no workspace by itself; tell the user where to look",
            Some("in-use") => "it shares its panel with the terminal or editor the user is working in, which stays in front; tell the user where to look",
            _ => "Anbo's layout has no such tab",
        })
    };
    if let Some(note) = note {
        result["note"] = json!(note);
    }
    result
}

async fn request_show(app: &AppHandle, tab_id: i64) -> Result<ShowResponse, (String, String)> {
    let mut answer = Answer::expect();
    app.emit(
        SHOW_REQUEST_EVENT,
        json!({ "requestId": answer.request_id(), "tabId": tab_id }),
    )
    .map_err(|error| {
        (
            error_codes::INTERNAL.to_string(),
            format!("failed to ask Anbo to show the tab: {error}"),
        )
    })?;
    let payload = tokio::time::timeout(Duration::from_secs(2), answer.receiver())
        .await
        .map_err(|_| {
            (
                error_codes::TIMEOUT.to_string(),
                "Anbo UI did not bring the tab forward in time".to_string(),
            )
        })?
        .map_err(|_| {
            (
                error_codes::APP_UNAVAILABLE.to_string(),
                "Anbo UI closed before bringing the tab forward".to_string(),
            )
        })?;
    serde_json::from_str(&payload).map_err(|error| {
        (
            error_codes::INTERNAL.to_string(),
            format!("invalid browser-show response: {error}"),
        )
    })
}

/// Calls that wait for the page to show something: a find, a wait, a locator
/// lookup, a field of a form, or a `waitFor` on the action's result.
pub fn waits_on_page(method: &str, params: &Value) -> bool {
    matches!(method, "find" | "wait" | "fill_form")
        || params.get("locator").is_some()
        || params.get("waitFor").is_some()
}

/// `message` with HIDDEN_PAGE_NOTE when the tab is a Chrome or Edge page its
/// browser is not showing. Asked only once a lookup or wait has run out of
/// time, so a call that succeeds pays nothing for it.
pub async fn with_hidden_page_note(tab_id: i64, message: String) -> String {
    let Some(target) = crate::modules::browser_external::get_target(tab_id) else {
        return message;
    };
    let visibility = target
        .call(
            "Runtime.evaluate",
            json!({"expression": "document.visibilityState", "returnByValue": true}),
            Duration::from_millis(600),
        )
        .await
        .unwrap_or_default();
    noted(message, &visibility)
}

/// `visibility` is the page's answer to Runtime.evaluate.
fn noted(message: String, visibility: &Value) -> String {
    if visibility["result"]["value"] == "hidden" {
        format!("{message}; {HIDDEN_PAGE_NOTE}")
    } else {
        message
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_input_other_input_and_reads_are_told_apart() {
        // A dialog click is a click too (round 60: refused on hidden Chrome tabs).
        for method in [
            "click",
            "double_click",
            "check",
            "drag",
            "hover",
            "focus",
            "dialog",
        ] {
            assert!(takes_pointer(method) && !takes_input(method), "{method}");
        }
        for method in [
            "type_text",
            "type",
            "press_key",
            "select_option",
            "scroll",
            "upload_files",
            "fill_form",
        ] {
            assert!(takes_input(method) && !takes_pointer(method), "{method}");
        }
        // Reading a tab of the user's own leaves its focus and visibility
        // alone.
        for method in [
            "get_text",
            "snapshot",
            "screenshot",
            "navigate",
            "find",
            "wait",
        ] {
            assert!(!takes_input(method) && !takes_pointer(method), "{method}");
        }
    }

    #[tokio::test]
    async fn pointer_input_takes_turns_in_order() {
        let first = TURN.clone().lock_owned().await;
        let order = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut waiting = Vec::new();
        for index in 0..3 {
            let order = order.clone();
            waiting.push(tokio::spawn(async move {
                let _turn = TURN.clone().lock_owned().await;
                order.lock().unwrap().push(index);
            }));
            tokio::task::yield_now().await;
        }
        assert!(order.lock().unwrap().is_empty());
        drop(first);
        for task in waiting {
            task.await.unwrap();
        }
        assert_eq!(*order.lock().unwrap(), vec![0, 1, 2]);
    }

    #[test]
    fn a_tab_behind_another_in_its_window_is_not_shown() {
        assert!(shown_in_window(
            &json!({"active":true,"split":false,"minimized":false})
        ));
        assert!(!shown_in_window(
            &json!({"active":false,"split":false,"minimized":false})
        ));
        assert!(shown_in_window(
            &json!({"active":false,"split":true,"minimized":false})
        ));
        assert!(!shown_in_window(
            &json!({"active":true,"split":false,"minimized":true})
        ));
        assert!(shown_in_window(&json!({})));
    }

    #[test]
    fn only_lookups_and_waits_hear_about_a_hidden_page() {
        for method in ["find", "wait", "fill_form"] {
            assert!(waits_on_page(method, &json!({"tabId":1})), "{method}");
        }
        let lookup = json!({"tabId":1,"locator":{"by":"role","value":"button"}});
        assert!(waits_on_page("click", &lookup));
        assert!(waits_on_page("get_text", &lookup));
        assert!(waits_on_page(
            "type",
            &json!({"ref":"g1-e1","waitFor":{"text":"Done"}})
        ));
        for method in [
            "click",
            "type",
            "snapshot",
            "screenshot",
            "close",
            "download",
        ] {
            assert!(
                !waits_on_page(method, &json!({"tabId":1,"ref":"g1-e1"})),
                "{method}"
            );
        }
    }

    #[test]
    fn a_miss_on_a_hidden_page_says_why_it_may_have_come_late() {
        let message = || "timed out finding css '#ready' after 5000ms: absent".to_string();
        let hidden = json!({"result":{"type":"string","value":"hidden"}});
        let noted_message = noted(message(), &hidden);
        assert!(noted_message.starts_with(&message()));
        assert!(noted_message.contains("; this Chrome/Edge tab is not shown"));
        assert!(noted_message.contains("retry with a longer timeout"));
        let visible = json!({"result":{"type":"string","value":"visible"}});
        assert_eq!(noted(message(), &visible), message());
        // A page that did not answer gets no note rather than a guess.
        assert_eq!(noted(message(), &Value::Null), message());
        assert_eq!(noted(message(), &json!({"exceptionDetails":{}})), message());
    }

    #[test]
    fn a_page_draws_until_the_last_action_in_it_is_done() {
        let tab = 9_000_201;
        let first = drawn_by_one_more(tab).unwrap();
        let second = drawn_by_one_more(tab).unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        first.actions.fetch_sub(1, Ordering::SeqCst);
        assert!(!forget_drawn(tab, &first));
        assert!(!first.idle_since(2));
        second.actions.fetch_sub(1, Ordering::SeqCst);
        assert!(first.idle_since(2));
        // Another action came and went: only the stop set after it counts.
        let third = drawn_by_one_more(tab).unwrap();
        assert!(!third.idle_since(3));
        third.actions.fetch_sub(1, Ordering::SeqCst);
        assert!(!third.idle_since(2));
        assert!(third.idle_since(3));
        assert!(forget_drawn(tab, &second));
        // One that starts after the last is forgotten has its own count.
        let later = drawn_by_one_more(tab).unwrap();
        assert!(!Arc::ptr_eq(&first, &later));
        // An old one's end leaves the new one in place.
        assert!(forget_drawn(tab, &first));
        assert!(Arc::ptr_eq(&later, &drawn_by_one_more(tab).unwrap()));
        DRAWN.lock().unwrap().remove(&tab);
    }

    #[test]
    fn a_screencast_that_runs_already_is_no_failure() {
        assert!(already_drawing("Screencast is already active"));
        assert!(!already_drawing("Debugger is not attached to the tab"));
    }

    #[test]
    fn a_tab_that_stays_behind_says_why() {
        let answer = |shown, reason: Option<&str>, standing| {
            show_answer(
                7,
                &ShowResponse {
                    shown,
                    reason: reason.map(str::to_string),
                },
                standing,
            )
        };
        assert_eq!(
            answer(true, None, Standing::Front),
            json!({ "tabId": 7, "shown": true })
        );
        for (standing, says) in [
            (Standing::Minimized, "minimized"),
            (Standing::Behind, "another window"),
        ] {
            let shown = answer(true, None, standing);
            assert_eq!(shown["shown"], true);
            assert!(shown["note"].as_str().unwrap().contains(says), "{shown}");
        }
        for (reason, says) in [
            (Some("workspace"), "workspace"),
            (Some("in-use"), "terminal or editor"),
            (Some("missing"), "no such tab"),
            (None, "no such tab"),
        ] {
            let behind = answer(false, reason, Standing::Behind);
            assert_eq!(behind["shown"], false);
            assert!(behind["note"].as_str().unwrap().contains(says), "{behind}");
        }
    }
}
