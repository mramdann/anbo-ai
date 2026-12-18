//! Checkpoints of a folder's files around an agent's turns, as T3 keeps them.
//!
//! A checkpoint is a commit of everything git would track in the repository,
//! untracked files too and ignored ones not, made through a separate index so
//! the user's own staging never changes. It lives under refs/anbo/checkpoints/,
//! which `git push` leaves alone. A turn's changes are the diff of the
//! checkpoints taken as it started and as it ended; reverting writes a
//! checkpoint's files back, after one more checkpoint that undoes the revert.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::errors::{GitError, Result};
use super::process::{
    ensure_git_available, ensure_success, git_stdout_line_opt, run_git_with, GitExtras,
};
use super::types::GitOutput;
use super::utils::{authorized_repo_root, is_safe_pathspec, ResolvedGitDirectory};
use crate::modules::workspace::{WorkspaceEnv, WorkspaceRegistry};

const REF_PREFIX: &str = "refs/anbo/checkpoints/";
/// Checkpoints a repository keeps, newest first; older ones go.
const KEEP: usize = 500;
const MAX_AGE_MS: u64 = 30 * 24 * 3600 * 1000;
/// An untracked file this big stays out of checkpoints: a recording or a
/// download is not the agent's work, and copying it into git every turn would
/// fill the disk. A revert leaves such files where they are.
const BIG_FILE: u64 = 50 * 1024 * 1024;
const MAX_BIG_FILES: usize = 200;
const MAX_UNTRACKED_FILES: usize = 20_000;
const MAX_UNTRACKED_BYTES: u64 = 1024 * 1024 * 1024;
const CAPTURE_TIMEOUT_SECS: u64 = 120;
const STEP_TIMEOUT_SECS: u64 = 60;
const KINDS: [&str; 3] = ["start", "end", "before-revert"];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    /// Its ref's name below refs/anbo/checkpoints/.
    pub id: String,
    pub commit: String,
    pub tree: String,
    /// What HEAD was when it was taken.
    pub head: Option<String>,
    /// When it was taken, in ms since 1970.
    pub at: u64,
    pub kind: String,
    /// The agent process that took it: a new session's id comes later.
    pub instance: String,
    pub session: Option<String>,
    /// Which checkout of the repository it holds (worktrees share refs).
    pub root: String,
    /// Big untracked files it left out.
    pub skipped: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Meta {
    v: u32,
    kind: String,
    at: u64,
    instance: String,
    #[serde(default)]
    session: Option<String>,
    root: String,
    #[serde(default)]
    skipped: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiff {
    /// A unified diff, or `--numstat` lines when only counts were asked.
    pub patch: String,
    pub truncated: bool,
    pub from: String,
    pub to: String,
    /// The checkout's folder: the diff's paths are relative to it.
    pub top: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffBase {
    pub name: String,
    pub sha: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitLine {
    pub sha: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub at: u64,
    pub root: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RevertPlan {
    /// Files written back as the checkpoint has them.
    pub write: Vec<String>,
    /// Files made since, which go.
    pub remove: Vec<String>,
    /// HEAD moved since: commits made after the checkpoint stay.
    pub head_moved: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertResult {
    pub write: Vec<String>,
    pub remove: Vec<String>,
    /// The checkpoint taken just before: reverting to it undoes this.
    pub undo: Checkpoint,
}

/// A separate index file, gone with the value.
struct TempIndex(PathBuf);

impl TempIndex {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        TempIndex(
            std::env::temp_dir().join(format!("anbo-checkpoint-{}-{n}.index", std::process::id())),
        )
    }

    fn extras(&self, stdin: Option<Vec<u8>>) -> GitExtras {
        GitExtras {
            env: vec![("GIT_INDEX_FILE", self.0.clone().into_os_string())],
            stdin,
        }
    }
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let mut lock = self.0.clone().into_os_string();
        lock.push(".lock");
        let _ = std::fs::remove_file(lock);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A short, stable name for a checkout's folder (FNV-1a), so a checkpoint
/// says which worktree it holds without carrying the path.
pub(crate) fn root_key(git_path: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in git_path.to_lowercase().trim_end_matches('/').bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn plain_instance(instance: &str) -> String {
    let plain: String = instance
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(40)
        .collect();
    if plain.is_empty() {
        "agent".into()
    } else {
        plain
    }
}

fn is_hex(value: &str) -> bool {
    (7..=64).contains(&value.len()) && value.chars().all(|c| c.is_ascii_hexdigit())
}

/// The revisions a caller may name: HEAD, a commit's id, either with `^`
/// for its parent, or EMPTY for nothing at all.
fn valid_rev(rev: &str) -> bool {
    let base = rev.strip_suffix('^').unwrap_or(rev);
    rev == "EMPTY" || base == "HEAD" || is_hex(base)
}

/// A branch or remote branch name a caller may give as the diff's base.
fn valid_ref_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.starts_with('-')
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
}

fn root_lock(root: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.entry(root.to_lowercase()).or_default().clone()
}

/// Runs git in `root` with hooks off: a separate index or a ref of Anbo's is
/// no business of the repository's hooks.
fn git<S: AsRef<str>>(
    ws: &WorkspaceEnv,
    root: &str,
    args: &[S],
    extras: GitExtras,
    timeout: u64,
    context: &'static str,
) -> Result<GitOutput> {
    let mut all: Vec<OsString> = vec!["-c".into(), "core.hooksPath=/dev/null".into()];
    all.extend(args.iter().map(|arg| OsString::from(arg.as_ref())));
    let out = run_git_with(ws, Some(root), all, timeout, extras)?;
    ensure_success(&out, context)?;
    Ok(out)
}

fn line(out: &GitOutput) -> String {
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn identity(stdin: Vec<u8>) -> GitExtras {
    let name = OsString::from("Anbo");
    let email = OsString::from("anbo@localhost");
    GitExtras {
        env: vec![
            ("GIT_AUTHOR_NAME", name.clone()),
            ("GIT_AUTHOR_EMAIL", email.clone()),
            ("GIT_COMMITTER_NAME", name),
            ("GIT_COMMITTER_EMAIL", email),
        ],
        stdin: Some(stdin),
    }
}

/// The checkout `cwd` is in, when it is a local git repository inside the
/// folders Anbo may work in.
fn checkout(
    registry: &WorkspaceRegistry,
    cwd: &str,
    ws: &WorkspaceEnv,
) -> Result<Option<ResolvedGitDirectory>> {
    if ws.is_wsl() {
        return Ok(None);
    }
    let dir = authorized_repo_root(registry, cwd, ws)?;
    ensure_git_available(ws)?;
    let Some(top) = git_stdout_line_opt(ws, &dir.git_path, ["rev-parse", "--show-toplevel"])?
    else {
        return Ok(None);
    };
    authorized_repo_root(registry, &top, ws).map(Some)
}

fn checkout_required(
    registry: &WorkspaceRegistry,
    cwd: &str,
    ws: &WorkspaceEnv,
) -> Result<ResolvedGitDirectory> {
    checkout(registry, cwd, ws)?.ok_or_else(|| {
        GitError::command(
            "checkpoints are for local git repositories",
            cwd.to_string(),
        )
    })
}

struct Snapshot {
    tree: String,
    head: Option<String>,
    skipped: Vec<String>,
}

fn head_of(ws: &WorkspaceEnv, root: &str) -> Result<Option<String>> {
    git_stdout_line_opt(ws, root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"])
}

/// Big untracked files, left out of the checkpoint; an error when there are
/// so many untracked files that a checkpoint would take too long or too much.
fn big_untracked(
    ws: &WorkspaceEnv,
    top: &ResolvedGitDirectory,
    index: &TempIndex,
) -> Result<Vec<String>> {
    let out = git(
        ws,
        &top.git_path,
        &["ls-files", "-o", "--exclude-standard", "-z"],
        index.extras(None),
        STEP_TIMEOUT_SECS,
        "git ls-files failed",
    )?;
    let too_many = || {
        GitError::command(
            "too many untracked files for a checkpoint",
            "add the folders that hold them to .gitignore".to_string(),
        )
    };
    if out.truncated {
        return Err(too_many());
    }
    let mut big = Vec::new();
    let mut total = 0u64;
    for (count, name) in out
        .stdout
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
        .enumerate()
    {
        if count >= MAX_UNTRACKED_FILES {
            return Err(too_many());
        }
        let name = String::from_utf8_lossy(name).into_owned();
        let size = std::fs::symlink_metadata(top.local_path.join(&name))
            .map(|meta| meta.len())
            .unwrap_or(0);
        if size > BIG_FILE {
            big.push(name);
        } else {
            total += size;
        }
    }
    if total > MAX_UNTRACKED_BYTES || big.len() > MAX_BIG_FILES {
        return Err(too_many());
    }
    Ok(big)
}

/// A copy of the user's index with its own modified time: git trusts a
/// file's times only for entries older than their index file, and reads
/// the rest again. A copy dated now (Linux's copy) would make git trust an
/// edit of the same size made within the second of the last index write.
fn copy_index(real: &Path, copy: &Path) -> Result<()> {
    std::fs::copy(real, copy).map_err(GitError::Io)?;
    let modified = std::fs::metadata(real)
        .and_then(|meta| meta.modified())
        .map_err(GitError::Io)?;
    std::fs::OpenOptions::new()
        .write(true)
        .open(copy)
        .and_then(|file| file.set_modified(modified))
        .map_err(GitError::Io)
}

/// The tree of everything git would track in the checkout now. The user's
/// index is copied, not used: its file times spare git from reading every
/// tracked file again, and what it has staged stays as it is.
fn snapshot(ws: &WorkspaceEnv, top: &ResolvedGitDirectory) -> Result<Snapshot> {
    let root = &top.git_path;
    let head = head_of(ws, root)?;
    let index = TempIndex::new();
    let real = git_stdout_line_opt(ws, root, ["rev-parse", "--git-path", "index"])?.map(|p| {
        let path = PathBuf::from(&p);
        if path.is_absolute() {
            path
        } else {
            top.local_path.join(path)
        }
    });
    match real.filter(|path| path.is_file()) {
        Some(real) => copy_index(&real, &index.0)?,
        None => {
            if let Some(head) = &head {
                git(
                    ws,
                    root,
                    &["read-tree", head.as_str()],
                    index.extras(None),
                    STEP_TIMEOUT_SECS,
                    "git read-tree failed",
                )?;
            }
        }
    }
    let skipped = big_untracked(ws, top, &index)?;
    let mut args: Vec<String> = vec!["add".into(), "-A".into(), "--".into(), ":/".into()];
    args.extend(
        skipped
            .iter()
            .map(|path| format!(":(exclude,top,literal){path}")),
    );
    git(
        ws,
        root,
        &args,
        index.extras(None),
        CAPTURE_TIMEOUT_SECS,
        "git add failed",
    )?;
    let tree = line(&git(
        ws,
        root,
        &["write-tree"],
        index.extras(None),
        STEP_TIMEOUT_SECS,
        "git write-tree failed",
    )?);
    Ok(Snapshot {
        tree,
        head,
        skipped,
    })
}

fn capture_locked(
    ws: &WorkspaceEnv,
    top: &ResolvedGitDirectory,
    kind: &str,
    instance: &str,
    session: Option<&str>,
) -> Result<Checkpoint> {
    let root = &top.git_path;
    let snap = snapshot(ws, top)?;
    let at = now_ms();
    let meta = Meta {
        v: 1,
        kind: kind.to_string(),
        at,
        instance: instance.to_string(),
        session: session.map(str::to_string),
        root: root_key(root),
        skipped: snap.skipped.clone(),
    };
    let body = serde_json::to_string(&meta)
        .map_err(|e| GitError::command("could not describe the checkpoint", e.to_string()))?;
    let message = format!("anbo checkpoint\n\n{body}\n");
    let mut args: Vec<String> = vec!["commit-tree".into(), "--no-gpg-sign".into()];
    if let Some(head) = &snap.head {
        args.push("-p".into());
        args.push(head.clone());
    }
    args.extend(["-F".into(), "-".into(), snap.tree.clone()]);
    let commit = line(&git(
        ws,
        root,
        &args,
        identity(message.into_bytes()),
        STEP_TIMEOUT_SECS,
        "git commit-tree failed",
    )?);
    let id = format!("{at:013}-{instance}-{kind}");
    git(
        ws,
        root,
        &["update-ref", &format!("{REF_PREFIX}{id}"), &commit],
        GitExtras::default(),
        STEP_TIMEOUT_SECS,
        "git update-ref failed",
    )?;
    Ok(Checkpoint {
        id,
        commit,
        tree: snap.tree,
        head: snap.head,
        at,
        kind: kind.to_string(),
        instance: instance.to_string(),
        session: session.map(str::to_string),
        root: meta.root,
        skipped: snap.skipped,
    })
}

fn parse_refs(raw: &str) -> Vec<Checkpoint> {
    let mut list: Vec<Checkpoint> = raw
        .split('\0')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\r', '\n']);
            let mut parts = record.splitn(5, '\t');
            let name = parts.next()?;
            let commit = parts.next()?.to_string();
            let tree = parts.next()?.to_string();
            let parent = parts.next()?.split(' ').next().unwrap_or("").to_string();
            let meta: Meta = serde_json::from_str(parts.next()?.trim()).ok()?;
            Some(Checkpoint {
                id: name.strip_prefix(REF_PREFIX)?.to_string(),
                commit,
                tree,
                head: (!parent.is_empty()).then_some(parent),
                at: meta.at,
                kind: meta.kind,
                instance: meta.instance,
                session: meta.session,
                root: meta.root,
                skipped: meta.skipped,
            })
        })
        .collect();
    list.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    list
}

fn read_refs(ws: &WorkspaceEnv, root: &str) -> Result<Vec<Checkpoint>> {
    let out = git(
        ws,
        root,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(objectname)%09%(tree)%09%(parent)%09%(contents:body)%00",
            REF_PREFIX.trim_end_matches('/'),
        ],
        GitExtras::default(),
        STEP_TIMEOUT_SECS,
        "git for-each-ref failed",
    )?;
    Ok(parse_refs(&String::from_utf8_lossy(&out.stdout)))
}

/// Which checkpoints go: those older than a month, then the oldest past the
/// number a repository keeps. `list` is oldest first.
fn doomed(list: &[Checkpoint], now: u64, keep: usize) -> Vec<String> {
    let (old, fresh): (Vec<_>, Vec<_>) = list
        .iter()
        .partition(|cp| now.saturating_sub(cp.at) > MAX_AGE_MS);
    let mut ids: Vec<String> = old.iter().map(|cp| cp.id.clone()).collect();
    if fresh.len() > keep {
        ids.extend(fresh[..fresh.len() - keep].iter().map(|cp| cp.id.clone()));
    }
    ids
}

fn delete_refs(ws: &WorkspaceEnv, root: &str, ids: &[String]) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let stdin: String = ids
        .iter()
        .map(|id| format!("delete {REF_PREFIX}{id}\n"))
        .collect();
    git(
        ws,
        root,
        &["update-ref", "--stdin"],
        GitExtras {
            env: Vec::new(),
            stdin: Some(stdin.into_bytes()),
        },
        STEP_TIMEOUT_SECS,
        "git update-ref failed",
    )?;
    Ok(())
}

fn prune(ws: &WorkspaceEnv, root: &str) -> Result<()> {
    let list = read_refs(ws, root)?;
    delete_refs(ws, root, &doomed(&list, now_ms(), KEEP))
}

/// Drops the checkpoints of a worktree that is gone; `main` is a checkout of
/// the same repository that still exists.
pub(crate) fn forget_checkout(ws: &WorkspaceEnv, main: &str, gone: &str) {
    let key = root_key(gone);
    if let Ok(list) = read_refs(ws, main) {
        let ids: Vec<String> = list
            .into_iter()
            .filter(|cp| cp.root == key)
            .map(|cp| cp.id)
            .collect();
        let _ = delete_refs(ws, main, &ids);
    }
}

pub fn capture(
    registry: &WorkspaceRegistry,
    cwd: &str,
    kind: &str,
    instance: &str,
    session: Option<&str>,
    ws: &WorkspaceEnv,
) -> Result<Option<Checkpoint>> {
    if !KINDS.contains(&kind) {
        return Err(GitError::command(
            "unknown checkpoint kind",
            kind.to_string(),
        ));
    }
    let Some(top) = checkout(registry, cwd, ws)? else {
        return Ok(None);
    };
    let instance = plain_instance(instance);
    let session = session.filter(|s| !s.trim().is_empty());
    let lock = root_lock(&top.git_path);
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    let cp = capture_locked(ws, &top, kind, &instance, session)?;
    if let Err(e) = prune(ws, &top.git_path) {
        log::debug!("checkpoint prune: {e}");
    }
    Ok(Some(cp))
}

pub fn list(registry: &WorkspaceRegistry, cwd: &str, ws: &WorkspaceEnv) -> Result<Vec<Checkpoint>> {
    let Some(top) = checkout(registry, cwd, ws)? else {
        return Ok(Vec::new());
    };
    let key = root_key(&top.git_path);
    Ok(read_refs(ws, &top.git_path)?
        .into_iter()
        .filter(|cp| cp.root == key)
        .collect())
}

/// A revision's id, or the empty tree's for EMPTY.
fn resolve(ws: &WorkspaceEnv, root: &str, rev: &str) -> Result<String> {
    if !valid_rev(rev) {
        return Err(GitError::command(
            "not a revision a diff takes",
            rev.to_string(),
        ));
    }
    if rev == "EMPTY" {
        return Ok(line(&git(
            ws,
            root,
            &["hash-object", "-t", "tree", "--stdin"],
            GitExtras {
                env: Vec::new(),
                stdin: Some(Vec::new()),
            },
            STEP_TIMEOUT_SECS,
            "git hash-object failed",
        )?));
    }
    git_stdout_line_opt(
        ws,
        root,
        ["rev-parse", "--verify", "-q", &format!("{rev}^{{tree}}")],
    )?
    .ok_or_else(|| GitError::command("no such revision", rev.to_string()))
}

pub fn diff(
    registry: &WorkspaceRegistry,
    cwd: &str,
    from: &str,
    to: Option<&str>,
    stat: bool,
    ignore_space: bool,
    ws: &WorkspaceEnv,
) -> Result<CheckpointDiff> {
    let top = checkout_required(registry, cwd, ws)?;
    let root = &top.git_path;
    let from = resolve(ws, root, from)?;
    let to = match to {
        Some(rev) => resolve(ws, root, rev)?,
        None => {
            let lock = root_lock(root);
            let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
            snapshot(ws, &top)?.tree
        }
    };
    let mut args: Vec<&str> = vec!["-c", "core.quotepath=off", "diff", "--no-color", "-M"];
    args.push(if stat { "--numstat" } else { "-U3" });
    if ignore_space {
        args.push("-w");
    }
    args.extend([from.as_str(), to.as_str(), "--"]);
    let out = git(
        ws,
        root,
        &args,
        GitExtras::default(),
        STEP_TIMEOUT_SECS,
        "git diff failed",
    )?;
    Ok(CheckpointDiff {
        patch: String::from_utf8_lossy(&out.stdout).into_owned(),
        truncated: out.truncated,
        from,
        to,
        top: root.clone(),
    })
}

/// What a branch's changes are measured against: the given base first, then
/// the branch's upstream, then the usual default branches.
pub fn base(
    registry: &WorkspaceRegistry,
    cwd: &str,
    preferred: Option<&str>,
    ws: &WorkspaceEnv,
) -> Result<Option<DiffBase>> {
    let Some(top) = checkout(registry, cwd, ws)? else {
        return Ok(None);
    };
    let root = &top.git_path;
    let mut candidates: Vec<String> = Vec::new();
    if let Some(name) = preferred.filter(|name| valid_ref_name(name)) {
        candidates.push(name.to_string());
    }
    if let Some(upstream) = git_stdout_line_opt(
        ws,
        root,
        [
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )? {
        candidates.push(upstream);
    }
    if let Some(remote_head) = git_stdout_line_opt(
        ws,
        root,
        ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
    )? {
        candidates.push(remote_head);
    }
    candidates.extend(["origin/main", "origin/master", "main", "master"].map(String::from));
    for name in candidates {
        if !valid_ref_name(&name) {
            continue;
        }
        let Some(sha) = git_stdout_line_opt(ws, root, ["merge-base", "HEAD", name.as_str()])?
        else {
            continue;
        };
        return Ok(Some(DiffBase { name, sha }));
    }
    Ok(None)
}

pub fn commits(
    registry: &WorkspaceRegistry,
    cwd: &str,
    ws: &WorkspaceEnv,
) -> Result<Vec<CommitLine>> {
    let Some(top) = checkout(registry, cwd, ws)? else {
        return Ok(Vec::new());
    };
    let out = run_git_with(
        ws,
        Some(&top.git_path),
        [
            "log",
            "-n100",
            "--format=%H%x09%h%x09%P%x09%an%x09%at%x09%s%x00",
        ],
        STEP_TIMEOUT_SECS,
        GitExtras::default(),
    )?;
    // A repository without commits has no log to show.
    if out.exit_code != Some(0) {
        return Ok(Vec::new());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter_map(|record| {
            let mut parts = record.trim_start_matches(['\r', '\n']).splitn(6, '\t');
            let sha = parts.next()?.to_string();
            let short = parts.next()?.to_string();
            let parents = parts.next()?;
            let author = parts.next()?.to_string();
            let at = parts.next()?.parse::<u64>().ok()? * 1000;
            let subject = parts.next().unwrap_or("").to_string();
            is_hex(&sha).then_some(CommitLine {
                sha,
                short,
                subject,
                author,
                at,
                root: parents.trim().is_empty(),
            })
        })
        .collect())
}

/// What goes back and what goes between a checkpoint and the tree of now,
/// and which of the files written back the tree of now does not have.
struct Plan {
    write: Vec<String>,
    remove: Vec<String>,
    absent_now: Vec<String>,
}

fn plan_between(ws: &WorkspaceEnv, root: &str, commit: &str, now: &str) -> Result<Plan> {
    let out = git(
        ws,
        root,
        &[
            "diff",
            "--no-renames",
            "--name-status",
            "-z",
            commit,
            now,
            "--",
        ],
        GitExtras::default(),
        STEP_TIMEOUT_SECS,
        "git diff failed",
    )?;
    // A cut list could end in half a path, naming another file.
    if out.truncated {
        return Err(GitError::command(
            "too many changes to put back safely",
            "revert them with git instead".to_string(),
        ));
    }
    Ok(parse_name_status(&out.stdout))
}

fn parse_name_status(raw: &[u8]) -> Plan {
    let mut plan = Plan {
        write: Vec::new(),
        remove: Vec::new(),
        absent_now: Vec::new(),
    };
    let mut fields = raw.split(|byte| *byte == 0).filter(|f| !f.is_empty());
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        let path = String::from_utf8_lossy(path).into_owned();
        match status.first() {
            // Present now, absent then: made since.
            Some(b'A') => plan.remove.push(path),
            Some(b'D') => {
                plan.absent_now.push(path.clone());
                plan.write.push(path);
            }
            Some(b'M' | b'T') => plan.write.push(path),
            _ => {}
        }
    }
    plan
}

/// Files the checkpoint would write over that the tree of now left out,
/// as too big or ignored, though they are on disk: Undo could not bring
/// them back, so the revert does not start.
fn refuse_unkept(top: &Path, plan: &Plan) -> Result<()> {
    let unkept: Vec<&str> = plan
        .absent_now
        .iter()
        .filter(|rel| is_safe_pathspec(rel))
        .filter(|rel| std::fs::symlink_metadata(top.join(rel)).is_ok())
        .map(String::as_str)
        .collect();
    if unkept.is_empty() {
        return Ok(());
    }
    let shown: Vec<&str> = unkept.iter().take(5).copied().collect();
    Err(GitError::command(
        "some files could not be kept for Undo (too big, or ignored now)",
        format!(
            "move or commit {}{} first",
            shown.join(", "),
            if unkept.len() > shown.len() {
                format!(" and {} more", unkept.len() - shown.len())
            } else {
                String::new()
            }
        ),
    ))
}

/// Only a checkpoint of this repository goes back, never any other commit.
fn checked_commit(ws: &WorkspaceEnv, root: &str, commit: &str) -> Result<()> {
    let known = is_hex(commit)
        && read_refs(ws, root)?
            .iter()
            .any(|checkpoint| checkpoint.commit.eq_ignore_ascii_case(commit));
    if known {
        Ok(())
    } else {
        Err(GitError::command("not a checkpoint", commit.to_string()))
    }
}

fn head_moved(ws: &WorkspaceEnv, root: &str, commit: &str) -> Result<bool> {
    let then = git_stdout_line_opt(
        ws,
        root,
        ["rev-parse", "--verify", "-q", &format!("{commit}^1")],
    )?;
    Ok(then != head_of(ws, root)?)
}

pub fn revert_plan(
    registry: &WorkspaceRegistry,
    cwd: &str,
    commit: &str,
    ws: &WorkspaceEnv,
) -> Result<RevertPlan> {
    let top = checkout_required(registry, cwd, ws)?;
    let root = &top.git_path;
    checked_commit(ws, root, commit)?;
    let lock = root_lock(root);
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    let now = snapshot(ws, &top)?;
    let plan = plan_between(ws, root, commit, &now.tree)?;
    refuse_unkept(&top.local_path, &plan)?;
    Ok(RevertPlan {
        write: plan.write,
        remove: plan.remove,
        head_moved: head_moved(ws, root, commit)?,
    })
}

/// Removes a file a checkpoint does not have, then the folders it leaves
/// empty, up to the checkout's own folder.
fn remove_made(top: &Path, rel: &str) {
    if !is_safe_pathspec(rel) || rel.starts_with(".git/") {
        return;
    }
    let path = top.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return;
    };
    if meta.is_dir() {
        return;
    }
    if std::fs::remove_file(&path).is_err() {
        return;
    }
    let mut dir = path.parent();
    while let Some(folder) = dir {
        if folder == top || !folder.starts_with(top) {
            break;
        }
        if std::fs::remove_dir(folder).is_err() {
            break;
        }
        dir = folder.parent();
    }
}

pub fn revert(
    registry: &WorkspaceRegistry,
    cwd: &str,
    commit: &str,
    instance: &str,
    session: Option<&str>,
    ws: &WorkspaceEnv,
) -> Result<RevertResult> {
    let top = checkout_required(registry, cwd, ws)?;
    let root = &top.git_path;
    checked_commit(ws, root, commit)?;
    let instance = plain_instance(instance);
    let session = session.filter(|s| !s.trim().is_empty());
    let lock = root_lock(root);
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    // The plan asked first refuses as well; this catches a file that grew
    // or became ignored since.
    let undo = capture_locked(ws, &top, "before-revert", &instance, session)?;
    let plan = plan_between(ws, root, commit, &undo.tree)?;
    refuse_unkept(&top.local_path, &plan)?;
    let Plan { write, remove, .. } = plan;
    if !write.is_empty() {
        let index = TempIndex::new();
        git(
            ws,
            root,
            &["read-tree", commit],
            index.extras(None),
            STEP_TIMEOUT_SECS,
            "git read-tree failed",
        )?;
        let mut paths = Vec::new();
        for path in &write {
            paths.extend_from_slice(path.as_bytes());
            paths.push(0);
        }
        git(
            ws,
            root,
            &["checkout-index", "-f", "-z", "--stdin"],
            index.extras(Some(paths)),
            CAPTURE_TIMEOUT_SECS,
            "git checkout-index failed",
        )?;
    }
    for rel in &remove {
        remove_made(&top.local_path, rel);
    }
    if let Err(e) = prune(ws, root) {
        log::debug!("checkpoint prune: {e}");
    }
    Ok(RevertResult {
        write,
        remove,
        undo,
    })
}

async fn blocking<F, T>(app: AppHandle, f: F) -> std::result::Result<T, String>
where
    F: FnOnce(&WorkspaceRegistry) -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<WorkspaceRegistry>();
        f(&registry).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Takes a checkpoint of the checkout `cwd` is in; none outside a git
/// repository.
#[tauri::command]
pub async fn git_checkpoint_capture(
    cwd: String,
    kind: String,
    instance: String,
    session: Option<String>,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<Option<Checkpoint>, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| {
        capture(r, &cwd, &kind, &instance, session.as_deref(), &ws)
    })
    .await
}

#[tauri::command]
pub async fn git_checkpoint_list(
    cwd: String,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<Vec<Checkpoint>, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| list(r, &cwd, &ws)).await
}

