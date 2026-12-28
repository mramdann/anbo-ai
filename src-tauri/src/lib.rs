pub mod modules;

use modules::{
    agent, agent_cli, anbo, app_data, browser, browser_automation, fs, git, global_voice, history,
    lsp, net, proc, project_memory, pty, secrets, shell, voice_runtime, webview_position,
    window_fit, window_frame, window_menu_key, window_open, workspace,
};
use std::path::PathBuf;
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use tauri::PhysicalPosition;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_window_state::StateFlags;

/// Drained on first read so HMR / re-mounts can't replay the launch dir.
#[derive(Default)]
struct LaunchDir(Mutex<Option<String>>);

/// Drained on first read so HMR / re-mounts can't replay the launch files.
#[derive(Default)]
struct LaunchFiles(Mutex<Vec<String>>);

/// Folders other launches handed to this window, waiting for the frontend:
/// one handed over while the window still boots comes before anything
/// listens, so the event alone lost it. Drained on read, so none opens twice.
#[derive(Default)]
struct LaunchFolders(Mutex<Vec<String>>);

#[tauri::command]
fn get_launch_dir(state: State<'_, LaunchDir>) -> Option<String> {
    state.0.lock().expect("LaunchDir mutex poisoned").take()
}

#[tauri::command]
fn get_launch_files(state: State<'_, LaunchFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().expect("LaunchFiles mutex poisoned"))
}

#[tauri::command]
fn get_launch_folders(state: State<'_, LaunchFolders>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().expect("LaunchFolders mutex poisoned"))
}

/// Release CI sets this environment variable to verify that the packaged
/// WebView2 application reaches the first committed React layout. Normal user
/// launches do no work here and keep the exact same startup path.
#[tauri::command]
fn packaged_smoke_ready(app: tauri::AppHandle) -> Result<bool, String> {
    let Ok(marker) = std::env::var("ANBO_PACKAGED_SMOKE_MARKER") else {
        return Ok(false);
    };
    let marker = PathBuf::from(marker);
    if let Some(parent) = marker.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(&marker, b"frontend-ready\n").map_err(|error| error.to_string())?;
    app.exit(0);
    Ok(true)
}

#[tauri::command]
fn refresh_window_presentation(app: tauri::AppHandle, window: tauri::Window) -> Result<(), String> {
    let Some(webview) = app.get_webview(window.label()) else {
        return Err("current webview is unavailable".to_string());
    };
    browser::embed::refresh_webview_presentation(&webview)
}

enum LaunchEntry {
    Dir(PathBuf),
    File(PathBuf),
}

#[derive(Default, Debug, PartialEq)]
struct LaunchTarget {
    dir: Option<String>,
    files: Vec<String>,
}

/// First dir arg (else the first file's parent) becomes the workspace; every
/// file arg is opened. Kept free of fs/env access so it stays unit-testable.
fn resolve_launch_target(entries: Vec<LaunchEntry>) -> LaunchTarget {
    let mut dir = None;
    let mut files = Vec::new();
    for entry in entries {
        match entry {
            LaunchEntry::Dir(path) => {
                if dir.is_none() {
                    dir = Some(fs::to_canon(&path));
                }
            }
            LaunchEntry::File(path) => {
                if dir.is_none() {
                    dir = path.parent().map(fs::to_canon);
                }
                files.push(fs::to_canon(&path));
            }
        }
    }
    LaunchTarget { dir, files }
}

/// The existing paths among command-line arguments (program name excluded),
/// relative ones taken from `cwd` when the launch came from another process.
fn launch_entries(
    args: impl IntoIterator<Item = String>,
    cwd: Option<&std::path::Path>,
) -> Vec<LaunchEntry> {
    args.into_iter()
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| match cwd {
            Some(cwd) => cwd.join(arg),
            None => PathBuf::from(arg),
        })
        .filter_map(|path| std::fs::canonicalize(path).ok())
        .filter_map(|path| {
            let meta = std::fs::metadata(&path).ok()?;
            Some(if meta.is_dir() {
                LaunchEntry::Dir(path)
            } else {
                LaunchEntry::File(path)
            })
        })
        .collect()
}

fn parse_launch_target() -> LaunchTarget {
    resolve_launch_target(launch_entries(std::env::args().skip(1), None))
}

