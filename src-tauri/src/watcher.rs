//! Watches the open repository for changes made outside Knitt.
//!
//! One repository is watched at a time: the one in the window. Events are
//! filtered to files that can change what the panels show and coalesced on a
//! worker thread, so a checkout or a formatter touching many files leads to
//! one refresh instead of a burst of them. The worker never reads repository
//! state itself; it only tells the frontend to reload, keeping all Git work at
//! the same validated command boundary as every other action.

use crate::state::app::AppState;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// How long the events have to be quiet before a refresh is announced.
const DEBOUNCE: Duration = Duration::from_millis(300);

/// The active watch. Dropping it stops the inotify instance, which closes the
/// event channel and lets the worker thread exit.
pub struct ActiveWatch {
    _watcher: RecommendedWatcher,
    path: PathBuf,
}

/// Starts or replaces the watch for `path`, returning the repository root.
pub fn watch<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &AppState,
    path: &str,
) -> Result<(), String> {
    let repo = git2::Repository::open(path)
        .map_err(|_| "Could not open the repository.".to_string())?;
    let workdir = repo
        .workdir()
        .ok_or_else(|| "This repository has no working tree.".to_string())?
        .canonicalize()
        .unwrap_or_else(|_| {
            repo.workdir()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from(path))
        });

    {
        let active = state
            .watcher
            .lock()
            .map_err(|_| "Could not watch the repository for changes.".to_string())?;
        if active.as_ref().is_some_and(|watch| watch.path == workdir) {
            return Ok(());
        }
    }

    let (sender, receiver) = mpsc::channel();
    let watcher = start_watching(&workdir, sender)
        .map_err(|_| "Could not watch the repository for changes.".to_string())?;

    let event_path = path.to_string();
    let worker_app = app.clone();
    std::thread::Builder::new()
        .name("knitt-repo-watch".to_string())
        .spawn(move || {
            loop {
                match receiver.recv_timeout(DEBOUNCE) {
                    Ok(()) => {
                        // Wait until the burst has been quiet for one window.
                        loop {
                            match receiver.recv_timeout(DEBOUNCE) {
                                Ok(()) => continue,
                                Err(RecvTimeoutError::Timeout) => break,
                                Err(RecvTimeoutError::Disconnected) => return,
                            }
                        }
                        let _ = worker_app.emit(
                            "repo-changed",
                            serde_json::json!({ "path": event_path }),
                        );
                    }
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        })
        .map_err(|_| "Could not watch the repository for changes.".to_string())?;

    let mut active = state
        .watcher
        .lock()
        .map_err(|_| "Could not watch the repository for changes.".to_string())?;
    *active = Some(ActiveWatch {
        _watcher: watcher,
        path: workdir,
    });
    Ok(())
}

fn start_watching(
    root: &Path,
    sender: Sender<()>,
) -> Result<RecommendedWatcher, notify::Error> {
    let watched = root.to_path_buf();
    let filter_root = root.to_path_buf();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
        match result {
            Ok(event) if should_refresh(&filter_root, &event) => {
                // A closed receiver means the watch was replaced; the watcher
                // is about to be dropped as well.
                let _ = sender.send(());
            }
            Ok(_) => {}
            Err(error) => tracing::debug!(%error, "repository watch error"),
        }
    })?;
    watcher.watch(watched.as_path(), RecursiveMode::Recursive)?;
    Ok(watcher)
}

/// Whether an event can change what the panels show. Access events (opening
/// or reading a file) are ignored, as are Git's object store, log and LFS
/// caches, which only change alongside HEAD, the index or a worktree file.
fn should_refresh(root: &Path, event: &Event) -> bool {
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    if event.paths.is_empty() {
        return true;
    }
    event.paths.iter().any(|path| is_relevant_path(root, path))
}

fn is_relevant_path(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let mut parts = relative.components();
    if matches!(parts.next(), Some(Component::Normal(name)) if name == ".git") {
        match parts.next() {
            Some(Component::Normal(name))
                if matches!(
                    name.to_str(),
                    Some("objects" | "logs" | "lfs" | "knitt-tool")
                ) =>
            {
                return false;
            }
            _ => {}
        }
        // Git writes these next to the file they replace; the replacement
        // itself is the event worth acting on.
        if path.extension().and_then(|extension| extension.to_str()) == Some("lock") {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, ModifyKind};
    use std::time::Duration;

    fn event(kind: EventKind, path: &str) -> Event {
        Event {
            kind,
            paths: vec![PathBuf::from(path)],
            attrs: Default::default(),
        }
    }

    #[test]
    fn only_repository_changes_are_relevant() {
        let root = Path::new("/repo");
        assert!(is_relevant_path(root, Path::new("/repo/src/main.rs")));
        assert!(is_relevant_path(root, Path::new("/repo/.git/HEAD")));
        assert!(is_relevant_path(root, Path::new("/repo/.git/index")));
        assert!(is_relevant_path(root, Path::new("/repo/.git/refs/heads/main")));

        assert!(!is_relevant_path(root, Path::new("/repo/.git/objects/ab/cd")));
        assert!(!is_relevant_path(root, Path::new("/repo/.git/logs/HEAD")));
        assert!(!is_relevant_path(root, Path::new("/repo/.git/lfs/objects/ab/cd")));
        assert!(!is_relevant_path(root, Path::new("/repo/.git/index.lock")));
        assert!(!is_relevant_path(root, Path::new("/repo/.git/knitt-tool/left")));
        assert!(!is_relevant_path(root, Path::new("/elsewhere/repo/src/main.rs")));
    }

    #[test]
    fn access_events_do_not_refresh() {
        let root = Path::new("/repo");
        let read = event(EventKind::Access(notify::event::AccessKind::Read), "/repo/a.txt");
        assert!(!should_refresh(root, &read));

        let changed = event(EventKind::Modify(ModifyKind::Any), "/repo/a.txt");
        assert!(should_refresh(root, &changed));

        let created = event(EventKind::Create(CreateKind::File), "/repo/.git/objects/ab/cd");
        assert!(!should_refresh(root, &created));
    }

    #[test]
    fn watching_reports_a_changed_worktree_file() {
        let dir = std::env::temp_dir().join(format!(
            "knitt-watch-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let (sender, receiver) = mpsc::channel();
        let _watcher = start_watching(&dir, sender).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        std::fs::write(dir.join("changed.txt"), "content\n").unwrap();

        assert!(
            receiver.recv_timeout(Duration::from_secs(5)).is_ok(),
            "the watch should report the new file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
