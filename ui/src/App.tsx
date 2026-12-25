import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import logo from "./assets/logo.png";
import darkLogo from "./assets/dark-logo.jpg";
import ThemeToggle from "./components/ThemeToggle";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import BranchPanel from "./components/BranchPanel";
import HistoryPanel from "./components/HistoryPanel";
import ComparePanel from "./components/ComparePanel";
import ReflogPanel from "./components/ReflogPanel";
import OperationPanel from "./components/OperationPanel";
import HunkBar from "./components/HunkBar";
import CommitDiffDialog from "./components/CommitDiffDialog";
import RemotesPanel from "./components/RemotesPanel";
import LfsPanel from "./components/LfsPanel";
import StashPanel from "./components/StashPanel";
import TagsPanel from "./components/TagsPanel";
import IssuesPanel from "./components/IssuesPanel";
import PRsPanel from "./components/PRsPanel";
import ActionsPanel from "./components/ActionsPanel";
import SettingsView, { type SectionId } from "./components/settings/SettingsView";
import ConfirmDialog from "./components/ConfirmDialog";
import NewRepoDialog from "./components/NewRepoDialog";
import CloneDialog from "./components/CloneDialog";
import SignInDialog from "./components/SignInDialog";
import UpdateDialog from "./components/UpdateDialog";
import {
  loadSettings,
  resetSettings,
  saveSettings,
  settingsDefaults,
  type Settings,
} from "./lib/settings";
import { applyTheme, resolveDark } from "./lib/theme";
import {
  listAccounts,
  setActiveAccount,
  signOutAccount,
  type Account,
} from "./lib/accounts";
import {
  checkForUpdates,
  installUpdate,
  type UpdateProgress,
  type UpdateStatus,
} from "./lib/updates";

// Monaco is large; load it only when a diff is actually opened.
const DiffViewer = lazy(() => import("./components/DiffViewer"));

type RepoInfo = {
  path: string;
  name: string;
  branch?: string;
};

type FileStatus = {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  tracked: boolean;
};

// Log the raw error to the console for debugging, but never surface internals to the user.
function logError(context: string, e: unknown) {
  console.error(`[knitt:${context}]`, e);
}

// Map GitHub device-flow error codes to friendly, non-leaking messages.
function friendlyAuthError(code: string): string {
  switch (code) {
    case "access_denied":
      return "Authorization was denied.";
    case "expired_token":
      return "The code expired. Try again.";
    case "incorrect_client_credentials":
    case "incorrect_device_code":
      return "Sign-in is not configured correctly.";
    default:
      return "Sign-in failed. Try again.";
  }
}

