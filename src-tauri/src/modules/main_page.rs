//! Brings Anbo's own page back when its process dies.
//!
//! The page is one process of the WebView2 runtime, and Windows out of memory
//! ends it like any other (Dec 27, 2026: "This page is having a problem, Out
//! of Memory"). `anbo.exe`, its terminals and the agents in them live on, but
//! WebView2 only shows its error page and waits, and a load of the main page
//! used to close every terminal. Here the end of the page is noted in Anbo's
//! log, the terminals are kept for the page that comes next
//! (`PtyState::note_page_gone`), and the page is loaded again.

use std::time::{Duration, Instant};

/// How long before each load after a death. Memory that just ran out needs a
/// moment, the more so when the page dies again.
const WAITS: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(5),
    Duration::from_secs(20),
];
/// Deaths this far back no longer count.
const WINDOW: Duration = Duration::from_secs(5 * 60);

/// The wait before the page is loaded again, or None when it has died too
/// often: then WebView2's error page stays, whose Refresh takes the terminals
/// over just the same.
fn next_load(deaths: &mut Vec<Instant>, now: Instant) -> Option<Duration> {
    deaths.retain(|at| now.duration_since(*at) < WINDOW);
    let wait = WAITS.get(deaths.len()).copied();
    deaths.push(now);
    wait
}

#[cfg(windows)]
pub fn watch(app: &tauri::AppHandle) {
    use tauri::Manager;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_REASON,
        },
        ProcessFailedEventHandler,
    };

    let Some(webview) = app.get_webview("main") else {
        log::warn!("no main page to watch");
        return;
    };
    let app = app.clone();
    let asked = webview.with_webview(move |platform| {
        let register = || -> windows::core::Result<()> {
            use windows::core::Interface;
            let core = unsafe { platform.controller().CoreWebView2()? };
            let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                unsafe { args.ProcessFailedKind(&mut kind)? };
                let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                let mut exit_code = 0;
                if let Ok(more) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    unsafe {
                        let _ = more.Reason(&mut reason);
                        let _ = more.ExitCode(&mut exit_code);
                    }
                }
                let why = crate::modules::browser::embed::page_end_reason(reason);
                if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                    page_died(&app, why, exit_code);
                } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                    // Nothing in this process can load a page any more.
                    log::error!("WebView2 itself ended ({why}, exit code {exit_code:#x})");
                }
                Ok(())
            }));
            let mut token = 0;
            unsafe { core.add_ProcessFailed(&handler, &mut token) }
        };
        if let Err(error) = register() {
            log::warn!("the main page's process could not be watched: {error}");
        }
    });
    if let Err(error) = asked {
        log::warn!("the main page's process could not be watched: {error}");
    }
}

#[cfg(not(windows))]
pub fn watch(_app: &tauri::AppHandle) {}

#[cfg(windows)]
fn page_died(app: &tauri::AppHandle, why: &str, exit_code: i32) {
    use std::sync::Mutex;
    use tauri::Manager;

    static DEATHS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

    let kept = app
        .try_state::<crate::modules::pty::PtyState>()
        .map_or(0, |state| state.note_page_gone());
    let wait = next_load(
        &mut DEATHS.lock().unwrap_or_else(|error| error.into_inner()),
        Instant::now(),
    );
    let Some(wait) = wait else {
        log::error!(
            "Anbo's page died again ({why}, exit code {exit_code:#x}); its {kept} terminal(s) run on, and Refresh brings it back"
        );
        return;
    };
    log::error!(
        "Anbo's page died ({why}, exit code {exit_code:#x}); its {kept} terminal(s) run on, loading it again in {} s",
        wait.as_secs()
    );
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(wait);
        let loaded = app
            .get_webview("main")
            .ok_or_else(|| "the main page is gone".to_string())
            .and_then(|webview| webview.reload().map_err(|error| error.to_string()));
        if let Err(error) = loaded {
            log::error!("Anbo's page could not be loaded again: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_that_keeps_dying_is_left_to_the_user() {
        let start = Instant::now();
        let mut deaths = Vec::new();
        for wait in WAITS {
            assert_eq!(next_load(&mut deaths, start), Some(wait));
        }
        assert_eq!(next_load(&mut deaths, start), None);
        // Long after, one death is one death again.
        assert_eq!(next_load(&mut deaths, start + WINDOW), Some(WAITS[0]));
        assert_eq!(deaths.len(), 1);
    }
}
