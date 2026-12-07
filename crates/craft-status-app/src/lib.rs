//! Tauri shell: the status poll loop (`craft-core` + `craft-github`), its on-disk
//! cache, tray icon, global shortcut and window management. The PR tab's commands
//! and threads are in `pr`.
//!
//! One background thread owns status polling. Every `poll_minutes` (and on demand)
//! it fetches all repositories one at a time, publishing the snapshot to the
//! UI and the cache after each repository lands. Before a fetch, one probe
//! request finds the due repositories that have not changed since their last
//! fetch; those are measured again from that fetch instead.
//! Failed repositories keep their previous numbers; staleness is derived from
//! when each repository's data was last known current
//! (`RepoEntry::current_at`), so old data is always visibly old.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Local, Timelike, Utc};
use craft_core::config::TableHeadings;
use craft_core::{
    Cache, Config, MainCi, PrLedger, RepoEntry, Schedule, SharedCache, Snapshot, TokenStatus,
    WindowState,
};
use craft_github::{can_skip, resolve_token, restat, Error as GhError, GitHub, Probe, RawActivity};
use serde::Serialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, RunEvent, State, WebviewWindow, WebviewWindowBuilder,
    Wry,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use pr::PrReview;

mod pr;
mod shrink;

const MAIN: &str = "main";
const TRAY: &str = "main";
const EV_SNAPSHOT: &str = "craft:snapshot";
const EV_FOCUS: &str = "craft:focus";
const EV_META: &str = "craft:meta";
/// Tells the window to show its Settings view.
const EV_SETTINGS: &str = "craft:settings";
/// How often the poll thread wakes to check the clock, the config file and
/// the tray tooltip. Wall-clock based, so a sleeping laptop polls on wake.
const TICK: Duration = Duration::from_secs(15);
/// Repositories are fetched one at a time, this long apart, on top of the
/// per-request pacing in craft-github: GitHub's secondary rate limits punish
/// bursts, so a pass over every repo is spread over minutes.
const REPO_GAP: i64 = 20;
/// Wait this long before retrying a repo whose last fetch failed.
const REPO_RETRY: i64 = 10 * 60;
/// The first pause after GitHub rate-limits the app, doubling (up to
/// `BACKOFF_MAX`) while it keeps doing so; never shorter than GitHub asks.
const BACKOFF_MIN: i64 = 5 * 60;
const BACKOFF_MAX: i64 = 60 * 60;
/// Below this many GraphQL points left, pause for `LOW_BUDGET_PAUSE`.
const BUDGET_FLOOR: u64 = 150;
const LOW_BUDGET_PAUSE: i64 = 30 * 60;
/// Below this many GraphQL points left, skip requests nobody asked for.
const OPTIONAL_FLOOR: u64 = 1_500;
/// How long to wait for the PR poller to finish talking to GitHub (it gives way
/// between requests) before going ahead anyway: this poller is never starved.
const LEASE_PATIENCE: Duration = Duration::from_secs(180);
/// Ignore manual refreshes this soon after the previous one.
const MANUAL_DEBOUNCE: i64 = 15;
/// After the window gains focus, wait this long (past any Mission Control
/// exit animation) before checking it for the half-size glitch, and again
/// before acting on it.
const SHRINK_SETTLE: Duration = Duration::from_millis(1500);

pub struct AppState {
    config: Mutex<Config>,
    config_mtime: Mutex<Option<SystemTime>>,
    snapshot: Mutex<Snapshot>,
    cache: Option<Cache>,
    shared: Option<SharedCache>,
    refresh_tx: Mutex<Option<mpsc::Sender<Wake>>>,
    window_state: Mutex<Option<WindowState>>,
    window_dirty: AtomicBool,
    /// The main window is being destroyed to be recreated (see `shrink`);
    /// the app must not exit for want of windows meanwhile.
    rebuilding: AtomicBool,
    /// Show the recreated window once its UI is ready, even if
    /// `start_hidden`.
    show_on_ready: AtomicBool,
    shrink_check_pending: AtomicBool,
    last_rebuild: Mutex<Option<Instant>>,
}

struct TrayItems {
    always_on_top: CheckMenuItem<Wry>,
}

/// Static-ish facts the UI needs besides the snapshot.
#[derive(Serialize, Clone)]
struct Meta {
    config_path: String,
    cache_path: String,
    opacity: f64,
    always_on_top: bool,
    platform: &'static str,
    version: &'static str,
    shortcut: String,
    frequent_over: u64,
    high_quality: u8,
    table_headings: TableHeadings,
}

fn meta(app: &AppHandle) -> Meta {
    let state = app.state::<AppState>();
    let cfg = state.config.lock().unwrap();
    let pr_cfg = app.state::<PrReview>().config.lock().unwrap().clone();
    Meta {
        config_path: Config::path()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        cache_path: state
            .cache
            .as_ref()
            .map(|c| c.path().display().to_string())
            .unwrap_or_default(),
        opacity: cfg.window.opacity,
        always_on_top: cfg.window.always_on_top,
        platform: std::env::consts::OS,
        version: env!("CARGO_PKG_VERSION"),
        shortcut: cfg.shortcuts.toggle_window.clone(),
        frequent_over: pr_cfg.frequent_over,
        high_quality: pr_cfg.high_quality,
        table_headings: cfg.table_headings,
    }
}

// ───────────────────────────── commands ─────────────────────────────

#[tauri::command]
fn get_snapshot(state: State<AppState>) -> Snapshot {
    state.snapshot.lock().unwrap().clone()
}

#[tauri::command]
fn get_meta(app: AppHandle) -> Meta {
    meta(&app)
}

#[tauri::command]
fn refresh_now(state: State<AppState>) {
    wake_poller(&state, Wake::All);
}

/// Refetch one repo, leaving the others to the schedule.
#[tauri::command]
fn refresh_repo(app: AppHandle, state: State<AppState>, repo: String) {
    if state.snapshot.lock().unwrap().request(&repo) {
        emit_snapshot(&app);
        wake_poller(&state, Wake::Repo);
    }
}

/// Only GitHub links leave the app, and they go to the default browser.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://github.com/") {
        return Err(format!("refusing to open {url:?}"));
    }
    open_external(&url)
}

#[tauri::command]
fn open_config() -> Result<(), String> {
    let path = Config::path().map_err(|e| e.to_string())?;
    open_external(&path.display().to_string())
}

/// What the Settings view edits: the config file's values, with the token
/// left out and `token_set` saying whether the file has one. Always on top
/// is the window's current state, which the toolbar's pin and the tray item
/// change without writing the file.
#[derive(Serialize)]
struct Settings {
    config: Config,
    token_set: bool,
    path: String,
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Result<Settings, String> {
    let path = Config::path().map_err(|e| e.to_string())?;
    let mut config = Config::load_or_create().map_err(|e| e.to_string())?;
    let token_set = !config.github_token.trim().is_empty();
    config.github_token.clear();
    config.window.always_on_top = state.config.lock().unwrap().window.always_on_top;
    Ok(Settings {
        config,
        token_set,
        path: path.display().to_string(),
    })
}

/// Writes the Settings view's config to the file and applies it at once.
/// `base` holds the values the view opened with: only the values the view
/// changed from it replace the file's. With `keep_token` the file keeps its
/// token, which the view never receives; otherwise `config.github_token`
/// replaces it. The work runs off the main thread: applying the config waits
/// for the main thread, and so may the poll thread's reload, which this one
/// waits for.
#[tauri::command]
async fn save_settings(
    app: AppHandle,
    config: Config,
    base: Config,
    keep_token: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_and_apply(&app, config, &base, keep_token))
        .await
        .map_err(|e| e.to_string())?
}

fn save_and_apply(
    app: &AppHandle,
    config: Config,
    base: &Config,
    keep_token: bool,
) -> Result<(), String> {
    let path = Config::path().map_err(|e| e.to_string())?;
    let state = app.state::<AppState>();
    let live = state.config.lock().unwrap().window.always_on_top;
    let pinned = pinned_after_save(&config, base, live);
    let config = prepare_save(config, base, keep_token, &path)?;
    config.save_to(&path).map_err(|e| e.to_string())?;
    reload_config_if_changed(app, true);
    let reloaded = state.config.lock().unwrap().window.always_on_top;
    if reloaded != pinned {
        set_pinned(app, pinned);
    }
    // A repo the save added is a hole, so it is fetched before repos that
    // are only due, once the gap or a pause has passed. The step works out
    // the next fetch from the new interval.
    wake_poller(&state, Wake::Saved);
    Ok(())
}

/// Whether the window is pinned after a save: as the view set Always on top
/// when it changed it, otherwise as the window was before the save.
fn pinned_after_save(view: &Config, base: &Config, live: bool) -> bool {
    if view.window.always_on_top != base.window.always_on_top {
        view.window.always_on_top
    } else {
        live
    }
}

/// The config `save_settings` writes: `config`'s changes from `base` applied
/// to the file's values (see [`Config::rebase`]), with the file's token when
/// `keep_token`, and refused when its shortcut does not parse or the file's
/// `[pr_review]` section does not load, since the reload after a save reads
/// both sections and keeps the old settings when either one fails.
fn prepare_save(
    config: Config,
    base: &Config,
    keep_token: bool,
    path: &Path,
) -> Result<Config, String> {
    let current = if path.exists() {
        let current = Config::load_from(path).map_err(|e| e.to_string())?;
        let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        pr_core::Config::parse(&text).map_err(|e| e.to_string())?;
        current
    } else {
        Config::default()
    };
    let mut merged = config.rebase(base, &current).map_err(|e| e.to_string())?;
    merged.github_token = if keep_token {
        current.github_token
    } else {
        config.github_token
    };
    let accel = merged.shortcuts.toggle_window.trim().to_string();
    if !accel.is_empty() {
        if let Err(e) = accel.parse::<Shortcut>() {
            return Err(format!("shortcuts.toggle_window: {e}"));
        }
    }
    merged.shortcuts.toggle_window = accel;
    Ok(merged)
}