function App() {
  const [isDark, setIsDark] = useState(false);
  const [settings, setSettings] = useState<Settings>(settingsDefaults);
  // Distinguishes "the defaults are showing" from "the file has been read", so
  // the update check never runs on the default of a setting the user turned off.
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [updatePrompt, setUpdatePrompt] = useState<UpdateStatus | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateChecked = useRef(false);
  const [view, setView] = useState<"main" | "settings">("main");
  const [settingsSection, setSettingsSection] = useState<SectionId>("general");
  // Only the working-tree changes start open: a long sidebar that starts
  // expanded pushes everything below the fold.
  const [collapsed, setCollapsed] = useState({
    changes: false,
    branches: true,
    history: true,
    reflog: true,
    compare: true,
    remotes: true,
    stash: true,
    tags: true,
    lfs: true,
    issues: true,
    prs: true,
    actions: true,
  });

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains("dark"));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  // Apply the persisted theme whenever it changes.
  useEffect(() => {
    applyTheme(settings.theme);
  }, [settings.theme]);

  // Accent is a CSS variable on the document root so focus rings and primary
  // actions pick it up everywhere, including portalled dialogs.
  useEffect(() => {
    document.documentElement.dataset.accent = settings.accent;
  }, [settings.accent]);

  // Follow desktop light/dark changes while in system mode.
  useEffect(() => {
    if (settings.theme !== "system") return;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => applyTheme("system");
    mediaQuery.addEventListener("change", handler);
    return () => mediaQuery.removeEventListener("change", handler);
  }, [settings.theme]);

  // Load settings once, then restore the last repository if the user opted in.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const loaded = await loadSettings();
        if (cancelled) return;
        setSettings(loaded);
        setSettingsLoaded(true);
        applyTheme(loaded.theme);
        if (
          loaded.restore_last_repository &&
          loaded.startup_view === "last" &&
          loaded.last_repository_path
        ) {
          try {
            const info = await invoke<RepoInfo>("repo_open", {
              path: loaded.last_repository_path,
            });
            if (cancelled) return;
            setRepo(info);
            refreshStatus(info.path);
          } catch {
            // The saved repository moved or was deleted; start on the empty view.
          }
        }
      } catch (e) {
        logError("loadSettings", e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Ask about a newer release once per session, a few seconds after startup so
  // the first paint and the restored repository are not delayed.
  useEffect(() => {
    if (!settingsLoaded || !settings.check_for_updates || updateChecked.current) return;
    updateChecked.current = true;
    const timer = window.setTimeout(() => {
      checkForUpdates()
        .then((status) => {
          if (status.available) setUpdatePrompt(status);
        })
        .catch((e) => logError("updates_check", e));
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [settingsLoaded, settings.check_for_updates]);

  // Progress arrives as events while the download runs. Listening from mount
  // means the first events are not missed between the click and the effect.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listen<UpdateProgress>("update-progress", (event) => setUpdateProgress(event.payload))
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  async function installAvailableUpdate() {
    setUpdateBusy(true);
    setUpdateError(null);
    setUpdateProgress(null);
    try {
      // The backend restarts the app when this succeeds, so it rarely returns.
      await installUpdate();
    } catch (e) {
      logError("updates_install", e);
      setUpdateError(typeof e === "string" ? e : "Could not install the update.");
      setUpdateBusy(false);
    }
  }

  useKeyboardShortcuts({
    onOpenRepo: openRepo,
    onCommit: commit,
    onPush: push,
    onFetch: fetchRepo,
    onOpenSettings: () => setView("settings"),
    enabled: settings.keyboard_shortcuts,
  });
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [showSignIn, setShowSignIn] = useState(false);
  const [showNewRepo, setShowNewRepo] = useState(false);
  const [showCloneRepo, setShowCloneRepo] = useState(false);
  const [amendMode, setAmendMode] = useState(false);
  const [undoCommit, setUndoCommit] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [showOpenMenu, setShowOpenMenu] = useState(false);
  const [host, setHost] = useState("github.com");
  const [customHost, setCustomHost] = useState("");
  const [userCode, setUserCode] = useState<string | null>(null);
  const [verificationUri, setVerificationUri] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");

  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [files, setFiles] = useState<FileStatus[]>([]);
  const [commitMsg, setCommitMsg] = useState("");
  const [coauthorOpen, setCoauthorOpen] = useState(false);
  const [coauthorName, setCoauthorName] = useState("");
  const [coauthorEmail, setCoauthorEmail] = useState("");
  const [coauthorBusy, setCoauthorBusy] = useState(false);
  const [coauthorError, setCoauthorError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContents, setFileContents] = useState<{ original: string; modified: string } | null>(null);
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);
  const [discardBusy, setDiscardBusy] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [diffToolError, setDiffToolError] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [commitDetailId, setCommitDetailId] = useState<string | null>(null);
  /** Bumped whenever the repository is re-read so panels reload their state. */
  const [refreshTick, setRefreshTick] = useState(0);
  const [showPushMenu, setShowPushMenu] = useState(false);
  const [forcePushOpen, setForcePushOpen] = useState(false);
  const [forcePushBusy, setForcePushBusy] = useState(false);
  const [forcePushError, setForcePushError] = useState<string | null>(null);
  const [cleanOpen, setCleanOpen] = useState(false);
  const [cleanBusy, setCleanBusy] = useState(false);
  const [cleanError, setCleanError] = useState<string | null>(null);

  // Listeners outlive individual renders, so they read the current repository
  // and refresh routine through these refs.
  const repoPathRef = useRef<string | null>(null);
  const refreshChangesRef = useRef<() => void>(() => {});

  useEffect(() => {
    repoPathRef.current = repo?.path ?? null;
  }, [repo?.path]);

  useEffect(() => {
    refreshChangesRef.current = () => {
      void refreshChanges();
    };
  });

  // Watch the open repository so edits made in a terminal, editor or build
  // tool show up without pressing refresh.
  useEffect(() => {
    const path = repo?.path;
    if (!path) return;
    invoke("repo_watch", { path }).catch((e) => logError("repo_watch", e));
  }, [repo?.path]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listen<{ path: string }>("repo-changed", (event) => {
      if (event.payload?.path !== repoPathRef.current) return;
      refreshChangesRef.current();
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch((e) => logError("repo_changed", e));
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    invoke<boolean>("auth_check_secret_service").catch(() => {});
    refreshAccounts();
    
    const unlisten1 = listen("auth:code", (e: any) => {
      setUserCode(e.payload.user_code);
      setVerificationUri(e.payload.verification_uri);
      setStatus("Enter the code in your browser");
    });
    const unlisten2 = listen("auth:pending", () => setStatus("Waiting for authorization…"));
    const unlisten3 = listen("auth:success", (_e: any) => {
      setStatus("Signed in successfully");
      setShowSignIn(false);
      setUserCode(null);
      setVerificationUri(null);
      refreshAccounts();
    });
    const unlisten4 = listen("auth:error", (e: any) => {
      const code = e?.payload?.error ?? "";
      logError("auth", e);
      setStatus(friendlyAuthError(code));
    });
    const unlisten5 = listen("auth:expired", () => setStatus("The code expired. Try again."));
    
    return () => {
      unlisten1.then(f => f());
      unlisten2.then(f => f());
      unlisten3.then(f => f());
      unlisten4.then(f => f());
      unlisten5.then(f => f());
    };
  }, []);

  async function refreshAccounts() {
    try {
      const res = await listAccounts();
      setAccounts(res.accounts || []);
      setActiveId(res.active_account_id || null);
    } catch {}
  }

  async function startSignIn() {
    const h = host === "enterprise" ? customHost.trim() : "github.com";
    if (host === "enterprise" && !h) return;
    setStatus("Requesting device code…");
    setUserCode(null);
    setVerificationUri(null);
    try {
      await invoke("auth_start_device_flow", { host: h });
      poll();
    } catch (e: any) {
      logError("startSignIn", e);
      // The backend returns clean, user-facing messages for auth failures.
      const msg = typeof e === "string" ? e : undefined;
      setStatus(msg ?? "Sign-in failed. Try again.");
    }
  }

  async function poll() {
    try {
      const done = await invoke<boolean>("auth_poll_device_flow");
      if (!done) {
        setTimeout(poll, 100);
      }
    } catch {
      setTimeout(poll, 1000);
    }
  }

  async function cancel() {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("auth_cancel_device_flow");
    } catch (e) {
      console.error(e);
    }
    setShowSignIn(false);
    setUserCode(null);
    setVerificationUri(null);
    setStatus("");
  }

  async function signOut(id: string) {
    try {
      await signOutAccount(id);
      refreshAccounts();
    } catch (e) {
      logError("signOut", e);
      setStatus("Could not sign out.");
    }
  }

  async function activateAccount(id: string) {
    try {
      await setActiveAccount(id);
      setActiveId(id);
    } catch (e) {
      logError("activateAccount", e);
      setStatus("Could not switch accounts.");
    }
  }

  /** Opens the existing sign-in dialog pre-targeted at `host`. */
  function requestSignIn(targetHost: string) {
    if (targetHost === "github.com") {
      setHost("github.com");
      setCustomHost("");
    } else {
      setHost("enterprise");
      setCustomHost(targetHost);
    }
    setUserCode(null);
    setVerificationUri(null);
    setShowSignIn(true);
  }

  async function openRepo() {
    const selected = await openDialog({
      directory: true,
      multiple: false,
    });
    if (typeof selected === "string") {
      try {
        const info: RepoInfo = await invoke("repo_open", { path: selected });
        setRepo(info);
        refreshStatus(selected);
      } catch (e: any) {
        logError("openRepo", e);
        setStatus("Could not open that folder.");
      }
    }
  }

  /** Shows a repository produced by the New/Clone dialogs and refreshes the
   *  recent list that the backend just updated. */
  async function adoptRepo(info: RepoInfo, message: string) {
    setRepo(info);
    setAmendMode(false);
    setShowNewRepo(false);
    setShowCloneRepo(false);
    setSelectedFile(null);
    setFileContents(null);
    setStatus(message);
    refreshStatus(info.path);
    try {
      setSettings(await loadSettings());
    } catch (e) {
      logError("loadSettings", e);
    }
  }

  function repoCreated(info: RepoInfo) {
    adoptRepo(info, `Created ${info.name}.`);
  }

  function repoCloned(info: RepoInfo) {
    adoptRepo(info, `Cloned ${info.name}.`);
  }

  async function refreshStatus(path: string): Promise<FileStatus[] | null> {
    try {
      const status: FileStatus[] = await invoke("repo_status", { path });
      setFiles(status);
      setRefreshTick((tick) => tick + 1);
      // Drop the selection if the file no longer has changes.
      setSelectedFile((cur) => (cur && status.some((f) => f.path === cur) ? cur : null));
      return status;
    } catch (e: any) {
      logError("refreshStatus", e);
      setStatus("Could not load repository status.");
      return null;
    }
  }

  /** Reloads the file list and the diff of the file being viewed, so staging a
   *  hunk or a file immediately changes what the viewer shows. */
  async function refreshChanges(file?: string | null) {
    if (!repo) return;
    const status = await refreshStatus(repo.path);
    if (!status) return;
    const target = file ?? selectedFile;
    if (!target) return;
    if (status.some((f) => f.path === target)) {
      await openFileDiff(target);
    } else {
      setSelectedFile(null);
      setFileContents(null);
    }
  }

  /** Re-reads repository info after a checkout so the header, changes and
   *  history all reflect the new branch. */
  async function refreshRepo() {
    if (!repo) return;
    try {
      const info: RepoInfo = await invoke("repo_open", { path: repo.path });
      setRepo(info);
      setAmendMode(false);
      setSelectedFile(null);
      setFileContents(null);
      await refreshStatus(repo.path);
    } catch (e: any) {
      logError("refreshRepo", e);
      setStatus("Could not refresh the repository.");
    }
  }

  /** Shows a pre-computed diff, used by the branch comparison panel. */
  function openCompareDiff(file: string, contents: { original: string; modified: string }) {
    setDiffLoading(false);
    setSelectedFile(file);
    setFileContents(contents);
  }

  async function openFileDiff(file: string) {
    if (!repo) return;
    setSelectedFile(file);
    setDiffLoading(true);
    setFileContents(null);
    try {
      const res = await invoke<{ original: string; modified: string }>("repo_file_contents", {
        path: repo.path,
        file,
      });
      setFileContents(res);
    } catch (e) {
      logError("openFileDiff", e);
      setStatus("Could not load file diff.");
      setFileContents({ original: "", modified: "" });
    } finally {
      setDiffLoading(false);
    }
  }

  async function stagePaths(paths: string[]) {
    if (!repo || paths.length === 0) return;
    try {
      await invoke("repo_stage_files", { path: repo.path, files: paths });
      await refreshChanges();
    } catch (e) {
      logError("stageFiles", e);
      setStatus("Could not stage those changes.");
    }
  }

  async function unstagePaths(paths: string[]) {
    if (!repo || paths.length === 0) return;
    try {
      await invoke("repo_unstage_files", { path: repo.path, files: paths });
      await refreshChanges();
    } catch (e) {
      logError("unstageFiles", e);
      setStatus("Could not unstage those changes.");
    }
  }

  async function stageEverything() {
    if (!repo) return;
    try {
      await invoke("repo_stage_all", { path: repo.path });
      await refreshChanges();
    } catch (e) {
      logError("stageAll", e);
      setStatus("Could not stage the changes.");
    }
  }

  /** Enters amend mode with the last commit's message, or leaves it. */
  async function toggleAmend() {
    if (amendMode) {
      setAmendMode(false);
      setCommitMsg("");
      return;
    }
    if (!repo) return;
    try {
      const commits = await invoke<any[]>("repo_log", { path: repo.path, limit: 1 });
      const head = Array.isArray(commits) ? commits[0] : null;
      if (!head) {
        setStatus("There is no commit to amend.");
        return;
      }
      setCommitMsg(head.message ?? "");
      setAmendMode(true);
    } catch (e) {
      logError("amend", e);
      setStatus("Could not read the last commit.");
    }
  }

  async function undoLastCommit() {
    if (!repo) return;
    setUndoBusy(true);
    setUndoError(null);
    try {
      await invoke("repo_undo_last_commit", { path: repo.path });
      setUndoCommit(false);
      setAmendMode(false);
      setStatus("Undid the last commit. Its changes are staged.");
      await refreshChanges();
    } catch (e) {
      logError("undoCommit", e);
      setUndoError(typeof e === "string" ? e : "Could not undo the last commit.");
    } finally {
      setUndoBusy(false);
    }
  }

  async function commit() {
    if (!repo || !commitMsg.trim()) return;
    try {
      if (amendMode) {
        await invoke("repo_amend_commit", { path: repo.path, message: commitMsg });
        setStatus("Amended the last commit.");
      } else {
        await invoke("repo_commit", { path: repo.path, message: commitMsg });
        setStatus("Committed");
      }
      setAmendMode(false);
      setCommitMsg("");
      await refreshChanges();
    } catch (e: any) {
      logError("commit", e);
      setStatus(
        typeof e === "string" && e.length > 0
          ? e
          : settings.signing_mode === "off"
            ? "Commit failed."
            : "Commit failed. Check the signing key and tool.",
      );
    }
  }

  /** Appends a `Co-authored-by` trailer through the backend so the message is
   *  formatted the same way every time. */
  async function addCoauthor() {
    if (!coauthorName.trim() || !coauthorEmail.trim()) return;
    setCoauthorBusy(true);
    setCoauthorError(null);
    try {
      const next = await invoke<string>("repo_add_coauthor", {
        message: commitMsg,
        name: coauthorName,
        email: coauthorEmail,
      });
      setCommitMsg(next);
      setCoauthorName("");
      setCoauthorEmail("");
      setCoauthorOpen(false);
    } catch (e) {
      setCoauthorError(typeof e === "string" ? e : "Could not add that co-author.");
    } finally {
      setCoauthorBusy(false);
    }
  }

  /** Shows the committed and working-tree versions of the open file in the
   *  diff tool configured in Settings → Integrations. */
  async function openExternalDiff(file: string) {
    if (!repo) return;
    setDiffToolError(null);
    try {
      await invoke("repo_difftool", { path: repo.path, file });
    } catch (e) {
      setDiffToolError(
        typeof e === "string" ? e : "Could not open the external diff tool.",
      );
    }
  }

  /** Opens a working-tree file in the editor configured in Settings. */
  async function openInEditor(file: string) {
    if (!repo) return;
    setEditError(null);
    try {
      await invoke("repo_open_in_editor", { path: repo.path, file });
    } catch (e) {
      setEditError(
        typeof e === "string" ? e : "Could not open that file in the editor.",
      );
    }
  }

  async function discardFile(file: string) {    if (!repo) return;
    setDiscardBusy(true);
    setDiscardError(null);
    try {
      await invoke("repo_discard", { path: repo.path, files: [file] });
      setDiscardTarget(null);
      setSelectedFile(null);
      setFileContents(null);
      await refreshStatus(repo.path);
    } catch {
      setDiscardError("Could not discard that file's changes.");
    } finally {
      setDiscardBusy(false);
    }
  }

  function requestDiscard(file: string) {
    if (settings.confirm_discard) {
      setDiscardError(null);
      setDiscardTarget(file);
    } else {
      discardFile(file);
    }
  }

  async function push() {
    if (!repo) return;
    try {
      await invoke("repo_push", {
        path: repo.path,
        mode: settings.push_mode,
        force: false,
      });
      setStatus("Pushed");
    } catch (e: any) {
      logError("push", e);
      setStatus("Push failed.");
    }
  }

  /** Force-pushes the current branch. The backend only overwrites when the
   *  remote branch still points where the last fetch saw it, so commits pushed
   *  by someone else are not silently dropped. */
  async function forcePush() {
    if (!repo) return;
    setForcePushBusy(true);
    setForcePushError(null);
    try {
      await invoke("repo_push", {
        path: repo.path,
        mode: settings.push_mode,
        force: true,
      });
      setForcePushOpen(false);
      setStatus("Force-pushed");
      await refreshRepo();
    } catch (e: any) {
      setForcePushError(
        typeof e === "string" ? e : "Could not force-push the branch.",
      );
    } finally {
      setForcePushBusy(false);
    }
  }

  /** Removes every untracked, non-ignored file, and the directories they leave
   *  empty. Ignored files, modified tracked files and nested repositories stay. */
  async function cleanUntracked() {
    if (!repo) return;
    setCleanBusy(true);
    setCleanError(null);
    try {
      const removed = await invoke<number>("repo_clean_untracked", {
        path: repo.path,
        directories: true,
      });
      setCleanOpen(false);
      setStatus(
        removed === 1
          ? "Removed 1 untracked file."
          : `Removed ${removed} untracked files.`,
      );
      await refreshChanges(null);
    } catch (e: any) {
      setCleanError(
        typeof e === "string" ? e : "Could not clean the untracked files.",
      );
    } finally {
      setCleanBusy(false);
    }
  }

  async function fetchRepo() {
    if (!repo) return;
    try {
      await invoke("repo_fetch", {
        path: repo.path,
        name: "origin",
        prune: settings.fetch_prune,
      });
      setStatus("Fetched");
    } catch (e: any) {
      logError("fetch", e);
      setStatus("Fetch failed.");
    }
  }

  async function updateSettings(patch: Partial<Settings>) {
    const next = { ...settings, ...patch };
    // Apply appearance immediately, but only trust the backend's response for
    // what actually got persisted.
    setSettings(next);
    if (patch.theme) applyTheme(patch.theme);
    try {
      const saved = await saveSettings(next);
      setSettings(saved);
      applyTheme(saved.theme);
    } catch (e) {
      logError("updateSettings", e);
      setStatus("Could not save settings.");
    }
  }

  async function resetSettingsToDefaults() {
    const saved = await resetSettings();
    setSettings(saved);
    applyTheme(saved.theme);
  }

  /** Opens Settings on a section, so callers can land the user where the fix is. */
  function openSettings(section: SectionId = "general") {
    setSettingsSection(section);
    setView("settings");
  }

  function toggleTheme() {
    updateSettings({ theme: resolveDark(settings.theme) ? "light" : "dark" });
  }

  const active = accounts.find(a => a.id === activeId);
  const stagedFiles = files.filter((f) => f.staged);
  const unstagedFiles = files.filter((f) => f.unstaged);

  return (
    <div className={`min-h-screen bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-50 relative overflow-hidden${settings.reduce_motion ? " reduce-motion" : ""}${
          settings.density === "compact" ? " density-compact" : ""
        }`}>
      <img src={isDark ? darkLogo : logo} alt="" className="absolute inset-0 m-auto w-72 h-72 opacity-5 pointer-events-none" />
      <header className="flex items-center gap-4 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800 relative z-10">
        <div className="flex shrink-0 items-center gap-2">
          <img src={isDark ? darkLogo : logo} alt="knitt" className="w-6 h-6" />
          <span className="font-semibold">knitt</span>
        </div>
        <div className="min-w-0 flex-1">
          {repo && (
            <div
              className="truncate text-sm opacity-80"
              title={`${repo.name}${repo.branch ? ` • ${repo.branch}` : ""}`}
            >
              {repo.name} {repo.branch ? `• ${repo.branch}` : ""}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {repo && (
            <div className="relative flex items-center">
              <button
                onClick={push}
                className="rounded-l px-2 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              >
                Push
              </button>
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={showPushMenu}
                aria-label="Push options"
                title="Push options"
                onClick={() => setShowPushMenu((open) => !open)}
                className="rounded-r border-l border-neutral-300 px-1 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              >
                ▾
              </button>
              {showPushMenu && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    aria-hidden="true"
                    onClick={() => setShowPushMenu(false)}
                  />
                  <div
                    role="menu"
                    aria-label="Push options"
                    className="absolute right-0 top-full z-50 mt-1 flex w-48 flex-col gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="rounded px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      onClick={() => {
                        setShowPushMenu(false);
                        setForcePushError(null);
                        setForcePushOpen(true);
                      }}
                    >
                      Force push…
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          <ThemeToggle dark={isDark} onToggle={toggleTheme} />
          <button
            type="button"
            onClick={() => (view === "settings" ? setView("main") : openSettings())}
            className="rounded px-2 py-1 text-xs bg-neutral-200 dark:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
            title="Settings (Ctrl+,)"
            aria-label="Settings"
            aria-pressed={view === "settings"}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-3.5 w-3.5"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
            </svg>
          </button>
          {!active ? (
            <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setShowSignIn(true); }} className="rounded px-2 py-1 text-xs bg-[var(--accent)] text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]">Sign in to GitHub</button>
          ) : (
            <button
              type="button"
              onClick={() => openSettings("accounts")}
              className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              title={`GitHub account: ${active.login}`}
              aria-label={`GitHub accounts (signed in as ${active.login})`}
            >
              <img src={active.avatar_url} alt="" className="h-5 w-5 rounded-full" />
              <span className="text-xs">{active.login}</span>
            </button>
          )}
        </div>
      </header>
      <main className="flex h-[calc(100vh-3rem)] relative z-10">
        {view === "settings" ? (
          <SettingsView
            initialSection={settingsSection}
            settings={settings}
            onChange={updateSettings}
            onClose={() => setView("main")}
            onReset={resetSettingsToDefaults}
            repoPath={repo?.path ?? null}
            accounts={{
              accounts,
              activeId,
              onSignIn: requestSignIn,
              onSignOut: signOut,
              onSetActive: activateAccount,
            }}
          />
        ) : (
          <>
        <aside className="w-80 border-r border-neutral-200 p-3 dark:border-neutral-800 overflow-y-auto" role="navigation" aria-label="Repository panels">
          {repo && (
            <OperationPanel
              repoPath={repo.path}
              refreshSignal={refreshTick}
              onChanged={refreshRepo}
            />
          )}
          <div className="mb-3">
            <button
              type="button"
              className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              aria-expanded={!collapsed.changes}
              onClick={() => setCollapsed((c) => ({ ...c, changes: !c.changes }))}
            >
              <span>Changes</span>
              <span aria-hidden="true">{collapsed.changes ? "▸" : "▾"}</span>
            </button>
            {!collapsed.changes && (
              <>
                {files.length === 0 ? (
                  <div className="text-sm opacity-60">No changes</div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {editError && (
                      <p role="alert" className="text-xs text-red-700 dark:text-red-400">
                        {editError}
                      </p>
                    )}
                    {stagedFiles.length > 0 && (
                      <section aria-label="Staged changes">
                        <div className="flex items-center justify-between pb-1 text-xs opacity-70">
                          <span>Staged ({stagedFiles.length})</span>
                          <button
                            type="button"
                            onClick={() => unstagePaths(stagedFiles.map((f) => f.path))}
                            className="rounded px-1 hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                          >
                            Unstage all
                          </button>
                        </div>
                        <div className="flex flex-col gap-1">
                          {stagedFiles.map((f) => (
                            <div key={`staged:${f.path}`} className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openFileDiff(f.path)}
                                aria-current={selectedFile === f.path ? "true" : undefined}
                                className={`min-w-0 flex-1 rounded px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)] ${
                                  selectedFile === f.path ? "bg-neutral-100 dark:bg-neutral-900 font-medium" : ""
                                }`}
                              >
                                <div className="truncate">{f.path}</div>
                              </button>
                              <button
                                type="button"
                                onClick={() => openInEditor(f.path)}
                                aria-label={`Edit ${f.path} in the external editor`}
                                className="shrink-0 rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() => unstagePaths([f.path])}
                                aria-label={`Unstage ${f.path}`}
                                className="shrink-0 rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                              >
                                Unstage
                              </button>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {unstagedFiles.length > 0 && (
                      <section aria-label="Unstaged changes">
                        <div className="flex items-center justify-between pb-1 text-xs opacity-70">
                          <span>Changes ({unstagedFiles.length})</span>
                          <button
                            type="button"
                            onClick={stageEverything}
                            className="rounded px-1 hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                          >
                            Stage all
                          </button>
                        </div>
                        <div className="flex flex-col gap-1">
                          {unstagedFiles.map((f) => (
                            <div key={`unstaged:${f.path}`} className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openFileDiff(f.path)}
                                aria-current={selectedFile === f.path ? "true" : undefined}
                                className={`min-w-0 flex-1 rounded px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)] ${
                                  selectedFile === f.path ? "bg-neutral-100 dark:bg-neutral-900 font-medium" : ""
                                }`}
                              >
                                <div className="truncate">{f.path}</div>
                              </button>
                              <button
                                type="button"
                                onClick={() => openInEditor(f.path)}
                                aria-label={`Edit ${f.path} in the external editor`}
                                className="shrink-0 rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() => stagePaths([f.path])}
                                aria-label={`Stage ${f.path}`}
                                className="shrink-0 rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                              >
                                Stage
                              </button>
                              {f.tracked && (
                                <button
                                  type="button"
                                  onClick={() => requestDiscard(f.path)}
                                  aria-label={`Discard changes to ${f.path}`}
                                  className="shrink-0 rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                                >
                                  Discard
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </section>
                    )}
                  </div>
                )}
                {repo && files.some((f) => !f.tracked) && (
                  <button
                    type="button"
                    onClick={() => {
                      setCleanError(null);
                      setCleanOpen(true);
                    }}
                    className="mt-2 rounded px-2 py-1 text-xs text-red-700 hover:bg-neutral-100 dark:text-red-400 dark:hover:bg-neutral-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  >
                    Clean untracked…
                  </button>
                )}
                {repo && (
                  <div className="mt-4 flex flex-col gap-2">
                    <textarea
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="Commit message"
                      className="rounded border border-neutral-300 p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
                      rows={3}
                      aria-label="Commit message"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={commit}
                        disabled={
                          (!amendMode && stagedFiles.length === 0) || !commitMsg.trim()
                        }
                        title={
                          !amendMode && stagedFiles.length === 0
                            ? "Stage changes to commit"
                            : undefined
                        }
                        className="rounded bg-[var(--accent)] px-3 py-1 text-sm text-white hover:opacity-90 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      >
                        {amendMode ? "Amend commit" : "Commit"}
                      </button>
                      <button
                        type="button"
                        onClick={toggleAmend}
                        className="rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      >
                        {amendMode ? "Cancel amend" : "Amend last"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setUndoError(null);
                          setUndoCommit(true);
                        }}
                        className="rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      >
                        Undo last commit
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCoauthorError(null);
                          setCoauthorOpen((open) => !open);
                        }}
                        aria-expanded={coauthorOpen}
                        className="rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      >
                        Add co-author
                      </button>
                    </div>
                    {coauthorOpen && (
                      <div className="rounded border border-neutral-300 p-2 dark:border-neutral-700">
                        <div className="flex flex-wrap items-end gap-2">
                          <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-xs">
                            <span className="opacity-70">Name</span>
                            <input
                              value={coauthorName}
                              onChange={(e) => setCoauthorName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") addCoauthor();
                              }}
                              placeholder="Ada Lovelace"
                              aria-label="Co-author name"
                              className="min-w-0 rounded border border-neutral-300 bg-white px-2 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)] dark:border-neutral-700 dark:bg-neutral-900"
                            />
                          </label>
                          <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-xs">
                            <span className="opacity-70">Email</span>
                            <input
                              value={coauthorEmail}
                              onChange={(e) => setCoauthorEmail(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") addCoauthor();
                              }}
                              placeholder="ada@example.com"
                              aria-label="Co-author email"
                              className="min-w-0 rounded border border-neutral-300 bg-white px-2 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)] dark:border-neutral-700 dark:bg-neutral-900"
                            />
                          </label>
                          <button
                            type="button"
                            onClick={addCoauthor}
                            disabled={
                              coauthorBusy ||
                              !coauthorName.trim() ||
                              !coauthorEmail.trim()
                            }
                            className="rounded bg-neutral-900 px-2 py-1 text-xs text-white hover:bg-neutral-800 disabled:opacity-50 dark:bg-neutral-50 dark:text-neutral-900 dark:hover:bg-neutral-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                          >
                            Add
                          </button>
                          <button
                            type="button"
                            onClick={() => setCoauthorOpen(false)}
                            className="rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                          >
                            Cancel
                          </button>
                        </div>
                        <p className="mt-1 text-xs opacity-60">
                          Adds a Co-authored-by trailer to the message.
                        </p>
                        {coauthorError && (
                          <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">
                            {coauthorError}
                          </p>
                        )}
                      </div>
                    )}
                    {amendMode ? (
                      <p className="text-xs opacity-60">
                        Amending the last commit with the staged changes.
                      </p>
                    ) : (
                      stagedFiles.length === 0 && (
                        <p className="text-xs opacity-60">Stage changes to commit.</p>
                      )
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {repo && (
            <>
              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.branches}
                  onClick={() => setCollapsed((c) => ({ ...c, branches: !c.branches }))}
                >
                  <span>Branches</span>
                  <span aria-hidden="true">{collapsed.branches ? "▸" : "▾"}</span>
                </button>
                {!collapsed.branches && (
                  <BranchPanel
                    repoPath={repo.path}
                    currentBranch={repo.branch}
                    onCheckedOut={refreshRepo}
                  />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.history}
                  onClick={() => setCollapsed((c) => ({ ...c, history: !c.history }))}
                >
                  <span>History</span>
                  <span aria-hidden="true">{collapsed.history ? "▸" : "▾"}</span>
                </button>
                {!collapsed.history && (
                  <HistoryPanel
                    key={repo.branch ?? repo.path}
                    repoPath={repo.path}
                    refreshSignal={refreshTick}
                    onSelectCommit={setCommitDetailId}
                  />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.reflog}
                  onClick={() => setCollapsed((c) => ({ ...c, reflog: !c.reflog }))}
                >
                  <span>Reflog</span>
                  <span aria-hidden="true">{collapsed.reflog ? "▸" : "▾"}</span>
                </button>
                {!collapsed.reflog && (
                  <ReflogPanel repoPath={repo.path} onSelectCommit={setCommitDetailId} />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.compare}
                  onClick={() => setCollapsed((c) => ({ ...c, compare: !c.compare }))}
                >
                  <span>Compare</span>
                  <span aria-hidden="true">{collapsed.compare ? "▸" : "▾"}</span>
                </button>
                {!collapsed.compare && (
                  <ComparePanel
                    repoPath={repo.path}
                    currentBranch={repo.branch}
                    onOpenDiff={openCompareDiff}
                  />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.remotes}
                  onClick={() => setCollapsed((c) => ({ ...c, remotes: !c.remotes }))}
                >
                  <span>Remotes</span>
                  <span aria-hidden="true">{collapsed.remotes ? "▸" : "▾"}</span>
                </button>
                {!collapsed.remotes && (
                  <RemotesPanel
                    repoPath={repo.path}
                    pullStrategy={settings.pull_strategy}
                    fetchPrune={settings.fetch_prune}
                    onChanged={refreshRepo}
                  />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.stash}
                  onClick={() => setCollapsed((c) => ({ ...c, stash: !c.stash }))}
                >
                  <span>Stash</span>
                  <span aria-hidden="true">{collapsed.stash ? "▸" : "▾"}</span>
                </button>
                {!collapsed.stash && (
                  <StashPanel repoPath={repo.path} confirmDrop={settings.confirm_stash_drop} />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.tags}
                  onClick={() => setCollapsed((c) => ({ ...c, tags: !c.tags }))}
                >
                  <span>Tags</span>
                  <span aria-hidden="true">{collapsed.tags ? "▸" : "▾"}</span>
                </button>
                {!collapsed.tags && (
                  <TagsPanel repoPath={repo.path} confirmDelete={settings.confirm_tag_delete} />
                )}
              </div>

              <div className="mb-3">
                <button
                  type="button"
                  className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                  aria-expanded={!collapsed.lfs}
                  onClick={() => setCollapsed((c) => ({ ...c, lfs: !c.lfs }))}
                >
                  <span>Git LFS</span>
                  <span aria-hidden="true">{collapsed.lfs ? "▸" : "▾"}</span>
                </button>
                {!collapsed.lfs && (
                  <LfsPanel repoPath={repo.path} onChanged={() => refreshChanges()} />
                )}
              </div>

              {active && (
                <>
                  <div className="mb-3">
                    <button
                      type="button"
                      className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      aria-expanded={!collapsed.issues}
                      onClick={() => setCollapsed((c) => ({ ...c, issues: !c.issues }))}
                    >
                      <span>Issues</span>
                      <span aria-hidden="true">{collapsed.issues ? "▸" : "▾"}</span>
                    </button>
                    {!collapsed.issues && (
                      <IssuesPanel
                        repoPath={repo.path}
                        onOpenAccounts={() => openSettings("accounts")}
                      />
                    )}
                  </div>

                  <div className="mb-3">
                    <button
                      type="button"
                      className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      aria-expanded={!collapsed.prs}
                      onClick={() => setCollapsed((c) => ({ ...c, prs: !c.prs }))}
                    >
                      <span>Pull Requests</span>
                      <span aria-hidden="true">{collapsed.prs ? "▸" : "▾"}</span>
                    </button>
                    {!collapsed.prs && (
                      <PRsPanel
                        repoPath={repo.path}
                        onOpenAccounts={() => openSettings("accounts")}
                      />
                    )}
                  </div>

                  <div className="mb-3">
                    <button
                      type="button"
                      className="w-full flex items-center justify-between gap-2 rounded-md -mx-1 px-2 py-1.5 text-sm font-medium mb-1 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                      aria-expanded={!collapsed.actions}
                      onClick={() => setCollapsed((c) => ({ ...c, actions: !c.actions }))}
                    >
                      <span>Actions</span>
                      <span aria-hidden="true">{collapsed.actions ? "▸" : "▾"}</span>
                    </button>
                    {!collapsed.actions && (
                      <ActionsPanel
                        repoPath={repo.path}
                        onOpenAccounts={() => openSettings("accounts")}
                      />
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </aside>
        <section className="flex-1 flex flex-col overflow-hidden">
          {status && (
            <div
              role="status"
              aria-live="polite"
              className="px-4 pt-2 text-xs opacity-70"
            >
              {status}
            </div>
          )}
          {selectedFile ? (
            <>
              <div className="flex items-center justify-between gap-2 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
                <span className="min-w-0 truncate text-sm font-medium">{selectedFile}</span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => openExternalDiff(selectedFile)}
                    className="rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                    aria-label={`Open ${selectedFile} in the external diff tool`}
                  >
                    External diff
                  </button>
                  <button
                    type="button"
                    onClick={() => { setSelectedFile(null); setFileContents(null); setDiffToolError(null); }}
                    className="rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
                    aria-label="Close diff"
                  >
                    ✕
                  </button>
                </div>
              </div>
              {diffToolError && (
                <p role="alert" className="px-4 py-2 text-xs text-red-700 dark:text-red-400">
                  {diffToolError}
                </p>
              )}
              <HunkBar
                repoPath={repo?.path ?? ""}
                file={selectedFile}
                refreshSignal={refreshTick}
                onChanged={() => refreshChanges(selectedFile)}
              />
              <div className="min-h-0 flex-1">
                {diffLoading ? (
                  <div className="p-4 text-sm opacity-60">Loading diff…</div>
                ) : fileContents ? (
                  <Suspense fallback={<div className="p-4 text-sm opacity-60">Loading editor…</div>}>
                    <DiffViewer
                      original={fileContents.original}
                      modified={fileContents.modified}
                      fileName={selectedFile}
                      tabSize={settings.diff_tab_width}
                      sideBySide={settings.diff_side_by_side}
                      ignoreWhitespace={settings.diff_ignore_whitespace}
                      wrap={settings.diff_wrap}
                      fontSize={settings.diff_font_size}
                      dark={isDark}
                    />
                  </Suspense>
                ) : null}
              </div>
            </>
          ) : (
            <div className="p-4">
              <div className="mt-2 text-sm opacity-60">
                {repo ? "Select a changed file to view its diff." : "Open a repository to get started."}
              </div>
            </div>
          )}
        </section>
          </>
        )}

      {updatePrompt && (
        <UpdateDialog
          version={updatePrompt.version ?? ""}
          notes={updatePrompt.notes}
          busy={updateBusy}
          progress={updateProgress}
          error={updateError}
          onInstall={installAvailableUpdate}
          onLater={() => setUpdatePrompt(null)}
        />
      )}
      {showNewRepo && (
        <NewRepoDialog
          defaultBranch={settings.default_branch}
          onCreated={repoCreated}
          onClose={() => setShowNewRepo(false)}
        />
      )}
      {showCloneRepo && (
        <CloneDialog
          onCloned={repoCloned}
          onClose={() => setShowCloneRepo(false)}
        />
      )}
      {repo && commitDetailId && (
        <CommitDiffDialog
          repoPath={repo.path}
          oid={commitDetailId}
          dark={isDark}
          tabSize={settings.diff_tab_width}
          sideBySide={settings.diff_side_by_side}
          ignoreWhitespace={settings.diff_ignore_whitespace}
          wrap={settings.diff_wrap}
          fontSize={settings.diff_font_size}
          onClose={() => setCommitDetailId(null)}
          onApplied={() => refreshRepo()}
        />
      )}
      {undoCommit && (
        <ConfirmDialog
          title="Undo the last commit?"
          description="The commit is removed from the branch. Its changes stay staged and your files are untouched."
          confirmLabel="Undo commit"
          busy={undoBusy}
          error={undoError}
          onConfirm={undoLastCommit}
          onCancel={() => {
            setUndoCommit(false);
            setUndoError(null);
          }}
        />
      )}
      {discardTarget && (
        <ConfirmDialog
          title="Discard changes"
          description="Restores this file to its committed version. Uncommitted edits to it are lost."
          target={discardTarget}
          confirmLabel="Discard changes"
          busy={discardBusy}
          error={discardError}
          onConfirm={() => discardFile(discardTarget)}
          onCancel={() => {
            setDiscardTarget(null);
            setDiscardError(null);
          }}
        />
      )}
      {forcePushOpen && repo && (
        <ConfirmDialog
          title="Force push"
          description={`Overwrites ${repo.branch ?? "the current branch"} on the remote with your local commits. Commits that exist only on the remote are discarded. Knitt refuses if the remote moved since your last fetch, so fetch and review first.`}
          target={repo.branch ?? "the current branch"}
          confirmLabel="Force push"
          busy={forcePushBusy}
          error={forcePushError}
          onConfirm={forcePush}
          onCancel={() => {
            setForcePushOpen(false);
            setForcePushError(null);
          }}
        />
      )}
      {cleanOpen && repo && (
        <ConfirmDialog
          title="Remove untracked files"
          description="Deletes files that Git is not tracking. Ignored files, modified tracked files and nested repositories are kept. This cannot be undone."
          target={
            files.filter((f) => !f.tracked).length === 1
              ? "1 untracked file"
              : `${files.filter((f) => !f.tracked).length} untracked files`
          }
          confirmLabel="Remove untracked files"
          busy={cleanBusy}
          error={cleanError}
          onConfirm={cleanUntracked}
          onCancel={() => {
            setCleanOpen(false);
            setCleanError(null);
          }}
        />
      )}
      </main>

      {showSignIn && (
        <SignInDialog
          host={host}
          onHostChange={setHost}
          customHost={customHost}
          onCustomHostChange={setCustomHost}
          userCode={userCode}
          verificationUri={verificationUri}
          status={status}
          onContinue={startSignIn}
          onCancel={cancel}
        />
      )}
      {showOpenMenu && (
        <>
          <div
            className="fixed inset-0 z-40"
            aria-hidden="true"
            onClick={() => setShowOpenMenu(false)}
          />
          <div
            role="menu"
            aria-label="Repository actions"
            className="fixed bottom-20 right-4 z-50 flex w-48 flex-col gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
          >
            <button
              type="button"
              role="menuitem"
              className="rounded px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              onClick={() => {
                setShowOpenMenu(false);
                openRepo();
              }}
            >
              Open repository…
            </button>
            <button
              type="button"
              role="menuitem"
              className="rounded px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              onClick={() => {
                setShowOpenMenu(false);
                setShowNewRepo(true);
              }}
            >
              New repository…
            </button>
            <button
              type="button"
              role="menuitem"
              className="rounded px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
              onClick={() => {
                setShowOpenMenu(false);
                setShowCloneRepo(true);
              }}
            >
              Clone repository…
            </button>
          </div>
        </>
      )}
      <button
        type="button"
        className="fixed bottom-4 right-4 w-12 h-12 bg-gray-700 text-white rounded-full text-2xl shadow-lg z-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]"
        title="Repository actions"
        aria-label="Repository actions"
        aria-haspopup="menu"
        aria-expanded={showOpenMenu}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setShowOpenMenu((open) => !open);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setShowOpenMenu(false);
          }
        }}
      >
        +
      </button>
    </div>
  );
}

export default App;
