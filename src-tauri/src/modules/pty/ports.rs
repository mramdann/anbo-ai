//! The ports a terminal's programs listen on, for a thread's Servers list as T3
//! shows its dev servers: whatever the agent or its commands started. They are
//! found through the terminal's job, so a reused PID never names a stranger.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Mutex, OnceLock};

use super::{session_for, PtyState};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub pid: u32,
    pub name: String,
    pub port: u16,
    /// What it listens on: 127.0.0.1, ::1, 0.0.0.0, :: or one address.
    pub address: String,
    /// When its process started, in ms since 1970.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    /// It answered an HTTP request: a page to open.
    pub http: bool,
}

/// Where to reach a listener from this machine.
fn reach(addr: IpAddr) -> IpAddr {
    match addr {
        IpAddr::V4(v4) if v4.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(v6) if v6.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        other => other,
    }
}

/// Whether the listener answers HTTP. Asked once per process and port: a dev
/// server that compiles a page per request is not asked again every poll.
fn answers_http(pid: u32, started: Option<u64>, addr: SocketAddr) -> bool {
    /// Process, port and process start time: whether it answered.
    type Answers = Mutex<HashMap<(u32, u16, u64), bool>>;
    static SEEN: OnceLock<Answers> = OnceLock::new();
    let key = (pid, addr.port(), started.unwrap_or(0));
    let seen = SEEN.get_or_init(Default::default);
    if let Some(known) = seen.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return *known;
    }
    let http = probe(SocketAddr::new(reach(addr.ip()), addr.port()));
    let mut map = seen.lock().unwrap_or_else(|e| e.into_inner());
    if map.len() > 512 {
        map.clear();
    }
    map.insert(key, http);
    http
}

fn probe(addr: SocketAddr) -> bool {
    use std::io::{Read, Write};
    use std::time::Duration;
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let host = match addr.ip() {
        IpAddr::V6(ip) => format!("[{ip}]:{}", addr.port()),
        IpAddr::V4(ip) => format!("{ip}:{}", addr.port()),
    };
    let ask = format!("HEAD / HTTP/1.0\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    if stream.write_all(ask.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 5];
    let mut got = 0;
    while got < head.len() {
        match stream.read(&mut head[got..]) {
            Ok(0) | Err(_) => break,
            Ok(n) => got += n,
        }
    }
    &head[..got] == b"HTTP/"
}

/// Every TCP listener of the machine: owner PID and address.
#[cfg(windows)]
fn listeners() -> Vec<(u32, SocketAddr)> {
    use std::mem::{offset_of, size_of};
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    fn table(family: u32) -> Option<Vec<u8>> {
        let mut bytes = 0u32;
        let status = unsafe {
            GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut bytes,
                0,
                family,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if status != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }
        for _ in 0..3 {
            if bytes as usize > 4 * 1024 * 1024 || bytes < 4 {
                return None;
            }
            let mut buffer = vec![0u32; (bytes as usize).div_ceil(4)];
            let capacity = buffer.len() * 4;
            let status = unsafe {
                GetExtendedTcpTable(
                    buffer.as_mut_ptr().cast(),
                    &mut bytes,
                    0,
                    family,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if status == ERROR_INSUFFICIENT_BUFFER {
                continue;
            }
            if status != NO_ERROR || bytes as usize > capacity {
                return None;
            }
            let data =
                unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), bytes as usize) };
            return Some(data.to_vec());
        }
        None
    }

    fn rows<T>(data: &[u8], offset: usize) -> Vec<T> {
        let Some(count) = data
            .get(..4)
            .and_then(|head| head.try_into().ok())
            .map(|head| u32::from_ne_bytes(head) as usize)
        else {
            return Vec::new();
        };
        let stride = size_of::<T>();
        let Some(end) = count
            .checked_mul(stride)
            .and_then(|len| offset.checked_add(len))
        else {
            return Vec::new();
        };
        let Some(rows) = data.get(offset..end) else {
            return Vec::new();
        };
        rows.chunks_exact(stride)
            // POD C structs, bounds checked above.
            .map(|bytes| unsafe { bytes.as_ptr().cast::<T>().read_unaligned() })
            .collect()
    }

    let mut found = Vec::new();
    if let Some(data) = table(AF_INET as u32) {
        for row in rows::<MIB_TCPROW_OWNER_PID>(&data, offset_of!(MIB_TCPTABLE_OWNER_PID, table)) {
            let ip = Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes());
            let port = u16::from_be(row.dwLocalPort as u16);
            found.push((row.dwOwningPid, SocketAddr::new(IpAddr::V4(ip), port)));
        }
    }
    if let Some(data) = table(AF_INET6 as u32) {
        for row in rows::<MIB_TCP6ROW_OWNER_PID>(&data, offset_of!(MIB_TCP6TABLE_OWNER_PID, table))
        {
            let ip = Ipv6Addr::from(row.ucLocalAddr);
            let port = u16::from_be(row.dwLocalPort as u16);
            found.push((row.dwOwningPid, SocketAddr::new(IpAddr::V6(ip), port)));
        }
    }
    found
}