#[tauri::command]
fn set_always_on_top(app: AppHandle, on: bool) {
    set_pinned(&app, on);
}

/// Called once the UI has painted, so the window never flashes empty.
#[tauri::command]
fn window_ready(app: AppHandle, state: State<AppState>) {
    let start_hidden = state.config.lock().unwrap().window.start_hidden;
    if !start_hidden || state.show_on_ready.swap(false, Ordering::Relaxed) {
        if let Some(w) = app.get_webview_window(MAIN) {
            show_window(&w);
        }
    }
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.hide();
    }
}

#[tauri::command]
fn log(msg: String) {
    eprintln!("[ui] {msg}");
}

#[tauri::command]
fn quit(app: AppHandle) {
    flush_window_state(&app);
    app.exit(0);
}

// ───────────────────────────── polling ─────────────────────────────

/// Why the poll thread is woken early.
#[derive(Clone, Copy, PartialEq)]
enum Wake {
    /// Refresh everything (the toolbar button, ⌘R).
    All,
    /// A row's refresh button queued its repo in `Snapshot::requested`.
    Repo,
    /// A Settings save changed the config: the next step reads the new repo
    /// list and interval at once, without a refresh and without cutting the
    /// gap or a pause short.
    Saved,
}

fn wake_poller(state: &AppState, why: Wake) {
    if let Some(tx) = state.refresh_tx.lock().unwrap().as_ref() {
        let _ = tx.send(why);
    }
}

fn emit_snapshot(app: &AppHandle) {
    let snap = app.state::<AppState>().snapshot.lock().unwrap().clone();
    let _ = app.emit(EV_SNAPSHOT, &snap);
}

fn config_mtime() -> Option<SystemTime> {
    Config::path()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
}

/// Whether the config is read again: always when `force`, else when its
/// modification time differs from the one last read.
fn needs_reload(seen: Option<SystemTime>, now: Option<SystemTime>, force: bool) -> bool {
    force || seen != now
}

/// Runs `load` when `needs_reload` says so. `seen` takes `now` only when the
/// load succeeds, so a failed read is tried again even when the file keeps
/// its modification time.
fn read_if_changed<T, E>(
    seen: &mut Option<SystemTime>,
    now: Option<SystemTime>,
    force: bool,
    load: impl FnOnce() -> Result<T, E>,
) -> Option<Result<T, E>> {
    if !needs_reload(*seen, now, force) {
        return None;
    }
    let read = load();
    if read.is_ok() {
        *seen = now;
    }
    Some(read)
}

/// Re-read the config if it changed on disk, or with `force` in any case: a
/// Settings save can leave the file with the modification time it had, on a
/// file system that stores coarse times. A broken file keeps the old config
/// and surfaces the parse error in the window, and the next poll reads it
/// again. The poll thread and a Settings save both call it; holding
/// `config_mtime` throughout makes one wait for the other, so an older read
/// never replaces a newer one.
fn reload_config_if_changed(app: &AppHandle, force: bool) {
    let state = app.state::<AppState>();
    let mut seen = state.config_mtime.lock().unwrap();
    let mtime = config_mtime();
    // One file holds both pollers' settings, so a broken one keeps both's old ones.
    let load = || Config::load_or_create().and_then(|c| Ok((c, pr_core::Config::load()?)));
    let Some(read) = read_if_changed(&mut seen, mtime, force, load) else {
        return;
    };
    match read {
        Ok((cfg, pr_cfg)) => {
            {
                let mut snap = state.snapshot.lock().unwrap();
                snap.sync_repos(&cfg.repos);
                snap.poll_secs = cfg.poll_secs();
                snap.stale_after_secs = cfg.stale_secs();
                if snap
                    .error
                    .as_deref()
                    .is_some_and(|e| e.starts_with("Config"))
                {
                    snap.error = None;
                }
            }
            *state.config.lock().unwrap() = cfg.clone();
            *app.state::<PrReview>().config.lock().unwrap() = pr_cfg;
            apply_window_config(app, &cfg);
            let _ = app.emit(EV_META, meta(app));
            pr::emit_changed(app);
        }
        Err(e) => {
            state.snapshot.lock().unwrap().error = Some(format!("Config error: {e}"));
        }
    }
    emit_snapshot(app);
}

/// The poll thread's own bookkeeping between steps.
#[derive(Default)]
struct Pacing {
    /// No request before this: the gap after a fetch, or a pause.
    not_before: Option<DateTime<Utc>>,
    /// Fetches in a row that GitHub rate-limited, for the backoff.
    strikes: u32,
    /// The last manual refresh, while repos older than it remain.
    forced_since: Option<DateTime<Utc>>,
    /// Probes that found a repo changed, each kept until that repo's fetch
    /// succeeds. Those repos aren't probed again in the meantime.
    probes: Vec<(String, Probe)>,
}

/// What a fetch does about a repo's parity numbers.
#[derive(Debug, Clone, Copy, PartialEq)]
enum ParityStep {
    /// The held numbers were read from the same documents: keep them.
    Keep,
    /// Read the documents; a repo without any needs no request.
    Read,
    /// Fewer than [`OPTIONAL_FLOOR`] points are left: keep the held numbers
    /// until a later fetch.
    Wait,
}

/// The [`ParityStep`] for a repo whose parity documents are `files` (blob
/// ids by path), holding `held`, after a fetch that left `left` GraphQL
/// points.
fn parity_step(
    files: &std::collections::BTreeMap<String, String>,
    held: Option<&craft_core::Parity>,
    left: Option<u64>,
) -> ParityStep {
    if held.is_some_and(|p| p.is_current(files)) {
        ParityStep::Keep
    } else if files.is_empty() || left.is_none_or(|r| r >= OPTIONAL_FLOOR) {
        ParityStep::Read
    } else {
        ParityStep::Wait
    }
}

/// The retry time (as in `RateLimited`) when GitHub rate-limited a fetch's
/// parity request.
fn parity_rate_limit(parity: &Option<Result<craft_core::Parity, GhError>>) -> Option<String> {
    match parity {
        Some(Err(GhError::RateLimited(until))) => Some(until.clone()),
        _ => None,
    }
}

/// A fetch's outcome after its parity request. When GitHub rate-limited that
/// request (`limited` holds the retry time), a fetch that otherwise succeeded
/// returns `RateLimited`; an error is returned unchanged.
fn with_parity_limit(
    outcome: Result<Option<u64>, GhError>,
    limited: Option<String>,
) -> Result<Option<u64>, GhError> {
    match (outcome, limited) {
        (Ok(_), Some(until)) => Err(GhError::RateLimited(until)),
        (outcome, _) => outcome,
    }
}

/// The shared cache to use when [`AppState::shared`] is `None`: a throwaway one
/// in the temporary directory.
fn fallback_shared() -> SharedCache {
    SharedCache::at(std::env::temp_dir().join("craft-github-cache"))
}

