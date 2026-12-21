//! What a paired device's page shows to pick a folder on the computer (round
//! 191): the page has no folder dialog of the computer's. Like that dialog it
//! goes wherever the user may, outside the workspaces too, so it tells the
//! names of folders only. Opening the picked one is asked for on its own.

use std::path::PathBuf;

use serde::Serialize;

use super::tree::natural_cmp;

/// A page draws them all.
const MAX_NAMES: usize = 2_000;

#[derive(Debug, Serialize)]
pub struct BrowsedFolder {
    path: String,
    parent: Option<String>,
    /// The drives on Windows, "/" elsewhere.
    roots: Vec<String>,
    folders: Vec<String>,
    /// There are more names than are told.
    more: bool,
}

#[tauri::command]
pub async fn fs_browse(path: Option<String>) -> Result<BrowsedFolder, String> {
    tauri::async_runtime::spawn_blocking(move || browse(path.as_deref().unwrap_or("")))
        .await
        .map_err(|error| error.to_string())?
}

fn browse(asked: &str) -> Result<BrowsedFolder, String> {
    let folder = full_path(asked.trim())?;
    if !folder.is_dir() {
        return Err(format!("There is no folder {}", folder.display()));
    }
    let entries = std::fs::read_dir(&folder)
        .map_err(|error| format!("{} cannot be opened: {error}", folder.display()))?;
    let mut folders = Vec::new();
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if hidden(&entry, &name) {
            continue;
        }
        let is_folder = entry
            .file_type()
            .is_ok_and(|kind| kind.is_dir() || (kind.is_symlink() && entry.path().is_dir()));
        if is_folder {
            folders.push(name);
        }
    }
    let more = folders.len() > MAX_NAMES;
    folders.sort_by(|a, b| natural_cmp(a, b));
    folders.truncate(MAX_NAMES);
    Ok(BrowsedFolder {
        path: folder.display().to_string(),
        parent: folder.parent().map(|parent| parent.display().to_string()),
        roots: roots(),
        folders,
        more,
    })
}

fn full_path(asked: &str) -> Result<PathBuf, String> {
    let home = || dirs::home_dir().ok_or_else(|| "The home folder is not known".to_string());
    if asked.is_empty() || asked == "~" {
        return home();
    }
    if let Some(rest) = asked.strip_prefix("~/").or(asked.strip_prefix("~\\")) {
        return Ok(home()?.join(rest));
    }
    // "D:" alone means the drive, not the folder last used on it.
    let drive = cfg!(windows) && asked.len() == 2 && asked.ends_with(':');
    let path = if drive {
        PathBuf::from(format!("{asked}\\"))
    } else {
        PathBuf::from(asked)
    };
    if !path.is_absolute() {
        return Err(format!("\"{asked}\" is not a full path"));
    }
    std::path::absolute(&path).map_err(|error| error.to_string())
}

/// What a file dialog leaves out too.
fn hidden(entry: &std::fs::DirEntry, name: &str) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
        };
        if entry.metadata().is_ok_and(|metadata| {
            metadata.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
        }) {
            return true;
        }
    }
    #[cfg(not(windows))]
    let _ = entry;
    name.starts_with('.')
}

#[cfg(windows)]
fn roots() -> Vec<String> {
    // SAFETY: takes nothing and answers a bit for each drive letter.
    let drives = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
    (0..26u8)
        .filter(|at| drives & (1 << at) != 0)
        .map(|at| format!("{}:\\", char::from(b'A' + at)))
        .collect()
}

#[cfg(not(windows))]
fn roots() -> Vec<String> {
    vec!["/".to_string()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn tells_the_names_in_a_folder_and_the_way_up() {
        let root = tempfile::tempdir().unwrap();
        for name in ["app 10", "app 2", ".git"] {
            std::fs::create_dir(root.path().join(name)).unwrap();
        }
        std::fs::write(root.path().join("notes.md"), "x").unwrap();
        let path = root.path().display().to_string();
        let shown = browse(&path).unwrap();
        assert_eq!(shown.path, path);
        assert_eq!(shown.folders, ["app 2", "app 10"]);
        assert!(!shown.more);
        assert_eq!(shown.parent.as_deref().map(Path::new), root.path().parent());
        assert!(!shown.roots.is_empty());
        // A file is no folder.
        let file = root.path().join("notes.md").display().to_string();
        assert!(browse(&file).unwrap_err().contains("no folder"));
    }

    #[test]
    fn starts_at_home_and_takes_full_paths_only() {
        let home = dirs::home_dir().unwrap();
        assert_eq!(Path::new(&browse("").unwrap().path), home);
        assert_eq!(Path::new(&browse(" ~ ").unwrap().path), home);
        assert!(browse("some/folder")
            .unwrap_err()
            .contains("not a full path"));
        let missing = home.join("no such folder here").display().to_string();
        assert!(browse(&missing).unwrap_err().contains("no folder"));
    }

    #[cfg(windows)]
    #[test]
    fn a_drive_is_the_top() {
        let drive = std::env::var("SystemDrive").unwrap();
        let shown = browse(&drive).unwrap();
        assert_eq!(shown.path, format!("{drive}\\"));
        assert_eq!(shown.parent, None);
        assert!(shown.roots.contains(&shown.path));
        // The recycle bin and the like stay out of it.
        assert!(!shown.folders.iter().any(|name| name.starts_with('$')));
    }
}
