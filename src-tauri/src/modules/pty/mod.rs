mod agent_detect;
mod da_filter;
mod modes;
mod output;
pub mod ports;
mod session;
pub(crate) mod shell_init;

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;

use base64::Engine as _;
use portable_pty::PtySize;
use tauri::ipc::{Channel, InvokeBody, Response};
use tauri::Emitter;

use crate::modules::workspace::{user_spawn_cwd_or_home, WorkspaceEnv, WorkspaceRegistry};
use session::{OutputStatus, Session};

pub struct PtyState {
    sessions: RwLock<HashMap<u32, Arc<Session>>>,
    // Starts at 1 so freshly-handed-out ids are never 0, which the frontend
    // sometimes treats as "unset". Increments monotonically; never reused.
    next_id: AtomicU32,
    // Anbo's page died while these ran: the page that comes next takes them
    // over instead of closing them (`pty_page_start`).
    page_gone: AtomicBool,
}

impl Default for PtyState {
    fn default() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            next_id: AtomicU32::new(1),
            page_gone: AtomicBool::new(false),
        }
    }
}

/// A terminal's processes for the usage view: its session id (the one the UI
/// holds for the leaf), its shell, and every process of its job.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalProcesses {
    pub pty_id: u32,
    pub shell_pid: u32,
    pub pids: Vec<u32>,
}

impl PtyState {
    /// Anbo's page has died. Its terminals run on and keep their output for
    /// the page that comes next. Returns how many there are.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn note_page_gone(&self) -> usize {
        self.page_gone.store(true, Ordering::Release);
        let sessions = self.sessions.read().unwrap();
        for session in sessions.values() {
            session.output.page_gone();
        }
        sessions.len()
    }

    /// Every live terminal's processes. Reads the jobs only: nothing is asked of
    /// the shells.
    pub(crate) fn usage_terminals(&self) -> Vec<TerminalProcesses> {
        let sessions: Vec<(u32, Arc<Session>)> = self
            .sessions
            .read()
            .unwrap()
            .iter()
            .map(|(id, session)| (*id, session.clone()))
            .collect();
        sessions
            .into_iter()
            .filter(|(_, session)| session.shell_pid != 0 && !session.has_exited())
            .map(|(pty_id, session)| TerminalProcesses {
                pty_id,
                shell_pid: session.shell_pid,
                pids: session.usage_pids(),
            })
            .collect()
    }

    pub(crate) fn is_live(&self, id: u32) -> bool {
        self.sessions
            .read()
            .unwrap()
            .get(&id)
            .is_some_and(|session| !session.exited.load(Ordering::Acquire))
    }

    /// The processes of a live terminal: its shell and what runs in it, or the
    /// shell alone where Anbo has no job for them.
    pub(crate) fn processes_of(&self, id: u32) -> Vec<u32> {
        let session = self.sessions.read().unwrap().get(&id).cloned();
        session
            .filter(|session| !session.has_exited())
            .map(|session| session.usage_pids())
            .unwrap_or_default()
    }

    /// The title a terminal's program last set (OSC 0 or 2), if it set one.
    pub(crate) fn title_of(&self, id: u32) -> Option<String> {
        let session = self.sessions.read().unwrap().get(&id).cloned()?;
        let title = session.title.lock().unwrap().clone();
        title
    }

    #[cfg(windows)]
    pub(crate) fn owner_of_process(&self, pid: u32) -> Option<u32> {
        let sessions = self.sessions.read().ok()?;
        if pid == 0 || sessions.len() > 512 {
            return None;
        }
        let mut owners = sessions.iter().filter_map(|(id, session)| {
            (!session.exited.load(Ordering::Acquire)
                && session._job.as_ref().is_some_and(|job| job.contains(pid)))
            .then_some(*id)
        });
        let owner = owners.next()?;
        // Ambiguous nested ownership is not safe to attribute automatically.
        owners.next().is_none().then_some(owner)
    }

    pub(super) fn take(&self, id: u32) -> Option<Arc<Session>> {
        let session = self.sessions.write().unwrap().remove(&id);
        crate::modules::anbo::codex_turn::stop_pty(id);
        crate::modules::anbo::transcript::stop_pty(id);
        crate::modules::anbo::chat::stop_pty(id);
        session
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pty_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, PtyState>,
    registry: tauri::State<'_, WorkspaceRegistry>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    workspace: Option<WorkspaceEnv>,
    blocks: Option<bool>,
    shell: Option<String>,
    pane: Option<String>,
    on_data: Channel<Response>,
) -> Result<u32, String> {
    crate::modules::resource_guard::admit(crate::modules::resource_guard::Workload::Terminal)?;
    let workspace = WorkspaceEnv::from_option(workspace);
    let blocks = blocks.unwrap_or(false);
    let cwd = user_spawn_cwd_or_home(&registry, cwd.as_deref(), &workspace);
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let session = tauri::async_runtime::spawn_blocking(move || {
        session::spawn(
            id, app, cols, rows, cwd, workspace, blocks, shell, pane, on_data,
        )
        .map(|(s, _)| s)
    })
    .await
    .map_err(|e| {
        log::error!("pty_open join failed: {e}");
        e.to_string()
    })?
    .map_err(|e| {
        log::error!("pty_open failed: {e}");
        e
    })?;
    state.sessions.write().unwrap().insert(id, session);
    // The shell can exit before this insert (instant failure, `exit` in an rc
    // file); the waiter's reap then ran with the id absent. Re-check and reap
    // so the pseudoconsole isn't stranded.
    let exited = state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .map(|s| s.exited.load(Ordering::Acquire))
        .unwrap_or(false);
    if exited {
        if let Some(s) = state.take(id) {
            thread::Builder::new()
                .name(format!("anbo-pty-drop-{id}"))
                .spawn(move || session::drop_session(s))
                .expect("spawn pty drop thread");
        }
    }
    log::info!("pty opened id={id} cols={cols} rows={rows}");
    Ok(id)
}