/// Fetch `repo` into the snapshot, keeping `probe` (taken before the fetch)
/// in its raw cache. Errors about this repo land on its row; a missing or
/// rejected token doesn't, since it isn't the repo's fault.
fn fetch_into_snapshot(
    app: &AppHandle,
    cfg: &Config,
    repo: &str,
    probe: Option<Probe>,
) -> Result<(), GhError> {
    let state = app.state::<AppState>();
    let token = resolve_token(&cfg.github_token);
    state.snapshot.lock().unwrap().token = Some(TokenStatus {
        source: token.as_ref().ok().map(|t| t.source.to_string()),
        rejected: false,
    });
    let gh = token.and_then(|t| GitHub::new(t.value))?;

    let now = Utc::now();
    let raw_dir = state.cache.as_ref().map(|c| c.dir().to_path_buf());
    let mut raw = raw_dir
        .as_deref()
        .map(|d| RawActivity::load(d, repo))
        .unwrap_or_default();
    // The shared cache is optional; without one, fetch into a throwaway ledger.
    let fallback = fallback_shared();
    let shared = state.shared.as_ref().unwrap_or(&fallback);
    let lease = shared.lease(LEASE_PATIENCE);
    if lease.is_none() {
        eprintln!("{repo}: the shared GitHub lease is still held; fetching anyway");
    }
    let branch_before = raw.default_branch.clone();
    let result = gh.fetch_repo(repo, now, &mut raw, shared, probe);
    // Read before the raw cache is saved, which keeps the runs' ETags.
    let main_ci = match &result {
        Ok((_, budget)) if optional_requests_allowed(budget.graphql_remaining) => {
            Some(read_main_ci(&gh, repo, &mut raw, Utc::now()))
        }
        _ => None,
    };
    let ci_error = main_ci.as_ref().and_then(main_ci_poll_error);
    if let (Ok(_), Some(dir)) = (&result, &raw_dir) {
        if let Err(e) = raw.save(dir, repo) {
            eprintln!("{repo}: could not save raw cache: {e}");
        }
    }
    // The icon only changes with its blob, so most fetches skip the download.
    let held_icon = {
        let snap = state.snapshot.lock().unwrap();
        snap.entry(repo).and_then(|e| e.icon_oid.clone())
    };
    let icon = match &result {
        Ok((stats, _)) => stats
            .icon_oid
            .as_ref()
            .filter(|oid| Some(*oid) != held_icon.as_ref())
            .map(|oid| (oid.clone(), gh.icon(repo, oid))),
        Err(_) => None,
    };
    // The parity documents are downloaded again only when one of them changed.
    let parity = match &result {
        Ok((stats, budget)) => {
            let step = {
                let snap = state.snapshot.lock().unwrap();
                let held = snap.entry(repo).and_then(|e| e.parity.as_ref());
                parity_step(&stats.parity_oids, held, budget.graphql_remaining)
            };
            (step == ParityStep::Read)
                .then(|| gh.parity(repo, stats.head_oid.as_deref(), &stats.parity_oids))
        }
        Err(_) => None,
    };
    drop(lease);
    let parity_limited = parity_rate_limit(&parity);

    let mut snap = state.snapshot.lock().unwrap();
    let outcome = {
        // A Settings save may have respelled the entry since the fetch began.
        let Some(entry) = snap.entry_mut(repo) else {
            return Ok(());
        };
        note_poll_attempt(entry, now);
        match result {
            Ok((stats, budget)) => {
                match icon {
                    Some((oid, Ok(uri))) => {
                        entry.icon = Some(uri);
                        entry.icon_oid = Some(oid);
                    }
                    Some((_, Err(e))) => eprintln!("{repo}: icon: {e}"),
                    None if stats.icon_oid.is_none() => {
                        entry.icon = None;
                        entry.icon_oid = None;
                    }
                    None => {}
                }
                store_main_ci(
                    entry,
                    main_ci,
                    branch_before.as_deref(),
                    raw.default_branch.as_deref(),
                    now,
                );
                entry.stats = Some(stats);
                entry.fetched_at = Some(now);
                entry.checked_at = None;
                entry.error = None;
                entry.inaccessible = false;
                match parity {
                    Some(Ok(p)) => entry.parity = Some(p),
                    Some(Err(e)) => eprintln!("{repo}: parity: {e}"),
                    None => {}
                }
                Ok(budget.graphql_remaining)
            }
            Err(GhError::NotFound) => {
                entry.stats = None;
                entry.icon = None;
                entry.icon_oid = None;
                entry.main_ci = None;
                entry.main_ci_error = None;
                entry.fetched_at = Some(now);
                entry.checked_at = None;
                entry.error = None;
                entry.inaccessible = true;
                entry.parity = None;
                Ok(None)
            }
            Err(GhError::Unauthorized) => Err(GhError::Unauthorized),
            Err(e) => {
                entry.error = Some(e.to_string());
                Err(e)
            }
        }
    };
    // The repo's numbers are stored; a rate limit on the parity request
    // still pauses the next fetch.
    if let (Ok(Some(left)), Some(_)) = (&outcome, &parity_limited) {
        snap.rate_limit_remaining = Some(*left);
    }
    let outcome = with_parity_limit(outcome, parity_limited).and_then(|left| {
        if left.is_some() {
            snap.rate_limit_remaining = left;
        }
        // The repo's numbers are stored. When GitHub rate-limited the CI
        // requests, `step` pauses the next fetch; when it rejected the token,
        // the token is marked rejected.
        ci_error.map_or(Ok(()), Err)
    });
    match outcome {
        Ok(()) => Ok(()),
        Err(GhError::Unauthorized) => {
            if let Some(t) = snap.token.as_mut() {
                t.rejected = true;
            }
            Err(GhError::Unauthorized)
        }
        Err(e) => Err(e),
    }
}

/// The error a failed [`read_main_ci`] passes on to `step`, besides the
/// repo's row: a rate limit or a rejected token.
fn main_ci_poll_error(read: &Result<Option<MainCi>, GhError>) -> Option<GhError> {
    match read {
        Err(GhError::RateLimited(until)) => Some(GhError::RateLimited(until.clone())),
        Err(GhError::Unauthorized) => Some(GhError::Unauthorized),
        _ => None,
    }
}

/// Whether a fetch that left `left` GraphQL points may send optional
/// requests, such as the workflow runs on the default branch: not below
/// [`OPTIONAL_FLOOR`].
fn optional_requests_allowed(left: Option<u64>) -> bool {
    left.is_none_or(|r| r >= OPTIONAL_FLOOR)
}

/// `repo`'s workflow results on its default branch, read into the runs `raw`
/// keeps; `None` for a repository without a default branch.
fn read_main_ci(
    gh: &GitHub,
    repo: &str,
    raw: &mut RawActivity,
    now: DateTime<Utc>,
) -> Result<Option<MainCi>, GhError> {
    let Some(branch) = raw.default_branch.clone() else {
        return Ok(None);
    };
    gh.main_ci(repo, &branch, &mut raw.http.runs, now).map(Some)
}

/// Records a poll of `entry` at `now` and drops the held workflows whose
/// newest run is older than the Main CI cutoff, whether or not the poll works.
fn note_poll_attempt(entry: &mut RepoEntry, now: DateTime<Utc>) {
    entry.last_attempt_at = Some(now);
    if let Some(ci) = entry.main_ci.as_mut() {
        craft_github::ci::drop_expired(ci, now);
    }
}

/// Stores the outcome of [`read_main_ci`] (`None` when it did not run) in
/// `entry`. A held result for a branch other than `default_branch` is
/// dropped first, and so is the held error when `default_branch` differs from
/// `branch_before`, including an unknown one. A failed or skipped read keeps
/// the held result, without the workflows whose newest run is older than the
/// read's cutoff, next to the last error.
fn store_main_ci(
    entry: &mut RepoEntry,
    read: Option<Result<Option<MainCi>, GhError>>,
    branch_before: Option<&str>,
    default_branch: Option<&str>,
    now: DateTime<Utc>,
) {
    if entry
        .main_ci
        .as_ref()
        .is_some_and(|ci| Some(ci.branch.as_str()) != default_branch)
    {
        entry.main_ci = None;
        entry.main_ci_error = None;
    }
    if branch_before != default_branch {
        entry.main_ci_error = None;
    }
    match read {
        Some(Ok(ci)) => {
            entry.main_ci = ci;
            entry.main_ci_error = None;
        }
        Some(Err(e)) => {
            eprintln!("{}: main CI: {e}", entry.repo);
            entry.main_ci_error = Some(e.to_string());
        }
        None => {}
    }
    if let Some(ci) = entry.main_ci.as_mut() {
        craft_github::ci::drop_expired(ci, now);
    }
}

/// Probes the due repos that [`Snapshot::skip_candidates`] lists and that
/// have no probe in `pending`, in one request, and measures again each one
/// that has not changed since its last fetch (see [`restat_unchanged`]).
/// Returns how many it measured again, and the probes of the others for
/// their fetches to keep. Without a token, a raw cache or the probe's
/// answer, it measures nothing again and the due repos are fetched. When
/// GitHub rate-limits the probe, it returns that error.
fn skip_unchanged(
    app: &AppHandle,
    cfg: &Config,
    schedule: &Schedule,
    now: DateTime<Utc>,
    pending: &[(String, Probe)],
) -> Result<(usize, Vec<(String, Probe)>), GhError> {
    let state = app.state::<AppState>();
    let candidates = state
        .snapshot
        .lock()
        .unwrap()
        .skip_candidates(now, schedule);
    let repos = unprobed(candidates, pending);
    let Some(dir) = state.cache.as_ref().map(|c| c.dir().to_path_buf()) else {
        return Ok((0, Vec::new()));
    };
    if repos.is_empty() {
        return Ok((0, Vec::new()));
    }
    // Show the token in use, as a fetch does. Only a fetch marks it rejected.
    let token = resolve_token(&cfg.github_token);
    state.snapshot.lock().unwrap().token = Some(TokenStatus {
        source: token.as_ref().ok().map(|t| t.source.to_string()),
        rejected: false,
    });
    let Ok(gh) = token.and_then(|t| GitHub::new(t.value)) else {
        return Ok((0, Vec::new()));
    };
    let fallback = fallback_shared();
    let shared = state.shared.as_ref().unwrap_or(&fallback);
    let lease = shared.lease(LEASE_PATIENCE);
    if lease.is_none() {
        eprintln!("the shared GitHub lease is still held; probing anyway");
    }
    let probed_at = Utc::now();
    // Without the lease, the probe leaves the shared budget to the PR poller.
    let probes = match gh.probe(&repos, lease.as_ref().map(|_| shared)) {
        Ok((probes, budget)) => {
            if budget.graphql_remaining.is_some() {
                state.snapshot.lock().unwrap().rate_limit_remaining = budget.graphql_remaining;
            }
            probes
        }
        Err(e @ GhError::RateLimited(_)) => return Err(e),
        Err(e) => {
            eprintln!("probe failed, fetching instead: {e}");
            return Ok((0, Vec::new()));
        }
    };
    let checks = repos
        .into_iter()
        .zip(probes)
        .map(|(repo, probe)| {
            let raw = RawActivity::load(&dir, &repo);
            let ledger = shared.load_ledger(&repo);
            (repo, raw, ledger, probe)
        })
        .collect();
    drop(lease);
    let (restated, left) = {
        let mut snap = state.snapshot.lock().unwrap();
        let (restated, left) = restat_unchanged(&mut snap, checks, probed_at);
        if let (false, Some(cache)) = (restated.is_empty(), &state.cache) {
            if let Err(e) = cache.save(&snap) {
                eprintln!("could not save cache: {e}");
            }
        }
        (restated, left)
    };
    if !restated.is_empty() {
        emit_snapshot(app);
    }
    Ok((restated.len(), left))
}

/// The `candidates` that have no probe in `pending`.
fn unprobed(candidates: Vec<String>, pending: &[(String, Probe)]) -> Vec<String> {
    candidates
        .into_iter()
        .filter(|repo| !pending.iter().any(|(r, _)| r == repo))
        .collect()
}

