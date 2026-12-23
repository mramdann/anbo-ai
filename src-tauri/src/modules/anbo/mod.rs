//! Modul anbo — diferensiator anbo yang di-inject ke atas Anbo.
//!
//! Anbo sudah punya: terminal ANSI, editor, git, file tree, deteksi status agen
//! (dari layar terminal), auto-update. Modul ini menambah IP unik anbo:
//!   - `resume` — strategi resume sesi per-CLI (discover session-id claude/opencode)
//!   - (menyusul) telegram bridge, dispatcher multi-agen
//!
//! Modul diisolasi (file sendiri di bawah `modules/anbo/`) supaya diff upstream
//! Anbo minim — kita jarang menyentuh file core Anbo.

pub mod agent_sessions;
mod antigravity_session;
pub mod chat;
pub mod claude_models;
mod claude_process;
pub mod cli_models;
pub mod codex_turn;
mod file_holders;
pub mod keep_awake;
pub mod pull_requests;
pub mod resume;
pub mod schedule;
pub mod session_move;
pub mod side_chat;
pub mod transcript;
pub mod usage_history;