// Input is the latency-critical path: raw body + id header skips JSON
// serialization of every keystroke on both sides of the IPC boundary.
#[tauri::command]
pub fn pty_write(
    state: tauri::State<PtyState>,
    request: tauri::ipc::Request,
) -> Result<(), String> {
    let id: u32 = request
        .headers()
        .get("x-pty-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "pty_write: missing x-pty-id header".to_string())?;
    let bytes = input_bytes(request.body())?;
    let session = state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("pty_write: unknown id={id}");
            "no session".to_string()
        })?;
    // Bind to a local so the MutexGuard temporary drops before `session` —
    // see rustc note on tail-expression temporary drop order.
    let result = session
        .writer
        .lock()
        .unwrap()
        .write_all(&bytes)
        .map_err(|e| {
            // EPIPE is expected if the child already exited.
            log::debug!("pty_write id={id} failed: {e}");
            e.to_string()
        });
    result
}

/// The bytes a pty_write carries. One failed custom-protocol request moves the
/// page's IPC to postMessage for good, which sends them as a JSON array; read
/// that too, or every terminal stops taking input.
fn input_bytes(body: &InvokeBody) -> Result<Cow<'_, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(Cow::Borrowed(bytes)),
        InvokeBody::Json(serde_json::Value::Array(values)) => values
            .iter()
            .map(|value| value.as_u64().and_then(|byte| u8::try_from(byte).ok()))
            .collect::<Option<Vec<u8>>>()
            .map(Cow::Owned)
            .ok_or_else(|| "pty_write: expected bytes".to_string()),
        InvokeBody::Json(_) => Err("pty_write: expected bytes".to_string()),
    }
}

/// A new channel for a session's output, from the UI that holds everything
/// before `received`: a channel that lost one message waits for it forever, so
/// the stream goes on through this one from there. False when the session is
/// gone.
#[tauri::command]
pub fn pty_attach(
    state: tauri::State<PtyState>,
    id: u32,
    on_data: Channel<Response>,
    received: u64,
) -> bool {
    let Some(session) = state.sessions.read().unwrap().get(&id).cloned() else {
        log::info!("pty_attach: unknown id={id}");
        return false;
    };
    if session.output.attach(on_data, received) {
        log::info!("pty {id}: Anbo's new page goes on from offset {received}");
    } else {
        log::warn!("pty {id}: output stalled in the UI; resending from offset {received}");
    }
    true
}

