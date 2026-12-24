mod accessible_name;
pub mod actions;
pub mod activity;
pub mod agent_actions;
mod artifacts;
pub mod caller;
pub mod cdp;
mod context_block;
pub mod design;
pub mod download;
mod embedded_cdp;
mod external_front;
pub mod http;
mod initial_read;
pub mod locator;
mod locator_target;
pub mod mcp;
pub(crate) mod network;
mod output_path;
pub mod outside;
pub(crate) mod page_json;
mod page_state;
mod peer;
pub mod protocol;
mod readable_text;
pub(crate) mod ref_context;
mod ref_scan;
pub mod registry;
mod reveal;
pub mod server;
pub mod snapshot;
pub(crate) mod target;
mod timings;
pub(crate) mod ui_answer;
mod visibility;

use tauri::AppHandle;

const MAX_ACTION_REQUEST_BYTES: usize = 64 * 1024;

#[tauri::command]
pub fn browser_automation_finish_turn(
    app: AppHandle,
    webview: tauri::Webview,
    target: activity::TurnEnd,
) -> Result<bool, String> {
    if webview.label() != "main" {
        return Err("main webview required".into());
    }
    Ok(activity::end_observed(&app, &target))
}

/// The main window's answer to one of Anbo's requests, and whether the
/// request still waited for it (`ui_answer`).
#[tauri::command]
pub async fn ui_reply(
    webview: tauri::Webview,
    request_id: String,
    response: serde_json::Value,
) -> Result<bool, String> {
    // Embedded browser tabs are webviews of the main window as well.
    if webview.label() != "main" {
        return Err("only Anbo's main window answers its requests".into());
    }
    Ok(ui_answer::deliver(&request_id, response.to_string()))
}

/// The UI made a tab for a page another tab opened (a target=_blank link,
/// window.open, or a Chrome/Edge tab the bridge brought in): an agent that
/// drove the opener a moment before owns it. `url` is the page it opens, so
/// the answer of the action that opened it names the tab; `user` is the
/// user's own plain click, shown at once and no agent's.
#[tauri::command]
pub fn browser_note_opened_from(
    webview: tauri::Webview,
    source_tab_id: i64,
    tab_id: i64,
    url: Option<String>,
    user: Option<bool>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("main webview required".into());
    }
    let key = url.clone().map(activity::OpeningKey::Url);
    if user == Some(true) {
        if let Some(key) = key {
            activity::note_open_theirs(source_tab_id, &key);
        }
        return Ok(());
    }
    activity::note_opened_from(source_tab_id, tab_id);
    if let Some(key) = key {
        activity::note_open_made(source_tab_id, tab_id, key, url);
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_automation_start(app: AppHandle) -> Result<(), String> {
    server::start_server(app)
}

#[tauri::command]
pub async fn browser_automation_stop(app: AppHandle) -> Result<(), String> {
    server::stop_server();
    // A port warning on screen has nothing left to warn about.
    http::announce(&app);
    Ok(())
}

/// Whether the HTTP MCP endpoint holds its port, and when it does not, which
/// process does.
#[tauri::command]
pub fn browser_mcp_status() -> http::McpStatus {
    http::status()
}

/// Bind the HTTP MCP endpoint again once the user has freed its port.
#[tauri::command]
pub async fn browser_mcp_retry(app: AppHandle) -> http::McpStatus {
    http::retry(app).await
}

/// Publish what each live agent goes by, keyed by the terminal it runs in.
///
/// Only the frontend mints a callsign, and only the browser side knows which
/// terminal a caller speaks from; this is where the two meet, so a driven tab
/// can say "Leander" instead of naming the CLI for the third time.
#[tauri::command]
pub async fn browser_set_agent_callsigns(
    window: tauri::Window,
    callsigns: std::collections::HashMap<u32, String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("only the main window may publish agent callsigns".into());
    }
    const MAX_AGENTS: usize = 256;
    const MAX_NAME: usize = 48;
    if callsigns.len() > MAX_AGENTS {
        return Err(format!("at most {MAX_AGENTS} callsigns"));
    }
    let bounded = callsigns
        .into_iter()
        .filter_map(|(pty, name)| {
            let name = name.trim();
            (!name.is_empty() && name.chars().count() <= MAX_NAME).then(|| (pty, name.to_string()))
        })
        .collect();
    caller::set_agent_callsigns(bounded);
    Ok(())
}

