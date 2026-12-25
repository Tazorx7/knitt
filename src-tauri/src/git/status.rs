use git2::{DiffOptions, Repository};
use serde::Serialize;
use std::path::{Path, PathBuf};

/// Resolve a working-tree file only when it stays inside the repository.
/// Canonicalising also catches a tracked symlink that points outside it.
fn worktree_file(workdir: &Path, relative: &Path) -> Option<PathBuf> {
    let root = workdir.canonicalize().ok()?;
    let full = workdir.join(relative).canonicalize().ok()?;
    full.starts_with(root).then_some(full)
}

/// File content at HEAD (original) and in the working tree (modified).
/// Both are empty strings when the file is absent on that side
/// (e.g. a newly added or a deleted file).
#[derive(Debug, Serialize)]
pub struct FileContents {
    pub original: String,
    pub modified: String,
}

pub fn get_file_contents(path: &str, file: &str) -> Result<FileContents, String> {
    let relative = crate::git::conflicts::check_file(file)?;
    let repo = Repository::open(path).map_err(|e| e.to_string())?;

    let original = repo
        .head()
        .ok()
        .and_then(|h| h.peel_to_tree().ok())
        .and_then(|tree| tree.get_path(relative).ok())
        .and_then(|entry| entry.to_object(&repo).ok())
        .and_then(|obj| obj.peel_to_blob().ok())
        .and_then(|blob| String::from_utf8(blob.content().to_vec()).ok())
        .unwrap_or_default();

    let modified = repo
        .workdir()
        .and_then(|w| worktree_file(w, relative))
        .and_then(|full| std::fs::read_to_string(full).ok())
        .unwrap_or_default();

    Ok(FileContents {
        original,
        modified,
    })
}

pub fn get_diff(path: &str, file: &str) -> Result<String, String> {
    let repo = Repository::open(path).map_err(|e| e.to_string())?;
    let mut opts = DiffOptions::new();
    opts.pathspec(file);
    let diff = repo
        .diff_index_to_workdir(None, Some(&mut opts))
        .map_err(|e| e.to_string())?;
    let mut output = String::new();
    diff.print(git2::DiffFormat::Patch, |_delta, _hunk, line| {
        let prefix = match line.origin() {
            '+' => "+",
            '-' => "-",
            ' ' => " ",
            _ => "",
        };
        output.push_str(prefix);
        output.push_str(std::str::from_utf8(line.content()).unwrap_or(""));
        true
    })
    .map_err(|e| e.to_string())?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    fn scratch() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("knitt-status-{}-{}", std::process::id(), n));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Repository::init(&dir).unwrap();
        dir
    }

    #[test]
    fn escaping_paths_are_refused() {
        let dir = scratch();
        let repo_path = dir.to_str().unwrap();

        for file in ["../secret", "/etc/passwd", ""] {
            assert_eq!(
                get_file_contents(repo_path, file).unwrap_err(),
                "Only repository files can be opened.",
                "{file:?} must be refused"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_symlink_outside_the_repository_is_not_read() {
        let dir = scratch();
        let secret = std::env::temp_dir().join(format!(
            "knitt-status-secret-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::write(&secret, "private\n").unwrap();
        std::os::unix::fs::symlink(&secret, dir.join("leak")).unwrap();

        let contents = get_file_contents(dir.to_str().unwrap(), "leak").unwrap();
        assert_eq!(contents.original, "");
        assert_eq!(
            contents.modified, "",
            "a symlink outside the repository must not be read"
        );

        let _ = std::fs::remove_file(&secret);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