/// Each session's output progress, for the UI to find a stream that stopped
/// reaching it. `received` is the UI's side of it: the offset each of its
/// streams has come to. Output stays for a resend until the UI names it here
/// (`pty/output.rs`).
#[tauri::command]
pub fn pty_output_status(
    state: tauri::State<PtyState>,
    received: Option<Vec<(u32, u64)>>,
) -> Vec<OutputStatus> {
    let sessions = state.sessions.read().unwrap();
    for (id, offset) in received.unwrap_or_default() {
        if let Some(session) = sessions.get(&id) {
            session.output.taken(offset);
        }
    }
    sessions
        .iter()
        .map(|(id, session)| session.output.status(*id))
        .collect()
}

#[tauri::command]
pub fn pty_resize(
    state: tauri::State<PtyState>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let session = state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("pty_resize: unknown id={id}");
            "no session".to_string()
        })?;
    let result = session
        .master
        .lock()
        .unwrap()
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| {
            log::warn!("pty_resize id={id} failed: {e}");
            e.to_string()
        });
    result
}

#[tauri::command]
pub fn pty_close(
    app: tauri::AppHandle,
    state: tauri::State<PtyState>,
    id: u32,
) -> Result<(), String> {
    crate::modules::browser_automation::activity::end_pty(&app, id);
    let session = state.take(id);
    if let Some(s) = session {
        s.output.close();
        if let Err(e) = s.killer.lock().unwrap().kill() {
            // Non-fatal: the child may already have exited on its own (e.g. the
            // user ran `exit`). Log so this isn't invisible during debugging.
            log::debug!("pty_close: kill id={id} returned {e}");
        }
        log::info!("pty closed id={id}");
        // Detached: on Windows `ClosePseudoConsole` can block until conhost
        // drains, which would freeze this Tauri worker thread and stall IPC.
        thread::Builder::new()
            .name(format!("anbo-pty-drop-{id}"))
            .spawn(move || {
                let t0 = std::time::Instant::now();
                session::drop_session(s);
                log::info!(
                    "pty session id={id} dropped in {}ms",
                    t0.elapsed().as_millis()
                );
            })
            .expect("spawn pty drop thread");
    } else {
        log::debug!("pty_close: unknown id={id}");
    }
    Ok(())
}

#[tauri::command]
pub fn pty_has_foreground_process(state: tauri::State<PtyState>, id: u32) -> Result<bool, String> {
    let session = session_for(&state, id, "pty_has_foreground_process")?;
    if session.shell_pid == 0 {
        return Ok(false);
    }
    Ok(!shell_children(&session).is_empty())
}

/// A process the shell runs, as the terminal tools name it to an agent.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellChild {
    pub pid: u32,
    pub name: String,
    /// When it started, in ms since 1970 (Windows only). A Ctrl+C that came
    /// before a program had joined the console never reached it, and the
    /// terminal tools tell such a program by when it started.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
}

/// The programs a session's shell runs: its own child processes, with when
/// each started.
#[tauri::command]
pub fn pty_foreground_processes(
    state: tauri::State<PtyState>,
    id: u32,
) -> Result<Vec<ShellChild>, String> {
    let session = session_for(&state, id, "pty_foreground_processes")?;
    if session.shell_pid == 0 {
        return Ok(Vec::new());
    }
    let children = shell_children(&session);
    #[cfg(windows)]
    let children = children
        .into_iter()
        .map(|child| ShellChild {
            started_at: process_started_ms(child.pid),
            ..child
        })
        .collect();
    Ok(children)
}