/// Measures again, at `probed_at` (when the probe was sent), each of
/// `checks` (a repo, its raw cache, its shared PR ledger and its probe) whose
/// probe shows that nothing changed since its last fetch. Such a repo keeps
/// its `fetched_at`, or takes the time of the raw cache's last fetch when
/// that is later, and its `checked_at` becomes `probed_at`. Returns the
/// repos measured again, and the probes of the others.
fn restat_unchanged(
    snap: &mut Snapshot,
    checks: Vec<(String, RawActivity, PrLedger, Option<Probe>)>,
    probed_at: DateTime<Utc>,
) -> (Vec<String>, Vec<(String, Probe)>) {
    let mut restated = Vec::new();
    let mut left = Vec::new();
    for (repo, raw, ledger, probe) in checks {
        let stats = can_skip(&raw, probe.as_ref(), probed_at)
            .then(|| restat(&raw, &ledger, probed_at))
            .flatten();
        match (stats, snap.repos.iter_mut().find(|e| e.repo == repo)) {
            (Some(stats), Some(entry)) => {
                entry.stats = Some(stats);
                // The stats come from `raw`'s last fetch, which can be newer
                // than the snapshot's.
                if let Some(last) = &raw.last {
                    entry.fetched_at = entry.fetched_at.max(Some(last.at));
                }
                entry.checked_at = Some(probed_at);
                restated.push(repo);
            }
            _ => {
                if let Some(probe) = probe {
                    left.push((repo, probe));
                }
            }
        }
    }
    (restated, left)
}

/// When a rate limit GitHub reported (`RateLimited`'s text) lifts.
fn rate_limit_end(until: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if let Ok(t) = DateTime::parse_from_rfc3339(until) {
        return Some(t.with_timezone(&Utc));
    }
    // "the top of the hour": GraphQL's hourly budget resets on the hour.
    (until == "the top of the hour").then(|| {
        let next = now + chrono::Duration::hours(1);
        next.with_minute(0)
            .and_then(|t| t.with_second(0))
            .unwrap_or(next)
    })
}

fn clock(t: DateTime<Utc>) -> String {
    t.with_timezone(&Local).format("%H:%M").to_string()
}

/// Fetch the most overdue repository, if one is due and pacing allows, and
/// decide how long to wait before the next. Due repositories that a probe
/// finds unchanged are measured again first, without a fetch.
fn step(app: &AppHandle, pacing: &mut Pacing) {
    let state = app.state::<AppState>();
    let cfg = state.config.lock().unwrap().clone();
    let schedule = |pacing: &Pacing| Schedule {
        refresh_secs: cfg.poll_secs(),
        retry_secs: REPO_RETRY,
        forced_since: pacing.forced_since,
    };
    let now = Utc::now();
    let paused = {
        let mut snap = state.snapshot.lock().unwrap();
        snap.sync_repos(&cfg.repos);
        snap.poll_secs = cfg.poll_secs();
        snap.stale_after_secs = cfg.stale_secs();
        pacing
            .probes
            .retain(|(r, _)| snap.repos.iter().any(|e| e.repo == *r));
        // The PR poller was rate-limited on this account: hold off too.
        let shared_backoff = state.shared.as_ref().and_then(|s| s.budget().backoff(now));
        if let Some(until) = shared_backoff {
            pacing.not_before = Some(pacing.not_before.map_or(until, |t| t.max(until)));
        }
        pacing.not_before.is_some_and(|t| now < t)
    };
    // Due repos that one probe finds unchanged are measured again instead of
    // fetched. After a step that only probes, the pacing below runs as after
    // a fetch.
    let probed = if paused {
        Ok((0, Vec::new()))
    } else {
        skip_unchanged(app, &cfg, &schedule(pacing), now, &pacing.probes)
    };
    let (restated, limited) = match probed {
        Ok((restated, changed)) => {
            pacing.probes.extend(changed);
            (restated, None)
        }
        Err(e) => (0, Some(e)),
    };
    let due = {
        let mut snap = state.snapshot.lock().unwrap();
        // Rows refreshed by hand go first, and are always fetched in full.
        let due = (!paused && limited.is_none())
            .then(|| {
                snap.take_requested().or_else(|| {
                    snap.next_due(now, &schedule(pacing))
                        .map(|e| e.repo.clone())
                })
            })
            .flatten();
        snap.refreshing = due.is_some();
        snap.fetching = due.clone();
        due
    };
    let result = match (&due, limited) {
        // A rate-limited probe pauses polling as a rate-limited fetch does.
        (_, Some(e)) => Some(Err(e)),
        (Some(repo), None) => {
            emit_snapshot(app);
            let probe = pacing.probes.iter().find(|(r, _)| r == repo);
            let result = fetch_into_snapshot(app, &cfg, repo, probe.map(|(_, p)| p.clone()));
            // A failed fetch keeps the probe for its retry.
            if result.is_ok() {
                pacing.probes.retain(|(r, _)| r != repo);
            }
            Some(result)
        }
        // Only the probe was sent: the gap and the low-budget pause follow it.
        (None, None) => (restated > 0).then_some(Ok(())),
    };
    let acted = result.is_some();
    if let Some(result) = result {
        let now = Utc::now();
        let mut snap = state.snapshot.lock().unwrap();
        let (pause, error) = match result {
            Err(GhError::RateLimited(until)) => {
                pacing.strikes += 1;
                let backoff = (BACKOFF_MIN << (pacing.strikes - 1).min(8)).min(BACKOFF_MAX);
                let mut resume = now + chrono::Duration::seconds(backoff);
                if let Some(end) = rate_limit_end(&until, now) {
                    resume = resume.max(end);
                }
                // The PR poller shares the account: it should stop too.
                if let Err(e) = state
                    .shared
                    .as_ref()
                    .map_or(Ok(()), |s| s.note_backoff(resume))
                {
                    eprintln!("could not share the backoff: {e}");
                }
                let msg = format!("Rate limited by GitHub; pausing until {}", clock(resume));
                (resume - now, Some(msg))
            }
            Err(GhError::Unauthorized) => {
                let from = snap
                    .token
                    .as_ref()
                    .and_then(|t| t.source.clone())
                    .map_or(String::new(), |s| format!(" from {s}"));
                let msg = format!(
                    "GitHub rejected the token{from} (401): it may have expired or been revoked; replace it or unset it"
                );
                (chrono::Duration::seconds(cfg.poll_secs()), Some(msg))
            }
            Err(e @ GhError::NoToken) => (
                chrono::Duration::seconds(cfg.poll_secs()),
                Some(e.to_string()),
            ),
            _ => {
                pacing.strikes = 0;
                if snap.rate_limit_remaining.is_some_and(|r| r < BUDGET_FLOOR) {
                    let resume = now + chrono::Duration::seconds(LOW_BUDGET_PAUSE);
                    let msg = format!("GitHub API budget low; pausing until {}", clock(resume));
                    (resume - now, Some(msg))
                } else {
                    (chrono::Duration::seconds(REPO_GAP), None)
                }
            }
        };
        pacing.not_before = Some(now + pause);
        snap.refreshing = false;
        snap.fetching = None;
        // Keep a config error up until the file is fixed.
        if !snap
            .error
            .as_deref()
            .is_some_and(|e| e.starts_with("Config"))
        {
            snap.error = error;
        }
        if snap.next_due(now, &schedule(pacing)).is_none() {
            pacing.forced_since = None;
            if snap.repos.iter().all(|e| e.error.is_none()) && snap.error.is_none() {
                snap.last_full_refresh_at = Some(now);
            }
        }
        if let Some(cache) = &state.cache {
            if let Err(e) = cache.save(&snap) {
                eprintln!("could not save cache: {e}");
            }
        }
    }
    {
        let mut snap = state.snapshot.lock().unwrap();
        let next = snap
            .next_due_at(&schedule(pacing))
            .map(|t| t.max(Utc::now()))
            .map(|t| pacing.not_before.map_or(t, |p| t.max(p)));
        if snap.next_refresh_at == next && !acted {
            return;
        }
        snap.next_refresh_at = next;
    }
    emit_snapshot(app);
}

/// Applies the wakes that arrived together to the poll thread's pacing.
fn woken(
    pacing: &mut Pacing,
    last_manual: &mut Option<DateTime<Utc>>,
    wakes: &[Wake],
    now: DateTime<Utc>,
) {
    let all = wakes.contains(&Wake::All);
    let fresh = last_manual.is_none_or(|t| (now - t).num_seconds() >= MANUAL_DEBOUNCE);
    if all && fresh {
        *last_manual = Some(now);
        pacing.forced_since = Some(now);
    }
    // A manual refresh, of everything or of one row, skips the gap or a
    // token pause, but never a rate-limit backoff. A save skips neither. A
    // row's refresh counts even when it arrives with a Refresh All that came
    // too soon after the last one.
    let manual = (all && fresh) || wakes.contains(&Wake::Repo);
    if manual && pacing.strikes == 0 {
        pacing.not_before = None;
    }
}

fn spawn_poller(app: AppHandle, rx: mpsc::Receiver<Wake>) {
    std::thread::Builder::new()
        .name("craft-poller".into())
        .spawn(move || {
            let mut pacing = Pacing::default();
            let mut last_manual: Option<DateTime<Utc>> = None;
            loop {
                reload_config_if_changed(&app, false);
                step(&app, &mut pacing);
                // Staleness changes with the clock alone.
                update_tray(&app);
                flush_window_state(&app);
                let until_next = pacing
                    .not_before
                    .and_then(|t| (t - Utc::now()).to_std().ok())
                    .filter(|d| !d.is_zero())
                    .map_or(TICK, |d| d.min(TICK));
                match rx.recv_timeout(until_next) {
                    Ok(first) => {
                        let wakes: Vec<Wake> =
                            std::iter::once(first).chain(rx.try_iter()).collect();
                        woken(&mut pacing, &mut last_manual, &wakes, Utc::now());
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(TICK),
                }
            }
        })
        .expect("spawn poll thread");
}

// ───────────────────────────── window & tray ─────────────────────────────

fn open_external(target: &str) -> Result<(), String> {
    use std::process::Command;
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg(target);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", ""]).arg(target);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(target);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn show_window(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
    let _ = w.emit(EV_FOCUS, true);
}

/// Brings the window to front with its Settings view showing.
fn open_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        show_window(&w);
        let _ = w.emit(EV_SETTINGS, ());
    }
}

