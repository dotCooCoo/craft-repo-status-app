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
//!
//! A second thread, the People thread ([`spawn_people`]), keeps the pull
//! request records behind the People tab up to date. After each repository
//! fetch the poll thread hands it a job ([`PeopleWork`]) and goes on. Its
//! requests are background requests at the [`Gate`]: they wait while the
//! poll thread fetches a repository, so they go out in the gaps between
//! fetches. A rate limit on one of them pauses the poll thread's fetches as
//! its own would. People data never goes into the [`Snapshot`]; the window
//! reads it with [`get_people`], [`person_detail`] and [`repo_detail`].

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Local, Timelike, Utc};
use craft_core::config::TableHeadings;
use craft_core::people::ledger::Ledger;
use craft_core::people::rank::{direct, Direct, PersonDetail, Rankings, RepoPeople};
use craft_core::people::record::PrCache;
use craft_core::people::roster::{self, RosterRow};
use craft_core::people::track;
use craft_core::people::view::{assemble, PeopleView};
use craft_core::people::{viewer, Directory};
use craft_core::{
    Cache, Config, MainCi, PrLedger, RepoEntry, Schedule, SharedCache, Snapshot, TokenStatus,
    WindowState,
};
use craft_github::gate::PollSession;
use craft_github::prs::{download_roster, PrEvent, PrInput, Seen, RUN_REQUESTS};
use craft_github::{
    can_skip, resolve_token, restat, Budget, Error as GhError, Gate, GitHub, Probe, RawActivity,
};
use serde::Serialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, RunEvent, State, WebviewWindow, WebviewWindowBuilder,
    Wry,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use pr::PrReview;

mod added;
mod pr;
mod shrink;

const MAIN: &str = "main";
const TRAY: &str = "main";
const EV_SNAPSHOT: &str = "craft:snapshot";
const EV_FOCUS: &str = "craft:focus";
const EV_META: &str = "craft:meta";
/// Tells the window to show its Settings view.
const EV_SETTINGS: &str = "craft:settings";
/// Carries the People tab's view after each update.
const EV_PEOPLE: &str = "craft:people";
/// Held while a Settings save, Keep or Hide reads, writes and reloads the
/// config file, so that two of them never write it at the same time.
static CONFIG_WRITE: Mutex<()> = Mutex::new(());

/// Runs `write`, which reads, writes and reloads the config file, while no
/// other such write runs ([`CONFIG_WRITE`]).
fn write_config<T>(write: impl FnOnce() -> T) -> T {
    let _held = CONFIG_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    write()
}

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
    /// The People tab's view; `None` until the records are read.
    people: Mutex<Option<Arc<PeopleView>>>,
    /// The credits and events behind the rankings, for the carets' tables.
    rankings: Mutex<Option<Arc<Rankings>>>,
    /// This cache stores one filtered People view and its rankings.
    scoped_people: Mutex<Option<ScopedPeople>>,
    /// Keeps the People thread's requests out of the poll thread's fetches.
    gate: Arc<Gate>,
    /// The People thread's jobs.
    people_work: Arc<PeopleWork>,
    /// The main window is being destroyed to be recreated (see `shrink`);
    /// the app must not exit for want of windows meanwhile.
    rebuilding: AtomicBool,
    /// Show the recreated window once its UI is ready, even if
    /// `start_hidden`.
    show_on_ready: AtomicBool,
    shrink_check_pending: AtomicBool,
    last_rebuild: Mutex<Option<Instant>>,
}

#[derive(Clone)]
struct ScopedPeople {
    source: Arc<PeopleView>,
    repos: Vec<String>,
    view: Arc<PeopleView>,
    rankings: Arc<Rankings>,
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

/// The People tab's view, or `null` before the records are read.
/// `repos` limits the view to the requested watched repositories when it is present.
#[tauri::command(async)]
fn get_people(
    app: AppHandle,
    state: State<AppState>,
    repos: Option<Vec<String>>,
) -> Option<PeopleView> {
    if let Some(repos) = repos {
        return read_scoped_people(&app, &repos).map(|scope| scope.view.as_ref().clone());
    }
    state.people.lock().unwrap().as_deref().cloned()
}

/// Where `login`'s work went in window `window`: by repository, area, type
/// and directory, in `repo` alone when it is given; `null` before the
/// records are read.
/// `repos` limits combined figures to the requested watched repositories.
#[tauri::command(async)]
fn person_detail(
    app: AppHandle,
    state: State<AppState>,
    login: String,
    window: String,
    repo: Option<String>,
    repos: Option<Vec<String>>,
) -> Option<PersonDetail> {
    if let Some(repos) = repos {
        return Some(read_scoped_people(&app, &repos)?.rankings.person(
            &login,
            &window,
            repo.as_deref(),
        ));
    }
    let rankings = state.rankings.lock().unwrap().clone()?;
    Some(rankings.person(&login, &window, repo.as_deref()))
}

/// Each person's figures in `repo` for window `window`; `null` before the
/// records are read.
#[tauri::command]
fn repo_detail(state: State<AppState>, repo: String, window: String) -> Option<RepoPeople> {
    let rankings = state.rankings.lock().unwrap().clone()?;
    Some(rankings.repo(&repo, &window))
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
    if !is_github_link(&url) {
        return Err(format!("refusing to open {url:?}"));
    }
    open_external(&url)
}

/// A `https://github.com/` URL whose path, query and fragment use only the
/// characters RFC 3986 allows there, with at most one `#` and each `%`
/// starting a percent-encoded byte.
fn is_github_link(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://github.com/") else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.iter().filter(|&&c| c == b'#').count() > 1 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, &c)| match c {
        b'%' => bytes
            .get(i + 1..i + 3)
            .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit)),
        b'-' | b'.' | b'_' | b'~' | b':' | b'/' | b'?' | b'#' | b'@' => true,
        b'!' | b'$' | b'&' | b'\'' | b'(' | b')' | b'*' | b'+' | b',' | b';' | b'=' => true,
        _ => c.is_ascii_alphanumeric(),
    })
}

#[cfg(test)]
mod link_tests {
    use super::{is_github_link, open_url};

    #[test]
    fn opens_only_well_formed_github_links() {
        assert!(is_github_link("https://github.com/o/app/pulls"));
        assert!(is_github_link(
            "https://github.com/o/app/blob/HEAD/docs/parity.md?plain=1#L12"
        ));
        assert!(is_github_link(
            "https://github.com/o/app/blob/HEAD/docs/a%20b.md#colour--fills"
        ));
        assert!(is_github_link(
            "https://github.com/o/app/compare/v1.0...HEAD"
        ));
        assert!(is_github_link(
            "https://github.com/o/app/pulls?q=is%3Aopen&page=2#top?x"
        ));
        assert!(!is_github_link("https://example.com/o/app"));
        assert!(!is_github_link("https://github.com.example.com/o"));
        assert!(!is_github_link("https://github.com.evil.example/o"));
        assert!(!is_github_link("http://github.com/o/app"));
        assert!(!is_github_link("https://github.com/o/[app]"));
        for bad in [
            "|", "^", "<", ">", "\"", "`", "\\", "{", "}", " ", "\t", "\n", "%", "%2", "%zz", "é",
            "[", "]", "#",
        ] {
            let url = format!("https://github.com/o/app#a{bad}z");
            assert!(!is_github_link(&url), "{url:?}");
        }
    }