// Foreground-only check for the renderer hibernation path: true while a job
// owns the tty (tcgetpgrp != shell pgid). Stricter and cheaper than
// pty_has_foreground_process, which counts background children too.
#[tauri::command]
pub fn pty_has_foreground_job(state: tauri::State<PtyState>, id: u32) -> Result<bool, String> {
    let session = session_for(&state, id, "pty_has_foreground_job")?;
    let shell_pid = session.shell_pid;
    if shell_pid == 0 {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        let leader = session.master.lock().unwrap().process_group_leader();
        Ok(matches!(leader, Some(pid) if pid > 0 && pid as u32 != shell_pid))
    }
    #[cfg(windows)]
    {
        Ok(!shell_children(&session).is_empty())
    }
}

fn session_for(state: &PtyState, id: u32, command: &str) -> Result<Arc<Session>, String> {
    state
        .sessions
        .read()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| {
            log::warn!("{command}: unknown session id={id}");
            "no session".to_string()
        })
}

// pgrep -l -P lists the shell's children as "pid name" lines; it exits 1 when
// there are none.
#[cfg(unix)]
fn shell_children(session: &Session) -> Vec<ShellChild> {
    let Ok(listed) = std::process::Command::new("pgrep")
        .args(["-l", "-P", &session.shell_pid.to_string()])
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter_map(|line| {
            let (pid, name) = line.trim().split_once(' ')?;
            Some(ShellChild {
                pid: pid.parse().ok()?,
                name: name.trim().to_string(),
                started_at: None,
            })
        })
        .collect()
}

#[cfg(windows)]
fn shell_children(session: &Session) -> Vec<ShellChild> {
    own_children(session.shell_pid, process_snapshot(), |pid| {
        session.job_holds(pid)
    })
}

/// The shell's own children among `processes` (pid, parent pid, name). A
/// process keeps naming its parent's PID after that parent exits, and Windows
/// hands the PID out again: an older program whose dead parent had a new
/// shell's PID made that idle shell read busy for good. Every process the shell
/// really starts is in its session's job.
///
/// Git for Windows' bin\bash.exe only starts usr\bin\bash.exe and waits for it,
/// so the shell is that child, and it never read idle: every command an agent
/// sent to a Git Bash terminal was refused as busy with "it runs bash.exe".
#[cfg(any(windows, test))]
fn own_children(
    shell_pid: u32,
    processes: impl IntoIterator<Item = (u32, u32, String)>,
    in_job: impl Fn(u32) -> bool,
) -> Vec<ShellChild> {
    let processes: Vec<_> = processes.into_iter().collect();
    let children_of = |shell: u32| {
        processes
            .iter()
            .filter(|(pid, parent, _)| *parent == shell && *pid != shell && in_job(*pid))
            .collect::<Vec<_>>()
    };
    let is_bash = |name: &str| name.eq_ignore_ascii_case("bash.exe");
    let launcher = processes
        .iter()
        .any(|(pid, _, name)| *pid == shell_pid && is_bash(name));
    let shell = children_of(shell_pid)
        .iter()
        .find(|(_, _, name)| launcher && is_bash(name))
        .map_or(shell_pid, |(pid, _, _)| *pid);
    children_of(shell)
        .into_iter()
        .map(|(pid, _, name)| ShellChild {
            pid: *pid,
            name: name.clone(),
            started_at: None,
        })
        .collect()
}

/// When a running process started, in ms since 1970.
#[cfg(windows)]
fn process_started_ms(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FALSE, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if process.is_null() {
            return None;
        }
        let read = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        CloseHandle(process);
        (read != 0).then(|| {
            filetime_unix_ms(
                (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
            )
        })
    }
}

/// A FILETIME (100 ns ticks since 1601) in ms since 1970.
#[cfg(any(windows, test))]
fn filetime_unix_ms(filetime: u64) -> u64 {
    const UNIX_EPOCH_FILETIME: u64 = 116_444_736_000_000_000;
    filetime.saturating_sub(UNIX_EPOCH_FILETIME) / 10_000
}

/// Every process of the machine: pid, parent pid, executable name.
#[cfg(windows)]
pub(crate) fn process_snapshot() -> Vec<(u32, u32, String)> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut processes = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return processes;
        }
        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let name_len = entry
                    .szExeFile
                    .iter()
                    .position(|&unit| unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                processes.push((
                    entry.th32ProcessID,
                    entry.th32ParentProcessID,
                    String::from_utf16_lossy(&entry.szExeFile[..name_len]),
                ));
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    processes
}