/// Tray click / global hotkey: hide if focused, otherwise bring to front on
/// the current desktop.
fn toggle_window(app: &AppHandle) {
    let Some(w) = app.get_webview_window(MAIN) else {
        // Only if recreating it failed earlier; try again.
        recreate_main_window(app);
        return;
    };
    if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
        let _ = w.hide();
    } else {
        show_window(&w);
    }
}

fn set_pinned(app: &AppHandle, on: bool) {
    let state = app.state::<AppState>();
    state.config.lock().unwrap().window.always_on_top = on;
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.set_always_on_top(on);
    }
    if let Some(items) = app.try_state::<TrayItems>() {
        let _ = items.always_on_top.set_checked(on);
    }
    let _ = app.emit(EV_META, meta(app));
}

fn apply_window_config(app: &AppHandle, cfg: &Config) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.set_always_on_top(cfg.window.always_on_top);
        let _ = w.set_visible_on_all_workspaces(cfg.tray.visible_on_all_workspaces);
        #[cfg(not(target_os = "macos"))]
        let _ = w.set_skip_taskbar(true);
    }
    if let Some(items) = app.try_state::<TrayItems>() {
        let _ = items.always_on_top.set_checked(cfg.window.always_on_top);
    }
    apply_shortcut(app, cfg);
}

fn apply_shortcut(app: &AppHandle, cfg: &Config) {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let accel = cfg.shortcuts.toggle_window.trim();
    if accel.is_empty() {
        return;
    }
    let result = gs.on_shortcut(accel, |app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            toggle_window(app);
        }
    });
    if let Err(e) = result {
        eprintln!("Could not register shortcut {accel:?}: {e}");
    }
}

/// "Craft Status — updated 14:05" or "… — STALE (updated 13:20)".
fn tray_tooltip(snap: &Snapshot, now: DateTime<Utc>) -> String {
    let when = snap
        .oldest_data_at()
        .map(|t| t.with_timezone(&Local).format("%H:%M").to_string());
    match (when, snap.is_stale(now)) {
        (None, _) => "Craft Status — no data yet".into(),
        (Some(w), true) => format!("Craft Status — STALE (data from {w})"),
        (Some(w), false) => format!("Craft Status — updated {w}"),
    }
}

fn update_tray(app: &AppHandle) {
    let mut tip = tray_tooltip(
        &app.state::<AppState>().snapshot.lock().unwrap(),
        Utc::now(),
    );
    let prs = app.state::<PrReview>().tray_line.lock().unwrap().clone();
    if !prs.is_empty() {
        tip = format!("{tip} · {prs}");
    }
    if let Some(tray) = app.tray_by_id(TRAY) {
        let _ = tray.set_tooltip(Some(tip));
    }
}

fn note_window_geometry(app: &AppHandle) {
    let Some(w) = app.get_webview_window(MAIN) else {
        return;
    };
    let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) else {
        return;
    };
    if size.width == 0 || size.height == 0 || !w.is_visible().unwrap_or(false) {
        return;
    }
    let state = app.state::<AppState>();
    *state.window_state.lock().unwrap() = Some(WindowState {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    });
    state.window_dirty.store(true, Ordering::Relaxed);
}

fn flush_window_state(app: &AppHandle) {
    let state = app.state::<AppState>();
    if !state.window_dirty.swap(false, Ordering::Relaxed) {
        return;
    }
    let saved = *state.window_state.lock().unwrap();
    if let Some(ws) = saved {
        if let Err(e) = ws.save() {
            eprintln!("could not save window state: {e}");
        }
    }
}

fn restore_window(app: &AppHandle, cfg: &Config) {
    let Some(w) = app.get_webview_window(MAIN) else {
        return;
    };
    let monitors: Vec<(i32, i32, u32, u32)> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            (
                m.position().x,
                m.position().y,
                m.size().width,
                m.size().height,
            )
        })
        .collect();
    if let Some(ws) = WindowState::load().filter(|ws| ws.visible_on(&monitors)) {
        let _ = w.set_size(tauri::PhysicalSize::new(ws.width, ws.height));
        let _ = w.set_position(tauri::PhysicalPosition::new(ws.x, ws.y));
        *app.state::<AppState>().window_state.lock().unwrap() = Some(ws);
    } else {
        let _ = w.set_size(LogicalSize::new(cfg.window.width, cfg.window.height));
        let _ = w.center();
    }
}

/// Watch for the half-size glitch (see `shrink`) shortly after the window
/// gains focus. It has to persist across two checks, so a Mission Control
/// thumbnail in passing never counts, and then the window is recreated: a
/// fresh WindowServer window starts without the stale scale, whatever left
/// it there.
fn schedule_shrink_check(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.shrink_check_pending.swap(true, Ordering::Relaxed) {
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("shrink-check".into())
        .spawn(move || {
            let confirmed = (0..2).all(|_| {
                std::thread::sleep(SHRINK_SETTLE);
                shrunk_now(&app)
            });
            if confirmed {
                let later = app.clone();
                let _ = app.run_on_main_thread(move || rebuild_main_window(&later));
            }
            app.state::<AppState>()
                .shrink_check_pending
                .store(false, Ordering::Relaxed);
        });
    if spawned.is_err() {
        state.shrink_check_pending.store(false, Ordering::Relaxed);
    }
}

/// `shrink::window_shrunk` on the main thread; false if it can't tell.
fn shrunk_now(app: &AppHandle) -> bool {
    let (tx, rx) = mpsc::channel();
    let handle = app.clone();
    let asked = app.run_on_main_thread(move || {
        let shrunk = handle
            .get_webview_window(MAIN)
            .is_some_and(|w| shrink::window_shrunk(&w));
        let _ = tx.send(shrunk);
    });
    asked.is_ok() && rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false)
}

/// Destroy the main window, remembering its (correct) AppKit geometry; the
/// `Destroyed` handler recreates it. Main thread.
fn rebuild_main_window(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Ok(mut last) = state.last_rebuild.lock() else {
        return;
    };
    let now = Instant::now();
    if !shrink::may_rebuild(*last, now) {
        return;
    }
    let Some(w) = app.get_webview_window(MAIN) else {
        return;
    };
    *last = Some(now);
    drop(last);
    eprintln!("main window is shown shrunk; recreating it");
    note_window_geometry(app);
    flush_window_state(app);
    state.rebuilding.store(true, Ordering::Relaxed);
    if let Err(e) = w.destroy() {
        eprintln!("could not destroy the shrunk window: {e}");
        state.rebuilding.store(false, Ordering::Relaxed);
    }
}

/// Build the main window afresh from tauri.conf.json, at the remembered
/// geometry. It shows itself once its UI is ready (`window_ready`). Main
/// thread.
fn recreate_main_window(app: &AppHandle) {
    let state = app.state::<AppState>();
    if app.get_webview_window(MAIN).is_none() {
        // Before building: the new UI may report ready at any point after.
        state.show_on_ready.store(true, Ordering::Relaxed);
        let built = app
            .config()
            .app
            .windows
            .iter()
            .find(|c| c.label == MAIN)
            .map(|c| WebviewWindowBuilder::from_config(app, c).and_then(|b| b.build()));
        match built {
            Some(Ok(_)) => {
                let cfg = state.config.lock().map(|c| c.clone()).unwrap_or_default();
                restore_window(app, &cfg);
                apply_window_config(app, &cfg);
            }
            Some(Err(e)) => eprintln!("could not recreate the main window: {e}"),
            None => eprintln!("no {MAIN:?} window in tauri.conf.json"),
        }
        if app.get_webview_window(MAIN).is_none() {
            state.show_on_ready.store(false, Ordering::Relaxed);
        }
    }
    state.rebuilding.store(false, Ordering::Relaxed);
}

