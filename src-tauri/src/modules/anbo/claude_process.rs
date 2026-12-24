//! Which session a tab's own Claude is in. Claude Code keeps one small file per
//! running process, `<its folder>/sessions/<pid>.json`, that names the session
//! the process is in. A folder's transcripts alone do not say whose they are: a
//! fresh tab took the newest one, and with another Claude at work in the folder
//! (a second tab, or one outside Anbo) that was the other's conversation (round
//! 204).

use std::collections::HashSet;
use std::path::Path;

use super::resume::{is_uuid, session_activity_ms};

/// More files than this is not Claude's folder of running processes.
const RECORD_LIMIT: usize = 512;
const RECORD_MAX_BYTES: u64 = 64 * 1024;

#[derive(serde::Deserialize)]
struct Record {
    pid: u32,
    #[serde(rename = "sessionId")]
    session_id: String,
    /// "interactive" for one in a terminal; a `claude -p` that the tab's agent
    /// started itself runs among the tab's processes too.
    #[serde(default)]
    kind: Option<String>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Owned {
    /// The session of the tab's own Claude.
    Session(String),
    /// The tab's Claude has written nothing under the session it names, or is
    /// still starting: whatever else is in the folder is another's.
    NotYet,
    /// Claude keeps no such files (an older one), or only the tab's shell is
    /// known and not what runs in it.
    Unknown,
}

fn records(folder: &Path) -> Vec<Record> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    entries
        .flatten()
        .take(RECORD_LIMIT)
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension()? != "json" {
                return None;
            }
            let pid: u32 = path.file_stem()?.to_str()?.parse().ok()?;
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() || metadata.len() > RECORD_MAX_BYTES {
                return None;
            }
            let record: Record = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
            (record.pid == pid && is_uuid(&record.session_id)).then_some(record)
        })
        .collect()
}

/// `transcripts` is the folder of the tab's working directory; only a session
/// written there since `since_ts` counts, so the file a dead process left
/// behind under a pid that is in use again names nothing.
pub(super) fn find(
    running: &Path,
    transcripts: &Path,
    pids: &[u32],
    since_ts: u64,
    claimed: &HashSet<String>,
) -> Owned {
    records(running)
        .into_iter()
        .filter(|record| pids.contains(&record.pid) && !claimed.contains(&record.session_id))
        .filter(|record| {
            record
                .kind
                .as_deref()
                .is_none_or(|kind| kind == "interactive")
        })
        .filter_map(|record| {
            let file = transcripts.join(format!("{}.jsonl", record.session_id));
            let at = session_activity_ms(&file).filter(|at| *at >= since_ts)?;
            Some((at, record.session_id))
        })
        .max()
        .map_or_else(
            || {
                if pids.len() > 1 && running.is_dir() {
                    Owned::NotYet
                } else {
                    Owned::Unknown
                }
            },
            |(_, id)| Owned::Session(id),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    const OURS: &str = "11111111-2222-4333-8444-555555555555";
    const THEIRS: &str = "22222222-2222-4333-8444-555555555555";

    struct Folders(tempfile::TempDir);

    impl Folders {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            std::fs::create_dir(root.path().join("sessions")).unwrap();
            std::fs::create_dir(root.path().join("transcripts")).unwrap();
            Self(root)
        }
        fn runs(&self, pid: u32, session: &str, kind: &str) {
            std::fs::write(
                self.0.path().join("sessions").join(format!("{pid}.json")),
                format!(r#"{{"pid":{pid},"sessionId":"{session}","kind":"{kind}","new":1}}"#),
            )
            .unwrap();
        }
        fn wrote(&self, session: &str) {
            let folder = self.0.path().join("transcripts");
            std::fs::write(folder.join(format!("{session}.jsonl")), "{}\n").unwrap();
        }
        fn find(&self, pids: &[u32], since: u64, claimed: &[&str]) -> Owned {
            find(
                &self.0.path().join("sessions"),
                &self.0.path().join("transcripts"),
                pids,
                since,
                &claimed.iter().map(|id| id.to_string()).collect(),
            )
        }
    }

    #[test]
    fn a_tab_takes_the_session_of_its_own_claude() {
        let folders = Folders::new();
        folders.runs(10, OURS, "interactive");
        folders.runs(20, THEIRS, "interactive");
        folders.wrote(OURS);
        folders.wrote(THEIRS);
        assert_eq!(folders.find(&[9, 10], 0, &[]), Owned::Session(OURS.into()));
        assert_eq!(folders.find(&[20], 0, &[]), Owned::Session(THEIRS.into()));
    }

    #[test]
    fn a_tab_without_a_message_yet_never_takes_anothers_session() {
        let folders = Folders::new();
        folders.runs(10, OURS, "interactive");
        folders.runs(20, THEIRS, "interactive");
        folders.wrote(THEIRS);
        assert_eq!(folders.find(&[9, 10], 0, &[]), Owned::NotYet);
        // Still starting: no file of its own yet.
        assert_eq!(folders.find(&[29, 30], 0, &[]), Owned::NotYet);
        // The shell alone is known (macOS, Linux).
        assert_eq!(folders.find(&[29], 0, &[]), Owned::Unknown);
    }

    #[test]
    fn a_session_nothing_was_written_to_since_or_that_a_tab_has_is_not_it() {
        let folders = Folders::new();
        folders.runs(10, OURS, "interactive");
        folders.wrote(OURS);
        assert_eq!(folders.find(&[9, 10], u64::MAX, &[]), Owned::NotYet);
        assert_eq!(folders.find(&[9, 10], 0, &[OURS]), Owned::NotYet);
    }

    #[test]
    fn what_claude_did_not_write_for_the_tab_names_no_session() {
        let folders = Folders::new();
        folders.runs(20, THEIRS, "interactive");
        folders.runs(10, OURS, "print");
        folders.wrote(OURS);
        assert_eq!(folders.find(&[9, 10], 0, &[]), Owned::NotYet);
        // Read while it was being written.
        std::fs::write(folders.0.path().join("sessions/10.json"), "{").unwrap();
        assert_eq!(folders.find(&[9, 10], 0, &[]), Owned::NotYet);
        folders.runs(10, "../../elsewhere", "interactive");
        assert_eq!(folders.find(&[9, 10], 0, &[]), Owned::NotYet);
        std::fs::remove_dir_all(folders.0.path().join("sessions")).unwrap();
        assert_eq!(folders.find(&[9, 10], 0, &[]), Owned::Unknown);
    }
}