/// A terminal that outlived the page it was opened in.
#[derive(Debug, serde::Serialize)]
pub struct LivePty {
    pub id: u32,
    pub pane: String,
}

/// What a page finds when it loads.
#[derive(Debug, serde::Serialize)]
pub struct PageStart {
    /// The page before this one died.
    pub recovered: bool,
    /// The terminals it left running, by the pane each was in.
    pub live: Vec<LivePty>,
}

/// Anbo's page has loaded. After a page that died, its terminals wait here to
/// be taken over, agents at work included; the page names the ones it kept
/// with `pty_keep`. After any other load the terminals before it are orphans
/// of a page that let them go, and are closed before a new tab spawns.
#[tauri::command]
pub fn pty_page_start(state: tauri::State<PtyState>) -> PageStart {
    let recovered = state.page_gone.swap(false, Ordering::AcqRel);
    if !recovered {
        close_sessions(&state, |_| true, "of the page before");
        return PageStart {
            recovered,
            live: Vec::new(),
        };
    }
    let live = state
        .sessions
        .read()
        .unwrap()
        .iter()
        .filter(|(_, session)| !session.has_exited())
        .filter_map(|(id, session)| {
            Some(LivePty {
                id: *id,
                pane: session.pane.clone()?,
            })
        })
        .collect();
    PageStart { recovered, live }
}

/// The page that came after a dead one has its tabs back: every terminal of
/// the dead page that none of them holds is closed. `left` are the ones it was
/// told of, so a terminal opened since is never among them.
#[tauri::command]
pub fn pty_close_left(state: tauri::State<PtyState>, left: Vec<u32>) {
    close_sessions(&state, |id| left.contains(&id), "no tab came back for");
}

/// A live terminal as a new page draws it.
#[derive(Debug, serde::Serialize)]
pub struct AdoptedPty {
    pub cols: u16,
    pub rows: u16,
    /// Its newest output, as base64.
    pub tail: String,
    /// The modes it leaves on, to say again after the output is drawn.
    pub modes: String,
    /// The stream offset after it, where the page attaches.
    pub end: u64,
}

/// None when the terminal is gone.
#[tauri::command]
pub fn pty_adopt(state: tauri::State<PtyState>, id: u32) -> Option<AdoptedPty> {
    let session = state.sessions.read().unwrap().get(&id).cloned()?;
    let size = session.master.lock().unwrap().get_size().ok()?;
    let tail = session.output.tail();
    Some(AdoptedPty {
        cols: size.cols,
        rows: size.rows,
        tail: base64::engine::general_purpose::STANDARD.encode(&tail.bytes),
        modes: String::from_utf8_lossy(&tail.modes).into_owned(),
        end: tail.end,
    })
}

/// Says again that an agent runs in this terminal, for a page that took it
/// over and did not hear it start. False when none does.
#[tauri::command]
pub fn pty_agent_again(app: tauri::AppHandle, state: tauri::State<PtyState>, id: u32) -> bool {
    let session = state.sessions.read().unwrap().get(&id).cloned();
    let signal = session.and_then(|session| session.agent.lock().unwrap().clone());
    let Some(signal) = signal else {
        return false;
    };
    let _ = app.emit(session::AGENT_EVENT, signal);
    true
}

fn close_sessions(state: &PtyState, which: impl Fn(u32) -> bool, why: &str) {
    let drained: Vec<(u32, Arc<Session>)> = {
        let mut sessions = state.sessions.write().unwrap();
        let ids: Vec<u32> = sessions.keys().copied().filter(|id| which(*id)).collect();
        ids.into_iter()
            .filter_map(|id| sessions.remove(&id).map(|session| (id, session)))
            .collect()
    };
    let count = drained.len();
    for (id, s) in drained {
        if let Err(e) = s.killer.lock().unwrap().kill() {
            log::debug!("closing terminal {id}: kill returned {e}");
        }
        thread::Builder::new()
            .name(format!("anbo-pty-drop-{id}"))
            .spawn(move || session::drop_session(s))
            .expect("spawn pty drop thread");
    }
    if count > 0 {
        log::info!("closed {count} terminal(s) {why}");
    }
}