fn build_tray(app: &tauri::App, cfg: &Config) -> tauri::Result<()> {
    let toggle = MenuItem::with_id(app, "toggle", "Show / Hide", true, None::<&str>)?;
    let refresh = MenuItem::with_id(app, "refresh", "Refresh Now", true, None::<&str>)?;
    let on_top = CheckMenuItem::with_id(
        app,
        "on_top",
        "Always on Top",
        true,
        cfg.window.always_on_top,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let open_cfg = MenuItem::with_id(app, "open_config", "Open Config File", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Craft Status", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &toggle,
            &refresh,
            &on_top,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &open_cfg,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    app.manage(TrayItems {
        always_on_top: on_top.clone(),
    });

    #[cfg(target_os = "macos")]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = app
        .default_window_icon()
        .cloned()
        .unwrap_or(tauri::image::Image::from_bytes(include_bytes!(
            "../icons/32x32.png"
        ))?);

    TrayIconBuilder::with_id(TRAY)
        .icon(icon)
        .icon_as_template(true)
        .tooltip("Craft Status")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle" => toggle_window(app),
            "refresh" => {
                wake_poller(&app.state::<AppState>(), Wake::All);
                pr::refresh_all(&app.state::<PrReview>());
            }
            "on_top" => {
                let checked = app
                    .try_state::<TrayItems>()
                    .and_then(|t| t.always_on_top.is_checked().ok())
                    .unwrap_or(false);
                set_pinned(app, checked);
            }
            "settings" => open_settings(app),
            "open_config" => {
                let _ = open_config();
            }
            "quit" => {
                flush_window_state(app);
                app.exit(0)
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    let config = Config::load_or_create().unwrap_or_else(|e| {
        eprintln!("Could not load ~/.craft_status_config.toml ({e}); using defaults");
        Config::default()
    });
    let cache = Cache::default_location().ok();
    let mut snapshot = cache.as_ref().and_then(Cache::load).unwrap_or_default();
    snapshot.sync_repos(&config.repos);
    snapshot.poll_secs = config.poll_secs();
    snapshot.stale_after_secs = config.stale_secs();
    let (pr_review, pr_threads) = pr::init(&config, &snapshot);

    let (tx, rx) = mpsc::channel();
    let state = AppState {
        config: Mutex::new(config),
        config_mtime: Mutex::new(config_mtime()),
        snapshot: Mutex::new(snapshot),
        cache,
        shared: SharedCache::default_location().ok(),
        refresh_tx: Mutex::new(Some(tx)),
        window_state: Mutex::new(None),
        window_dirty: AtomicBool::new(false),
        rebuilding: AtomicBool::new(false),
        show_on_ready: AtomicBool::new(false),
        shrink_check_pending: AtomicBool::new(false),
        last_rebuild: Mutex::new(None),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(state)
        .manage(pr_review)
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            get_meta,
            refresh_now,
            refresh_repo,
            open_url,
            open_config,
            get_settings,
            save_settings,
            set_always_on_top,
            window_ready,
            hide_window,
            log,
            quit,
            pr::get_pr_overview,
            pr::get_pr_repo,
            pr::get_pr_queue,
            pr::get_pr,
            pr::refresh_prs,
            pr::refresh_pr_repo,
            pr::refresh_pr,
            pr::analyze_pr,
        ])
        .setup(move |app| {
            let cfg = app.state::<AppState>().config.lock().unwrap().clone();

            #[cfg(target_os = "macos")]
            if cfg.tray.hide_dock_icon {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            restore_window(app.handle(), &cfg);
            build_tray(app, &cfg)?;
            apply_window_config(app.handle(), &cfg);
            update_tray(app.handle());
            spawn_poller(app.handle().clone(), rx);
            pr::spawn(app.handle().clone(), pr_threads);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let close_to_tray = window
                    .state::<AppState>()
                    .config
                    .lock()
                    .unwrap()
                    .tray
                    .close_to_tray;
                flush_window_state(window.app_handle());
                if close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            tauri::WindowEvent::Focused(focused) => {
                let _ = window.emit(EV_FOCUS, *focused);
                if *focused && window.label() == MAIN {
                    schedule_shrink_check(window.app_handle());
                }
            }
            tauri::WindowEvent::Destroyed if window.label() == MAIN => {
                let app = window.app_handle().clone();
                if app.state::<AppState>().rebuilding.load(Ordering::Relaxed) {
                    // Not from inside this event, nor queued onto the main
                    // thread: a webview built there never loads its page.
                    // From another thread, Tauri builds it on the event loop.
                    let later = app.clone();
                    let spawned = std::thread::Builder::new()
                        .name("recreate-window".into())
                        .spawn(move || recreate_main_window(&later));
                    if spawned.is_err() {
                        app.state::<AppState>()
                            .rebuilding
                            .store(false, Ordering::Relaxed);
                    }
                }
            }
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                note_window_geometry(window.app_handle())
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while running Craft Status")
        .run(|app, event| {
            // Destroying the only window asks to exit (code None); a
            // window rebuild must survive that. Quit (code Some) still exits.
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                if app.state::<AppState>().rebuilding.load(Ordering::Relaxed) {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration as CDuration;
    use craft_core::{MainRun, MainWorkflow};

    fn snap_with(ages_mins: &[i64], now: DateTime<Utc>) -> Snapshot {
        let mut s = Snapshot {
            stale_after_secs: 15 * 60,
            ..Default::default()
        };
        let names: Vec<String> = (0..ages_mins.len()).map(|i| format!("o/r{i}")).collect();
        s.sync_repos(&names);
        for (e, m) in s.repos.iter_mut().zip(ages_mins) {
            e.fetched_at = Some(now - CDuration::minutes(*m));
        }
        s
    }

    /// A raw cache whose last fetch, at `fetched_at`, was taken after `probe`.
    fn raw_fetched(fetched_at: DateTime<Utc>, probe: &Probe) -> RawActivity {
        RawActivity {
            covers_from: Some(fetched_at - CDuration::days(7)),
            fetched_at: Some(fetched_at),
            full_at: Some(fetched_at),
            last: Some(craft_github::LastFetch {
                at: fetched_at,
                probe: Some(probe.clone()),
                main: serde_json::json!({"repository": {
                    "openPrs": {"totalCount": 4}, "defaultBranchRef": null}}),
                releases: vec![],
                since_build: None,
                contributors: vec![],
            }),
            ..Default::default()
        }
    }

    /// A shared PR ledger walked at `walked_at`, reaching back a year.
    fn walked_ledger(walked_at: DateTime<Utc>) -> PrLedger {
        PrLedger {
            walked_at: Some(walked_at),
            covers_from: Some(walked_at - CDuration::days(365)),
            ..Default::default()
        }
    }

    fn probe(head: &str) -> Probe {
        Probe {
            head_oid: Some(head.into()),
            ..Default::default()
        }
    }

    #[test]
    fn three_due_repos_with_one_changed_cost_one_probe_and_one_fetch() {
        let now = Utc::now();
        let schedule = Schedule {
            refresh_secs: 30 * 60,
            retry_secs: REPO_RETRY,
            forced_since: None,
        };
        let mut snap = snap_with(&[40, 50, 60], now);
        for e in &mut snap.repos {
            e.stats = Some(
                craft_github::restat(&raw_fetched(now, &probe("h")), &walked_ledger(now), now)
                    .unwrap(),
            );
        }
        let due = snap.skip_candidates(now, &schedule);
        assert_eq!(due, ["o/r0", "o/r1", "o/r2"]);
        // One probe query names all three.
        let query = craft_github::probe_query(due.len());
        assert!(query.contains("r2: repository(") && !query.contains("r3:"));
        let fetched_at = |m| now - CDuration::minutes(m);
        let probed_at = now + CDuration::seconds(1);
        // A repo fetched `mins` ago at head `before`, and now at head `head`.
        let check = |repo: &str, mins, before: &str, head: &str| {
            let raw = raw_fetched(fetched_at(mins), &probe(before));
            (
                repo.to_string(),
                raw,
                walked_ledger(fetched_at(mins)),
                Some(probe(head)),
            )
        };
        let checks = vec![
            check("o/r0", 40, "a", "a"),
            // r1 has a new head since its last fetch.
            check("o/r1", 50, "b", "b2"),
            check("o/r2", 60, "c", "c"),
        ];
        let (restated, left) = restat_unchanged(&mut snap, checks, probed_at);
        assert_eq!(restated, ["o/r0", "o/r2"]);
        assert_eq!(
            left,
            [("o/r1".to_string(), probe("b2"))],
            "the fetch keeps the changed repo's probe"
        );
        for (i, mins) in [(0, 40), (2, 60)] {
            let e = &snap.repos[i];
            assert_eq!(
                e.fetched_at,
                Some(fetched_at(mins)),
                "a check is not a fetch"
            );
            assert_eq!(e.checked_at, Some(probed_at));
            assert_eq!(e.stats.as_ref().map(|s| s.open_prs), Some(4));
        }
        assert_eq!(snap.repos[1].checked_at, None);
        // Only the changed repo is left to fetch, and its probe waits for
        // that fetch: the next step doesn't probe it again.
        let left_due = snap.skip_candidates(probed_at, &schedule);
        assert_eq!(left_due, ["o/r1"]);
        assert!(unprobed(left_due, &left).is_empty());
        assert_eq!(
            snap.next_due(probed_at, &schedule).map(|e| e.repo.as_str()),
            Some("o/r1")
        );
    }

    #[test]
    fn unchanged_repos_are_measured_at_the_probe_time() {
        let now = Utc::now();
        let mut snap = snap_with(&[40], now);
        let fetched_at = now - CDuration::minutes(40);
        let raw = raw_fetched(fetched_at, &probe("a"));
        // Opened 3 h 55 min before the probe: inside the 4-hour window then,
        // outside it ten minutes later.
        let mut ledger = walked_ledger(fetched_at);
        ledger.prs.insert(
            7,
            craft_core::LedgerPr {
                created_at: Some(now - CDuration::minutes(3 * 60 + 55)),
                ..Default::default()
            },
        );
        let checks = vec![("o/r0".into(), raw.clone(), ledger.clone(), Some(probe("a")))];
        let (restated, _) = restat_unchanged(&mut snap, checks, now);
        assert_eq!(restated, ["o/r0"]);
        let stats = snap.repos[0].stats.clone().unwrap();
        assert_eq!(stats.recent["4h"].prs_opened, 1);
        assert_eq!(Some(stats), craft_github::restat(&raw, &ledger, now));
        let later = craft_github::restat(&raw, &ledger, now + CDuration::minutes(10)).unwrap();
        assert_eq!(later.recent["4h"].prs_opened, 0);
        // Without a probe there is nothing to compare: the repo is fetched.
        let checks = vec![("o/r0".into(), raw, ledger, None)];
        let (restated, left) = restat_unchanged(&mut snap, checks, now);
        assert!(restated.is_empty() && left.is_empty());
    }

    #[test]
    fn a_skipped_repo_shows_the_fetch_its_stats_come_from() {
        let now = Utc::now();
        // The snapshot shows a fetch 40 minutes ago, but the raw cache holds
        // a fetch 10 minutes ago, as when the snapshot's save failed.
        let mut snap = snap_with(&[40], now);
        let newer = now - CDuration::minutes(10);
        let raw = raw_fetched(newer, &probe("a"));
        let checks = vec![("o/r0".into(), raw, walked_ledger(newer), Some(probe("a")))];
        let (restated, _) = restat_unchanged(&mut snap, checks, now);
        assert_eq!(restated, ["o/r0"]);
        assert_eq!(snap.repos[0].fetched_at, Some(newer));
        // An older raw cache leaves the snapshot's later fetch time.
        let mut snap = snap_with(&[5], now);
        let older = now - CDuration::minutes(30);
        let raw = raw_fetched(older, &probe("a"));
        let checks = vec![("o/r0".into(), raw, walked_ledger(older), Some(probe("a")))];
        let (restated, _) = restat_unchanged(&mut snap, checks, now);
        assert_eq!(restated, ["o/r0"]);
        assert_eq!(snap.repos[0].fetched_at, Some(now - CDuration::minutes(5)));
    }

    #[test]
    fn a_skipped_repo_keeps_its_pr_counts() {
        let now = Utc::now();
        let mut snap = snap_with(&[40], now);
        let fetched_at = now - CDuration::minutes(40);
        let raw = raw_fetched(fetched_at, &probe("a"));
        // The shared ledger the fetch read: two PRs opened in the last hour,
        // one merged two days ago.
        let pr = |opened: i64, merged: Option<i64>| craft_core::LedgerPr {
            state: if merged.is_some() { "MERGED" } else { "OPEN" }.into(),
            created_at: Some(now - CDuration::minutes(opened)),
            merged_at: merged.map(|m| now - CDuration::minutes(m)),
            ..Default::default()
        };
        let mut ledger = walked_ledger(fetched_at);
        ledger.prs.insert(1, pr(20, None));
        ledger.prs.insert(2, pr(50, None));
        ledger.prs.insert(3, pr(4 * 24 * 60, Some(2 * 24 * 60)));
        let checks = vec![("o/r0".into(), raw.clone(), ledger, Some(probe("a")))];
        let (restated, _) = restat_unchanged(&mut snap, checks, now);
        assert_eq!(restated, ["o/r0"]);
        let stats = snap.repos[0].stats.clone().unwrap();
        assert_eq!(stats.recent["1h"].prs_opened, 2);
        assert_eq!(stats.recent["7d"].prs_opened, 3);
        assert_eq!(stats.recent["7d"].prs_merged, 1);
        assert_eq!(stats.recent["4h"].prs_merged, 0);
        // Without its ledger the repo is fetched, and keeps the counts it has.
        let checks = vec![("o/r0".into(), raw, PrLedger::default(), Some(probe("a")))];
        let (restated, left) = restat_unchanged(&mut snap, checks, now + CDuration::minutes(1));
        assert!(restated.is_empty());
        assert_eq!(left, [("o/r0".to_string(), probe("a"))]);
        assert_eq!(
            snap.repos[0].stats.as_ref().unwrap().recent["7d"].prs_opened,
            3
        );
    }

    #[test]
    fn rate_limits_end_when_github_says() {
        let now = "2026-10-18T04:20:00Z".parse::<DateTime<Utc>>().unwrap();
        let at = rate_limit_end("2026-10-18T04:58:36.4+00:00", now).unwrap();
        assert_eq!(at.to_rfc3339(), "2026-10-18T04:58:36.400+00:00");
        let hour = rate_limit_end("the top of the hour", now).unwrap();
        assert_eq!(hour.to_rfc3339(), "2026-10-18T05:00:00+00:00");
        assert!(rate_limit_end("later", now).is_none());
    }

    #[test]
    fn a_save_wakes_the_poller_without_a_refresh() {
        let now = "2026-10-18T04:20:00Z".parse::<DateTime<Utc>>().unwrap();
        let gap = now + CDuration::seconds(REPO_GAP);
        let paced = || Pacing {
            not_before: Some(gap),
            ..Pacing::default()
        };
        let mut last_manual = None;

        let mut pacing = paced();
        woken(&mut pacing, &mut last_manual, &[Wake::Saved], now);
        assert_eq!(pacing.not_before, Some(gap), "the gap stays");
        assert_eq!(pacing.forced_since, None, "nothing is refetched");
        assert_eq!(last_manual, None, "and it is not a manual refresh");

        let mut pacing = paced();
        woken(
            &mut pacing,
            &mut last_manual,
            &[Wake::Saved, Wake::Repo],
            now,
        );
        assert_eq!(pacing.not_before, None, "a row refresh still skips the gap");
        assert_eq!(pacing.forced_since, None);

        let mut pacing = paced();
        woken(
            &mut pacing,
            &mut last_manual,
            &[Wake::Saved, Wake::All],
            now,
        );
        assert_eq!(
            (pacing.not_before, pacing.forced_since, last_manual),
            (None, Some(now), Some(now)),
            "a refresh still refreshes everything"
        );
    }

    #[test]
    fn a_row_refresh_skips_the_gap_beside_a_refresh_all_that_came_too_soon() {
        let now = "2026-10-18T04:20:00Z".parse::<DateTime<Utc>>().unwrap();
        let gap = now + CDuration::seconds(REPO_GAP);
        let mut last_manual = Some(now);
        let mut pacing = Pacing {
            not_before: Some(gap),
            ..Pacing::default()
        };
        woken(
            &mut pacing,
            &mut last_manual,
            &[Wake::All, Wake::Repo],
            now + CDuration::seconds(1),
        );
        assert_eq!(pacing.not_before, None, "the row refresh skips the gap");
        assert_eq!(
            pacing.forced_since, None,
            "the early Refresh All refetches nothing"
        );
        assert_eq!(last_manual, Some(now));
    }

    #[test]
    fn a_save_reloads_the_config_when_its_time_did_not_change() {
        let t = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_790_000_000);
        let later = t + std::time::Duration::from_secs(1);
        assert!(!needs_reload(Some(t), Some(t), false), "the poll skips it");
        assert!(needs_reload(Some(t), Some(t), true), "a save reads it");
        assert!(needs_reload(Some(t), Some(later), false));
        assert!(needs_reload(Some(t), None, false), "the file went away");
    }

    #[test]
    fn a_failed_config_read_is_tried_again_at_the_same_time() {
        let t = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_790_000_000);
        let mut seen = None;
        let broken = read_if_changed(&mut seen, Some(t), false, || Err::<(), _>("parse error"));
        assert_eq!(broken, Some(Err("parse error")));
        assert_eq!(seen, None, "a failed read does not record the time");
        let fixed = read_if_changed(&mut seen, Some(t), false, || Ok::<_, &str>(()));
        assert_eq!(fixed, Some(Ok(())), "the next poll reads the repaired file");
        assert_eq!(seen, Some(t));
        let skipped = read_if_changed(&mut seen, Some(t), false, || Ok::<_, &str>(()));
        assert_eq!(skipped, None, "a good read is not repeated");
    }

    #[test]
    fn a_save_keeps_the_pin_unless_the_view_changed_it() {
        let pin = |on: bool| {
            let mut c = Config::default();
            c.window.always_on_top = on;
            c
        };
        // The window was pinned from the toolbar, and the view left it as is.
        assert!(pinned_after_save(&pin(true), &pin(true), true));
        assert!(
            !pinned_after_save(&pin(true), &pin(true), false),
            "unpinned since"
        );
        assert!(
            !pinned_after_save(&pin(false), &pin(true), true),
            "unchecked in the view"
        );
        assert!(
            pinned_after_save(&pin(true), &pin(false), false),
            "checked in the view"
        );
    }

    #[test]
    fn a_save_keeps_the_file_token_and_checks_the_shortcut() {
        let dir = std::env::temp_dir().join(format!("craft-app-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        let with = |token: &str, accel: &str| Config {
            github_token: token.into(),
            shortcuts: craft_core::config::Shortcuts {
                toggle_window: accel.into(),
            },
            ..Config::default()
        };
        let base = Config::default();
        // No file yet: nothing to keep.
        assert_eq!(
            prepare_save(with("", ""), &base, true, &path)
                .unwrap()
                .github_token,
            ""
        );
        std::fs::write(&path, "github_token = \"secret\"\n").unwrap();
        let kept = prepare_save(with("", " CmdOrCtrl+Shift+K "), &base, true, &path).unwrap();
        assert_eq!(kept.github_token, "secret");
        assert_eq!(kept.shortcuts.toggle_window, "CmdOrCtrl+Shift+K");
        let replaced = prepare_save(with("new", ""), &base, false, &path).unwrap();
        assert_eq!(replaced.github_token, "new");
        let cleared = prepare_save(with("", ""), &base, false, &path).unwrap();
        assert_eq!(cleared.github_token, "");
        let err = prepare_save(with("", "Ctrl+Nope"), &base, true, &path).unwrap_err();
        assert!(err.starts_with("shortcuts.toggle_window: "), "{err}");
        // A file that does not load must not lose its token to a save.
        std::fs::write(&path, "github_token = \"secret\"\npoll_minutes = \"x\"\n").unwrap();
        assert!(prepare_save(with("", ""), &base, true, &path).is_err());
        // A save would write the file and then fail to apply it.
        std::fs::write(&path, "[pr_review]\npoll_minutes = \"x\"\n").unwrap();
        let err = prepare_save(with("", ""), &base, true, &path).unwrap_err();
        assert!(err.contains("poll_minutes"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_save_keeps_file_edits_made_after_settings_opened() {
        let dir = std::env::temp_dir().join(format!("craft-app-rebase-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        // Settings opened on the default stale threshold; the file was then
        // edited to 90 minutes.
        let base = Config::default();
        std::fs::write(&path, "stale_minutes = 90\n").unwrap();
        let mut edits = base.clone();
        edits.window.opacity = 0.8;
        let saved = prepare_save(edits, &base, true, &path).unwrap();
        assert_eq!((saved.stale_minutes, saved.window.opacity), (90.0, 0.8));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn optional_requests_wait_while_the_budget_is_low() {
        assert!(!optional_requests_allowed(Some(OPTIONAL_FLOOR - 1)));
        assert!(!optional_requests_allowed(Some(0)));
        assert!(optional_requests_allowed(Some(OPTIONAL_FLOOR)));
        assert!(optional_requests_allowed(None), "GitHub sent no count");
    }

    #[test]
    fn only_github_links_open() {
        assert!(open_url("https://evil.example/x".into()).is_err());
        assert!(open_url("file:///etc/passwd".into()).is_err());
        assert!(open_url("https://github.com.evil.example/x".into()).is_err());
    }

    #[test]
    fn a_rate_limit_or_rejected_token_on_the_ci_read_reaches_the_poller() {
        assert!(matches!(
            main_ci_poll_error(&Err(GhError::RateLimited("later".into()))),
            Some(GhError::RateLimited(until)) if until == "later"
        ));
        assert!(matches!(
            main_ci_poll_error(&Err(GhError::Unauthorized)),
            Some(GhError::Unauthorized)
        ));
        assert!(main_ci_poll_error(&Err(GhError::Http(403, "forbidden".into()))).is_none());
        assert!(main_ci_poll_error(&Err(GhError::NotFound)).is_none());
        assert!(main_ci_poll_error(&Ok(None)).is_none());
    }

    #[test]
    fn a_poll_that_fails_still_drops_expired_main_ci_results() {
        let now = "2026-10-18T04:20:00Z".parse::<DateTime<Utc>>().unwrap();
        let ran = |id: u64, days: i64| MainWorkflow {
            workflow_id: id,
            runs: vec![MainRun {
                at: Some(now - CDuration::days(days)),
                ..Default::default()
            }],
            ..Default::default()
        };
        let mut entry = RepoEntry {
            repo: "o/r".into(),
            main_ci: Some(MainCi {
                workflows: vec![ran(1, 29), ran(2, 31)],
                ..Default::default()
            }),
            ..Default::default()
        };
        note_poll_attempt(&mut entry, now);
        assert_eq!(entry.last_attempt_at, Some(now));
        let kept = entry.main_ci.as_ref().map(|c| {
            c.workflows
                .iter()
                .map(|w| w.workflow_id)
                .collect::<Vec<_>>()
        });
        assert_eq!(kept, Some(vec![1]));
    }

    #[test]
    fn main_ci_keeps_its_result_and_error_for_the_default_branch_only() {
        let on = |branch: &str| MainCi {
            branch: branch.into(),
            ..Default::default()
        };
        let mut entry = RepoEntry {
            repo: "o/r".into(),
            ..Default::default()
        };
        let now = "2026-10-18T04:20:00Z".parse::<DateTime<Utc>>().unwrap();
        let forbidden = || Some(Err(GhError::Http(403, "forbidden".into())));
        let (main, trunk) = (Some("main"), Some("trunk"));
        store_main_ci(&mut entry, Some(Ok(Some(on("main")))), main, main, now);
        assert_eq!(entry.main_ci, Some(on("main")));
        store_main_ci(&mut entry, forbidden(), main, main, now);
        assert_eq!(
            entry.main_ci,
            Some(on("main")),
            "a failed read keeps the result"
        );
        assert!(entry
            .main_ci_error
            .as_deref()
            .is_some_and(|e| e.contains("403")));
        store_main_ci(&mut entry, None, main, main, now);
        assert!(
            entry.main_ci_error.is_some(),
            "a skipped read keeps the error"
        );
        store_main_ci(&mut entry, Some(Ok(Some(on("main")))), main, main, now);
        assert_eq!(entry.main_ci_error, None, "a read clears the error");
        store_main_ci(&mut entry, forbidden(), None, main, now);
        assert_eq!(
            entry.main_ci,
            Some(on("main")),
            "a result for the default branch stays without the raw cache's branch"
        );
        store_main_ci(&mut entry, None, main, trunk, now);
        assert_eq!(
            entry.main_ci, None,
            "a result for another branch is dropped"
        );
        store_main_ci(&mut entry, forbidden(), trunk, trunk, now);
        store_main_ci(&mut entry, None, trunk, main, now);
        assert_eq!(
            entry.main_ci_error, None,
            "an error from another branch is dropped"
        );
        store_main_ci(&mut entry, Some(Ok(Some(on("main")))), main, main, now);
        store_main_ci(&mut entry, Some(Err(GhError::NotFound)), main, None, now);
        assert_eq!(
            entry.main_ci, None,
            "a repo without a default branch keeps no result"
        );
        assert!(entry.main_ci_error.is_some());
        store_main_ci(&mut entry, forbidden(), main, main, now);
        store_main_ci(&mut entry, None, None, trunk, now);
        assert_eq!(
            entry.main_ci_error, None,
            "an error is dropped when the raw cache's branch is unknown and differs"
        );

        let ran = |id: u64, days: i64| MainWorkflow {
            workflow_id: id,
            runs: vec![MainRun {
                at: Some(now - CDuration::days(days)),
                ..Default::default()
            }],
            ..Default::default()
        };
        let held = MainCi {
            workflows: vec![ran(1, 29), ran(2, 31)],
            ..on("main")
        };
        store_main_ci(
            &mut entry,
            Some(Ok(Some(held))),
            main,
            main,
            now - CDuration::days(5),
        );
        assert_eq!(entry.main_ci.as_ref().map(|c| c.workflows.len()), Some(2));
        store_main_ci(&mut entry, None, main, main, now);
        let kept = entry.main_ci.as_ref().map(|c| {
            c.workflows
                .iter()
                .map(|w| w.workflow_id)
                .collect::<Vec<_>>()
        });
        assert_eq!(
            kept,
            Some(vec![1]),
            "a skipped read drops results older than 30 days"
        );
        store_main_ci(
            &mut entry,
            forbidden(),
            main,
            main,
            now + CDuration::days(2),
        );
        assert_eq!(
            entry.main_ci.as_ref().map(|c| c.workflows.len()),
            Some(0),
            "and so does a failed read"
        );
    }

    #[test]
    fn tooltip_reports_staleness() {
        let now = Utc::now();
        assert!(tray_tooltip(&Snapshot::default(), now).contains("no data"));
        assert!(tray_tooltip(&snap_with(&[1], now), now).contains("updated"));
        assert!(tray_tooltip(&snap_with(&[1, 30], now), now).contains("STALE"));
    }

    #[test]
    fn parity_documents_are_downloaded_only_when_one_changed() {
        use craft_core::parity::{read, Input, PARITY_DOC, ROADMAP};
        use std::collections::BTreeMap;
        let files = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs
                .iter()
                .map(|(p, o)| (p.to_string(), o.to_string()))
                .collect()
        };
        let docs = files(&[(ROADMAP, "a1"), (PARITY_DOC, "b1")]);
        let held = read(&[
            Input {
                path: ROADMAP,
                oid: "a1",
                text: "## Headline numbers\n| | Value |\n|---|---|\n| Feature breadth | 50% |\n",
            },
            Input {
                path: PARITY_DOC,
                oid: "b1",
                text: "# Parity\n",
            },
        ]);
        let plenty = Some(OPTIONAL_FLOOR);
        let low = Some(OPTIONAL_FLOOR - 1);
        assert_eq!(parity_step(&docs, Some(&held), plenty), ParityStep::Keep);
        assert_eq!(parity_step(&docs, Some(&held), low), ParityStep::Keep);
        let changed = files(&[(ROADMAP, "a2"), (PARITY_DOC, "b1")]);
        assert_eq!(parity_step(&changed, Some(&held), plenty), ParityStep::Read);
        assert_eq!(
            parity_step(&changed, Some(&held), None),
            ParityStep::Read,
            "GitHub sent no count"
        );
        assert_eq!(parity_step(&changed, Some(&held), low), ParityStep::Wait);
        assert_eq!(parity_step(&docs, None, plenty), ParityStep::Read);
        assert_eq!(parity_step(&docs, None, Some(0)), ParityStep::Wait);
        // Without documents there is nothing to download, whatever the budget.
        let none = BTreeMap::new();
        assert_eq!(parity_step(&none, None, Some(0)), ParityStep::Read);
        assert_eq!(
            parity_step(&none, Some(&read(&[])), Some(0)),
            ParityStep::Keep
        );
        assert_eq!(parity_step(&none, Some(&held), Some(0)), ParityStep::Read);
    }

    #[test]
    fn a_rate_limited_parity_request_ends_the_fetch_rate_limited() {
        let limited = Some(Err(GhError::RateLimited("the top of the hour".into())));
        assert_eq!(
            parity_rate_limit(&limited).as_deref(),
            Some("the top of the hour")
        );
        assert_eq!(parity_rate_limit(&Some(Err(GhError::NotFound))), None);
        assert_eq!(
            parity_rate_limit(&Some(Ok(craft_core::Parity::default()))),
            None
        );
        assert_eq!(parity_rate_limit(&None), None);

        let until = || Some("the top of the hour".to_string());
        for left in [Some(4_000), None] {
            assert!(matches!(
                with_parity_limit(Ok(left), until()),
                Err(GhError::RateLimited(t)) if t == "the top of the hour"
            ));
            assert!(matches!(with_parity_limit(Ok(left), None), Ok(l) if l == left));
        }
        assert!(matches!(
            with_parity_limit(Err(GhError::Unauthorized), until()),
            Err(GhError::Unauthorized)
        ));
        assert!(matches!(
            with_parity_limit(Err(GhError::RateLimited("noon".into())), until()),
            Err(GhError::RateLimited(t)) if t == "noon"
        ));
        assert!(matches!(
            with_parity_limit(Err(GhError::Http(502, "bad gateway".into())), None),
            Err(GhError::Http(502, _))
        ));
    }
}
