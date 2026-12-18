//! Gate scripts for scheduled tasks (round 179, as T3): a command the user
//! wrote for a task, run in the task's workspace before each scheduled run.
//! The agent is started only if it exits 0, so a task can wait for something
//! worth doing (new issues, a failing build) without waking an agent for
//! nothing.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Serialize;
use tauri::Manager;

use crate::modules::proc::ManagedChild;
use crate::modules::workspace::{authorize_existing_path, WorkspaceEnv, WorkspaceRegistry};

const MAX_SCRIPT_CHARS: usize = 4_000;
const DEFAULT_TIMEOUT_MS: u64 = 300_000;
const MAX_TIMEOUT_MS: u64 = 1_800_000;
/// The end of the output is kept: that is where a failing command says why.
const KEEP_OUTPUT_BYTES: usize = 4_096;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GateResult {
    /// The exit code; None when the script was stopped at its time limit.
    code: Option<i32>,
    timed_out: bool,
    /// The last few kilobytes of what it printed, stdout and stderr together.
    output: String,
    ms: u64,
}

/// PowerShell takes the script as UTF-16LE base64, so no quoting of the
/// user's text can change what runs.
fn encoded_command(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn keep_tail(buffer: &Mutex<Vec<u8>>, chunk: &[u8]) {
    if let Ok(mut kept) = buffer.lock() {
        kept.extend_from_slice(chunk);
        let len = kept.len();
        if len > KEEP_OUTPUT_BYTES * 2 {
            kept.drain(..len - KEEP_OUTPUT_BYTES);
        }
    }
}

fn tail_text(bytes: &[u8]) -> String {
    let start = bytes.len().saturating_sub(KEEP_OUTPUT_BYTES);
    String::from_utf8_lossy(&bytes[start..]).trim().to_string()
}

/// Hidden PowerShell writes its error, warning and progress records to stderr
/// as CLIXML ("#< CLIXML", then <Objs>…</Objs>). This gives back the text a
/// console shows: progress records go, each error keeps its message without
/// the "At line:" and "+ ..." lines, and anything that is not CLIXML (a native
/// command's own stderr) stays as it is. A tail cut inside a block keeps the
/// whole records after the cut.
fn readable_stderr(text: &str) -> String {
    let mut lines = Vec::new();
    let (raw, xml) = match text.find("#< CLIXML") {
        Some(at) => (&text[..at], &text[at + "#< CLIXML".len()..]),
        None if text.contains("<S S=\"") || text.contains("</Objs>") => ("", text),
        None => (text, ""),
    };
    push_raw(&mut lines, raw);
    let mut rest = xml;
    while !rest.is_empty() {
        let end = rest
            .find("</Objs>")
            .map_or(rest.len(), |at| at + "</Objs>".len());
        push_records(&mut lines, &rest[..end]);
        rest = &rest[end..];
        let next = rest.find("<Objs").unwrap_or(rest.len());
        push_raw(&mut lines, &rest[..next]);
        rest = &rest[next..];
    }
    lines.join("\n")
}

fn push_raw(lines: &mut Vec<String>, text: &str) {
    for line in text.lines() {
        let line = line.trim_end();
        if !line.trim().is_empty() && line.trim() != "#< CLIXML" {
            lines.push(line.to_string());
        }
    }
}

/// The text records of a CLIXML block: `<S S="Error">…</S>` and its kin. A
/// progress record is an `<Obj>` whose strings carry `N=`, so it is skipped.
fn push_records(lines: &mut Vec<String>, block: &str) {
    const OPEN: &str = "<S S=\"";
    let mut rest = block;
    while let Some(open) = rest.find(OPEN) {
        let after = &rest[open + OPEN.len()..];
        let Some(body_at) = after.find('>') else {
            break;
        };
        let body = &after[body_at + 1..];
        let Some(close) = body.find("</S>") else {
            break;
        };
        for line in unescape_clixml(&body[..close]).lines() {
            let trimmed = line.trim();
            let position = trimmed.starts_with("+ ")
                || trimmed.starts_with("At line:")
                || trimmed.starts_with("At char:");
            if !trimmed.is_empty() && !position {
                lines.push(line.trim_end().to_string());
            }
        }
        rest = &body[close + "</S>".len()..];
    }
}

/// XML entities first, then PowerShell's `_xHHHH_` escapes of UTF-16 units
/// (its line ends come as `_x000D__x000A_`).
fn unescape_clixml(text: &str) -> String {
    let text = text
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    let mut out = String::with_capacity(text.len());
    let mut units: Vec<u16> = Vec::new();
    let mut rest = text.as_str();
    loop {
        if let Some(unit) = escaped_unit(rest) {
            units.push(unit);
            rest = &rest[7..];
            continue;
        }
        if !units.is_empty() {
            out.push_str(&String::from_utf16_lossy(&units));
            units.clear();
        }
        let Some(ch) = rest.chars().next() else {
            break;
        };
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out.replace("\r\n", "\n")
}

fn escaped_unit(text: &str) -> Option<u16> {
    let bytes = text.as_bytes();
    if bytes.len() < 7 || !text.starts_with("_x") || bytes[6] != b'_' {
        return None;
    }
    let hex = &bytes[2..6];
    if !hex.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
}

fn checked_script(script: &str) -> Result<&str, String> {
    let script = script.trim();
    if script.is_empty() {
        return Err("the gate script is empty".into());
    }
    if script.chars().count() > MAX_SCRIPT_CHARS {
        return Err(format!(
            "the gate script is longer than {MAX_SCRIPT_CHARS} characters"
        ));
    }
    Ok(script)
}

fn run_gate(cwd: &std::path::Path, script: &str, timeout: Duration) -> Result<GateResult, String> {
    let started = Instant::now();
    let mut command = Command::new("powershell.exe");
    command
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
        ])
        .arg(encoded_command(script))
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::modules::proc::hide_console(&mut command);
    let child =
        ManagedChild::spawn(&mut command).map_err(|e| format!("cannot start PowerShell: {e}"))?;
    // Kept apart: stderr may be one CLIXML block, which stdout must not split.
    let stdout = Arc::new(Mutex::new(Vec::new()));
    let stderr = Arc::new(Mutex::new(Vec::new()));
    let readers: Vec<_> = [
        child
            .take_stdout()
            .map(|out| (Box::new(out) as Box<dyn Read + Send>, Arc::clone(&stdout))),
        child
            .take_stderr()
            .map(|err| (Box::new(err) as Box<dyn Read + Send>, Arc::clone(&stderr))),
    ]
    .into_iter()
    .flatten()
    .map(|(mut stream, output)| {
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4_096];
            while let Ok(read) = stream.read(&mut chunk) {
                if read == 0 {
                    break;
                }
                keep_tail(&output, &chunk[..read]);
            }
        })
    })
    .collect();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if started.elapsed() >= timeout => {
                timed_out = true;
                child.kill_tree();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(error) => return Err(format!("the gate script could not be watched: {error}")),
        }
    };
    // Done or not, what the script left running (a build daemon, say) would
    // hold its output open, and the run with it: it ends now, as it would
    // when the child is dropped. The readers get two seconds more.
    child.kill_tree();
    let deadline = Instant::now() + Duration::from_secs(2);
    for reader in readers {
        while !reader.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        if reader.is_finished() {
            let _ = reader.join();
        }
    }
    let said = stdout
        .lock()
        .map(|kept| tail_text(&kept))
        .unwrap_or_default();
    let complained = stderr
        .lock()
        .map(|kept| readable_stderr(&tail_text(&kept)))
        .unwrap_or_default();
    let output = [said, complained]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(GateResult {
        code: status.and_then(|status| status.code()),
        timed_out,
        output,
        ms: started.elapsed().as_millis() as u64,
    })
}