/// Anbo was started again while this one runs: a shortcut, an "Open With"
/// file or a folder on the command line. The single-instance plugin ends that
/// process and hands its arguments here, so this window comes forward and
/// opens what the launch asked for, as a cold start with them would have.
fn handle_second_launch<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    args: Vec<String>,
    cwd: String,
) {
    if let Some(window) = app.get_window("main") {
        // Only a window the user can see comes forward; showing a hidden one
        // stays with the frontend, which does it once it has painted.
        if window.is_visible().unwrap_or(false) {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    // The plugin calls this on the main thread; a path on a slow network
    // share must not stall the window while it resolves.
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let target = resolve_launch_target(launch_entries(
            args.into_iter().skip(1),
            Some(std::path::Path::new(&cwd)),
        ));
        log::info!(
            "[windows] another launch was handed to this window ({} files{})",
            target.files.len(),
            if target.dir.is_some() {
                ", a folder"
            } else {
                ""
            }
        );
        if let Some(dir) = &target.dir {
            if let Some(registry) = app.try_state::<workspace::WorkspaceRegistry>() {
                let _ = registry.authorize(dir);
            }
        }
        if !target.files.is_empty() {
            // Seeded too, for a launch that lands before the frontend listens.
            if let Some(state) = app.try_state::<LaunchFiles>() {
                *state.0.lock().expect("LaunchFiles mutex poisoned") = target.files.clone();
            }
            let _ = app.emit("anbo:open-file", target.files);
        } else if let Some(dir) = target.dir {
            // A folder on the command line is a request for a shell there. It
            // waits in the queue; the event only says one is waiting.
            if let Some(state) = app.try_state::<LaunchFolders>() {
                state
                    .0
                    .lock()
                    .expect("LaunchFolders mutex poisoned")
                    .push(dir.clone());
            }
            let _ = app.emit("anbo:open-folder", dir);
        }
    });
}

/// Settings' size when nothing is saved, in logical pixels.
const SETTINGS_SIZE: (f64, f64) = (900.0, 700.0);

/// Top-left that centers a box of `size` over the box at `origin` with
/// `extent`, all in the same units.
#[cfg(any(target_os = "windows", test))]
fn centered_origin(origin: (f64, f64), extent: (f64, f64), size: (f64, f64)) -> (f64, f64) {
    (
        (origin.0 + (extent.0 - size.0) / 2.0).round(),
        (origin.1 + (extent.1 - size.1) / 2.0).round(),
    )
}

/// Where Settings starts when window-state has no place for it: over the main
/// window, unless that is minimized or unavailable.
#[cfg(target_os = "windows")]
fn settings_origin_over_main(app: &tauri::AppHandle) -> Option<(f64, f64)> {
    let main = app.get_window("main")?;
    if main.is_minimized().unwrap_or(true) {
        return None;
    }
    let scale = main.scale_factor().ok()?;
    let position = main.outer_position().ok()?.to_logical::<f64>(scale);
    let size = main.outer_size().ok()?.to_logical::<f64>(scale);
    Some(centered_origin(
        (position.x, position.y),
        (size.width, size.height),
        SETTINGS_SIZE,
    ))
}

/// Opening Settings can fail without a window or an error to show for it, so
/// each request and its outcome are logged.
#[tauri::command]
async fn open_settings_window(app: tauri::AppHandle, tab: Option<String>) -> Result<(), String> {
    let at = tab.as_deref().filter(|tab| !tab.is_empty());
    log::info!(
        "[windows] opening Settings{}",
        at.map(|tab| format!(" at {tab}")).unwrap_or_default()
    );
    let result = open_settings(&app, tab);
    if let Err(error) = &result {
        log::warn!("[windows] opening Settings failed: {error}");
    }
    result
}