#[cfg(not(windows))]
fn listeners() -> Vec<(u32, SocketAddr)> {
    Vec::new()
}

/// One row per process and port: a server on both 0.0.0.0 and :: is one.
fn rows_for(
    listening: Vec<(u32, SocketAddr)>,
    pids: &HashSet<u32>,
    names: &HashMap<u32, String>,
) -> Vec<(u32, String, SocketAddr)> {
    let mut seen = HashSet::new();
    let mut rows: Vec<(u32, String, SocketAddr)> = listening
        .into_iter()
        .filter(|(pid, addr)| *pid != 0 && pids.contains(pid) && addr.port() != 0)
        .filter(|(pid, addr)| seen.insert((*pid, addr.port())))
        .map(|(pid, addr)| (pid, names.get(&pid).cloned().unwrap_or_default(), addr))
        .collect();
    rows.sort_by_key(|(pid, _, addr)| (addr.port(), *pid));
    rows
}

fn job_pids(state: &PtyState, id: u32, command: &str) -> Result<HashSet<u32>, String> {
    let session = session_for(state, id, command)?;
    Ok(session.usage_pids().into_iter().collect())
}

/// The ports the programs of terminal `id` listen on: an agent's dev servers.
#[tauri::command]
pub async fn pty_listening_ports(
    state: tauri::State<'_, PtyState>,
    id: u32,
) -> Result<Vec<ListeningPort>, String> {
    let pids = job_pids(&state, id, "pty_listening_ports")?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let names: HashMap<u32, String> = super::process_snapshot()
            .into_iter()
            .filter(|(pid, _, _)| pids.contains(pid))
            .map(|(pid, _, name)| (pid, name))
            .collect();
        #[cfg(not(windows))]
        let names: HashMap<u32, String> = HashMap::new();
        rows_for(listeners(), &pids, &names)
            .into_iter()
            .map(|(pid, name, addr)| {
                #[cfg(windows)]
                let started_at = super::process_started_ms(pid);
                #[cfg(not(windows))]
                let started_at = None;
                ListeningPort {
                    pid,
                    name,
                    port: addr.port(),
                    address: addr.ip().to_string(),
                    started_at,
                    http: answers_http(pid, started_at, addr),
                }
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Ends a program of terminal `id` and what it started, as a dev server's
/// Stop: only processes in that terminal's job, the shell and the agent never.
#[tauri::command]
pub fn pty_stop_process(
    state: tauri::State<'_, PtyState>,
    id: u32,
    pid: u32,
) -> Result<usize, String> {
    let session = session_for(&state, id, "pty_stop_process")?;
    let pids: HashSet<u32> = session.usage_pids().into_iter().collect();
    if !pids.contains(&pid) || pid == session.shell_pid {
        return Err("that process is not one this terminal runs".into());
    }
    #[cfg(windows)]
    {
        let processes = super::process_snapshot();
        let tree = descendants(pid, &pids, &processes);
        // The agent can start a server, never be stopped as one.
        if stops_an_agent(&tree, &processes) {
            return Err("that would stop the agent itself".into());
        }
        let mut ended = 0;
        // Children first: a parent that outlives them cannot start them again.
        for target in tree.iter().rev() {
            if terminate(*target) {
                ended += 1;
            }
        }
        Ok(ended)
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        Err("stopping a server is for Windows for now".into())
    }
}

/// Agent CLIs by their program's name.
#[cfg(any(windows, test))]
const AGENT_PROGRAMS: &[&str] = &[
    "claude",
    "codex",
    "opencode",
    "agy",
    "kimi",
    "gemini",
    "qwen",
    "droid",
    "amp",
    "cursor-agent",
];

/// Whether one of `tree` is an agent CLI.
#[cfg(any(windows, test))]
fn stops_an_agent(tree: &[u32], processes: &[(u32, u32, String)]) -> bool {
    processes.iter().any(|(pid, _, name)| {
        let name = name.to_ascii_lowercase();
        let program = name.strip_suffix(".exe").unwrap_or(&name);
        tree.contains(pid) && AGENT_PROGRAMS.contains(&program)
    })
}

/// `root` and the processes below it, parents before children, among the
/// job's own processes only.
#[cfg(any(windows, test))]
fn descendants(root: u32, job: &HashSet<u32>, processes: &[(u32, u32, String)]) -> Vec<u32> {
    let mut order = vec![root];
    let mut at = 0;
    while at < order.len() {
        let parent = order[at];
        for (pid, ppid, _) in processes {
            if *ppid == parent && job.contains(pid) && !order.contains(pid) {
                order.push(*pid);
            }
        }
        at += 1;
    }
    order
}

#[cfg(windows)]
fn terminate(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, FALSE};
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
        if process.is_null() {
            return false;
        }
        let done = TerminateProcess(process, 1) != 0;
        CloseHandle(process);
        done
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_row_per_process_and_port_of_the_terminal_only() {
        let pids: HashSet<u32> = [10, 11].into_iter().collect();
        let names: HashMap<u32, String> = [(10, "node.exe".to_string())].into_iter().collect();
        let rows = rows_for(
            vec![
                (10, "0.0.0.0:5173".parse().unwrap()),
                (10, "[::]:5173".parse().unwrap()),
                (99, "127.0.0.1:3000".parse().unwrap()),
                (11, "127.0.0.1:3001".parse().unwrap()),
                (0, "0.0.0.0:445".parse().unwrap()),
            ],
            &pids,
            &names,
        );
        assert_eq!(rows.len(), 2);
        // In port order.
        assert_eq!(rows[0].2.port(), 3001);
        assert_eq!(rows[1].0, 10);
        assert_eq!(rows[1].1, "node.exe");
        assert_eq!(rows[1].2.port(), 5173);
    }

    #[test]
    fn a_tree_stays_inside_the_job() {
        let job: HashSet<u32> = [1, 2, 3, 4].into_iter().collect();
        let processes = vec![
            (2, 1, "node".to_string()),
            (3, 2, "esbuild".to_string()),
            // Its parent's PID was reused: not in the job, not ours.
            (7, 2, "stranger".to_string()),
            (4, 9, "other".to_string()),
        ];
        assert_eq!(descendants(2, &job, &processes), vec![2, 3]);
    }

    #[test]
    fn a_wildcard_listener_is_reached_on_loopback() {
        assert_eq!(
            reach("0.0.0.0".parse().unwrap()),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            reach("::".parse().unwrap()),
            "::1".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn a_stop_that_would_end_the_agent_is_refused() {
        let processes = vec![
            (10, 1, "pwsh.exe".to_string()),
            (20, 10, "claude.exe".to_string()),
            (30, 20, "node.exe".to_string()),
            (40, 30, "esbuild.exe".to_string()),
        ];
        let job: HashSet<u32> = [10, 20, 30, 40].into_iter().collect();
        assert!(!stops_an_agent(
            &descendants(30, &job, &processes),
            &processes
        ));
        assert!(stops_an_agent(
            &descendants(20, &job, &processes),
            &processes
        ));
        assert!(stops_an_agent(
            &descendants(10, &job, &processes),
            &processes
        ));
    }

    #[test]
    fn an_http_server_is_told_from_another_listener() {
        use std::io::{Read, Write};
        let http = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let http_addr = http.local_addr().unwrap();
        let other_addr = other.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = http.accept().unwrap();
            let mut buf = [0u8; 256];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        });
        let quiet = std::thread::spawn(move || {
            let (mut stream, _) = other.accept().unwrap();
            let _ = stream.write_all(b"SSH-2.0-x\r\n");
        });
        assert!(probe(http_addr));
        assert!(!probe(other_addr));
        server.join().unwrap();
        quiet.join().unwrap();
    }
}