#[tauri::command]
pub fn pty_shell_name() -> String {
    shell_init::detect_shell_name()
}

#[tauri::command]
pub fn pty_list_shells() -> Vec<shell_init::ShellInfo> {
    shell_init::list_shells()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_only_children_the_shell_started() {
        // Measured (round 61): an idle new shell read busy for minutes; a
        // process whose dead parent had had the shell's PID matched by PID.
        let processes = vec![
            (40, 7, "node.exe".to_string()),
            (41, 7, "chrome.exe".to_string()),
            (42, 9, "git.exe".to_string()),
            (7, 7, "powershell.exe".to_string()),
        ];
        let in_job = |pid: u32| pid == 40 || pid == 42;
        assert_eq!(
            own_children(7, processes, in_job),
            vec![ShellChild {
                pid: 40,
                name: "node.exe".to_string(),
                started_at: None,
            }]
        );
    }

    #[test]
    fn takes_git_bash_for_the_shell_its_launcher_starts() {
        let idle = vec![
            (7, 1, "bash.exe".to_string()),
            (8, 7, "bash.exe".to_string()),
        ];
        assert_eq!(own_children(7, idle.clone(), |_| true), Vec::new());

        let mut busy = idle;
        busy.push((9, 8, "PING.EXE".to_string()));
        assert_eq!(
            own_children(7, busy, |_| true),
            vec![ShellChild {
                pid: 9,
                name: "PING.EXE".to_string(),
                started_at: None,
            }]
        );

        // A shell that started another of its kind is at work.
        let nested = vec![
            (7, 1, "powershell.exe".to_string()),
            (8, 7, "powershell.exe".to_string()),
        ];
        assert_eq!(own_children(7, nested, |_| true).len(), 1);
    }

    #[test]
    fn gives_a_childs_start_in_ms_since_1970_only_when_known() {
        assert_eq!(filetime_unix_ms(116_444_736_000_000_000), 0);
        assert_eq!(filetime_unix_ms(116_444_736_000_010_000), 1);
        assert_eq!(filetime_unix_ms(0), 0);
        let known = ShellChild {
            pid: 40,
            name: "ping.exe".to_string(),
            started_at: Some(1_793_836_800_000),
        };
        assert_eq!(
            serde_json::to_value(&known).unwrap(),
            serde_json::json!({ "pid": 40, "name": "ping.exe", "startedAt": 1_793_836_800_000u64 })
        );
        let unknown = ShellChild {
            started_at: None,
            ..known
        };
        assert_eq!(
            serde_json::to_value(&unknown).unwrap(),
            serde_json::json!({ "pid": 40, "name": "ping.exe" })
        );
    }

    #[cfg(windows)]
    #[test]
    fn reads_when_a_program_started() {
        use std::time::{SystemTime, UNIX_EPOCH};
        let now = || {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
        };
        let before = now();
        let mut child = std::process::Command::new("cmd")
            .args(["/c", "exit 0"])
            .spawn()
            .unwrap();
        let started = process_started_ms(child.id());
        let after = now();
        child.wait().unwrap();
        // The clocks tick in steps of up to 16 ms.
        let started = started.expect("start time");
        assert!(
            started + 100 >= before && started <= after + 100,
            "{before} <= {started} <= {after}"
        );
    }

    #[test]
    fn takes_input_bytes_raw_or_as_the_json_array_post_message_sends() {
        let raw = InvokeBody::Raw(vec![104, 105]);
        assert_eq!(input_bytes(&raw).unwrap().as_ref(), b"hi");
        let json = InvokeBody::Json(serde_json::json!([27, 91, 65]));
        assert_eq!(input_bytes(&json).unwrap().as_ref(), b"\x1b[A");
        for bad in [
            serde_json::json!([256]),
            serde_json::json!(["a"]),
            serde_json::json!({ "bytes": [1] }),
        ] {
            assert!(input_bytes(&InvokeBody::Json(bad)).is_err());
        }
    }
}
