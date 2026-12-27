pub mod agent;
pub mod agent_cli;
pub mod anbo;
pub mod app_data;
pub mod app_links;
pub mod authority;
pub mod browser_automation;
pub mod fs;

pub mod browser;
pub mod browser_external;
pub mod clipboard;
#[cfg(all(windows, debug_assertions))]
pub mod crash_dump;
pub mod git;
pub mod global_voice;
pub mod history;
pub mod lsp;
// Only WebView2 on Windows tells that the page died.
#[cfg_attr(not(windows), allow(dead_code))]
pub mod main_page;
pub mod net;
pub mod panic_log;
pub mod path_env;
pub mod proc;
pub mod project_memory;
pub mod pty;
pub mod remote;
pub mod resource_guard;
pub mod secrets;
pub mod shell;
pub mod skills;
pub mod snapshot;
pub mod usage;
pub mod voice_push_to_talk;
pub mod voice_runtime;
pub mod webview_position;
pub mod webview_pump;
pub mod window_fit;
pub mod window_frame;
pub mod window_menu_key;
pub mod window_open;
pub mod workspace;