fn open_settings(app: &tauri::AppHandle, tab: Option<String>) -> Result<(), String> {
    let url_path = match tab.as_deref() {
        Some(t) if !t.is_empty() => format!("settings.html?tab={}", t),
        _ => "settings.html".to_string(),
    };

    if let Some(window) = app.get_webview_window("settings") {
        #[cfg(target_os = "macos")]
        let _ = window.set_always_on_top(true);
        // The screen may have changed while Settings stayed open but hidden.
        window_fit::fit(&window.as_ref().window());
        let _ = window_open::show("the Settings window", &window);
        let _ = window.set_focus();
        if let Some(t) = tab.as_deref().filter(|s| !s.is_empty()) {
            // emit() serializes via JSON — no string-escape footgun, unlike
            // eval() with format!(). Frontend listens via Tauri event API.
            let _ = window.emit("anbo:settings-tab", t);
        }
        return Ok(());
    }

    // Described once per attempt: Settings opens in the main window's browser
    // process first (see window_open).
    let _window = window_open::build_beside_main("the Settings window", || {
        let builder =
            WebviewWindowBuilder::new(app, "settings", WebviewUrl::App(url_path.clone().into()))
                .title("Settings")
                .inner_size(SETTINGS_SIZE.0, SETTINGS_SIZE.1)
                .min_inner_size(820.0, 620.0)
                .resizable(true)
                .visible(false);
        // A popup window created without a position lands in the screen's
        // top-left corner on Windows. Start centered over the main window
        // instead; window-state still moves it to its saved place when it has
        // one.
        #[cfg(target_os = "windows")]
        let builder = match settings_origin_over_main(app) {
            Some((x, y)) => builder.position(x, y),
            None => builder.center(),
        };
        // On Windows/Linux the settings window is parented to the main window
        // (below), which keeps it above main without floating above every
        // other app. macOS has no parent there, so it opts into always-on-top
        // instead.

        // Tie lifecycle to the main window so settings minimizes/closes with
        // it. macOS: skip parent() — child + always_on_top leaves the settings
        // webview behind the main window except while the parent is being
        // dragged (#33). Windows finds main as a plain window and makes it the
        // owner, which is all parent() does there: once main hosts browser
        // tabs it holds several webviews, get_webview_window("main") is None,
        // and Settings came out unowned (its own taskbar button, free to fall
        // behind main).
        #[cfg(target_os = "windows")]
        let builder = match app.get_window("main") {
            Some(main) => builder.owner_raw(main.hwnd().map_err(|e| e.to_string())?),
            None => builder,
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let builder = if let Some(main) = app.get_webview_window("main") {
            builder.parent(&main).map_err(|e| e.to_string())?
        } else {
            builder
        };

        #[cfg(target_os = "macos")]
        let builder = builder
            .always_on_top(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);

        // On Linux/Windows we render our own titlebar, so drop native chrome
        // and make the window transparent.
        #[cfg(any(target_os = "linux", target_os = "windows"))]
        let builder = builder.decorations(false).transparent(true);

        Ok(builder)
    })?;

    // Some Linux compositors (GNOME/Mutter with CSD-by-default) ignore the
    // builder-time decorations flag — re-assert it after realize.
    #[cfg(target_os = "linux")]
    {
        let _ = _window.set_decorations(false);
    }

    #[cfg(target_os = "macos")]
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(main_pos), Ok(main_size), Ok(settings_size)) = (
            main.outer_position(),
            main.outer_size(),
            _window.outer_size(),
        ) {
            let x = main_pos.x
                + ((main_size.width as i32).saturating_sub(settings_size.width as i32)) / 2;
            let y = main_pos.y
                + ((main_size.height as i32).saturating_sub(settings_size.height as i32)) / 2;
            let _ = _window.set_position(PhysicalPosition::new(x, y));
        } else {
            let _ = _window.center();
        }
    }

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Stack for each async worker. Tauri's own runtime gives tokio's 2 MiB, and
/// the browser actions nest (browser_type with submit runs browser_press
/// inside it): a debug build's frames for them passed 2 MiB, and Dev died of a
/// stack overflow on browser_type with submit and waitFor (round 65).
const ASYNC_WORKER_STACK: usize = 8 * 1024 * 1024;