/// Runs a scheduled task's gate script in its workspace folder (or the
/// worktree it runs in) with PowerShell, hidden, and answers its exit code and
/// the end of its output. Only folders Anbo has open are allowed.
#[tauri::command]
pub async fn anbo_run_gate_script(
    app: tauri::AppHandle,
    cwd: String,
    script: String,
    timeout_ms: Option<u64>,
) -> Result<GateResult, String> {
    let script = checked_script(&script)?.to_string();
    let cwd = authorize_existing_path(
        &app.state::<WorkspaceRegistry>(),
        &cwd,
        &WorkspaceEnv::Local,
    )?;
    if !cwd.is_dir() {
        return Err("the task's folder is not a folder".into());
    }
    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(1_000, MAX_TIMEOUT_MS),
    );
    tauri::async_runtime::spawn_blocking(move || run_gate(&cwd, &script, timeout))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_script_goes_to_powershell_as_utf16_base64() {
        // "a" in UTF-16LE is 61 00.
        assert_eq!(encoded_command("a"), "YQA=");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded_command("echo 'é' \"x\""))
            .unwrap();
        let units: Vec<u16> = decoded
            .chunks(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), "echo 'é' \"x\"");
    }

    #[test]
    fn an_empty_or_huge_script_is_refused() {
        assert!(checked_script("   ").is_err());
        assert!(checked_script(&"x".repeat(MAX_SCRIPT_CHARS + 1)).is_err());
        assert_eq!(checked_script("  exit 0 ").unwrap(), "exit 0");
    }

    #[test]
    fn only_the_end_of_long_output_is_kept() {
        let buffer = Mutex::new(Vec::new());
        for _ in 0..10 {
            keep_tail(&buffer, &[b'a'; 4_096]);
        }
        keep_tail(&buffer, b"the end");
        let kept = buffer.lock().unwrap();
        assert!(kept.len() <= KEEP_OUTPUT_BYTES * 2);
        assert!(tail_text(&kept).ends_with("the end"));
        assert!(tail_text(&kept).len() <= KEEP_OUTPUT_BYTES);
    }

    // Recorded from powershell.exe -EncodedCommand on Windows 11 (round 179).
    const PROGRESS: &str = "<Obj S=\"progress\" RefId=\"0\"><TN RefId=\"0\"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><I64 N=\"SourceId\">1</I64><PR N=\"Record\"><AV>Preparing modules for first use.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj>";
    const OBJS: &str =
        "<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\">";

    #[test]
    fn progress_records_are_dropped_and_errors_read_as_text() {
        let progress_only = format!("#< CLIXML\r\n{OBJS}{PROGRESS}</Objs>");
        assert_eq!(readable_stderr(&progress_only), "");
        let write_error = format!(
            "#< CLIXML\r\n{OBJS}{PROGRESS}<S S=\"Error\">Write-Error 'tests are red'; exit 1 : tests are red_x000D__x000A_</S><S S=\"Error\">    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException_x000D__x000A_</S><S S=\"Error\">    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException_x000D__x000A_</S><S S=\"Error\"> _x000D__x000A_</S></Objs>"
        );
        assert_eq!(
            readable_stderr(&write_error),
            "Write-Error 'tests are red'; exit 1 : tests are red"
        );
        let thrown = format!(
            "#< CLIXML\r\n{OBJS}<S S=\"Error\">no build_x000D__x000A_</S><S S=\"Error\">At line:2 char:1_x000D__x000A_</S><S S=\"Error\">+ throw 'no build'_x000D__x000A_</S><S S=\"Error\">+ ~~~~~~~~~~~~~~~~_x000D__x000A_</S></Objs>"
        );
        assert_eq!(readable_stderr(&thrown), "no build");
    }

    #[test]
    fn plain_stderr_escapes_and_cut_blocks_are_read_right() {
        assert_eq!(
            readable_stderr("fatal: not a git repository (or any of the parent directories): .git"),
            "fatal: not a git repository (or any of the parent directories): .git"
        );
        let escaped = format!(
            "#< CLIXML\r\n{OBJS}<S S=\"Error\">a &lt;b&gt; &amp; &quot;c&quot;_x000D__x000A_second_x0009_line</S></Objs>"
        );
        assert_eq!(readable_stderr(&escaped), "a <b> & \"c\"\nsecond\tline");
        // A native command wrote before PowerShell's first error record.
        let mixed = format!(
            "warning: LF will be replaced\r\n#< CLIXML\r\n{OBJS}<S S=\"Error\">boom_x000D__x000A_</S></Objs>"
        );
        assert_eq!(
            readable_stderr(&mixed),
            "warning: LF will be replaced\nboom"
        );
        // Only the tail was kept: the cut record goes, whole ones stay.
        let cut = "Record\"><AV>Preparing modules</AV></PR></MS></Obj><S S=\"Error\">late error_x000D__x000A_</S></Objs>";
        assert_eq!(readable_stderr(cut), "late error");
        assert_eq!(unescape_clixml("_x00e9_t_x00E9__xD83D__xDE00_"), "été😀");
        assert_eq!(unescape_clixml("_x12_ and _xZZZZ_"), "_x12_ and _xZZZZ_");
    }

    #[cfg(windows)]
    #[test]
    fn a_gate_reports_its_exit_code_and_output() {
        let dir = std::env::temp_dir();
        let passed = run_gate(
            &dir,
            "Write-Output 'ready'; exit 0",
            Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(passed.code, Some(0));
        assert!(passed.output.contains("ready"));
        let refused = run_gate(
            &dir,
            "Write-Output 'nothing new'; exit 3",
            Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(refused.code, Some(3));
        assert!(!refused.timed_out);
        // PowerShell's progress CLIXML on stderr is not part of what it said.
        assert_eq!(refused.output, "nothing new");
        let failed = run_gate(
            &dir,
            "Write-Error 'tests are red'; exit 1",
            Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(failed.code, Some(1));
        assert!(
            failed.output.ends_with("tests are red"),
            "{}",
            failed.output
        );
        assert!(!failed.output.contains("<Objs"));
        let slow = run_gate(&dir, "Start-Sleep -Seconds 30", Duration::from_secs(2)).unwrap();
        assert!(slow.timed_out);
        assert_eq!(slow.code, None);
    }
}
