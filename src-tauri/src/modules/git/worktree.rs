//! A worktree per agent (round 176): each agent works on its own branch in
//! its own folder beside the repository, `<repo>-worktrees/<name>`, so
//! several agents can change one repository at the same time.
//!
//! Removing one is refused while it holds work: changed or new files that are
//! not Anbo's own MCP files. The branch goes with it only when git agrees it
//! is merged; otherwise it stays, so no commit is lost.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::errors::{GitError, Result};
use super::process::{ensure_git_available, ensure_success, git_stdout_line_opt, run_git};
use super::types::{DEFAULT_TIMEOUT_SECS, MAX_TIMEOUT_SECS};
use super::utils::{canonical_dir, display_path, is_safe_pathspec};
use crate::modules::workspace::{WorkspaceEnv, WorkspaceRegistry};

/// Branches Anbo makes start with this, as T3's start with `t3/`.
const BRANCH_PREFIX: &str = "anbo/";
/// Files `.anbo/worktree.json` may ask to copy: at most this many, this big.
const MAX_COPIES: usize = 50;
const MAX_COPY_BYTES: u64 = 10 * 1024 * 1024;
/// Untracked files Anbo itself writes into a project to wire a CLI to its MCP
/// server: they are not the agent's work and do not stop a removal.
const ANBO_OWN_FILES: &[&str] = &[
    ".claude/anbo-mcp.json",
    ".codex/config.toml",
    ".agents/mcp_config.json",
    ".opencode/anbo-mcp.json",
    ".kimi-code/mcp.json",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentWorktree {
    /// The worktree's folder.
    pub path: String,
    /// Its branch, `anbo/<name>`.
    pub branch: String,
    /// The main checkout it belongs to.
    pub repo_root: String,
    /// The commit it started from, and the branch that was checked out there.
    pub base: String,
    pub base_branch: Option<String>,
    /// Files copied in from `.anbo/worktree.json`.
    pub copied: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoval {
    pub branch: Option<String>,
    /// False when git kept the branch: it has commits not merged yet.
    pub branch_deleted: bool,
}

/// A name for a branch and a folder: letters, digits, `-` and `_` only.
fn plain_name(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('-');
    let mut out: String = cleaned.chars().take(40).collect();
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    if out.is_empty() {
        "agent".into()
    } else {
        out
    }
}

/// The folder that holds a repository's agent worktrees: beside it, so they
/// stay on its drive and out of its own tree.
fn worktrees_home(main_root: &Path) -> Option<PathBuf> {
    let parent = main_root.parent()?;
    let name = main_root.file_name()?.to_string_lossy();
    Some(parent.join(format!("{name}-worktrees")))
}

/// The main checkout of the repository `dir` is in, even when `dir` is in a
/// linked worktree: git's common folder is the main checkout's `.git`.
fn main_checkout(workspace: &WorkspaceEnv, dir: &str) -> Result<PathBuf> {
    let common = git_stdout_line_opt(
        workspace,
        dir,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?
    .ok_or_else(|| GitError::command("not a git repository", dir.to_string()))?;
    let common = PathBuf::from(common);
    if common.file_name().is_some_and(|name| name == ".git") {
        if let Some(root) = common.parent() {
            return Ok(root.to_path_buf());
        }
    }
    // A bare or unusual layout: the folder's own top level.
    let top = git_stdout_line_opt(workspace, dir, ["rev-parse", "--show-toplevel"])?
        .ok_or_else(|| GitError::command("not a git repository", dir.to_string()))?;
    Ok(PathBuf::from(top))
}

fn branch_exists(workspace: &WorkspaceEnv, root: &str, branch: &str) -> Result<bool> {
    let output = run_git(
        workspace,
        Some(root),
        [
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
        DEFAULT_TIMEOUT_SECS,
    )?;
    Ok(output.exit_code == Some(0))
}

#[derive(Deserialize, Default)]
struct WorktreeSetup {
    #[serde(default)]
    copy: Vec<String>,
}

/// Copies the files `.anbo/worktree.json` names (`{"copy": [".env"]}`) from
/// the checkout the agent was started from: files git does not carry, such as
/// local settings. Paths stay inside both folders; links are not followed.
fn copy_setup_files(from: &Path, to: &Path) -> usize {
    let Ok(text) = std::fs::read_to_string(from.join(".anbo").join("worktree.json")) else {
        return 0;
    };
    let Ok(setup) = serde_json::from_str::<WorktreeSetup>(&text) else {
        log::warn!("worktree: .anbo/worktree.json is not valid JSON");
        return 0;
    };
    let mut copied = 0;
    for rel in setup.copy.iter().take(MAX_COPIES) {
        let rel = rel.trim();
        if !is_safe_pathspec(rel) || rel.starts_with(['/', '\\']) {
            continue;
        }
        let source = from.join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&source) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_COPY_BYTES {
            continue;
        }
        let Ok(canonical) = std::fs::canonicalize(&source) else {
            continue;
        };
        if !canonical.starts_with(from) {
            continue;
        }
        let target = to.join(rel);
        if target.exists() {
            continue;
        }
        if let Some(parent) = target.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                continue;
            }
        }
        if std::fs::copy(&canonical, &target).is_ok() {
            copied += 1;
        }
    }
    copied
}

pub fn create(
    registry: &WorkspaceRegistry,
    cwd: &str,
    name: &str,
    workspace: &WorkspaceEnv,
) -> Result<AgentWorktree> {
    if workspace.is_wsl() {
        return Err(GitError::command(
            "a worktree per agent is for local folders only",
            String::new(),
        ));
    }
    let dir = canonical_dir(registry, cwd, workspace)?;
    if !registry.is_authorized(&dir.local_path) {
        return Err(GitError::PathOutsideWorkspace(dir.local_path));
    }
    ensure_git_available(workspace)?;
    let top = git_stdout_line_opt(workspace, &dir.git_path, ["rev-parse", "--show-toplevel"])?
        .ok_or_else(|| GitError::command("not a git repository", cwd.to_string()))?;
    let top = canonical_dir(registry, &top, workspace)?;
    let base = git_stdout_line_opt(workspace, &top.git_path, ["rev-parse", "--verify", "HEAD"])?
        .ok_or_else(|| {
            GitError::command(
                "the repository has no commit to start a worktree from",
                String::new(),
            )
        })?;
    let base_branch = git_stdout_line_opt(
        workspace,
        &top.git_path,
        ["rev-parse", "--abbrev-ref", "HEAD"],
    )?
    .filter(|branch| branch != "HEAD");
    let main = main_checkout(workspace, &top.git_path)?;
    let main = std::fs::canonicalize(&main).map_err(GitError::Io)?;
    let main_git = display_path(&main);
    let home = worktrees_home(&main)
        .ok_or_else(|| GitError::command("no folder beside the repository", main_git.clone()))?;

    let stem = plain_name(name);
    let (folder, branch) = (1..=20)
        .map(|n| {
            let name = if n == 1 {
                stem.clone()
            } else {
                format!("{stem}-{n}")
            };
            (home.join(&name), format!("{BRANCH_PREFIX}{name}"))
        })
        .find(|(folder, branch)| {
            !folder.exists() && !branch_exists(workspace, &main_git, branch).unwrap_or(true)
        })
        .ok_or_else(|| {
            GitError::command("no free name for the worktree", format!("{stem} (1-20)"))
        })?;
    std::fs::create_dir_all(&home).map_err(GitError::Io)?;
    let folder_git = display_path(&folder);
    let output = run_git(
        workspace,
        Some(&main_git),
        [
            "worktree",
            "add",
            "-b",
            branch.as_str(),
            folder_git.as_str(),
            base.as_str(),
        ],
        MAX_TIMEOUT_SECS,
    )?;
    ensure_success(&output, "git worktree add failed")?;
    let canonical = registry.authorize(&folder).map_err(GitError::Io)?;
    let copied = copy_setup_files(&top.local_path, &canonical);
    Ok(AgentWorktree {
        path: display_path(&canonical),
        branch,
        repo_root: main_git,
        base,
        base_branch,
        copied,
    })
}

/// The changes `git status` lists in a worktree, less Anbo's own files.
fn pending_changes(status: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(status);
    let mut entries = text.split('\0');
    let mut out = Vec::new();
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            continue;
        }
        let (code, path) = entry.split_at(3);
        // A rename or copy names its old path next; it is the same change.
        if code.starts_with('R') || code.starts_with('C') {
            entries.next();
        }
        let path = path.replace('\\', "/");
        if code.starts_with("??") && ANBO_OWN_FILES.contains(&path.as_str()) {
            continue;
        }
        out.push(path);
    }
    out
}