    #[test]
    fn open_url_refuses_a_link_before_opening_it() {
        let url = "https://github.com/o/app#a|z";
        assert_eq!(
            open_url(url.to_string()),
            Err(format!("refusing to open {url:?}"))
        );
    }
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
    tauri::async_runtime::spawn_blocking(move || {
        write_config(|| save_and_apply(&app, config, &base, keep_token))
    })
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
                snap.parity_warn_days = cfg.parity_review_warn_days;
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
            // The People tab follows the new repos and `[people]` settings.
            state.people_work.submit(PeopleJob {
                cfg: cfg.clone(),
                fetch: false,
            });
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
/// ids by path) at commit `head`, holding `held`, after a fetch that left
/// `left` GraphQL points.
fn parity_step(
    files: &std::collections::BTreeMap<String, String>,
    head: Option<&str>,
    held: Option<&craft_core::Parity>,
    left: Option<u64>,
) -> ParityStep {
    if held.is_some_and(|p| p.is_current(files, head)) {
        ParityStep::Keep
    } else if files.is_empty() || left.is_none_or(|r| r >= OPTIONAL_FLOOR) {
        ParityStep::Read
    } else {
        ParityStep::Wait
    }
}

/// A fetch's parity request, when it made one: the numbers and the points
/// its requests left.
type ParityFetch = Option<Result<(craft_core::Parity, Budget), GhError>>;

/// The retry time (as in `RateLimited`) when GitHub rate-limited a fetch's
/// parity request.
fn parity_rate_limit(parity: &ParityFetch) -> Option<String> {
    match parity {
        Some(Err(GhError::RateLimited(until))) => Some(until.clone()),
        _ => None,
    }
}

/// The GraphQL points left after a fetch that left `fetched` points and
/// its parity request: the parity request's count when it reported one.
fn points_left(fetched: Option<u64>, parity: &ParityFetch) -> Option<u64> {
    match parity {
        Some(Ok((_, budget))) => budget.graphql_remaining.or(fetched),
        _ => fetched,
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
                let head = stats.head_oid.as_deref();
                parity_step(&stats.parity_oids, head, held, budget.graphql_remaining)
            };
            // The parity requests write their points counts to the shared
            // budget while the lease is held.
            (step == ParityStep::Read).then(|| {
                gh.parity(
                    repo,
                    stats.head_oid.as_deref(),
                    &stats.parity_oids,
                    shared,
                    now,
                )
            })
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
                let left = points_left(budget.graphql_remaining, &parity);
                match parity {
                    Some(Ok((p, _))) => entry.parity = Some(p),
                    Some(Err(e)) => eprintln!("{repo}: parity: {e}"),
                    None => {}
                }
                Ok(left)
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

/// Reads Main CI again for `repos`, which a probe measured again without a
/// fetch: a workflow that finished since the last fetch changes nothing the
/// probe reads. `load` gives a repo's raw cache, `read` reads its workflow
/// results into the raw cache's runs ([`read_main_ci`]), and `save` keeps the
/// raw cache after a read that worked. Each read waits until at least
/// [`OPTIONAL_FLOOR`] GraphQL points are left. A rate limit or a rejected
/// token stops the reads and is returned, and a rejected token is marked.
fn refresh_main_ci(
    snap: &Mutex<Snapshot>,
    repos: &[String],
    now: DateTime<Utc>,
    mut load: impl FnMut(&str) -> RawActivity,
    mut read: impl FnMut(&str, &mut RawActivity) -> Result<Option<MainCi>, GhError>,
    mut save: impl FnMut(&str, &RawActivity),
) -> Option<GhError> {
    for repo in repos {
        if !optional_requests_allowed(snap.lock().unwrap().rate_limit_remaining) {
            return None;
        }
        let mut raw = load(repo);
        let branch_before = raw.default_branch.clone();
        let result = read(repo, &mut raw);
        if result.is_ok() {
            save(repo, &raw);
        }
        let error = main_ci_poll_error(&result);
        let mut snap = snap.lock().unwrap();
        if let Some(entry) = snap.entry_mut(repo) {
            let branch = raw.default_branch.as_deref();
            store_main_ci(entry, Some(result), branch_before.as_deref(), branch, now);
        }
        if let Some(e) = error {
            if let (GhError::Unauthorized, Some(t)) = (&e, snap.token.as_mut()) {
                t.rejected = true;
            }
            return Some(e);
        }
    }
    None
}

/// Probes the due repos that [`Snapshot::skip_candidates`] lists and that
/// have no probe in `pending`, in one request, and measures again each one
/// that has not changed since its last fetch (see [`restat_unchanged`]).
/// Returns how many it measured again, and the probes of the others for
/// their fetches to keep. Without a token, a raw cache or the probe's
/// answer, it measures nothing again and the due repos are fetched. Then it
/// reads Main CI again for the repos it measured again
/// ([`refresh_main_ci`]). When GitHub rate-limits the probe or a Main CI
/// read, or rejects the token on a Main CI read, it returns that error.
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
    let (restated, left) = restat_unchanged(&mut state.snapshot.lock().unwrap(), checks, probed_at);
    // Main CI is read again on the same schedule as a fetch reads it.
    let ci_lease = (!restated.is_empty()).then(|| shared.lease(LEASE_PATIENCE));
    let ci_error = refresh_main_ci(
        &state.snapshot,
        &restated,
        probed_at,
        |repo| RawActivity::load(&dir, repo),
        |repo, raw| read_main_ci(&gh, repo, raw, Utc::now()),
        |repo, raw| {
            if let Err(e) = raw.save(&dir, repo) {
                eprintln!("{repo}: could not save raw cache: {e}");
            }
        },
    );
    drop(ci_lease);
    if !restated.is_empty() {
        if let Some(cache) = &state.cache {
            if let Err(e) = cache.save(&state.snapshot.lock().unwrap()) {
                eprintln!("could not save cache: {e}");
            }
        }
        emit_snapshot(app);
    }
    if let Some(e) = ci_error {
        return Err(e);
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

/// The [`Instant`] at wall-clock time `t`, or now when `t` has passed.
fn instant_at(t: DateTime<Utc>) -> Instant {
    Instant::now() + (t - Utc::now()).to_std().unwrap_or_default()
}

/// The pause after GitHub rate-limited a request until `until`
/// (`RateLimited`'s text), counted as one more strike, with the message for
/// the window.
fn rate_limited(
    pacing: &mut Pacing,
    until: &str,
    now: DateTime<Utc>,
) -> (chrono::Duration, String) {
    pacing.strikes += 1;
    let backoff = (BACKOFF_MIN << (pacing.strikes - 1).min(8)).min(BACKOFF_MAX);
    let mut resume = now + chrono::Duration::seconds(backoff);
    if let Some(end) = rate_limit_end(until, now) {
        resume = resume.max(end);
    }
    let msg = format!("Rate limited by GitHub; pausing until {}", clock(resume));
    (resume - now, msg)
}

/// Runs `fetch` in a poll session at `gate`, so the People thread's requests
/// wait. The session first waits for a People request in flight; when GitHub
/// rate-limited that one, returns its rate limit without running `fetch`.
/// The People thread's requests wait until the caller drops the session it
/// gets back, after it has set any pause.
fn fetch_in_session(
    gate: &Gate,
    fetch: impl FnOnce() -> Result<(), GhError>,
) -> (PollSession<'_>, Result<(), GhError>) {
    let session = gate.poll_session();
    let result = match gate.halted() {
        Some(until) => Err(GhError::RateLimited(until)),
        None => fetch(),
    };
    (session, result)
}

/// Pauses the fetches and the background requests for the rate limit the
/// People thread hit since the last step, if any, as for a rate limit on a
/// fetch. Returns the message for the window and when this rate limit's
/// pause ends.
fn people_rate_limit(
    gate: &Gate,
    pacing: &mut Pacing,
    now: DateTime<Utc>,
) -> Option<(String, DateTime<Utc>)> {
    let until = gate.halted()?;
    let (pause, msg) = rate_limited(pacing, &until, now);
    let resume = now + pause;
    pacing.not_before = Some(pacing.not_before.map_or(resume, |t| t.max(resume)));
    gate.pause_until(instant_at(resume), msg.clone());
    Some((msg, resume))
}

/// Holds the People thread's requests back after a fetch for as long as the
/// fetches: until the pause the step set, `pause`, with its message. A
/// successful fetch (`fetched`) first ends a pause set before it, as when a
/// manual refresh skipped a token or low-budget pause.
fn hold_people(gate: &Gate, fetched: bool, pause: Option<(Instant, &str)>) {
    if fetched {
        gate.resume();
    }
    if let Some((until, msg)) = pause {
        gate.pause_until(until, msg);
    }
}

fn share_backoff(state: &AppState, resume: DateTime<Utc>) {
    if let Err(e) = state
        .shared
        .as_ref()
        .map_or(Ok(()), |s| s.note_backoff(resume))
    {
        eprintln!("could not share the backoff: {e}");
    }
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
    let people_limit = people_rate_limit(&state.gate, pacing, now);
    // The PR poller shares the account: it should stop too.
    if let Some((_, resume)) = &people_limit {
        share_backoff(&state, *resume);
    }
    let mut manual = false;
    let paused = {
        let mut snap = state.snapshot.lock().unwrap();
        snap.sync_repos(&cfg.repos);
        snap.parity_warn_days = cfg.parity_review_warn_days;
        snap.poll_secs = cfg.poll_secs();
        snap.stale_after_secs = cfg.stale_secs();
        pacing
            .probes
            .retain(|(r, _)| snap.repos.iter().any(|e| e.repo == *r));
        let config_error = snap
            .error
            .as_deref()
            .is_some_and(|e| e.starts_with("Config"));
        if let (Some((msg, _)), false) = (&people_limit, config_error) {
            snap.error = Some(msg.clone());
        }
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
        // The People thread's requests wait while the probe is out.
        let _session = state.gate.poll_session();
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
                snap.take_requested()
                    .inspect(|_| {
                        manual = true;
                    })
                    .or_else(|| {
                        snap.next_due(now, &schedule(pacing))
                            .map(|e| e.repo.clone())
                    })
            })
            .flatten();
        snap.refreshing = due.is_some();
        snap.fetching = due.clone();
        due
    };
    let (session, result) = match (&due, limited) {
        // A rate-limited probe pauses polling as a rate-limited fetch does.
        (_, Some(e)) => (None, Some(Err(e))),
        (Some(repo), None) => {
            emit_snapshot(app);
            let probe = pacing
                .probes
                .iter()
                .find(|(r, _)| r == repo)
                .map(|(_, p)| p.clone());
            let (session, result) =
                fetch_in_session(&state.gate, || fetch_into_snapshot(app, &cfg, repo, probe));
            // A failed fetch keeps the probe for its retry.
            if result.is_ok() {
                pacing.probes.retain(|(r, _)| r != repo);
            }
            (Some(session), Some(result))
        }
        // Only the probe was sent: the gap and the low-budget pause follow it.
        (None, None) => (None, (restated > 0).then_some(Ok(()))),
    };
    let acted = result.is_some();
    if let Some(result) = result {
        let fetched = due.is_some() && result.is_ok();
        // A row refreshed by hand that met a rate limit is asked for again.
        let retry_manual = manual && matches!(&result, Err(GhError::RateLimited(_)));
        let now = Utc::now();
        let mut snap = state.snapshot.lock().unwrap();
        let (pause, error) = match result {
            Err(GhError::RateLimited(until)) => {
                let (pause, msg) = rate_limited(pacing, &until, now);
                // The PR poller shares the account: it should stop too.
                share_backoff(&state, now + pause);
                (pause, Some(msg))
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
        // Set before the session ends.
        let people_pause = error
            .as_ref()
            .map(|msg| (instant_at(now + pause), msg.as_str()));
        hold_people(&state.gate, fetched, people_pause);
        drop(session);
        snap.refreshing = false;
        snap.fetching = None;
        if let (true, Some(repo)) = (retry_manual, &due) {
            snap.request(repo);
        }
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
        drop(snap);
        if people_fetch_after(fetched, restated) {
            state.people_work.submit(PeopleJob {
                cfg: cfg.clone(),
                fetch: true,
            });
        }
    }
    {
        let mut snap = state.snapshot.lock().unwrap();
        let next = snap
            .next_due_at(&schedule(pacing))
            .map(|t| t.max(Utc::now()))
            .map(|t| pacing.not_before.map_or(t, |p| t.max(p)));
        if snap.next_refresh_at == next && !acted && people_limit.is_none() {
            return;
        }
        snap.next_refresh_at = next;
    }
    emit_snapshot(app);
}

/// Whether a step asks the People thread for changes: after a fetch that
/// worked (`fetched`), which read when the repo's newest pull request was
/// updated, and after a probe that measured `restated` repos again without a
/// fetch, since a pull request's checks can finish without changing anything
/// the probe reads.
fn people_fetch_after(fetched: bool, restated: usize) -> bool {
    fetched || restated > 0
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
            let mut found = added::Found::default();
            loop {
                reload_config_if_changed(&app, false);
                added::discover(&app, &mut pacing, &mut found);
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

// ───────────────────────────── people ─────────────────────────────

/// One run of the People work, with the config of the step that asked for it.
struct PeopleJob {
    cfg: Config,
    /// Whether the job asks GitHub for changes ([`run_people`]). A job that
    /// does not works out the view again from the records on disk
    /// ([`load_people`]), as after a change to the config file.
    fetch: bool,
}

/// The People thread's queue: the poll thread hands it a job without
/// waiting, and the People thread runs the jobs one at a time. A job that
/// arrives while one runs waits for it, and a newer job replaces it.
#[derive(Default)]
struct PeopleWork {
    queue: Mutex<PeopleQueue>,
    wake: Condvar,
}

#[derive(Default)]
struct PeopleQueue {
    next: Option<PeopleJob>,
}

impl PeopleWork {
    /// Queues `job` in place of any job still waiting. The queued job asks
    /// GitHub for changes when either of the two does.
    fn submit(&self, job: PeopleJob) {
        let mut q = self.queue.lock().unwrap();
        let fetch = job.fetch || q.next.as_ref().is_some_and(|waiting| waiting.fetch);
        q.next = Some(PeopleJob { fetch, ..job });
        self.wake.notify_all();
    }

    /// Waits for a job and takes it off the queue.
    fn take(&self) -> PeopleJob {
        let mut q = self.queue.lock().unwrap();
        loop {
            if let Some(job) = q.next.take() {
                return job;
            }
            q = self.wake.wait(q).unwrap();
        }
    }
}

/// What the People thread keeps from one job to the next.
#[derive(Default)]
struct PeopleRuns {
    /// When the last job started.
    last_start: Option<DateTime<Utc>>,
    /// The token user's login.
    viewer: Viewer,
}

/// The login of the user a GitHub token belongs to, kept while the token
/// stays the same.
#[derive(Default)]
struct Viewer {
    /// The token the login belongs to.
    token: String,
    /// The login: read with one query for the token, then as each sweep
    /// reads it again; `None` until a query answered.
    login: Option<String>,
}

impl Viewer {
    /// The login for `token`. A new token drops the kept login, and with no
    /// login kept, `ask` reads it; a failed `ask` is logged and asked again
    /// by the next call.
    fn for_token(
        &mut self,
        token: &str,
        ask: impl FnOnce() -> Result<String, GhError>,
    ) -> Option<&str> {
        if self.token != token {
            self.token = token.to_string();
            self.login = None;
        }
        if self.login.is_none() {
            match ask() {
                Ok(login) => self.login = Some(login),
                Err(e) => eprintln!("people: the token's login: {e}"),
            }
        }
        self.login.as_deref()
    }
}

/// Starts the People thread, which shows the records on disk
/// ([`load_people`]), runs a first job, then runs the jobs the poll thread
/// hands it ([`run_people`] or [`load_people`]).
fn spawn_people(app: AppHandle) {
    std::thread::Builder::new()
        .name("craft-people".into())
        .spawn(move || {
            let state = app.state::<AppState>();
            let cfg = state.config.lock().unwrap().clone();
            load_people(&app, &cfg, None);
            state.people_work.submit(PeopleJob { cfg, fetch: true });
            let mut runs = PeopleRuns::default();
            loop {
                let job = state.people_work.take();
                if job.fetch {
                    run_people(&app, &job, &mut runs);
                } else {
                    if let Some(cache) = &state.cache {
                        let token = resolve_token(&job.cfg.github_token).ok();
                        clear_viewer_for_token(
                            cache.dir(),
                            &mut runs.viewer,
                            token.as_ref().map(|t| t.value.as_str()),
                        );
                    }
                    load_people(&app, &job.cfg, runs.viewer.login.as_deref());
                }
            }
        })
        .expect("spawn people thread");
}

/// Runs one People job ([`update_people`]) with a client whose requests are
/// background requests at the app's [`Gate`].
fn run_people(app: &AppHandle, job: &PeopleJob, runs: &mut PeopleRuns) {
    let state = app.state::<AppState>();
    let Some(cache) = &state.cache else {
        return;
    };
    let now = Utc::now();
    // The sweep takes its share for about as long until the next job.
    let interval = runs
        .last_start
        .map_or(job.cfg.poll_secs(), |t| (now - t).num_seconds())
        .max(REPO_GAP);
    runs.last_start = Some(now);
    let client = resolve_token(&job.cfg.github_token)
        .and_then(|t| Ok((GitHub::new(t.value.clone())?, t.value)));
    match client {
        Ok((gh, token)) => {
            let mut gh = gh.in_background(state.gate.clone());
            // Each People request holds the lease, as the PR poller's do.
            if let Some(shared) = &state.shared {
                gh = gh.with_lease(shared.clone(), LEASE_PATIENCE);
            }
            viewer_for_token(cache.dir(), &mut runs.viewer, &token, || gh.viewer_login());
            update_people(
                app,
                &gh,
                &job.cfg,
                cache.dir(),
                now,
                interval,
                &mut runs.viewer.login,
            );
            keep_viewer(cache.dir(), runs.viewer.login.as_deref(), &token, now);
        }
        Err(e) => {
            clear_viewer_for_token(cache.dir(), &mut runs.viewer, None);
            eprintln!("people: {e}");
        }
    }
}

/// Reads the login for `token` into `viewer` ([`Viewer::for_token`]). When
/// `token` replaces an earlier one, it first removes the login kept in `dir`
/// for `craft-mcp` ([`viewer::forget`]), and logs a failure.
fn viewer_for_token(
    dir: &Path,
    viewer: &mut Viewer,
    token: &str,
    ask: impl FnOnce() -> Result<String, GhError>,
) {
    clear_viewer_for_token(dir, viewer, Some(token));
    viewer.for_token(token, ask);
}

fn clear_viewer_for_token(dir: &Path, viewer: &mut Viewer, token: Option<&str>) {
    let fingerprint = token.map(viewer::fingerprint);
    if token.is_none()
        || viewer::load(dir).is_some_and(|kept| kept.token_fingerprint != fingerprint)
    {
        if let Err(e) = viewer::forget(dir) {
            eprintln!("people: removing the earlier token's login: {e}");
        }
    }
    if token.is_none_or(|token| viewer.token != token) {
        viewer.token = token.unwrap_or_default().to_string();
        viewer.login = None;
    }
}

/// Keeps the token user's `login`, read at `now`, in `dir`'s `viewer.json`
/// for `craft-mcp` ([`viewer::keep_for_token`]), and logs a failure.
fn keep_viewer(dir: &Path, login: Option<&str>, token: &str, now: DateTime<Utc>) {
    if let Some(login) = login {
        if let Err(e) = viewer::keep_for_token(dir, login, token, now) {
            eprintln!("people: keeping the token's login: {e}");
        }
    }
}

/// What the last fetch of each of `repos` saw of its pull requests, for
/// [`PrInput::seen`] ([`RawActivity::seen`]): `None` for a repo the fetch
/// could not see, and no entry for one not fetched yet, or whose kept
/// activity in `dir` an earlier version wrote. Each carries when its repo's
/// last successful fetch read it.
fn seen_by_fetches(snap: &Snapshot, repos: &[String], dir: &Path) -> HashMap<String, Option<Seen>> {
    repos
        .iter()
        .filter_map(|repo| {
            let entry = snap.repos.iter().find(|e| e.repo == *repo)?;
            if entry.inaccessible {
                return Some((repo.clone(), None));
            }
            entry.fetched_at?;
            Some((repo.clone(), Some(RawActivity::seen(dir, repo)?)))
        })
        .collect()
}

/// Brings the pull request records in `dir` up to date for the People tab
/// (see [`GitHub::update_prs`]): the changed lists always, the sweep, the
/// backfill and the merged and closed walks only while at least
/// [`OPTIONAL_FLOOR`] GraphQL points are left, with at most [`RUN_REQUESTS`]
/// requests for the backfill, the walks and the file lists. After each stage
/// that changed records, sends the People tab its view with the roster kept
/// from before. At the end reads the roster, sends the People tab its view
/// ([`publish_people`]) and logs what the job did. `viewer` is the token
/// user's login, kept from one job to the next.
fn update_people(
    app: &AppHandle,
    gh: &GitHub,
    cfg: &Config,
    dir: &Path,
    now: DateTime<Utc>,
    interval_secs: i64,
    viewer: &mut Option<String>,
) {
    let state = app.state::<AppState>();
    let started = Instant::now();
    let repos = app
        .state::<PrReview>()
        .config
        .lock()
        .unwrap()
        .watched(&cfg.repos);
    let (remaining, seen) = {
        let snap = state.snapshot.lock().unwrap().clone();
        let seen = seen_by_fetches(&snap, &repos, dir);
        (snap.rate_limit_remaining, seen)
    };
    let kept = roster::load_kept(&cfg.people.roster, dir, now);
    let on_event = |event: PrEvent<'_>| {
        if let PrEvent::End {
            stage,
            caches,
            changed: true,
        } = event
        {
            eprintln!("people: {} changed records", stage.label());
            publish_people(app, caches, cfg, &kept.rows, dir, now, viewer.as_deref());
        }
    };
    let (report, mut caches) = gh.update_prs(&PrInput {
        repos: &repos,
        seen: &seen,
        dir,
        now,
        interval_secs,
        remaining,
        floor: OPTIONAL_FLOOR,
        max_requests: RUN_REQUESTS,
        viewer: viewer.as_deref(),
        on_event: Some(&on_event),
    });
    if report.viewer.is_some() {
        viewer.clone_from(&report.viewer);
    }
    for e in &report.errors {
        eprintln!("people: {e}");
    }
    let roster = roster::load(&cfg.people.roster, dir, now, download_roster);
    if let Some(e) = &roster.error {
        eprintln!("people: {e}");
    }
    let people = publish_people(
        app,
        &mut caches,
        cfg,
        &roster.rows,
        dir,
        now,
        viewer.as_deref(),
    );
    let held: Vec<(&str, &PrCache)> = caches.iter().map(|(r, c)| (r.as_str(), c)).collect();
    let events = Ledger::build(&held).events.len();
    eprintln!(
        "people in {:.1}s: {} requests ({} smaller retries), {} changed, {} repos swept, {} backfilled, {} commit and check pages, {} merged read, {} closed read, {} file pages{}; {} records ({} to fetch), merged and closed walks done {}/{}; {} people, {} on the roster, {} roster rows not linked; {} events",
        started.elapsed().as_secs_f64(),
        report.requests,
        report.retries,
        report.changed,
        report.swept,
        report.backfilled,
        report.list_pages,
        report.merged,
        report.closed,
        report.file_pages,
        if report.low_budget { ", optional requests skipped: GitHub budget low" } else { "" },
        report.records,
        report.pending,
        report.walks_done,
        caches.len(),
        people.people.values().filter(|p| !p.bot).count(),
        people.people.values().filter(|p| p.on_roster).count(),
        people.unlinked.len(),
        events,
    );
}

/// Works out the People tab's view and the rankings from `caches` (see
/// [`craft_core::people::view::assemble`]), with each repo's latest build
/// from the snapshot and its commits outside pull requests from the
/// activity kept in `dir` ([`direct_of`]), keeps both and sends the view to
/// the window. The view carries `viewer`, the token user's login, for the
/// My PRs tab. With `people.track_record` on, it also carries the Track
/// record ([`track::for_config`]), whose viewing user is `people.my_login`
/// or else `viewer`. Returns the directory of people.
fn publish_people(
    app: &AppHandle,
    caches: &mut [(String, PrCache)],
    cfg: &Config,
    roster: &[RosterRow],
    dir: &Path,
    now: DateTime<Utc>,
    viewer: Option<&str>,
) -> Directory {
    let (mut view, people, rankings) = build_people(app, caches, cfg, roster, dir, now);
    view.viewer = viewer.map(str::to_string);
    let you = track_viewer(cfg, viewer);
    view.track = track::for_config(caches, &cfg.people, &people, you.as_deref(), now);
    let state = app.state::<AppState>();
    let view = Arc::new(view);
    *state.people.lock().unwrap() = Some(view.clone());
    *state.rankings.lock().unwrap() = Some(Arc::new(rankings));
    let _ = app.emit(EV_PEOPLE, &*view);
    people
}

fn build_people(
    app: &AppHandle,
    caches: &mut [(String, PrCache)],
    cfg: &Config,
    roster: &[RosterRow],
    dir: &Path,
    now: DateTime<Utc>,
) -> (PeopleView, Directory, Rankings) {
    let state = app.state::<AppState>();
    let builds: HashMap<String, DateTime<Utc>> = {
        let snap = state.snapshot.lock().unwrap();
        snap.repos
            .iter()
            .filter_map(|e| {
                Some((
                    e.repo.to_ascii_lowercase(),
                    e.stats.as_ref()?.latest_build_at?,
                ))
            })
            .collect()
    };
    let direct: BTreeMap<String, Direct> = caches
        .iter()
        .map(|(repo, cache)| {
            (
                repo.clone(),
                direct_of(&RawActivity::load(dir, repo), cache),
            )
        })
        .collect();
    assemble(
        caches,
        &cfg.people,
        roster,
        |repo| builds.get(&repo.to_ascii_lowercase()).copied(),
        &direct,
        now,
    )
}

fn scoped_repos(
    review: &pr_core::Config,
    configured: &[String],
    requested: &[String],
) -> Vec<String> {
    let requested: HashSet<_> = requested.iter().map(|r| r.to_ascii_lowercase()).collect();
    review
        .watched(configured)
        .into_iter()
        .filter(|r| requested.contains(&r.to_ascii_lowercase()))
        .collect()
}

fn read_scoped_people(app: &AppHandle, requested: &[String]) -> Option<ScopedPeople> {
    let state = app.state::<AppState>();
    let source = state.people.lock().unwrap().clone()?;
    let cfg = state.config.lock().unwrap().clone();
    let review = app.state::<PrReview>().config.lock().unwrap().clone();
    let repos = scoped_repos(&review, &cfg.repos, requested);
    if let Some(kept) = state
        .scoped_people
        .lock()
        .unwrap()
        .as_ref()
        .filter(|kept| Arc::ptr_eq(&kept.source, &source) && kept.repos == repos)
    {
        return Some(kept.clone());
    }
    let dir = state.cache.as_ref()?.dir();
    let now = source.generated_at.unwrap_or_else(Utc::now);
    let roster = roster::load_kept(&cfg.people.roster, dir, now);
    let mut caches: Vec<_> = repos
        .iter()
        .map(|r| (r.clone(), PrCache::load(dir, r)))
        .collect();
    let (mut view, people, rankings) = build_people(app, &mut caches, &cfg, &roster.rows, dir, now);
    view.viewer = source.viewer.clone();
    let you = track_viewer(&cfg, source.viewer.as_deref());
    view.track = track::for_config(&caches, &cfg.people, &people, you.as_deref(), now);
    let scope = ScopedPeople {
        source,
        repos,
        view: Arc::new(view),
        rankings: Arc::new(rankings),
    };
    *state.scoped_people.lock().unwrap() = Some(scope.clone());
    Some(scope)
}

/// The Track record's viewing user: `people.my_login`, or else `viewer`,
/// the token user's login.
fn track_viewer(cfg: &Config, viewer: Option<&str>) -> Option<String> {
    cfg.people.my_login().or_else(|| viewer.map(str::to_string))
}

/// A repo's commits outside pull requests: the commits on its default
/// branch that the kept activity `raw` holds, less every merge commit and
/// pull request commit in `cache` (see [`direct`]).
fn direct_of(raw: &RawActivity, cache: &PrCache) -> Direct {
    let history = raw
        .commits
        .iter()
        .map(|(oid, (at, who))| (oid.as_str(), *at, who.as_str()));
    direct(history, raw.covers_from, cache)
}

/// The People tab's view from the records on disk for the repos and the
/// `[people]` settings of `cfg`, with no request to GitHub: at launch,
/// before the first job updates the records, and after a change to the
/// config file. With no records it sends nothing until a view has been
/// sent. The roster comes from its kept copy or file, without a download
/// (see [`roster::load_kept`]). `viewer` is the token user's login, as the
/// last job read it.
fn load_people(app: &AppHandle, cfg: &Config, viewer: Option<&str>) {
    let state = app.state::<AppState>();
    let Some(cache) = &state.cache else { return };
    let dir = cache.dir();
    let repos = app
        .state::<PrReview>()
        .config
        .lock()
        .unwrap()
        .watched(&cfg.repos);
    let mut caches: Vec<(String, PrCache)> = repos
        .iter()
        .map(|r| (r.clone(), PrCache::load(dir, r)))
        .collect();
    let shown = state.people.lock().unwrap().is_some();
    if !shown && caches.iter().all(|(_, c)| c.records.is_empty()) {
        return;
    }
    let now = Utc::now();
    let roster = roster::load_kept(&cfg.people.roster, dir, now);
    publish_people(app, &mut caches, cfg, &roster.rows, dir, now, viewer);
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
    // rundll32 passes the target to the default handler without cmd.exe,
    // which would parse & | ^ < > and % in it.
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler").arg(target);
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
    snapshot.parity_warn_days = config.parity_review_warn_days;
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
        people: Mutex::new(None),
        rankings: Mutex::new(None),
        scoped_people: Mutex::new(None),
        gate: Arc::new(Gate::new()),
        people_work: Arc::new(PeopleWork::default()),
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
            get_people,
            person_detail,
            repo_detail,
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
            added::keep_repo,
            added::hide_repo,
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
            spawn_people(app.handle().clone());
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

    #[test]
    fn people_scope_only_reads_requested_watched_repositories() {
        let review = pr_core::Config {
            first_party_owners: vec!["first".into()],
            exclude_repos: vec!["first/excluded".into()],
            ..Default::default()
        };
        let configured = vec![
            "first/app".into(),
            "first/assets".into(),
            "third/app".into(),
            "first/excluded".into(),
        ];
        let requested = vec![
            "FIRST/APP".into(),
            "first/app".into(),
            "third/app".into(),
            "first/excluded".into(),
            "unknown/app".into(),
        ];
        assert_eq!(
            scoped_repos(&review, &configured, &requested),
            ["first/app"]
        );
        assert!(scoped_repos(&review, &configured, &[]).is_empty());
        assert_eq!(
            scoped_repos(&review, &configured, &configured),
            ["first/app", "first/assets"]
        );
    }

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
    fn the_token_users_login_is_kept_for_craft_mcp() {
        let dir = std::env::temp_dir().join(format!("craft-status-viewer-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        let at = |h: u32| {
            format!("2026-10-18T{h:02}:00:00Z")
                .parse::<DateTime<Utc>>()
                .unwrap()
        };
        keep_viewer(&dir, None, "t1", at(1));
        assert_eq!(viewer::load(&dir), None, "no login, no file");
        keep_viewer(&dir, Some("Ann-Example"), "t1", at(2));
        keep_viewer(&dir, Some("ann-example"), "t1", at(3));
        let kept = viewer::load(&dir).unwrap();
        assert_eq!(
            (kept.login.as_str(), kept.read_at),
            ("Ann-Example", Some(at(2))),
            "kept once, not rewritten for another letter case"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_new_token_removes_the_login_kept_for_craft_mcp() {
        let dir =
            std::env::temp_dir().join(format!("craft-status-new-token-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        let at = "2026-10-18T01:00:00Z".parse::<DateTime<Utc>>().unwrap();
        keep_viewer(&dir, Some("Ann-Example"), "old-token", at);
        let mut v = Viewer::default();
        clear_viewer_for_token(&dir, &mut v, Some("old-token"));
        assert_eq!(
            viewer::load(&dir).map(|k| k.login).as_deref(),
            Some("Ann-Example")
        );
        viewer_for_token(&dir, &mut v, "t1", || Err(GhError::Unauthorized));
        assert_eq!(
            viewer::load(&dir).map(|k| k.login).as_deref(),
            None,
            "a new token clears the login even on the first read after launch"
        );
        viewer_for_token(&dir, &mut v, "t1", || Ok("Ann-Example".into()));
        viewer_for_token(&dir, &mut v, "t2", || Err(GhError::Unauthorized));
        assert_eq!(v.login, None);
        assert_eq!(viewer::load(&dir), None, "another token's user is not kept");
        keep_viewer(&dir, Some("Bo-Example"), "t2", at);
        v.login = Some("Bo-Example".into());
        clear_viewer_for_token(&dir, &mut v, Some("t3"));
        assert_eq!(v.login, None, "config reload clears the old login");
        assert_eq!(viewer::load(&dir), None, "config reload clears the file");
        viewer::keep(&dir, "Legacy-Example", at).unwrap();
        clear_viewer_for_token(&dir, &mut v, None);
        assert_eq!(
            viewer::load(&dir),
            None,
            "missing token clears legacy files"
        );
        std::fs::remove_dir_all(&dir).ok();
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
    fn a_rate_limit_on_the_people_work_pauses_the_fetches_and_the_people_work() {
        let gate = Gate::new();
        let now = Utc::now().with_nanosecond(0).unwrap();
        let mut pacing = Pacing::default();
        assert_eq!(people_rate_limit(&gate, &mut pacing, now), None);
        assert_eq!(pacing.not_before, None, "nothing happened");
        let end = now + CDuration::minutes(40);
        gate.halt(end.to_rfc3339());
        let (msg, resume) = people_rate_limit(&gate, &mut pacing, now).unwrap();
        assert!(
            msg.starts_with("Rate limited by GitHub; pausing until"),
            "{msg}"
        );
        assert_eq!(resume, end, "this rate limit's own end, for the PR poller");
        assert_eq!(pacing.strikes, 1);
        assert_eq!(
            pacing.not_before,
            Some(end),
            "no fetch before GitHub's reset, later than the backoff"
        );
        assert!(
            matches!(gate.background(), Err(GhError::Halted(_))),
            "background requests wait as long"
        );
        assert_eq!(gate.halted(), None, "replaced by the pause");
        assert_eq!(
            people_rate_limit(&gate, &mut pacing, now),
            None,
            "counted once"
        );
        // A second limit doubles the backoff, as on a fetch.
        gate.halt("later");
        let (_, second) = people_rate_limit(&gate, &mut pacing, now).unwrap();
        assert_eq!(pacing.strikes, 2);
        assert_eq!(pacing.not_before, Some(end), "a longer pause stays");
        assert_eq!(
            second,
            now + CDuration::seconds(2 * BACKOFF_MIN),
            "its own end"
        );
    }

    #[test]
    fn a_fetch_does_not_start_after_a_people_request_in_flight_was_rate_limited() {
        let gate = Arc::new(Gate::new());
        let permit_taken = Arc::new(std::sync::Barrier::new(2));
        let people = {
            let (gate, permit_taken) = (gate.clone(), permit_taken.clone());
            std::thread::spawn(move || {
                let permit = gate.background().unwrap();
                permit_taken.wait();
                std::thread::sleep(Duration::from_millis(100));
                // GitHub answers with a rate limit; it is kept before the
                // permit goes.
                gate.halt("later");
                drop(permit);
            })
        };
        permit_taken.wait();
        let mut fetched = false;
        let (session, result) = fetch_in_session(&gate, || {
            fetched = true;
            Ok(())
        });
        people.join().unwrap();
        assert!(matches!(result, Err(GhError::RateLimited(u)) if u == "later"));
        assert!(!fetched, "no fetch request went out");
        // Until the poll thread drops the session, People requests wait;
        // it sets the pause first.
        assert!(gate.poll_running());
        gate.pause_until(
            Instant::now() + Duration::from_secs(60),
            "Rate limited by GitHub",
        );
        drop(session);
        assert!(
            matches!(gate.background(), Err(GhError::Halted(r)) if r == "Rate limited by GitHub"),
            "the next People request meets the pause"
        );
        assert!(
            fetch_in_session(&gate, || Ok(())).1.is_ok(),
            "the next fetch runs"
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
    fn a_successful_fetch_ends_the_pause_of_the_people_work() {
        let gate = Gate::new();
        let later = Instant::now() + Duration::from_secs(30 * 60);
        // A token pause, which a manual refresh skips for the fetches.
        hold_people(&gate, false, Some((later, "GitHub rejected the token")));
        assert!(matches!(gate.background(), Err(GhError::Halted(_))));
        hold_people(&gate, true, None);
        assert!(gate.background().is_ok(), "the next fetch succeeded");
        // A fetch that leaves the budget low pauses them again.
        hold_people(&gate, true, Some((later, "GitHub API budget low")));
        assert!(
            matches!(gate.background(), Err(GhError::Halted(r)) if r == "GitHub API budget low")
        );
    }

    #[test]
    fn the_people_work_keeps_only_the_newest_waiting_job() {
        let work = PeopleWork::default();
        let job = |minutes: f64, fetch: bool| PeopleJob {
            cfg: Config {
                poll_minutes: minutes,
                ..Config::default()
            },
            fetch,
        };
        work.submit(job(1.0, true));
        work.submit(job(2.0, true));
        assert_eq!(work.take().cfg.poll_minutes, 2.0);
        work.submit(job(3.0, true));
        assert_eq!(work.take().cfg.poll_minutes, 3.0, "queued while one ran");
        // A changed config file replaces a waiting fetch, which still runs
        // with the new config.
        work.submit(job(4.0, true));
        work.submit(job(5.0, false));
        let next = work.take();
        assert_eq!((next.cfg.poll_minutes, next.fetch), (5.0, true));
        work.submit(job(6.0, false));
        assert!(!work.take().fetch, "only the view is worked out again");
    }

    #[test]
    fn the_token_users_login_is_read_once_per_token() {
        let asked = std::cell::Cell::new(0);
        let ask = |answer: Result<&str, GhError>| {
            asked.set(asked.get() + 1);
            answer.map(str::to_string)
        };
        let mut v = Viewer::default();
        assert_eq!(
            v.for_token("t1", || ask(Ok("Ann-Example"))),
            Some("Ann-Example")
        );
        assert_eq!(v.for_token("t1", || ask(Ok("other"))), Some("Ann-Example"));
        assert_eq!(asked.get(), 1, "kept while the token stays the same");
        // The sweep read it again.
        v.login = Some("ann-example".into());
        assert_eq!(v.for_token("t1", || ask(Ok("other"))), Some("ann-example"));
        assert_eq!(
            v.for_token("t2", || ask(Err(GhError::Unauthorized))),
            None,
            "a new token drops the old login"
        );
        assert_eq!(
            v.for_token("t2", || ask(Ok("Bo-Example"))),
            Some("Bo-Example")
        );
        assert_eq!(asked.get(), 3, "a failed query is asked again");
    }

    #[test]
    fn the_track_records_viewing_user_is_my_login_or_else_the_token_user() {
        let mut cfg = Config::default();
        assert_eq!(track_viewer(&cfg, None), None);
        assert_eq!(
            track_viewer(&cfg, Some("Ann-Example")).as_deref(),
            Some("Ann-Example")
        );
        cfg.people.my_login = "Bo-Example".into();
        assert_eq!(
            track_viewer(&cfg, Some("Ann-Example")).as_deref(),
            Some("Bo-Example")
        );
    }

    #[test]
    fn the_changed_lists_follow_what_each_fetch_saw() {
        let dir = std::env::temp_dir().join(format!("craft-seen-{}", std::process::id()));
        let now = Utc::now();
        let repos: Vec<String> = ["o/new", "o/hidden", "o/old", "o/seen", "o/empty"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut snap = Snapshot::default();
        snap.sync_repos(&repos);
        for e in &mut snap.repos {
            if e.repo != "o/new" {
                e.fetched_at = Some(now);
            }
            e.inaccessible = e.repo == "o/hidden";
        }
        let at = "2026-10-18T09:30:00Z".parse::<DateTime<Utc>>().unwrap();
        // Its last successful fetch; a failed one since leaves this time.
        let read = "2026-10-18T09:40:00Z".parse::<DateTime<Utc>>().unwrap();
        let seen_raw = RawActivity {
            fetched_at: Some(read),
            pr_updated_at: Some(at),
            ..Default::default()
        };
        seen_raw.save(&dir, "o/seen").unwrap();
        // A repo without pull requests.
        let empty_raw = RawActivity {
            fetched_at: Some(read),
            ..Default::default()
        };
        empty_raw.save(&dir, "o/empty").unwrap();
        // Kept by a version that did not read the field.
        std::fs::write(
            dir.join("raw").join("o@old.json"),
            r#"{"fetched_at":"2026-10-18T09:40:00Z","commits":{}}"#,
        )
        .unwrap();
        let seen = seen_by_fetches(&snap, &repos, &dir);
        assert_eq!(seen.get("o/hidden"), Some(&None), "left out of the update");
        assert_eq!(
            seen.get("o/seen"),
            Some(&Some(Seen {
                pr_updated_at: Some(at),
                read_at: read,
            }))
        );
        assert_eq!(
            seen.get("o/empty"),
            Some(&Some(Seen {
                pr_updated_at: None,
                read_at: read,
            })),
            "its changed list is not read"
        );
        assert!(
            !seen.contains_key("o/new") && !seen.contains_key("o/old"),
            "their changed lists are read"
        );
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
    fn the_snapshot_holds_nothing_about_people() {
        let mut snap = snap_with(&[1], Utc::now());
        snap.repos[0].stats = Some(Default::default());
        let json = serde_json::to_value(&snap).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.extend(
            json["repos"][0]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str),
        );
        keys.extend(
            json["repos"][0]["stats"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str),
        );
        for word in ["people", "viewer", "login", "state", "work", "rank"] {
            assert!(!keys.iter().any(|k| k.contains(word)), "{word} in {keys:?}");
        }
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
    fn repos_measured_again_without_a_fetch_read_main_ci_again() {
        let now = "2026-10-18T04:20:00Z".parse::<DateTime<Utc>>().unwrap();
        let ci = |id: u64| MainCi {
            branch: "main".into(),
            workflows: vec![MainWorkflow {
                workflow_id: id,
                ..Default::default()
            }],
            ..Default::default()
        };
        let snapshot = |left: u64| {
            let mut snap = Snapshot {
                rate_limit_remaining: Some(left),
                token: Some(TokenStatus::default()),
                ..Default::default()
            };
            snap.sync_repos(&["o/a".to_string(), "o/b".to_string()]);
            for e in &mut snap.repos {
                e.main_ci = Some(ci(1));
            }
            Mutex::new(snap)
        };
        let repos = ["o/a".to_string(), "o/b".to_string()];
        let load = |_: &str| RawActivity {
            default_branch: Some("main".into()),
            ..Default::default()
        };
        let ids = |snap: &Mutex<Snapshot>| -> Vec<Option<u64>> {
            let snap = snap.lock().unwrap();
            let id = |e: &RepoEntry| Some(e.main_ci.as_ref()?.workflows.first()?.workflow_id);
            snap.repos.iter().map(id).collect()
        };

        let snap = snapshot(4000);
        let mut saved = Vec::new();
        let error = refresh_main_ci(
            &snap,
            &repos,
            now,
            load,
            |_, _| Ok(Some(ci(2))),
            |repo, _| saved.push(repo.to_string()),
        );
        assert!(error.is_none());
        assert_eq!(
            ids(&snap),
            [Some(2), Some(2)],
            "the new results replace the old"
        );
        assert_eq!(saved, repos, "the raw caches keep the runs' ETags");

        let snap = snapshot(4000);
        let mut reads = 0;
        let error = refresh_main_ci(
            &snap,
            &repos,
            now,
            load,
            |_, _| {
                reads += 1;
                Err(GhError::Unauthorized)
            },
            |_, _| panic!("a failed read is not saved"),
        );
        assert!(matches!(error, Some(GhError::Unauthorized)));
        assert_eq!(reads, 1, "a rejected token stops the reads");
        assert!(snap.lock().unwrap().token.as_ref().unwrap().rejected);
        assert_eq!(
            ids(&snap),
            [Some(1), Some(1)],
            "a failed read keeps the result"
        );

        let snap = snapshot(OPTIONAL_FLOOR - 1);
        let error = refresh_main_ci(
            &snap,
            &repos,
            now,
            load,
            |_, _| panic!("no read below the budget floor"),
            |_, _| {},
        );
        assert!(error.is_none());
    }

    #[test]
    fn a_probe_that_measured_repos_again_asks_the_people_thread_for_changes() {
        assert!(people_fetch_after(true, 0));
        assert!(people_fetch_after(false, 2));
        assert!(!people_fetch_after(false, 0));
    }

    #[test]
    fn one_config_write_waits_for_another() {
        let (inside_tx, inside_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let writer = std::thread::spawn(move || {
            write_config(|| {
                inside_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            })
        });
        inside_rx.recv().unwrap();
        assert!(
            CONFIG_WRITE.try_lock().is_err(),
            "a second write waits while the first runs"
        );
        release_tx.send(()).unwrap();
        writer.join().unwrap();
        assert!(CONFIG_WRITE.try_lock().is_ok());
    }

    #[test]
    fn keep_and_hide_run_off_the_main_thread() {
        // Tauri runs a command that is not `async` on the main thread.
        fn runs_async<F, Fut>(_: F)
        where
            F: Fn(tauri::AppHandle, String) -> Fut,
            Fut: std::future::Future<Output = Result<(), String>> + Send,
        {
        }
        runs_async(added::keep_repo);
        runs_async(added::hide_repo);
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
        let head = Some("h1");
        let step = |files, held, left| parity_step(files, head, held, left);
        assert_eq!(step(&docs, Some(&held), plenty), ParityStep::Keep);
        assert_eq!(step(&docs, Some(&held), low), ParityStep::Keep);
        let changed = files(&[(ROADMAP, "a2"), (PARITY_DOC, "b1")]);
        assert_eq!(step(&changed, Some(&held), plenty), ParityStep::Read);
        assert_eq!(
            step(&changed, Some(&held), None),
            ParityStep::Read,
            "GitHub sent no count"
        );
        assert_eq!(step(&changed, Some(&held), low), ParityStep::Wait);
        assert_eq!(step(&docs, None, plenty), ParityStep::Read);
        assert_eq!(step(&docs, None, Some(0)), ParityStep::Wait);
        // Without documents there is nothing to download, whatever the budget.
        let none = BTreeMap::new();
        assert_eq!(step(&none, None, Some(0)), ParityStep::Read);
        let empty = read(&[]);
        assert_eq!(step(&none, Some(&empty), Some(0)), ParityStep::Keep);
        assert_eq!(step(&none, Some(&held), Some(0)), ParityStep::Read);
        // A report whose breadth row links to a document outside `docs` is
        // read again at a new commit.
        let mut linked = read(&[Input {
            path: ROADMAP,
            oid: "a1",
            text: "## Headline numbers\n| | Value | Kind |\n|---|---|---|\n\
                   | Feature breadth | 50% | [menus](docs/menus.md) |\n",
        }]);
        linked.commit = head.map(str::to_string);
        let roadmap = files(&[(ROADMAP, "a1")]);
        assert_eq!(step(&roadmap, Some(&linked), plenty), ParityStep::Keep);
        assert_eq!(
            parity_step(&roadmap, Some("h2"), Some(&linked), plenty),
            ParityStep::Read
        );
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
            parity_rate_limit(&Some(Ok((
                craft_core::Parity::default(),
                Budget::default()
            )))),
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

    #[test]
    fn the_parity_request_leaves_the_points_count() {
        let read = |left| {
            Some(Ok((
                craft_core::Parity::default(),
                Budget {
                    graphql_remaining: left,
                    graphql_reset_at: None,
                },
            )))
        };
        assert_eq!(points_left(Some(4_000), &read(Some(3_990))), Some(3_990));
        assert_eq!(
            points_left(Some(4_000), &read(None)),
            Some(4_000),
            "a parity read without a request leaves the fetch's count"
        );
        assert_eq!(points_left(Some(4_000), &None), Some(4_000));
        assert_eq!(
            points_left(Some(4_000), &Some(Err(GhError::NotFound))),
            Some(4_000)
        );
    }
}