fn ensure_main_window(window: &tauri::Window) -> Result<(), String> {
    if window.label() != "main" {
        return Err("only the main window may drive design mode".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_design_set(
    app: AppHandle,
    window: tauri::Window,
    tab_id: i64,
    active: bool,
    theme: Option<serde_json::Value>,
) -> Result<design::Status, String> {
    ensure_main_window(&window)?;
    if tab_id <= 0 {
        return Err("invalid browser tab id".into());
    }
    design::set_active(&app, tab_id, active, theme).await
}

#[tauri::command]
pub async fn browser_design_theme(
    app: AppHandle,
    window: tauri::Window,
    tab_id: i64,
    theme: serde_json::Value,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    if tab_id <= 0 {
        return Err("invalid browser tab id".into());
    }
    design::set_theme(&app, tab_id, &theme).await
}

#[tauri::command]
pub async fn browser_design_command(
    app: AppHandle,
    window: tauri::Window,
    tab_id: i64,
    command: String,
) -> Result<design::Status, String> {
    ensure_main_window(&window)?;
    if tab_id <= 0 {
        return Err("invalid browser tab id".into());
    }
    if command.len() > 32 {
        return Err("unknown design command".into());
    }
    design::command(&app, tab_id, &command).await
}

#[tauri::command]
pub async fn browser_design_capture(
    app: AppHandle,
    window: tauri::Window,
    tab_id: i64,
    workspace: String,
    include_image: Option<bool>,
) -> Result<serde_json::Value, String> {
    ensure_main_window(&window)?;
    if tab_id <= 0 {
        return Err("invalid browser tab id".into());
    }
    design::capture(&app, tab_id, &workspace, include_image.unwrap_or(false)).await
}

#[tauri::command]
pub async fn browser_automation_handle_action(
    app: AppHandle,
    request_json: String,
) -> Result<String, String> {
    if request_json.len() > MAX_ACTION_REQUEST_BYTES {
        return Err(format!(
            "browser automation request exceeds {MAX_ACTION_REQUEST_BYTES} bytes"
        ));
    }
    let value: serde_json::Value =
        serde_json::from_str(&request_json).map_err(|e| format!("invalid json request: {e}"))?;
    let method = value
        .get("action")
        .or_else(|| value.get("method"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing 'action' or 'method' field".to_string())?
        .to_string();

    actions::handle_action_as(&app, &method, value, caller::Caller::internal())
        .await
        .map(|res| res.to_string())
        .map_err(|(code, msg)| format!("[{code}] {msg}"))
}

pub fn on_exit() {
    server::stop_server();
    activity::clear();
    design::clear();
    download::clear();
    registry::clear_tab_locks();
    snapshot::clear_generations();
}

#[cfg(test)]
mod tests {
    use super::{http, on_exit, registry, snapshot};
    use std::sync::Arc;

    #[test]
    fn shutdown_clears_browser_locks_and_snapshot_generations() {
        // It ends the endpoint too.
        let _alone = http::STATE_TEST.blocking_lock();
        let first_lock = registry::get_tab_lock(991_339);
        assert!(snapshot::get_next_generation(991_339) > 0);
        on_exit();
        let second_lock = registry::get_tab_lock(991_339);
        assert!(!Arc::ptr_eq(&first_lock, &second_lock));
        assert_eq!(snapshot::get_current_generation(991_339), 0);
        registry::remove_tab_lock(991_339);
    }
}