pub fn remove(
    registry: &WorkspaceRegistry,
    path: &str,
    workspace: &WorkspaceEnv,
) -> Result<WorktreeRemoval> {
    if workspace.is_wsl() {
        return Err(GitError::command(
            "a worktree per agent is for local folders only",
            String::new(),
        ));
    }
    let dir = canonical_dir(registry, path, workspace)?;
    if !registry.is_authorized(&dir.local_path) {
        return Err(GitError::PathOutsideWorkspace(dir.local_path));
    }
    ensure_git_available(workspace)?;
    let top = git_stdout_line_opt(workspace, &dir.git_path, ["rev-parse", "--show-toplevel"])?
        .ok_or_else(|| GitError::command("not a git repository", path.to_string()))?;
    let top = canonical_dir(registry, &top, workspace)?;
    let main =
        std::fs::canonicalize(main_checkout(workspace, &top.git_path)?).map_err(GitError::Io)?;
    if main == top.local_path {
        return Err(GitError::command(
            "this is the repository's main checkout, not a worktree",
            top.git_path,
        ));
    }
    // Only a worktree Anbo made: in the repository's own worktrees folder.
    let home = worktrees_home(&main).and_then(|home| std::fs::canonicalize(home).ok());
    if !home.is_some_and(|home| top.local_path.starts_with(&home) && top.local_path != home) {
        return Err(GitError::command(
            "Anbo removes only the worktrees it made",
            top.git_path,
        ));
    }
    let main_git = display_path(&main);
    let status = run_git(
        workspace,
        Some(&top.git_path),
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        DEFAULT_TIMEOUT_SECS,
    )?;
    ensure_success(&status, "git status failed")?;
    let pending = pending_changes(&status.stdout);
    if !pending.is_empty() {
        let shown: Vec<_> = pending.iter().take(5).cloned().collect();
        return Err(GitError::command(
            "the worktree has changes that are not committed",
            format!(
                "{} file{}: {}{}",
                pending.len(),
                if pending.len() == 1 { "" } else { "s" },
                shown.join(", "),
                if pending.len() > shown.len() {
                    ", ..."
                } else {
                    ""
                }
            ),
        ));
    }
    let branch = git_stdout_line_opt(
        workspace,
        &top.git_path,
        ["rev-parse", "--abbrev-ref", "HEAD"],
    )?
    .filter(|branch| branch != "HEAD");
    // A detached HEAD's commits live only in this worktree's own log, which
    // goes with it: kept when no branch or tag has them.
    if branch.is_none() {
        let stray = run_git(
            workspace,
            Some(&top.git_path),
            [
                "rev-list",
                "-n",
                "1",
                "HEAD",
                "--not",
                "--branches",
                "--tags",
                "--remotes",
            ],
            DEFAULT_TIMEOUT_SECS,
        )?;
        ensure_success(&stray, "git rev-list failed")?;
        if !String::from_utf8_lossy(&stray.stdout).trim().is_empty() {
            return Err(GitError::command(
                "the worktree has commits on no branch",
                "put them on a branch first (git switch -c <name>)".to_string(),
            ));
        }
    }
    // Checked clean above but for Anbo's own files, which --force lets go.
    let output = run_git(
        workspace,
        Some(&main_git),
        ["worktree", "remove", "--force", top.git_path.as_str()],
        MAX_TIMEOUT_SECS,
    )?;
    ensure_success(&output, "git worktree remove failed")?;
    // Its turns' checkpoints go with it.
    super::checkpoint::forget_checkout(workspace, &main_git, &top.git_path);
    let mut branch_deleted = false;
    if let Some(branch) = branch.as_deref().filter(|b| b.starts_with(BRANCH_PREFIX)) {
        // -d, not -D: git keeps a branch whose commits are not merged.
        let deleted = run_git(
            workspace,
            Some(&main_git),
            ["branch", "-d", branch],
            DEFAULT_TIMEOUT_SECS,
        )?;
        branch_deleted = deleted.exit_code == Some(0);
    }
    if let Some(home) = worktrees_home(&main) {
        // Only when empty: remove_dir does not remove a folder with files.
        let _ = std::fs::remove_dir(home);
    }
    Ok(WorktreeRemoval {
        branch,
        branch_deleted,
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

/// Makes a worktree on a new branch `anbo/<name>` from what `cwd` has
/// checked out, beside the repository.
#[tauri::command]
pub async fn git_worktree_create(
    cwd: String,
    name: String,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<AgentWorktree, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| create(r, &cwd, &name, &workspace)).await
}

/// Removes an agent's worktree when it holds no uncommitted work.
#[tauri::command]
pub async fn git_worktree_remove(
    path: String,
    workspace: Option<WorkspaceEnv>,
    app: AppHandle,
) -> std::result::Result<WorktreeRemoval, String> {
    let workspace = WorkspaceEnv::from_option(workspace);
    blocking(app, move |r| remove(r, &path, &workspace)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn names_are_plain_for_a_branch_and_a_folder() {
        assert_eq!(plain_name("Leander"), "Leander");
        assert_eq!(plain_name("  Vega 2 "), "Vega-2");
        assert_eq!(plain_name("../evil"), "evil");
        assert_eq!(plain_name("a//b..c"), "a-b-c");
        assert_eq!(plain_name("Ørsted"), "rsted");
        assert_eq!(plain_name("--"), "agent");
        assert_eq!(plain_name(&"x".repeat(80)).len(), 40);
    }

    #[test]
    fn worktrees_live_beside_the_repository() {
        let home = worktrees_home(Path::new("D:/code/anbo-ai")).unwrap();
        assert_eq!(home, Path::new("D:/code").join("anbo-ai-worktrees"));
    }

    #[test]
    fn anbo_files_are_not_pending_work() {
        let status = b"?? .claude/anbo-mcp.json\0?? .codex/config.toml\0 M src/a.ts\0R  new.ts\0old.ts\0?? notes.md\0";
        assert_eq!(
            pending_changes(status),
            vec!["src/a.ts".to_string(), "new.ts".into(), "notes.md".into()]
        );
        assert!(pending_changes(b"?? .claude/anbo-mcp.json\0").is_empty());
        // A tracked config Anbo changed is still a change.
        assert_eq!(pending_changes(b" M .codex/config.toml\0").len(), 1);
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    #[test]
    fn a_worktree_is_made_used_and_removed() {
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("demo");
        std::fs::create_dir_all(repo.join(".anbo")).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "a").unwrap();
        std::fs::write(repo.join(".gitignore"), ".env\n").unwrap();
        std::fs::write(repo.join(".env"), "KEY=1").unwrap();
        std::fs::write(
            repo.join(".anbo/worktree.json"),
            r#"{"copy": [".env", "../outside", "missing.txt"]}"#,
        )
        .unwrap();
        git(
            &repo,
            &["add", "a.txt", ".gitignore", ".anbo/worktree.json"],
        );
        git(&repo, &["commit", "-q", "-m", "one"]);

        let registry = WorkspaceRegistry::default();
        registry.authorize(&repo).unwrap();
        let local = WorkspaceEnv::Local;
        let made = create(&registry, &repo.to_string_lossy(), "Leander", &local).unwrap();
        assert_eq!(made.branch, "anbo/Leander");
        assert_eq!(made.base_branch.as_deref(), Some("main"));
        assert_eq!(made.copied, 1);
        let folder = PathBuf::from(&made.path);
        assert!(folder.ends_with(Path::new("demo-worktrees").join("Leander")));
        assert_eq!(
            std::fs::read_to_string(folder.join(".env")).unwrap(),
            "KEY=1"
        );
        assert!(registry.is_authorized(&std::fs::canonicalize(&folder).unwrap()));

        // The same name again takes the next free one.
        let second = create(&registry, &repo.to_string_lossy(), "Leander", &local).unwrap();
        assert_eq!(second.branch, "anbo/Leander-2");

        // Work in it: a new file stops the removal.
        std::fs::write(folder.join("b.txt"), "b").unwrap();
        let refused = remove(&registry, &made.path, &local).unwrap_err();
        assert!(refused.to_string().contains("b.txt"), "{refused}");
        // Committed, it goes; its branch stays, as it is not merged.
        git(&folder, &["add", "b.txt"]);
        git(&folder, &["commit", "-q", "-m", "two"]);
        std::fs::create_dir_all(folder.join(".claude")).unwrap();
        std::fs::write(folder.join(".claude/anbo-mcp.json"), "{}").unwrap();
        let gone = remove(&registry, &made.path, &local).unwrap();
        assert_eq!(gone.branch.as_deref(), Some("anbo/Leander"));
        assert!(!gone.branch_deleted);
        assert!(!folder.exists());

        // A commit on a detached HEAD is on no branch: the worktree stays.
        let second_folder = PathBuf::from(&second.path);
        git(&second_folder, &["switch", "-q", "--detach"]);
        std::fs::write(second_folder.join("c.txt"), "c").unwrap();
        git(&second_folder, &["add", "c.txt"]);
        git(&second_folder, &["commit", "-q", "-m", "detached"]);
        let refused = remove(&registry, &second.path, &local).unwrap_err();
        assert!(refused.to_string().contains("no branch"), "{refused}");
        assert!(second_folder.exists());
        git(&second_folder, &["switch", "-q", "anbo/Leander-2"]);

        // One with no commits of its own takes its branch with it.
        let gone = remove(&registry, &second.path, &local).unwrap();
        assert!(gone.branch_deleted);
        // A linked worktree Anbo did not make is not Anbo's to remove.
        let other = tmp.path().join("elsewhere");
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "mine",
                &other.to_string_lossy(),
            ],
        );
        registry.authorize(&other).unwrap();
        let refused = remove(&registry, &other.to_string_lossy(), &local).unwrap_err();
        assert!(
            refused.to_string().contains("only the worktrees it made"),
            "{refused}"
        );
        assert!(other.exists());
        // The main checkout is never removed this way.
        assert!(remove(&registry, &repo.to_string_lossy(), &local).is_err());
        // The folder beside the repository goes once it is empty.
        assert!(!tmp.path().join("demo-worktrees").exists());
    }
}
