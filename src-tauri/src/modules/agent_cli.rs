//! Which agent CLIs this machine can actually run.
//!
//! Anbo offers the same bench of agents everywhere, but a machine only has the
//! ones its owner installed. Resolving each start command's program against
//! PATH lets the launcher say so up front, instead of handing the user a tab
//! that dies on "command not found".

use std::collections::HashMap;

use crate::modules::path_env::resolve_binary;

/// The program a start command runs, picked out the way a shell would.
///
/// A quoted first word keeps its spaces, which is how a path under Program
/// Files is written. Leading `NAME=value` assignments are environment, not
/// program, so they are stepped over rather than probed for.
pub fn launch_program(command: &str) -> Option<String> {
    let mut rest = command.trim_start();
    loop {
        if rest.is_empty() {
            return None;
        }
        if let Some(unquoted) = rest.strip_prefix('"') {
            let end = unquoted.find('"')?;
            let program = &unquoted[..end];
            return (!program.is_empty()).then(|| program.to_string());
        }
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let token = &rest[..end];
        // Only a bare NAME=value is an assignment. A path holding an equals
        // sign is still the program, so a name with a separator in it stays put.
        match token.find('=') {
            Some(equals) if equals > 0 && !token[..equals].contains(['/', '\\']) => {
                rest = rest[end..].trim_start();
            }
            _ => return Some(token.to_string()),
        }
    }
}

/// Answers keyed by the command as it was given, so the caller never has to
/// hold its own idea of where a command's program ends.
#[tauri::command]
pub fn agent_cli_status(commands: Vec<String>) -> HashMap<String, bool> {
    let mut probed: HashMap<String, bool> = HashMap::new();
    let mut status = HashMap::with_capacity(commands.len());
    for command in commands {
        let installed = match launch_program(&command) {
            // Several launchers share one program often enough -- a wrapper
            // around Claude is still `claude` -- to be worth remembering.
            Some(program) => *probed
                .entry(program)
                .or_insert_with_key(|program| resolve_binary(program).is_some()),
            None => false,
        };
        status.insert(command, installed);
    }
    status
}

/// Whether `command` starts an OpenCode whose sessions all run in one server in
/// the background, as 2.x does. That server reads the configuration of its own
/// start, so the MCP file a tab names never reaches it: its agent had none of
/// Anbo's tools, and calls of every tab came from one process (round 190,
/// R190-26). `--standalone` gives a tab a server of its own; 1.x has no such
/// flag and needs none.
#[tauri::command]
pub async fn opencode_shares_a_server(command: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        opencode_major(&command).is_some_and(|major| major >= 2)
    })
    .await
    .unwrap_or(false)
}

/// The major version of the OpenCode a command starts. Asked of the program
/// once for as long as its file stays the same.
fn opencode_major(command: &str) -> Option<u32> {
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};
    use std::time::SystemTime;
    type Known = HashMap<(PathBuf, Option<SystemTime>), Option<u32>>;
    static KNOWN: OnceLock<Mutex<Known>> = OnceLock::new();

    let program = resolve_binary(&launch_program(command)?)?;
    // Only a program that calls itself OpenCode is run to be asked.
    if !program
        .file_stem()?
        .to_str()?
        .to_ascii_lowercase()
        .starts_with("opencode")
    {
        return None;
    }
    let changed = std::fs::metadata(&program)
        .and_then(|file| file.modified())
        .ok();
    let key = (program, changed);
    let known = KNOWN.get_or_init(Default::default);
    if let Some(major) = known.lock().unwrap().get(&key) {
        return *major;
    }
    let major = major_version(&printed_version(&key.0)?);
    known.lock().unwrap().insert(key, major);
    major
}

/// What `<program> --version` prints, or nothing after ten seconds.
fn printed_version(program: &std::path::Path) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut command = Command::new(program);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::modules::proc::hide_console(&mut command);
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        let _ = sender.send(text);
    });
    let text = receiver
        .recv_timeout(std::time::Duration::from_secs(10))
        .ok();
    if text.is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
    text
}

/// The major of the first version in the text: "opencode v2.6.6", "1.4.0".
fn major_version(text: &str) -> Option<u32> {
    text.split_whitespace()
        .map(|word| word.trim_start_matches('v'))
        .find_map(|word| {
            let (major, rest) = word.split_once('.')?;
            rest.starts_with(|c: char| c.is_ascii_digit())
                .then(|| major.parse().ok())?
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_program_out_of_a_command_with_flags() {
        assert_eq!(launch_program("claude").as_deref(), Some("claude"));
        assert_eq!(
            launch_program("codex --yolo --model o3").as_deref(),
            Some("codex")
        );
        assert_eq!(launch_program("   agy  ").as_deref(), Some("agy"));
    }

    #[test]
    fn keeps_a_quoted_path_whole() {
        // The shape a Windows install under Program Files takes. Splitting on
        // the first space would probe a directory that does not exist.
        assert_eq!(
            launch_program(r#""C:\Program Files\anbo\claude.exe" --resume"#).as_deref(),
            Some(r"C:\Program Files\anbo\claude.exe")
        );
    }

    #[test]
    fn steps_over_a_leading_environment_assignment() {
        assert_eq!(
            launch_program("OPENCODE_CONFIG=/tmp/anbo.json opencode").as_deref(),
            Some("opencode")
        );
        // A path is not an assignment, however many equals signs it holds.
        assert_eq!(
            launch_program("./bin/run=agent --now").as_deref(),
            Some("./bin/run=agent")
        );
    }

    #[test]
    fn has_no_program_to_probe_when_there_is_nothing_to_run() {
        assert_eq!(launch_program(""), None);
        assert_eq!(launch_program("   "), None);
        // An unterminated quote is a command the user is still typing.
        assert_eq!(launch_program("\"claude"), None);
        assert_eq!(launch_program("\"\" --flag"), None);
    }

    #[test]
    fn reads_the_major_version_a_cli_prints() {
        assert_eq!(major_version("\nopencode v2.6.6\n"), Some(2));
        assert_eq!(major_version("1.4.12"), Some(1));
        assert_eq!(major_version("OpenCode 10.0.0-beta.1 (build 7)"), Some(10));
        assert_eq!(major_version("not a version."), None);
        assert_eq!(major_version(""), None);
    }

    #[test]
    fn only_an_opencode_is_asked_for_its_version() {
        // A wrapper may do anything with a flag it does not know.
        assert_eq!(opencode_major("git --no-pager log"), None);
        assert_eq!(opencode_major("anbo-no-such-agent-cli --go"), None);
        assert_eq!(opencode_major("prepare; opencode"), None);
    }

    #[test]
    fn a_command_naming_nothing_installed_reports_false() {
        let status = agent_cli_status(vec![
            "anbo-no-such-agent-cli --go".to_string(),
            String::new(),
        ]);
        assert!(!status["anbo-no-such-agent-cli --go"]);
        assert!(!status[""]);
    }
}