/// Hands Tauri a multi-thread runtime whose workers have `ASYNC_WORKER_STACK`.
/// Before anything spawns on Tauri's runtime; it lives as long as the app.
fn use_roomy_async_runtime() {
    match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("tokio-rt-worker")
        .thread_stack_size(ASYNC_WORKER_STACK)
        .build()
    {
        Ok(runtime) => {
            tauri::async_runtime::set(runtime.handle().clone());
            std::mem::forget(runtime);
        }
        // Tauri then starts its own, with the default stack.
        Err(error) => eprintln!("could not start the async runtime: {error}"),
    }
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    // A hook command an older Anbo wrote into an agent's config. Startup
    // removes them from every space; one it never reached is answered here
    // instead of starting another Anbo.
    if let Some("__anbo_hook" | "__anbo_notify") = args.get(1).map(String::as_str) {
        agent::answer_leftover_hook(
            args.get(2).map_or("", String::as_str),
            args.get(3).map_or("", String::as_str),
        );
        std::process::exit(0);
    }

    use_roomy_async_runtime();

    let launch = parse_launch_target();
    let cli_dir = launch.dir.clone();
    workspace::init_launch_cwd(cli_dir.as_deref());

    let context = tauri::generate_context!();
    let data_paths = app_data::prepare(&context.config().identifier)
        .expect("failed to prepare Anbo local data directory");
    log::info!("using local data directory {}", data_paths.root.display());
    let window_state_path = data_paths.window_state.to_string_lossy().into_owned();

    let builder = tauri::Builder::default();
    // First, so a second start hands its arguments to this one and exits
    // before any other plugin or the setup below touches shared state.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(handle_second_launch));
    #[cfg(target_os = "linux")]
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
    builder
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let Ok(expected) = global_voice::SHORTCUT
                            .parse::<tauri_plugin_global_shortcut::Shortcut>()
                        else {
                            return;
                        };
                        if shortcut.id() == expected.id() {
                            global_voice::handle_shortcut(app);
                        } else if modules::snapshot::SHORTCUT
                            .parse::<tauri_plugin_global_shortcut::Shortcut>()
                            .is_ok_and(|snapshot| shortcut.id() == snapshot.id())
                        {
                            modules::snapshot::handle_shortcut(app);
                        }
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Before window-state, whose restore moves a window (see webview_position).
        .plugin(webview_position::init())
        // Before window-state, so a restored size is measured against the
        // frame the window keeps (see window_frame).
        .plugin(window_frame::init())
        // Alt alone would put a window in the menu loop (see window_menu_key).
        .plugin(window_menu_key::init())
        // Skip restoring VISIBLE — frontend calls window.show() after first
        // paint so the user never sees a transparent window-shadow flash on
        // Windows/Linux.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_filename(window_state_path)
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .build(),
        )
        // After window-state: a window is fitted to its screen where that
        // plugin put it (see window_fit).
        .plugin(window_fit::init())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            // The plugin defaults to one 40 KB file that is discarded once full.
            // Anbo runs for days with many terminals and agents, so that budget
            // is spent in hours and every incident report arrives with an empty
            // log. Keep five 5 MB files instead, bounded at 25 MB on disk, and
            // stamp them in local time so they line up with what a user reports.
            tauri_plugin_log::Builder::new()
                .level(tauri_plugin_log::log::LevelFilter::Info)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                .max_file_size(5 * 1024 * 1024)
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        // Its link script also ran in Anbo's browser tabs and broke their new-tab
        // links; app_links keeps it for Anbo's own windows.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(modules::app_links::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|_app| {
            // First, so any panic from here on also lands in Anbo's own log
            // folder, with its place and backtrace, before Anbo goes down.
            if let Ok(log_dir) = _app.path().app_log_dir() {
                // A native crash leaves no panic; Dev writes its minidump there.
                #[cfg(all(windows, debug_assertions))]
                modules::crash_dump::install(&log_dir);
                modules::panic_log::install(log_dir);
            }
            browser_automation::server::cleanup_stale_descriptor();
            // On the UI thread: WebView2's pump here can sleep through a wake-up
            // that a full message queue lost, which stalls the page's IPC.
            #[cfg(windows)]
            modules::webview_pump::keep_awake();
            // Before the first tab exists, so the only host it can find is one a
            // previous run left behind.
            #[cfg(windows)]
            browser::host::reap_orphaned_host(_app.handle());
            // After an update, an earlier browser Setup still holds the last
            // version's extension files and native host.
            #[cfg(windows)]
            modules::browser_external::setup::refresh_installed(_app.handle());
            // Before any command can resolve the runtime root, so install,
            // start and status all agree on one location from the first call.
            voice_runtime::migrate_legacy_runtime();
            match agent::cleanup_legacy_global_integrations() {
                Ok(count) if count > 0 => {
                    log::info!("removed {count} legacy global agent integration(s)")
                }
                Ok(_) => {}
                Err(error) => {
                    log::warn!("could not fully remove legacy global agent integrations: {error}")
                }
            }
            match pty::shell_init::cleanup_legacy_global_integration() {
                Ok(true) => log::info!("removed legacy global Fish integration"),
                Ok(false) => {}
                Err(error) => {
                    log::warn!("could not remove legacy global Fish integration: {error}")
                }
            }
            // macOS skips parent() for the settings window, so tie its lifecycle
            // to the main window here instead. Other platforms keep parent().
            #[cfg(target_os = "macos")]
            if let Some(main) = _app.get_webview_window("main") {
                let handle = _app.handle().clone();
                main.on_window_event(move |event| {
                    if matches!(
                        event,
                        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                    ) {
                        if let Some(settings) = handle.get_webview_window("settings") {
                            let _ = settings.close();
                        }
                    }
                });
            }
            if let Some(main) = _app.get_webview_window("main") {
                let handle = _app.handle().clone();
                main.on_window_event(move |event| {
                    modules::browser_external::dock::window_changed();
                    if matches!(event, WindowEvent::Destroyed) {
                        global_voice::shutdown(&handle);
                    }
                });
            }
            // Whether the user is in Anbo, for the dock, from Windows itself.
            modules::browser_external::dock::watch_front(_app.handle());
            // Settings and the AnboVoice orb open in this browser process, which
            // keeps the runtime it started with when WebView2 updates itself.
            window_open::remember_main_environment(_app.handle());
            modules::main_page::watch(_app.handle());
            // Remote access comes back only if the user left it on.
            modules::remote::restore(_app.handle());
            Ok(())
        })
        .manage(pty::PtyState::default())
        .manage(shell::ShellState::default())
        .manage(secrets::SecretsState::default())
        .manage(fs::watch::FsWatchState::default())
        .manage(history::HistoryState::default())
        .manage(lsp::LspState::default())
        .manage(voice_runtime::WhisperRuntimeState::default())
        .manage(global_voice::GlobalVoiceState::default())
        .manage(fs::grep::ContentSearchState::default())
        .manage({
            let registry = workspace::WorkspaceRegistry::default();
            workspace::bootstrap_registry(&registry);
            if let Some(ref launch_dir) = cli_dir {
                let _ = registry.authorize(launch_dir);
            }
            registry
        })
        .manage(LaunchDir(Mutex::new(cli_dir)))
        .manage(LaunchFiles(Mutex::new(launch.files)))
        .manage(LaunchFolders::default())
        .invoke_handler(tauri::generate_handler![
            modules::resource_guard::resource_admit_agent,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            pty::pty_page_start,
            pty::pty_close_left,
            pty::pty_adopt,
            pty::pty_agent_again,
            pty::pty_attach,
            pty::pty_output_status,
            pty::pty_has_foreground_process,
            pty::pty_foreground_processes,
            pty::ports::pty_listening_ports,
            pty::ports::pty_stop_process,
            modules::usage::usage_snapshot,
            pty::pty_has_foreground_job,
            pty::pty_shell_name,
            pty::pty_list_shells,
            modules::clipboard::clipboard_read_text,
            modules::clipboard::clipboard_write_text,
            fs::browse::fs_browse,
            fs::tree::list_subdirs_command,
            fs::tree::fs_read_dir_command,
            fs::file::fs_read_file,
            fs::file::fs_write_file,
            fs::file::fs_stat,
            fs::file::fs_canonicalize,
            project_memory::project_memory_read,
            fs::mutate::fs_create_file,
            fs::mutate::fs_create_dir,
            fs::mutate::fs_rename,
            fs::mutate::fs_delete,
            fs::recycle::fs_trash,
            fs::mutate::fs_copy,
            fs::watch::fs_watch_add,
            fs::watch::fs_watch_remove,
            lsp::lsp_detect,
            lsp::lsp_host_pid,
            lsp::lsp_resolve_root,
            lsp::lsp_spawn,
            lsp::lsp_send,
            lsp::lsp_kill,
            fs::search::fs_search_command,
            fs::search::fs_list_files_command,
            fs::grep::fs_grep_command,
            fs::grep::fs_grep_interactive_command,
            fs::grep::fs_glob_command,
            browser::data::browser_data_usage,
            browser::data::browser_clear_data,
            browser::embed::browser_embed_update,
            browser::embed::browser_embed_begin_session,
            browser::embed::browser_embed_navigate,
            browser::embed::browser_embed_dispatch,
            browser::embed::browser_embed_url,
            browser::embed::browser_embed_focus,
            browser::embed::browser_embed_insert_text,
            browser::embed::browser_embed_snapshot,
            browser::embed::browser_embed_set_ui_overlay,
            browser::embed::browser_embed_set_punch_hole,
            browser::embed::browser_embed_set_zoom,
            browser::embed::browser_embed_set_viewport,
            browser::embed::browser_embed_suspend_all_presentations,
            browser::embed::browser_embed_release,
            browser::embed::browser_embed_close,
            browser::embed::browser_embed_suspend,
            browser::embed::browser_embed_reconcile,
            browser_automation::browser_automation_start,
            browser_automation::browser_automation_stop,
            browser_automation::browser_mcp_status,
            browser_automation::browser_mcp_retry,
            browser_automation::outside::mcp_outside_status,
            browser_automation::outside::mcp_outside_enable,
            browser_automation::outside::mcp_outside_code,
            browser_automation::outside::mcp_outside_cancel,
            browser_automation::outside::mcp_outside_revoke,
            modules::browser_external::browser_external_connections,
            modules::browser_external::dock::browser_external_dock,
            modules::browser_external::dock::browser_external_front,
            modules::browser_external::target::browser_external_bind,
            modules::browser_external::control::browser_external_control,
            modules::browser_external::target::browser_external_unbind,
            modules::browser_external::browser_external_approve,
            modules::browser_external::browser_external_disconnect,
            modules::browser_external::browser_external_leave,
            modules::browser_external::browser_external_list_tabs,
            modules::browser_external::browser_external_select_tab,
            modules::browser_external::browser_external_open_tab,
            modules::browser_external::browser_external_release_tab,
            modules::browser_external::setup::browser_external_setup,
            browser_automation::browser_automation_handle_action,
            browser_automation::browser_set_agent_callsigns,
            browser_automation::browser_automation_finish_turn,
            browser_automation::ui_reply,
            browser_automation::browser_note_opened_from,
            browser_automation::browser_design_set,
            browser_automation::browser_design_command,
            browser_automation::browser_design_capture,
            browser_automation::browser_design_theme,
            git::commands::git_resolve_repo,
            git::commands::git_panel_snapshot,
            git::commands::git_status,
            git::commands::git_diff,
            git::commands::git_diff_content,
            git::commands::git_stage,
            git::commands::git_unstage,
            git::commands::git_discard,
            git::commands::git_commit,
            git::commands::git_fetch,
            git::commands::git_pull_ff_only,
            git::commands::git_push,
            git::commands::git_log,
            git::commands::git_show_commit,
            git::commands::git_commit_files,
            git::commands::git_commit_file_diff,
            git::commands::git_remote_url,
            git::commands::git_list_branches,
            git::commands::git_checkout_branch,
            git::worktree::git_worktree_create,
            git::worktree::git_worktree_remove,
            git::checkpoint::git_checkpoint_capture,
            git::checkpoint::git_checkpoint_list,
            git::checkpoint::git_checkpoint_diff,
            git::checkpoint::git_checkpoint_base,
            git::checkpoint::git_checkpoint_commits,
            git::checkpoint::git_checkpoint_revert_plan,
            git::checkpoint::git_checkpoint_revert,
            shell::shell_run_command,
            shell::shell_session_open,
            shell::shell_session_run,
            shell::shell_session_stop,
            shell::shell_session_close,
            shell::shell_bg_spawn,
            shell::shell_bg_logs,
            shell::shell_bg_kill,
            shell::shell_bg_list,
            workspace::wsl_list_distros,
            workspace::wsl_home,
            workspace::workspace_authorize,
            workspace::workspace_current_dir,
            get_launch_dir,
            get_launch_folders,
            get_launch_files,
            packaged_smoke_ready,
            refresh_window_presentation,
            open_settings_window,
            agent::agent_cleanup_hooks,
            agent_cli::agent_cli_status,
            agent_cli::opencode_shares_a_server,
            agent::agent_configure_mcp,
            anbo::codex_turn::anbo_watch_codex_turn,
            anbo::codex_turn::anbo_unwatch_codex_turn,
            anbo::transcript::anbo_watch_agent_usage,
            anbo::transcript::anbo_unwatch_agent_usage,
            anbo::chat::anbo_watch_agent_chat,
            anbo::chat::anbo_earlier_agent_chat,
            anbo::chat::anbo_unwatch_agent_chat,
            anbo::chat::anbo_watch_agent_subchat,
            anbo::chat::anbo_chat_save_attachment,
            modules::remote::remote_status,
            modules::remote::remote_configure,
            modules::remote::remote_pair_start,
            modules::remote::remote_pair_cancel,
            modules::remote::remote_revoke,
            modules::remote::remote_push,
            modules::remote::remote_set_roots,
            modules::remote::remote_window_ready,
            modules::remote::remote_cloudflare_sign_in,
            modules::remote::remote_address_drop,
            modules::remote::remote_computer_code,
            modules::remote::remote_join,
            modules::remote::remote_computers,
            modules::remote::remote_computer_rename,
            modules::remote::remote_computer_remove,
            modules::remote::remote_computer_open,
            modules::remote::remote_publish,
            anbo::chat::anbo_export_agent_thread,
            anbo::pull_requests::anbo_list_pull_requests,
            anbo::chat::anbo_chat_file,
            anbo::agent_sessions::anbo_list_agent_sessions,
            anbo::agent_sessions::anbo_search_agent_sessions,
            anbo::schedule::anbo_run_gate_script,
            anbo::chat::anbo_agent_last_reply,
            anbo::side_chat::anbo_side_chat_run,
            anbo::side_chat::anbo_side_chat_stop,
            anbo::side_chat::anbo_subagent_overview,
            anbo::chat::anbo_chat_image,
            anbo::claude_models::anbo_claude_models,
            anbo::cli_models::anbo_cli_models,
            anbo::keep_awake::anbo_keep_awake,
            anbo::transcript::anbo_claude_statusline,
            anbo::usage_history::anbo_agent_usage_history,
            anbo::resume::anbo_find_agent_session,
            anbo::session_move::anbo_moved_agent_session,
            secrets::secrets_get,
            secrets::secrets_set,
            secrets::secrets_delete,
            secrets::secrets_get_all,
            net::lm_ping,
            net::ai_http_request,
            net::ai_http_stream,
            net::ai_http_cancel,
            history::history_suggest,
            history::history_commands,
            history::history_record,
            history::history_list,
            voice_runtime::whisper_runtime_status,
            voice_runtime::whisper_runtime_install,
            voice_runtime::whisper_runtime_cancel_install,
            voice_runtime::whisper_runtime_start,
            voice_runtime::whisper_runtime_stop,
            voice_runtime::whisper_runtime_uninstall,
            global_voice::global_voice_status,
            modules::snapshot::anbo_snapshot_windows,
            modules::snapshot::anbo_snapshot_window,
            modules::snapshot::anbo_snapshot_text,
            modules::snapshot::anbo_snapshot_shortcut,
            global_voice::global_voice_set_enabled,
            global_voice::global_voice_show_orb,
            global_voice::global_voice_set_push_to_talk,
            global_voice::global_voice_capture_target,
            global_voice::global_voice_clear_target,
            global_voice::global_voice_remember_foreground,
            global_voice::global_voice_insert_text,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                // Servers exit on stdin EOF, but destructors are not guaranteed
                // on process exit; kill explicitly.
                tauri::RunEvent::Exit => {
                    modules::browser_external::dock::shutdown();
                    browser_automation::on_exit();
                    modules::remote::on_exit();
                    browser::embed::clear_lifecycle_state();
                    net::cancel_all_streams();
                    proc::kill_all();
                    if let Some(state) = app.try_state::<fs::watch::FsWatchState>() {
                        state.clear();
                    }
                    if let Some(state) = app.try_state::<shell::ShellState>() {
                        state.kill_all();
                    }
                    if let Some(state) = app.try_state::<lsp::LspState>() {
                        state.kill_all();
                    }
                }
                // macOS delivers "Open With" files here, not as argv (cold and
                // warm start, several at once). Seed the drain-once state and
                // emit; canonicalize so the /tmp -> /private/tmp symlink can't
                // defeat openFileTab's path dedupe against a CLI launch.
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => {
                    let entries = urls
                        .iter()
                        .filter_map(|u| u.to_file_path().ok())
                        .filter_map(|p| std::fs::canonicalize(p).ok())
                        .filter(|p| p.is_file())
                        .map(LaunchEntry::File)
                        .collect();
                    let target = resolve_launch_target(entries);
                    if target.files.is_empty() {
                        return;
                    }
                    if let Some(dir) = &target.dir {
                        if let Some(registry) = app.try_state::<workspace::WorkspaceRegistry>() {
                            let _ = registry.authorize(dir);
                        }
                        if let Some(state) = app.try_state::<LaunchDir>() {
                            *state.0.lock().expect("LaunchDir mutex poisoned") = Some(dir.clone());
                        }
                    }
                    if let Some(state) = app.try_state::<LaunchFiles>() {
                        *state.0.lock().expect("LaunchFiles mutex poisoned") = target.files.clone();
                    }
                    let _ = app.emit("anbo:open-file", target.files);
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod launch_target_tests {
    use super::{resolve_launch_target, LaunchEntry, LaunchTarget};
    use std::path::PathBuf;

    #[test]
    fn no_entries_resolves_to_empty() {
        assert_eq!(resolve_launch_target(vec![]), LaunchTarget::default());
    }

    #[test]
    fn dir_arg_sets_workspace_and_opens_nothing() {
        let out = resolve_launch_target(vec![LaunchEntry::Dir(PathBuf::from("/home/u/proj"))]);
        assert_eq!(out.dir.as_deref(), Some("/home/u/proj"));
        assert!(out.files.is_empty());
    }

    #[test]
    fn file_arg_opens_file_and_uses_parent_as_workspace() {
        let out = resolve_launch_target(vec![LaunchEntry::File(PathBuf::from(
            "/home/u/proj/main.rs",
        ))]);
        assert_eq!(out.dir.as_deref(), Some("/home/u/proj"));
        assert_eq!(out.files, vec!["/home/u/proj/main.rs".to_string()]);
    }

    #[test]
    fn multiple_files_all_open_and_first_parent_wins() {
        let out = resolve_launch_target(vec![
            LaunchEntry::File(PathBuf::from("/a/one.txt")),
            LaunchEntry::File(PathBuf::from("/b/two.txt")),
        ]);
        assert_eq!(out.dir.as_deref(), Some("/a"));
        assert_eq!(
            out.files,
            vec!["/a/one.txt".to_string(), "/b/two.txt".to_string()]
        );
    }

    #[test]
    fn explicit_dir_takes_precedence_over_file_parent() {
        let out = resolve_launch_target(vec![
            LaunchEntry::Dir(PathBuf::from("/workspace")),
            LaunchEntry::File(PathBuf::from("/other/x.rs")),
        ]);
        assert_eq!(out.dir.as_deref(), Some("/workspace"));
        assert_eq!(out.files, vec!["/other/x.rs".to_string()]);
    }

    #[test]
    fn a_handed_over_launch_resolves_relative_paths_from_its_own_cwd() {
        let cwd = tempfile::tempdir().unwrap();
        std::fs::write(cwd.path().join("note.md"), "x").unwrap();
        std::fs::create_dir(cwd.path().join("proj")).unwrap();
        let canon = |name: &str| cwd.path().join(name).canonicalize().unwrap();
        let entries = super::launch_entries(
            ["--flag", "proj", "note.md", "missing.txt"].map(String::from),
            Some(cwd.path()),
        );
        assert_eq!(entries.len(), 2);
        assert!(matches!(&entries[0], LaunchEntry::Dir(path) if *path == canon("proj")));
        assert!(matches!(&entries[1], LaunchEntry::File(path) if *path == canon("note.md")));
    }
}

#[cfg(test)]
mod settings_position_tests {
    use super::{centered_origin, SETTINGS_SIZE};

    #[test]
    fn centers_settings_over_a_maximized_main_window() {
        // A maximized window's outer box runs 8 px past each screen edge.
        let origin = centered_origin((-8.0, -8.0), (1936.0, 962.0), SETTINGS_SIZE);
        assert_eq!(origin, (510.0, 123.0));
        assert_eq!(origin.0 + SETTINGS_SIZE.0 / 2.0, 960.0);
    }

    #[test]
    fn stays_centered_when_main_is_smaller_than_settings() {
        assert_eq!(
            centered_origin((100.0, 50.0), (800.0, 600.0), SETTINGS_SIZE),
            (50.0, 0.0)
        );
    }
}