/// The diff between two revisions, or from one to the files as they are now
/// when `to` is left out.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn git_checkpoint_diff(
    cwd: String,
    from: String,
    to: Option<String>,
    stat: Option<bool>,
    ignore_space: Option<bool>,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<CheckpointDiff, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| {
        diff(
            r,
            &cwd,
            &from,
            to.as_deref(),
            stat.unwrap_or(false),
            ignore_space.unwrap_or(false),
            &ws,
        )
    })
    .await
}

#[tauri::command]
pub async fn git_checkpoint_base(
    cwd: String,
    preferred: Option<String>,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<Option<DiffBase>, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| base(r, &cwd, preferred.as_deref(), &ws)).await
}

#[tauri::command]
pub async fn git_checkpoint_commits(
    cwd: String,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<Vec<CommitLine>, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| commits(r, &cwd, &ws)).await
}

#[tauri::command]
pub async fn git_checkpoint_revert_plan(
    cwd: String,
    commit: String,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<RevertPlan, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| revert_plan(r, &cwd, &commit, &ws)).await
}

/// Writes a checkpoint's files back: changed and deleted files return, files
/// made since go. Ignored files and the user's staging are left alone.
#[tauri::command]
pub async fn git_checkpoint_revert(
    cwd: String,
    commit: String,
    instance: String,
    session: Option<String>,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<RevertResult, String> {
    let ws = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| {
        revert(r, &cwd, &commit, &instance, session.as_deref(), &ws)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_in(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn read(dir: &Path, rel: &str) -> Option<String> {
        std::fs::read_to_string(dir.join(rel)).ok()
    }

    #[test]
    fn names_and_revisions_are_checked() {
        assert!(valid_rev("HEAD"));
        assert!(valid_rev("HEAD^"));
        assert!(valid_rev("EMPTY"));
        assert!(valid_rev("0123abcd"));
        assert!(valid_rev("0123abcd^"));
        assert!(!valid_rev("-p"));
        assert!(!valid_rev("HEAD..main"));
        assert!(!valid_rev("main"));
        assert!(valid_ref_name("origin/main"));
        assert!(!valid_ref_name("--output=x"));
        assert!(!valid_ref_name("a..b"));
        assert_eq!(plain_instance("12-ab;rm"), "12-abrm");
        assert_eq!(plain_instance(""), "agent");
        assert_eq!(root_key("D:/Code/Repo"), root_key("d:/code/repo/"));
        assert_ne!(root_key("D:/code/a"), root_key("D:/code/b"));
    }

    #[test]
    fn the_index_copy_keeps_the_index_time() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("index");
        std::fs::write(&real, b"DIRC").unwrap();
        let old = SystemTime::now() - std::time::Duration::from_secs(3_600);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&real)
            .unwrap()
            .set_modified(old)
            .unwrap();
        let copy = tmp.path().join("copy");
        copy_index(&real, &copy).unwrap();
        let kept = std::fs::metadata(&copy).unwrap().modified().unwrap();
        let gap = kept.duration_since(old).unwrap_or_else(|e| e.duration());
        assert!(gap < std::time::Duration::from_secs(1), "{gap:?}");
        assert_eq!(std::fs::read(&copy).unwrap(), b"DIRC");
    }

    #[test]
    fn name_status_tells_what_goes_back_and_what_goes() {
        let plan = parse_name_status(b"M\0a.txt\0A\0new.txt\0D\0gone.txt\0T\0link\0");
        assert_eq!(plan.absent_now, vec!["gone.txt".to_string()]);
        let (write, remove) = (plan.write, plan.remove);
        assert_eq!(write, vec!["a.txt", "gone.txt", "link"]);
        assert_eq!(remove, vec!["new.txt"]);
    }

    #[test]
    fn old_and_extra_checkpoints_go() {
        let cp = |id: &str, at: u64| Checkpoint {
            id: id.into(),
            commit: String::new(),
            tree: String::new(),
            head: None,
            at,
            kind: "end".into(),
            instance: "i".into(),
            session: None,
            root: String::new(),
            skipped: Vec::new(),
        };
        let now = MAX_AGE_MS * 3;
        let list = vec![
            cp("old", 1),
            cp("a", now - 30),
            cp("b", now - 20),
            cp("c", now - 10),
        ];
        assert_eq!(doomed(&list, now, 2), vec!["old", "a"]);
        assert!(doomed(&list[1..], now, 5).is_empty());
    }

    #[test]
    fn refs_are_read_back_with_their_metadata() {
        let raw = "refs/anbo/checkpoints/0000000000002-x-end\tc2\tt2\tp1\t{\"v\":1,\"kind\":\"end\",\"at\":2,\"instance\":\"x\",\"session\":\"s\",\"root\":\"r\"}\n\0\nrefs/anbo/checkpoints/0000000000001-x-start\tc1\tt1\t\t{\"v\":1,\"kind\":\"start\",\"at\":1,\"instance\":\"x\",\"root\":\"r\"}\n\0\nrefs/heads/main\tc\tt\t\tnot json\0";
        let list = parse_refs(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].kind, "start");
        assert_eq!(list[0].head, None);
        assert_eq!(list[1].session.as_deref(), Some("s"));
        assert_eq!(list[1].head.as_deref(), Some("p1"));
    }

    #[test]
    fn a_turn_is_captured_diffed_and_reverted() {
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("demo");
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q", "-b", "main"]);
        git_in(&repo, &["config", "core.autocrlf", "false"]);
        // Whole seconds only, as git built without nanosecond times (Linux
        // CI) compares: an edit of the same size within the second of the
        // last index write must still be seen.
        git_in(&repo, &["config", "core.checkStat", "minimal"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        std::fs::write(repo.join("gone.txt"), "keep me\n").unwrap();
        std::fs::write(repo.join(".gitignore"), "*.log\n").unwrap();
        git_in(&repo, &["add", "."]);
        git_in(&repo, &["commit", "-q", "-m", "one"]);
        // Untracked before the turn: a checkpoint keeps it.
        std::fs::write(repo.join("notes.md"), "draft\n").unwrap();
        // Staged by the user: stays staged whatever happens.
        std::fs::write(repo.join("staged.txt"), "staged\n").unwrap();
        git_in(&repo, &["add", "staged.txt"]);

        let registry = WorkspaceRegistry::default();
        registry.authorize(&repo).unwrap();
        let ws = WorkspaceEnv::Local;
        let cwd = repo.to_string_lossy().to_string();
        let start = capture(&registry, &cwd, "start", "pty7", None, &ws)
            .unwrap()
            .unwrap();
        assert_eq!(start.kind, "start");
        assert!(start.head.is_some());

        // The turn: an edit, a new file in a new folder, a deletion, a log.
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();
        std::fs::create_dir_all(repo.join("src/deep")).unwrap();
        std::fs::write(repo.join("src/deep/new.ts"), "export {};\n").unwrap();
        std::fs::remove_file(repo.join("gone.txt")).unwrap();
        std::fs::write(repo.join("run.log"), "ignored\n").unwrap();
        let end = capture(&registry, &cwd, "end", "pty7", Some("sess"), &ws)
            .unwrap()
            .unwrap();

        let stat = diff(
            &registry,
            &cwd,
            &start.commit,
            Some(&end.commit),
            true,
            false,
            &ws,
        )
        .unwrap();
        assert!(stat.patch.contains("a.txt"), "{}", stat.patch);
        assert!(stat.patch.contains("src/deep/new.ts"));
        assert!(stat.patch.contains("gone.txt"));
        assert!(!stat.patch.contains("run.log"));
        let patch = diff(&registry, &cwd, &start.commit, None, false, false, &ws).unwrap();
        assert!(patch.patch.contains("+two"), "{}", patch.patch);

        let listed = list(&registry, &cwd, &ws).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[1].session.as_deref(), Some("sess"));

        let plan = revert_plan(&registry, &cwd, &start.commit, &ws).unwrap();
        assert_eq!(plan.remove, vec!["src/deep/new.ts".to_string()]);
        assert!(plan.write.contains(&"a.txt".to_string()));
        assert!(!plan.head_moved);

        let reverted = revert(&registry, &cwd, &start.commit, "pty7", Some("sess"), &ws).unwrap();
        assert_eq!(read(&repo, "a.txt").as_deref(), Some("one\n"));
        assert_eq!(read(&repo, "gone.txt").as_deref(), Some("keep me\n"));
        assert_eq!(read(&repo, "notes.md").as_deref(), Some("draft\n"));
        assert!(!repo.join("src").exists());
        assert_eq!(read(&repo, "run.log").as_deref(), Some("ignored\n"));
        // The user's staging is as it was.
        assert_eq!(
            git_in(&repo, &["diff", "--cached", "--name-only"]),
            "staged.txt"
        );

        // And the revert itself can be undone.
        revert(
            &registry,
            &cwd,
            &reverted.undo.commit,
            "pty7",
            Some("sess"),
            &ws,
        )
        .unwrap();
        assert_eq!(read(&repo, "a.txt").as_deref(), Some("two\n"));
        assert_eq!(
            read(&repo, "src/deep/new.ts").as_deref(),
            Some("export {};\n")
        );
        assert!(!repo.join("gone.txt").exists());

        // Checkpoints never show as branches, and a commit moves HEAD on.
        assert!(!git_in(&repo, &["branch", "--list"]).contains("anbo"));
        git_in(&repo, &["add", "-A"]);
        git_in(&repo, &["commit", "-q", "-m", "two"]);
        assert!(
            revert_plan(&registry, &cwd, &start.commit, &ws)
                .unwrap()
                .head_moved
        );
        let commits = commits(&registry, &cwd, &ws).unwrap();
        assert_eq!(commits.len(), 2);
        assert!(commits[1].root);
        assert_eq!(
            base(&registry, &cwd, Some("main"), &ws)
                .unwrap()
                .unwrap()
                .name,
            "main"
        );

        // Only a checkpoint goes back, never another commit.
        let head = git_in(&repo, &["rev-parse", "HEAD"]);
        assert!(revert_plan(&registry, &cwd, &head, &ws).is_err());
        assert!(revert(&registry, &cwd, &head, "pty7", None, &ws).is_err());

        // A file the checkpoint has that is ignored now: Undo could not keep
        // it, so the revert does not start, and it stays as it is.
        std::fs::write(repo.join("todo.md"), "draft\n").unwrap();
        let mark = capture(&registry, &cwd, "start", "pty7", None, &ws)
            .unwrap()
            .unwrap();
        std::fs::write(repo.join("todo.md"), "newer draft\n").unwrap();
        std::fs::write(repo.join(".gitignore"), "*.log\ntodo.md\n").unwrap();
        let before = list(&registry, &cwd, &ws).unwrap().len();
        assert!(revert_plan(&registry, &cwd, &mark.commit, &ws).is_err());
        assert!(revert(&registry, &cwd, &mark.commit, "pty7", None, &ws).is_err());
        assert_eq!(read(&repo, "todo.md").as_deref(), Some("newer draft\n"));
        // The refused revert left its Undo checkpoint at most.
        assert!(list(&registry, &cwd, &ws).unwrap().len() <= before + 1);
    }
}
