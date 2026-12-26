//! Content Desk: the desktop shell, on Tauri.
//!
//! Each piece is a *project* that goes through three steps: Write (article, YouTube script,
//! covers), Record (an iPhone over USB plus your mic on this Mac, see recorder.rs) and Edit & export (an editing agent
//! plus a small editor, see editjob.rs).
//! Every project has its own folder on this Mac (wd_core::projects).
//!
//! The window is HTML/CSS/JS (ui/), running in the system WebKit view (no bundled browser). Everything else (state, saving, sync, inbox, covers, agent bridge) is Rust, in
//! `wd-core`. The window talks to it through the `window.desk` API (ui/renderer/desk.js).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod brandjob;
mod editjob;
mod harness;
mod jobqueue;
mod macos;
mod mediacache;
mod mediaserver;
mod opener;
mod overview;
mod projectfiles;
mod recorder;
mod remote_edit;
mod takemove;

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, LogicalPosition, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::Notify;
use wd_core::covers::LocalChoice;
use wd_core::desk::{lock, CoverNotify, Desk, Shared};
use wd_core::model::{self, Mode};
use wd_core::spark::{self, Rating, Status as SparkStatus};
use wd_core::projects::{self, Projects};
use wd_core::{bridge, doc, store, tools};
use recorder::Recorder;
use editjob::EditJobs;
use brandjob::BrandJobs;

const SAVE_DELAY: Duration = Duration::from_millis(250);
const SYNC_DEBOUNCE: Duration = Duration::from_secs(3);
const SYNC_EVERY: Duration = Duration::from_secs(30);
const MAX_PICK_BYTES: u64 = 40 << 20;

struct SyncStatus {
    status: String,
    message: String,
}

pub struct Core {
    shared: Shared,
    app: AppHandle,
    sync: Mutex<SyncStatus>,
    sync_in_flight: AtomicBool,
    save_notify: Notify,
    sync_notify: Notify,
    sync_loop: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    consider: Mutex<HashMap<String, u64>>,
    consider_seq: AtomicU64,
    cover_debounce: Duration,
    zoom: Mutex<f64>,
    shown: AtomicBool,
    bridge: Mutex<Option<bridge::BridgeServer>>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    drag_dir: PathBuf,
    icon: PathBuf,
    projects: Mutex<Projects>,
    recorder: Arc<Recorder>,
    edit: Arc<EditJobs>,
    brands: Arc<BrandJobs>,
    remote_edit: Mutex<Option<Arc<remote_edit::RemoteEditManager>>>,
    quit_warned: Mutex<Option<std::time::Instant>>, // when; a second quit soon after means it
    touched: Mutex<HashMap<String, u64>>,
}

type C = Arc<Core>;

/// Locks a Mutex, recovering from poisoning so a panic on one thread never cascades across the app.
pub(crate) fn mlock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---- Snapshots ------------------------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SyncSnap {
    config: store::SyncConfig,
    status: String,
    message: String,
    last_sync: Option<f64>,
}

impl Core {
    fn sync_snap_locked(&self, d: &Desk) -> SyncSnap {
        let s = mlock(&self.sync);
        SyncSnap { config: d.ws.sync_config.clone(), status: s.status.clone(), message: s.message.clone(), last_sync: d.ws.sync_state.last_sync }
    }
    fn sync_snap(&self) -> SyncSnap {
        let d = lock(&self.shared);
        self.sync_snap_locked(&d)
    }

    /// The full snapshot the window boots from, as a JSON string (serialized once, under the lock).
    fn snapshot_json(&self) -> String {
        let d = lock(&self.shared);
        let st = &d.ws.store;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Snap<'a> {
            state: &'a model::AppState,
            device_id: &'a str,
            writable: bool,
            load_error: &'a Option<String>,
            paths: Value,
            sync: SyncSnap,
            covers: Value,
        }
        let snap = Snap {
            state: &d.ws.state,
            device_id: &d.ws.device_id,
            writable: d.ws.writable(),
            load_error: &d.ws.load_error,
            paths: json!({ "root": st.root, "inbox": st.inbox_dir, "covers": st.covers_dir, "state": st.state_file }),
            sync: self.sync_snap_locked(&d),
            covers: d.smart.snapshot(),
        };
        serde_json::to_string(&snap).unwrap()
    }

    fn emit_json(&self, event: &str, json: String) {
        // Pre-serialized payloads go out as raw JSON (no second encoding pass).
        let _ = self.app.emit(event, serde_json::value::RawValue::from_string(json).unwrap());
    }

    fn push_state(&self) {
        self.emit_json("desk:state", self.snapshot_json());
    }

    fn emit_covers(&self, id: Option<&str>, status: Option<&str>, mode: Mode) {
        let covers = lock(&self.shared).smart.snapshot();
        let _ = self.app.emit("desk:covers", json!({ "covers": covers, "id": id, "status": status, "mode": mode.as_str() }));
    }

    fn set_sync(&self, status: &str, message: &str) {
        {
            let mut s = mlock(&self.sync);
            s.status = status.into();
            s.message = message.into();
        }
        let _ = self.app.emit("desk:sync", self.sync_snap());
    }

    fn toast(&self, kind: &str, text: &str) {
        let _ = self.app.emit("desk:toast", json!({ "kind": kind, "text": text }));
    }

    /// Something changed in memory: save after a short quiet period.
    fn changed(&self) {
        self.save_notify.notify_one();
    }

    fn flush_now(&self) {
        let r = lock(&self.shared).ws.flush();
        if let Err(e) = r {
            self.toast("error", &format!("Not saved: {e}"));
        }
    }

    fn schedule_sync(&self) {
        if lock(&self.shared).ws.sync_enabled() {
            self.sync_notify.notify_one();
        }
    }

    fn cover_notify(self: &C) -> CoverNotify {
        let core = self.clone();
        Arc::new(move |id: &str, status: &str, mode: Mode| {
            if status == "ready" {
                let ok = lock(&core.shared).export_suggestions(id, mode);
                if ok {
                    core.changed();
                    core.schedule_sync();
                }
            }
            core.emit_covers(Some(id), Some(status), mode);
        })
    }

    /// After an edit: once the writer pauses, suggest covers if it's time (see SmartCovers::wants).
    fn consider(self: &C, id: &str, mode: Mode) {
        {
            let d = lock(&self.shared);
            let Some(a) = d.ws.article(id) else { return };
            if !d.smart.wants(a, mode) {
                return;
            }
        }
        let key = format!("{id}:{mode:?}");
        let token = self.consider_seq.fetch_add(1, Ordering::Relaxed) + 1;
        mlock(&self.consider).insert(key.clone(), token);
        let core = self.clone();
        let id = id.to_string();
        tauri::async_runtime::spawn(async move {
            let mut delay = core.cover_debounce;
            loop {
                tokio::time::sleep(delay).await;
                if mlock(&core.consider).get(&key) != Some(&token) {
                    return;
                }
                let (wants, running) = {
                    let d = lock(&core.shared);
                    match d.ws.article(&id) {
                        Some(a) => (d.smart.wants(a, mode), d.smart.running.is_some()),
                        None => (false, false),
                    }
                };
                if !wants {
                    return;
                }
                if running {
                    delay = core.cover_debounce.max(Duration::from_secs(1));
                    continue;
                }
                mlock(&core.consider).remove(&key);
                let _ = wd_core::desk::start_generation(&core.shared, &id, mode, true, core.cover_notify());
                return;
            }
        });
    }

    // ---- Sync loop: at launch, every 30 s, and a few seconds after you stop typing -------------------

    async fn sync_now(self: &C) {
        let mut follow_up = true;
        loop {
            {
                let d = lock(&self.shared);
                if !d.ws.writable() || !d.ws.sync_enabled() {
                    return;
                }
            }
            if self.sync_in_flight.swap(true, Ordering::SeqCst) {
                return;
            }
            self.set_sync("syncing", "Syncing…");
            let shared = self.shared.clone();
            let r = tauri::async_runtime::spawn_blocking(move || wd_core::syncnet::sync_once(&shared, Duration::from_secs(20))).await;
            match r.unwrap_or_else(|e| Err(anyhow::anyhow!("{e}"))) {
                Ok(out) => {
                    let covers_changed = lock(&self.shared).apply_synced_covers();
                    let time = chrono::Local::now().format("%H:%M");
                    let msg = if out.conflicts > 0 {
                        format!("Synced {time} · kept {} conflict cop{}", out.conflicts, if out.conflicts == 1 { "y" } else { "ies" })
                    } else {
                        format!("Synced {time}")
                    };
                    self.set_sync("ok", &msg);
                    self.push_state();
                    if covers_changed || out.blobs_downloaded > 0 {
                        let covers = lock(&self.shared).smart.snapshot();
                        let _ = self.app.emit("desk:covers", json!({ "covers": covers, "id": null, "status": "synced" }));
                    }
                    self.sync_in_flight.store(false, Ordering::SeqCst);
                    if out.needs_push && follow_up {
                        follow_up = false;
                        continue;
                    }
                }
                Err(e) => {
                    self.sync_in_flight.store(false, Ordering::SeqCst);
                    self.set_sync("error", &format!("Sync failed: {e}"));
                }
            }
            return;
        }
    }

    fn restart_sync_loop(self: &C) {
        if let Some(h) = mlock(&self.sync_loop).take() {
            h.abort();
        }
        let (writable, enabled) = {
            let d = lock(&self.shared);
            (d.ws.writable(), d.ws.sync_enabled())
        };
        if !writable {
            return self.set_sync("paused", "Sync paused (read-only)");
        }
        if !enabled {
            return self.set_sync("off", "Sync is off");
        }
        let core = self.clone();
        *mlock(&self.sync_loop) = Some(tauri::async_runtime::spawn(async move {
            loop {
                core.sync_now().await;
                tokio::time::sleep(SYNC_EVERY).await;
            }
        }));
    }

    // ---- Project folders ---------------------------------------------------------------------------

    /// The project's folder, made now if needed (with its drafts written into it).
    fn project_folder(&self, id: &str) -> Result<PathBuf, String> {
        // A short is only found, never made here.
        if projects::split_id(id).ok_or("No such project")?.1.is_some() {
            return mlock(&self.projects).folder(id).ok_or_else(|| "No such project".into());
        }
        let (title, article, images) = {
            let d = lock(&self.shared);
            let a = d.ws.article(id).ok_or("No such project")?.clone();
            (projects::project_title(&a), a, d.ws.store.images_dir.clone())
        };
        let folder = mlock(&self.projects).ensure(id, &title).map_err(|e| e.to_string())?;
        if let Err(e) = projects::write_drafts(&folder, &article, &images) {
            eprintln!("project drafts: {e}");
        }
        Ok(folder)
    }

    /// After an edit: once you pause, keep the project's folder named after its title and its drafts current.
    fn touch_project(self: &C, id: &str) {
        if mlock(&self.projects).folder(id).is_none() {
            return;
        }
        let token = self.consider_seq.fetch_add(1, Ordering::Relaxed) + 1;
        mlock(&self.touched).insert(id.to_string(), token);
        let core = self.clone();
        let id = id.to_string();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if mlock(&core.touched).get(&id) != Some(&token) {
                    return;
                }
                // Never move a folder a take is being written into, or one that is being edited or exported.
                let now = mlock(&core.projects).folder(&id);
                if core.recorder.busy() || now.is_some_and(|f| core.edit.in_use(&f)) {
                    continue;
                }
                mlock(&core.touched).remove(&id);
                let (article, images) = {
                    let d = lock(&core.shared);
                    match d.ws.article(&id) {
                        Some(a) => (a.clone(), d.ws.store.images_dir.clone()),
                        None => return,
                    }
                };
                let old = mlock(&core.projects).folder(&id);
                let moved = mlock(&core.projects).follow_title(&id, &projects::project_title(&article));
                match moved {
                    Ok(Some(new)) => {
                        if old.is_some() && core.recorder.project() == old {
                            core.recorder.set_project(Some(new.clone()));
                        }
                        let _ = core.app.emit("desk:project", json!({ "id": id, "folder": new }));
                    }
                    Ok(None) => {}
                    Err(e) => eprintln!("project folder: {e}"),
                }
                if let Some(folder) = mlock(&core.projects).folder(&id) {
                    if let Err(e) = projects::write_drafts(&folder, &article, &images) {
                        eprintln!("project drafts: {e}");
                    }
                }
                return;
            }
        });
    }

    // ---- Inbox -------------------------------------------------------------------------------------

    fn import_inbox(&self, manual: bool) -> Value {
        let r = {
            let mut d = lock(&self.shared);
            if !d.ws.writable() {
                return json!({ "added": 0, "errors": ["Read-only: inbox import is paused"], "addedIds": [], "archived": [] });
            }
            match d.ws.import_inbox() {
                Ok(r) => r,
                Err(e) => return json!({ "added": 0, "errors": [e.to_string()], "addedIds": [], "archived": [] }),
            }
        };
        let v = serde_json::to_value(&r).unwrap();
        if r.added > 0 || manual {
            self.push_state();
            let _ = self.app.emit("desk:inbox", &v);
        }
        if r.added > 0 {
            self.schedule_sync();
        }
        v
    }

    fn watch_inbox(self: &C) {
        use notify::{RecursiveMode, Watcher};
        let dir = lock(&self.shared).ws.store.inbox_dir.clone();
        let core = self.clone();
        let seq = Arc::new(AtomicU64::new(0));
        let w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            let relevant = ev.paths.iter().any(|p| p.parent().map_or(false, |d| d.file_name() == Some("inbox".as_ref())) && p.file_name().and_then(|n| n.to_str()).map_or(false, wd_core::inbox::is_inbox_file));
            if !relevant {
                return;
            }
            let n = seq.fetch_add(1, Ordering::SeqCst) + 1;
            let core = core.clone();
            let seq = seq.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(700)).await;
                if seq.load(Ordering::SeqCst) == n {
                    core.import_inbox(false);
                }
            });
        });
        if let Ok(mut w) = w {
            if w.watch(&dir, RecursiveMode::NonRecursive).is_ok() {
                *mlock(&self.watcher) = Some(w);
            }
        }
    }

    fn focus_window(&self) {
        if let Some(w) = self.app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

// ---- Agent bridge host ------------------------------------------------------------------------------

struct AppHost(C);

impl tools::Host for AppHost {
    fn is_live(&self) -> bool {
        true
    }
    fn state_changed(&self) {
        self.0.push_state();
        self.0.schedule_sync();
    }
    fn covers_changed(&self, id: &str, status: Option<&str>, mode: Mode) {
        self.0.emit_covers(Some(id), status, mode);
        self.0.schedule_sync();
    }
    fn sync_now(&self) -> Option<Value> {
        let core = self.0.clone();
        tauri::async_runtime::block_on(async move { core.sync_now().await });
        Some(serde_json::to_value(self.0.sync_snap()).unwrap())
    }
    fn focus_piece(&self, id: &str, mode: Option<Mode>) {
        let _ = self.0.app.emit("desk:focus", json!({ "id": id, "mode": mode.map(|m| m.as_str()) }));
        self.0.focus_window();
    }
    fn cover_notify(&self) -> CoverNotify {
        self.0.cover_notify()
    }
}

// ---- Commands -----------------------------------------------------------------------------------------

#[tauri::command]
fn init(core: State<'_, C>) -> Response {
    mark("page asked for its snapshot (init)");
    core.shown.store(true, Ordering::SeqCst);
    Response::new(core.snapshot_json())
}

enum Delta {
    Article(String),
    Full,
}

#[tauri::command]
fn op(core: State<'_, C>, name: String, args: Vec<Value>) -> Result<Response, String> {
    let core = core.inner().clone();
    let s = |i: usize| args.get(i).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let id = s(0);
    let today = model::today();
    let mut consider: Option<Mode> = None;
    let mut forget = false;
    let touch = matches!(name.as_str(), "setTitle" | "setBody" | "setYoutubeTitle" | "setYoutubeBody");
    let mut d = lock(&core.shared);
    let r: anyhow::Result<(Value, Delta)> = match name.as_str() {
        "newArticle" => d.ws.new_article().map(|id| (json!(id), Delta::Article(id))),
        "setTitle" => {
            consider = Some(Mode::X);
            d.ws.set_title(&id, &s(1)).map(|_| (Value::Null, Delta::Article(id.clone())))
        }
        "setBody" => {
            consider = Some(Mode::X);
            d.ws.set_body(&id, &s(1), today, true).map(|_| (Value::Null, Delta::Article(id.clone())))
        }
        "setYoutubeTitle" => {
            consider = Some(Mode::Youtube);
            d.ws.set_youtube_title(&id, &s(1)).map(|_| (Value::Null, Delta::Article(id.clone())))
        }
        "setYoutubeBody" => {
            consider = Some(Mode::Youtube);
            d.ws.set_youtube_body(&id, &s(1), today, true).map(|_| (Value::Null, Delta::Article(id.clone())))
        }
        "deleteArticle" => {
            forget = true;
            d.ws.delete_article(&id).map(|_| (Value::Null, Delta::Full))
        }
        "setPosted" => {
            let on = args.get(2).map_or(false, |v| v.as_bool().unwrap_or(!v.is_null()));
            // Full: posting also publishes the spark the piece was written from.
            d.ws.set_posted(&id, Mode::parse(args.get(1).and_then(|m| m.as_str())), on).map(|_| (Value::Null, Delta::Full))
        }
        "setGoal" => {
            let g = args.first().and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
            if g.is_finite() { d.ws.set_goal(g).map(|_| (Value::Null, Delta::Full)) } else { Err(anyhow::anyhow!("Goal must be a number")) }
        }
        "addNote" => d.ws.add_idea(&s(0), "added in app").map(|id| (json!(id), Delta::Full)),
        "rateSpark" => match Rating::parse(&s(1)) {
            Some(r) => {
                let text = |i: usize| args.get(i).and_then(|v| v.as_str()).map(|t| spark::clean(t).unwrap_or_default());
                d.ws.rate_spark(&id, r, text(2), text(3)).map(|_| (Value::Null, Delta::Full))
            }
            None => Err(anyhow::anyhow!("Unknown rating")),
        },
        "setSparkStatus" => match SparkStatus::parse(&s(1)) {
            Some(st) => d.ws.set_spark_status(&id, st).map(|_| (Value::Null, Delta::Full)),
            None => Err(anyhow::anyhow!("Unknown status")),
        },
        "setSparkField" => {
            let (field, value) = (s(1), s(2));
            let one = spark::clean(&value);
            let multi = Some(value.trim().to_string()).filter(|v| !v.is_empty());
            d.ws.edit_spark(&id, |i| {
                let sp = i.spark_mut();
                match field.as_str() {
                    "reason" => sp.reason = one,
                    "makeItFire" => sp.make_it_fire = one,
                    "result" => sp.result = multi,
                    "publishedLink" => {
                        if one.is_some() && sp.status != SparkStatus::Dropped {
                            sp.status = SparkStatus::Published;
                        }
                        sp.published_link = one;
                    }
                    _ => {}
                }
            })
            .map(|_| (Value::Null, Delta::Full))
        }
        "sparkToPiece" => d.ws.spark_to_piece(&id).map(|pid| (json!(pid), Delta::Full)),
        "setTaste" => d.ws.set_taste(&s(0), model::BY_YOU).map(|_| (Value::Null, Delta::Full)),
        _ => return Err(format!("unknown op {name}")),
    };
    if forget {
        d.smart.forget(&id);
    }
    #[derive(Serialize)]
    struct Out<'a> {
        ok: bool,
        result: Value,
        error: Option<String>,
        delta: DeltaOut<'a>,
    }
    #[derive(Serialize)]
    struct DeltaOut<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        state: Option<&'a model::AppState>,
        #[serde(skip_serializing_if = "Option::is_none")]
        article: Option<&'a model::Article>,
        #[serde(skip_serializing_if = "Option::is_none")]
        accountability: Option<&'a model::Accountability>,
    }
    let (ok, result, error, delta) = match r {
        Ok((v, delta)) => (true, v, None, delta),
        Err(e) => (false, Value::Null, Some(e.to_string()), Delta::Full),
    };
    let delta = match delta {
        Delta::Article(aid) => match d.ws.state.article(&aid) {
            Some(a) => DeltaOut { state: None, article: Some(a), accountability: Some(&d.ws.state.accountability) },
            None => DeltaOut { state: Some(&d.ws.state), article: None, accountability: None },
        },
        Delta::Full => DeltaOut { state: Some(&d.ws.state), article: None, accountability: None },
    };
    let json = serde_json::to_string(&Out { ok, result, error, delta }).unwrap();
    drop(d);
    if ok {
        core.changed();
        core.schedule_sync();
        if let Some(m) = consider {
            core.consider(&id, m);
        }
        if touch {
            core.touch_project(&id);
        }
        if forget {
            mlock(&core.projects).forget(&id);
        }
    }
    Ok(Response::new(json))
}

#[tauri::command]
fn check_inbox(core: State<'_, C>) -> Value {
    core.import_inbox(true)
}

#[tauri::command]
fn set_sync(core: State<'_, C>, server_url: String, enabled: bool) -> Value {
    let r = lock(&core.shared).ws.set_sync_config(&server_url, enabled);
    if let Err(e) = r {
        return json!({ "ok": false, "error": e.to_string() });
    }
    core.restart_sync_loop();
    json!({ "ok": true, "sync": core.sync_snap() })
}

#[tauri::command]
async fn sync_now(core: State<'_, C>) -> Result<SyncSnap, String> {
    let core = core.inner().clone();
    core.sync_now().await;
    Ok(core.sync_snap())
}

fn body_bytes<'a>(req: &'a Request<'_>) -> Result<&'a [u8], String> {
    match req.body() {
        InvokeBody::Raw(b) => Ok(b),
        _ => Err("expected raw bytes".into()),
    }
}
fn header_name(req: &Request<'_>, fallback: &str) -> String {
    let raw = req.headers().get("x-name").and_then(|v| v.to_str().ok()).unwrap_or("");
    urlencoding::decode(raw).map(|s| s.into_owned()).unwrap_or_default().chars().take(200).collect::<String>().trim().to_string().chars().collect::<String>()
        .pipe(|s| if s.is_empty() { fallback.to_string() } else { s })
}

trait Pipe: Sized {
    fn pipe<R>(self, f: impl FnOnce(Self) -> R) -> R {
        f(self)
    }
}
impl<T> Pipe for T {}

/// Safe file name: letters, numbers, spaces and a little punctuation.
/// Answers a window request on the main thread. A panic there would stop the whole app (the event loop ends on a
/// panic), so one bad answer to a request the page already dropped is logged and ignored instead.
fn respond_safely(responder: tauri::UriSchemeResponder, resp: tauri::http::Response<Vec<u8>>) {
    if let Err(e) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || responder.respond(resp))) {
        let what = e.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| e.downcast_ref::<String>().cloned());
        eprintln!("respond: panic answering a window request (ignored): {}", what.unwrap_or_default());
    }
}

fn safe_name(name: &str, extra: &[char], max: usize, fallback: &str) -> String {
    let s: String = name.chars().filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '_' || *c == '-' || extra.contains(c)).collect();
    let s: String = s.trim().chars().take(max).collect();
    if s.is_empty() { fallback.into() } else { s }
}

async fn on_main<R: Send + 'static>(app: &AppHandle, f: impl FnOnce(objc2::MainThreadMarker) -> R + Send + 'static) -> Option<R> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let mtm = objc2::MainThreadMarker::new().expect("main thread");
        let _ = tx.send(f(mtm));
    })
    .ok()?;
    rx.await.ok()
}

#[tauri::command]
async fn export_cover(core: State<'_, C>, request: Request<'_>) -> Result<Option<String>, String> {
    let bytes = body_bytes(&request)?.to_vec();
    let name = header_name(&request, "cover");
    let safe = safe_name(&name, &[], 60, "cover");
    let dir = lock(&core.shared).ws.store.covers_dir.clone();
    let target = if opener::automated() {
        Some(dir.join(format!("{safe}.png")))
    } else {
        let d2 = dir.clone();
        on_main(&core.app, move |mtm| macos::save_png(mtm, &d2, &format!("{safe}.png"))).await.flatten()
    };
    let Some(target) = target else { return Ok(None) };
    std::fs::write(&target, bytes).map_err(|e| e.to_string())?;
    Ok(Some(target.display().to_string()))
}

#[tauri::command]
fn reveal(core: State<'_, C>, which: String) {
    let st = lock(&core.shared).ws.store.clone();
    match which.as_str() {
        "inbox" => opener::open(&st.inbox_dir),
        "covers" => opener::open(&st.covers_dir),
        "data" => opener::open(&st.root),
        "state" => opener::reveal(&st.state_file),
        w if Path::new(w).starts_with(&st.covers_dir) => opener::reveal(w),
        _ => false,
    };
}

/// Opens a spark's source in the default browser. Only http(s) links with a host.
#[tauri::command]
fn open_link(url: String) -> bool {
    match wd_core::workspace::valid_server_url(&url) {
        Some(u) => opener::open(u.as_str()),
        None => false,
    }
}

// ---- Projects & the Record step -------------------------------------------------------------------------

/// Opens the Record step on a project: makes its folder, starts the recorder and points it there.
#[tauri::command]
fn rec_open(core: State<'_, C>, id: String) -> Value {
    let core = core.inner().clone();
    let folder = match core.project_folder(&id) {
        Ok(f) => f,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    if let Err(e) = core.recorder.ensure() {
        return json!({ "ok": false, "error": e, "folder": folder });
    }
    core.recorder.set_project(Some(folder.clone()));
    core.recorder.set_visible(true);
    json!({ "ok": true, "folder": folder, "rec": core.recorder.cached() })
}

/// Left the Record step: the preview stops and the mic is released (unless a take is recording).
#[tauri::command]
fn rec_close(core: State<'_, C>) {
    core.recorder.set_visible(false);
}

#[tauri::command]
fn rec_send(core: State<'_, C>, cmd: Value) {
    core.recorder.send(cmd);
}

#[tauri::command]
fn rec_snapshot(core: State<'_, C>) -> Value {
    core.recorder.cached()
}

/// Shows the project's folder in Finder (making it if needed).
#[tauri::command]
fn reveal_project(core: State<'_, C>, id: String) -> Value {
    match core.project_folder(&id) {
        Ok(f) => {
            opener::open(&f);
            json!({ "ok": true, "folder": f })
        }
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// The project's folder if it has one (doesn't make it).
#[tauri::command]
fn project_info(core: State<'_, C>, id: String) -> Value {
    let p = mlock(&core.projects);
    json!({ "folder": p.folder(&id), "root": p.root() })
}

// ---- The Edit step (editjob.rs & remote_edit.rs) -----------------------------------------------------------

struct RemoteBackend {
    core: C,
    last_miss_sync: Mutex<Option<std::time::Instant>>,
}

impl RemoteBackend {
    fn new(core: C) -> Self {
        Self { core, last_miss_sync: Mutex::new(None) }
    }

    fn resolve_folder(&self, id: &str) -> Result<PathBuf, String> {
        match self.core.project_folder(id) {
            Ok(f) => Ok(f),
            Err(e) if e == "No such project" => {
                // Rate-limited sync fallback so an unknown ID cannot trigger repeated syncs.
                let should_sync = {
                    let can_sync = {
                        let d = lock(&self.core.shared);
                        d.ws.writable() && d.ws.sync_enabled()
                    };
                    if !can_sync {
                        false
                    } else {
                        let mut last = mlock(&self.last_miss_sync);
                        if last.map_or(true, |t| t.elapsed() >= Duration::from_secs(15)) {
                            *last = Some(std::time::Instant::now());
                            true
                        } else {
                            false
                        }
                    }
                };
                if should_sync {
                    tauri::async_runtime::block_on(self.core.sync_now());
                    self.core.project_folder(id)
                } else {
                    Err(e)
                }
            }
            Err(e) => Err(e),
        }
    }
}

impl remote_edit::RemoteEditBackend for RemoteBackend {
    fn host_name(&self) -> String {
        remote_edit::local_hostname()
    }
    fn is_running(&self) -> bool {
        self.core.edit.any_running()
    }
    fn open(&self, id: &str) -> Value {
        match self.resolve_folder(id) {
            Ok(f) => json!({ "ok": true, "state": self.core.edit.open(&f) }),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    fn state(&self, id: &str) -> Value {
        match self.resolve_folder(id) {
            Ok(f) => {
                self.core.edit.ensure_allowed(&f);
                self.core.edit.ensure_watched(&f);
                json!({ "ok": true, "state": self.core.edit.state(&f) })
            }
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    fn save(&self, id: &str, edit: Value, base_rev: i64) -> Value {
        match self.resolve_folder(id) {
            Ok(f) => self.core.edit.save(&f, edit, base_rev),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    fn start(
        &self,
        id: &str,
        brief: &str,
        resume: bool,
        quick: bool,
        model: Option<String>,
        provider: editjob::Provider,
        effort: Option<String>,
    ) -> Value {
        let r = self
            .resolve_folder(id)
            .and_then(|f| self.core.edit.start(&f, brief, resume, quick, model, provider, effort).map(|_| f));
        match r {
            Ok(f) => json!({ "ok": true, "state": self.core.edit.state(&f) }),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    fn resume(&self, id: &str, message: Option<String>, model: Option<String>, effort: Option<String>) -> Value {
        let r = self
            .resolve_folder(id)
            .and_then(|f| self.core.edit.resume(&f, message, model, effort).map(|_| f));
        match r {
            Ok(f) => json!({ "ok": true, "state": self.core.edit.state(&f) }),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    fn cancel(&self, id: Option<&str>) -> bool {
        id.and_then(|pid| self.resolve_folder(pid).ok()).is_some_and(|f| self.core.edit.cancel_for(&f))
    }
    fn run(&self, id: &str, args: Vec<String>, tag: String) -> Value {
        match self.resolve_folder(id) {
            Ok(f) => tauri::async_runtime::block_on(self.core.edit.run(&f, args, tag)),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    fn files(&self, id: &str, dir: &str) -> Value {
        let r = self.resolve_folder(id).and_then(|f| {
            self.core.edit.ensure_allowed(&f);
            projectfiles::list(&f, dir)
        });
        r.unwrap_or_else(|e| json!({ "ok": false, "error": e }))
    }
    fn add_file(&self, id: &str, dir: &str, name: &str, src: &mut dyn std::io::Read, len: u64) -> Value {
        let r = self.resolve_folder(id).and_then(|f| {
            self.core.edit.ensure_allowed(&f);
            projectfiles::add_stream(&f, dir, name, src, len)
        });
        r.unwrap_or_else(|e| json!({ "ok": false, "error": e }))
    }
    fn cancel_run(&self, id: Option<&str>, tag: &str) -> bool {
        let folder = id.and_then(|pid| self.resolve_folder(pid).ok());
        if id.is_some() && folder.is_none() {
            return false;
        }
        self.core.edit.cancel_run_for(folder.as_deref(), tag)
    }
    fn overview(&self, ids: &[String]) -> Value {
        self.core.overview(ids)
    }
    fn line(&self, op: &str, id: Option<&str>, value: Option<usize>) -> Value {
        self.core.edit_line(op, id.map(|i| self.resolve_folder(i)), value)
    }
    fn allowed_roots(&self) -> Arc<Mutex<Vec<PathBuf>>> {
        self.core.edit.allowed_roots()
    }
    fn subscribe(&self) -> tokio::sync::broadcast::Receiver<(String, Value)> {
        self.core.edit.subscribe()
    }
    fn brand(&self, op: &str, payload: &Value) -> Value {
        self.core.brand(op, payload)
    }
    fn update_check(&self) -> Value {
        let host = self.host_name();
        match tauri::async_runtime::block_on(run_app_update(&self.core.app, None, true)) {
            Ok(mut v) => {
                if let Some(o) = v.as_object_mut() {
                    o.insert("ok".into(), json!(true));
                    o.insert("host".into(), json!(host));
                }
                v
            }
            Err(e) => json!({ "ok": false, "host": host, "error": e }),
        }
    }
    fn update_install(&self, version: &str) -> Value {
        let host = self.host_name();
        match tauri::async_runtime::block_on(run_app_update(&self.core.app, Some(version.to_string()), true)) {
            Ok(mut v) => {
                if let Some(o) = v.as_object_mut() {
                    o.insert("ok".into(), json!(true));
                    o.insert("host".into(), json!(host));
                }
                v
            }
            Err(e) => json!({ "ok": false, "host": host, "error": e }),
        }
    }
}

impl Core {
    fn overview(&self, ids: &[String]) -> Value {
        let mut out = serde_json::Map::new();
        for id in ids.iter().take(overview::MAX_IDS) {
            let folder = mlock(&self.projects).folder(id);
            let status = folder.map(|f| {
                // Its thumbnail and (once it is edited) its changes.
                self.edit.ensure_allowed(&f);
                let mut v = overview::status(&f, self.edit.live(&f));
                if matches!(projects::split_id(id), Some((_, None))) {
                    v["shorts"] = projects::shorts(&f)
                        .into_iter()
                        .map(|slug| {
                            let child = f.join("Shorts").join(&slug);
                            let mut c = overview::status(&child, self.edit.live(&child));
                            c["id"] = json!(format!("{id}/shorts/{slug}"));
                            c["slug"] = json!(slug);
                            c
                        })
                        .collect();
                }
                v
            });
            out.insert(id.clone(), status.unwrap_or(Value::Null));
        }
        self.edit.make_thumbs();
        json!({ "ok": true, "projects": out, "limit": self.edit.limit(), "maxLimit": editjob::MAX_PARALLEL_EDITS,
            "mediaBase": self.edit.media_base(), "toolkit": self.edit.toolkit() })
    }

    fn edit_line(&self, op: &str, folder: Option<Result<PathBuf, String>>, value: Option<usize>) -> Value {
        let named = || folder.clone().unwrap_or_else(|| Err("No such project".into()));
        let r = match op {
            "limit" => value.ok_or_else(|| "How many at once?".to_string()).and_then(|n| self.edit.set_limit(n)).map(|n| json!({ "ok": true, "limit": n })),
            "start" => named().and_then(|f| self.edit.start_queued(&f)).map(|_| json!({ "ok": true })),
            "discard" => named().map(|f| json!({ "ok": self.edit.discard_queued(&f) })),
            _ => Err(format!("Unknown: {op}")),
        };
        r.unwrap_or_else(|e| json!({ "ok": false, "error": e }))
    }

    fn move_take(&self, from: &str, to: &str, take: &str) -> Result<PathBuf, String> {
        if matches!(projects::split_id(to), Some((_, Some(_)))) {
            return Err("A short uses its video’s takes. Move it to the video instead.".into());
        }
        let from = mlock(&self.projects).folder(from).ok_or("That video has no takes.")?;
        if self.recorder.take_busy(take) {
            return Err("That take is still being copied or synced. Move it when it’s done.".into());
        }
        if self.edit.in_use(&from) {
            return Err("That video is being edited right now. Move the take when the edit is done.".into());
        }
        let to = self.project_folder(to)?;
        if self.edit.in_use(&to) {
            return Err("The other video is being edited right now. Move the take when that’s done.".into());
        }
        let moved = takemove::move_take(&from, &to, take)?;
        self.recorder.reload_takes();
        for f in [&from, &to] {
            self.edit.changed(f, "takes");
        }
        Ok(moved)
    }

    /// A request of the Brand page to this Mac. `toolkit`: what's installed, and where the page draws from.
    fn brand(&self, op: &str, payload: &Value) -> Value {
        if op == "toolkit" {
            self.edit.allow_default_roots(&mlock(&self.projects).root());
            return json!({ "ok": true, "toolkit": self.edit.toolkit() });
        }
        self.brands.call(op, payload)
    }

    fn remote_mgr(&self) -> Option<Arc<remote_edit::RemoteEditManager>> {
        mlock(&self.remote_edit).clone()
    }

    fn remote_client(&self) -> Option<Arc<remote_edit::RemoteClient>> {
        self.remote_mgr().and_then(|m| m.active_client())
    }
}

fn edit_folder(core: &C, id: &str) -> Result<PathBuf, String> {
    core.project_folder(id)
}

/// One request of the Brand page (brandjob.rs), answered by the Mac that edits. Brings what drawing needs along.
#[tauri::command]
async fn brand_call(core: State<'_, C>, op: String, payload: Value) -> Result<Value, String> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(client) = core.remote_client() {
            return client.brand(&op, &payload, core.edit.remote_media_base().as_deref());
        }
        let mut r = core.brand(&op, &payload);
        if let Some(o) = r.as_object_mut() {
            o.insert("mediaBase".into(), json!(core.edit.media_base()));
        }
        r
    })
    .await
    .map_err(|e| e.to_string())
}

/// Opens the Edit step on a project: its timeline, the agent job, the brief, takes and exports.
#[tauri::command]
async fn edit_open(core: State<'_, C>, id: String) -> Result<Value, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        let media_base = core.edit.remote_media_base();
        let cache = core.edit.remote_media_cache();
        let upstream = mediaserver::RemoteUpstream {
            base_url: client.base_url().to_string(),
            token: client.token().to_string(),
        };
        let res = tauri::async_runtime::spawn_blocking(move || client.open(&id, media_base.as_deref()))
            .await
            .map_err(|e| e.to_string())?;
        if res["ok"].as_bool() == Some(true) {
            if let Some(cache) = cache {
                cache.prefetch_project(upstream, &res["state"]);
            }
        }
        return Ok(res);
    }
    Ok(match edit_folder(&core, &id) {
        Ok(f) => json!({ "ok": true, "state": core.edit.open(&f) }),
        Err(e) => json!({ "ok": false, "error": e }),
    })
}

#[tauri::command]
fn edit_leave(core: State<'_, C>) {
    if let Some(cache) = core.edit.remote_media_cache() {
        cache.pause_prefetch();
    }
}

#[tauri::command]
async fn edit_state(core: State<'_, C>, id: String) -> Result<Value, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        let media_base = core.edit.remote_media_base();
        return tauri::async_runtime::spawn_blocking(move || client.state(&id, media_base.as_deref()))
            .await
            .map_err(|e| e.to_string());
    }
    Ok(match edit_folder(&core, &id) {
        Ok(f) => json!({ "ok": true, "state": core.edit.state(&f) }),
        Err(e) => json!({ "ok": false, "error": e }),
    })
}

/// Saves the window's adjusted timeline; refused (with the current one) if it changed since `base_rev`.
/// `expected_remote` guards against a save landing on the wrong Mac during a Local <-> Remote switch.
#[tauri::command]
async fn edit_save(core: State<'_, C>, id: String, edit: Value, base_rev: i64, expected_remote: Option<String>) -> Result<Value, String> {
    let core = core.inner().clone();
    let active = core.remote_client();
    let active_url = active.as_ref().map(|c| c.base_url().to_string());
    if let Some(expected) = expected_remote {
        let want = if expected.is_empty() { None } else { Some(expected) };
        if want != active_url {
            return Ok(json!({ "ok": false, "error": "Editing host changed; save cancelled." }));
        }
    }
    if let Some(client) = active {
        return tauri::async_runtime::spawn_blocking(move || client.save(&id, edit, base_rev))
            .await
            .map_err(|e| e.to_string());
    }
    Ok(match edit_folder(&core, &id) {
        Ok(f) => core.edit.save(&f, edit, base_rev),
        Err(e) => json!({ "ok": false, "error": e }),
    })
}

/// Starts the editing agent with this brief (`resume`: a revision of the last edit).
#[tauri::command]
async fn edit_start(core: State<'_, C>, id: String, brief: String, resume: bool, quick: Option<bool>, model: Option<String>, provider: Option<editjob::Provider>, effort: Option<String>) -> Result<Value, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        let media_base = core.edit.remote_media_base();
        let quick = quick.unwrap_or(false);
        let provider = provider.unwrap_or_default();
        return tauri::async_runtime::spawn_blocking(move || client.start(&id, &brief, resume, quick, model, provider, effort, media_base.as_deref()))
            .await
            .map_err(|e| e.to_string());
    }
    let r = edit_folder(&core, &id).and_then(|f| core.edit.start(&f, &brief, resume, quick.unwrap_or(false), model, provider.unwrap_or_default(), effort).map(|_| f));
    Ok(match r {
        Ok(f) => json!({ "ok": true, "state": core.edit.state(&f) }),
        Err(e) => json!({ "ok": false, "error": e }),
    })
}

/// Resumes an interrupted editing session (`Edit/session.json`), keeping the timeline and log intact.
#[tauri::command]
async fn edit_resume(core: State<'_, C>, id: String, message: Option<String>, model: Option<String>, effort: Option<String>) -> Result<Value, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        let media_base = core.edit.remote_media_base();
        return tauri::async_runtime::spawn_blocking(move || client.resume(&id, message, model, effort, media_base.as_deref()))
            .await
            .map_err(|e| e.to_string());
    }
    let r = edit_folder(&core, &id).and_then(|f| core.edit.resume(&f, message, model, effort).map(|_| f));
    Ok(match r {
        Ok(f) => json!({ "ok": true, "state": core.edit.state(&f) }),
        Err(e) => json!({ "ok": false, "error": e }),
    })
}

#[tauri::command]
async fn edit_cancel(core: State<'_, C>, id: Option<String>) -> Result<bool, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        return tauri::async_runtime::spawn_blocking(move || client.cancel(id.as_deref()))
            .await
            .map_err(|e| e.to_string());
    }
    // Several projects can be edited at once: only ever stop the one that was named.
    Ok(id.as_deref().and_then(|pid| edit_folder(&core, pid).ok()).is_some_and(|f| core.edit.cancel_for(&f)))
}

/// Runs one `cdedit` command for the project (re-render a graphic, export…); output streams as `edit:run`.
#[tauri::command]
async fn edit_run(core: State<'_, C>, id: String, args: Vec<String>, tag: String) -> Result<Value, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        return Ok(match tauri::async_runtime::spawn_blocking(move || client.run(&id, args, tag)).await {
            Ok(v) => v,
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        });
    }
    let f = match edit_folder(&core, &id) {
        Ok(f) => f,
        Err(e) => return Ok(json!({ "ok": false, "error": e })),
    };
    Ok(core.edit.run(&f, args, tag).await)
}

#[tauri::command]
async fn edit_run_cancel(core: State<'_, C>, tag: String, id: Option<String>) -> Result<bool, String> {
    let core = core.inner().clone();
    if let Some(client) = core.remote_client() {
        return tauri::async_runtime::spawn_blocking(move || client.cancel_run(id.as_deref(), &tag))
            .await
            .map_err(|e| e.to_string());
    }
    let folder = id.as_deref().and_then(|pid| edit_folder(&core, pid).ok());
    if id.is_some() && folder.is_none() {
        return Ok(false);
    }
    Ok(core.edit.cancel_run_for(folder.as_deref(), &tag))
}

/// What is going on with many projects at once, for the lists of videos (overview.rs). Makes no folders.
#[tauri::command]
async fn edit_overview(core: State<'_, C>, ids: Vec<String>) -> Result<Value, String> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || match core.remote_client() {
        Some(client) => client.overview(&ids, core.edit.remote_media_base().as_deref()),
        None => core.overview(&ids),
    })
    .await
    .map_err(|e| e.to_string())
}

/// The line of edits: `limit` (how many at once), `start` (one that is left waiting), `discard` (forget it).
#[tauri::command]
async fn edit_line(core: State<'_, C>, op: String, id: Option<String>, value: Option<usize>) -> Result<Value, String> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || match core.remote_client() {
        Some(client) => client.line(&op, id.as_deref(), value),
        None => core.edit_line(&op, id.as_deref().map(|i| edit_folder(&core, i)), value),
    })
    .await
    .map_err(|e| e.to_string())
}

/// Moves a finished take to another video (takemove.rs). Recording happens on this Mac, so this does too.
#[tauri::command]
async fn rec_move_take(core: State<'_, C>, from: String, to: String, take: String) -> Result<Value, String> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || match core.move_take(&from, &to, &take) {
        Ok(folder) => json!({ "ok": true, "folder": folder }),
        Err(e) => json!({ "ok": false, "error": e }),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn edit_download_export(core: State<'_, C>, path: String) -> Result<Value, String> {
    let core = core.inner().clone();
    let Some(client) = core.remote_client() else {
        return Ok(json!({ "ok": false, "error": "Not connected to a remote Mac." }));
    };
    let downloads = store::home().join("Downloads");
    let res = tauri::async_runtime::spawn_blocking(move || client.download_export(&path, &downloads))
        .await
        .map_err(|e| e.to_string())?;
    match res {
        Ok(saved) => {
            opener::reveal(&saved);
            Ok(json!({ "ok": true, "path": saved }))
        }
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

// ---- Project files (projectfiles.rs): here, or on the Mac this one edits on -------------------------------

/// What's in a folder of the project, with the address the window loads the files from.
#[tauri::command]
async fn files_list(core: State<'_, C>, id: String, dir: String) -> Result<Value, String> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(client) = core.remote_client() {
            let mut v = client.files(&id, &dir);
            v["mediaBase"] = json!(core.edit.remote_media_base());
            v["host"] = json!(client.host_label());
            return v;
        }
        let r = edit_folder(&core, &id).and_then(|f| {
            core.edit.ensure_allowed(&f);
            projectfiles::list(&f, &dir)
        });
        match r {
            Ok(mut v) => {
                v["mediaBase"] = json!(core.edit.media_base());
                v
            }
            Err(e) => json!({ "ok": false, "error": e }),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Set by `files_stop`, read by the upload that is running.
static STOP_UPLOAD: AtomicBool = AtomicBool::new(false);

/// Adds files to the project, one after another. One that fails doesn't stop the rest.
fn add_files(core: &C, id: &str, dir: &str, files: &[(String, PathBuf)]) -> Value {
    let client = core.remote_client();
    let local = if client.is_none() { Some(edit_folder(core, id)) } else { None };
    STOP_UPLOAD.store(false, Ordering::SeqCst);
    let (mut added, mut errors) = (vec![], vec![]);
    for (name, from) in files {
        if STOP_UPLOAD.load(Ordering::SeqCst) {
            break;
        }
        let r = match (&client, &local) {
            (Some(c), _) => {
                let total = std::fs::metadata(from).map(|m| m.len()).unwrap_or(0);
                let last = std::cell::Cell::new(std::time::Instant::now());
                c.add_file(id, dir, name, from, &|done| {
                    if last.get().elapsed() > Duration::from_millis(200) {
                        last.set(std::time::Instant::now());
                        let _ = core.app.emit("files:progress", json!({ "id": id, "name": name, "done": done, "total": total }));
                    }
                    !STOP_UPLOAD.load(Ordering::SeqCst)
                })
            }
            (None, Some(Ok(f))) => {
                core.edit.ensure_allowed(f);
                projectfiles::add_copy(f, dir, name, from).unwrap_or_else(|e| json!({ "ok": false, "error": e }))
            }
            (_, Some(Err(e))) => json!({ "ok": false, "error": e }),
            _ => unreachable!("either remote or local"),
        };
        if r["ok"] == json!(true) {
            added.push(r["file"].clone());
        } else if !STOP_UPLOAD.load(Ordering::SeqCst) {
            errors.push(r["error"].clone());
        }
    }
    json!({ "ok": errors.is_empty(), "files": added, "error": errors.first(), "stopped": STOP_UPLOAD.load(Ordering::SeqCst) })
}

fn named(files: Vec<PathBuf>) -> Vec<(String, PathBuf)> {
    files.into_iter().map(|p| (p.file_name().map(|n| macos::composed(&n.to_string_lossy())).unwrap_or_default(), p)).collect()
}

/// Adds the files the person just copied, dropped, or now picks. The paths come from the system, never from the
/// page. No files (an image copied in a browser has no file): the page sends the bytes with `files_add_bytes`.
#[tauri::command]
async fn files_add(core: State<'_, C>, id: String, dir: String, from: String) -> Result<Value, String> {
    let core = core.inner().clone();
    let files = match from.as_str() {
        "clipboard" | "drop" => {
            let drag = from == "drop";
            on_main(&core.app, move |_| macos::pasteboard_files(drag)).await.unwrap_or_default()
        }
        "pick" => on_main(&core.app, macos::pick_files).await.unwrap_or_default(),
        _ => return Err("unknown source".into()),
    };
    tauri::async_runtime::spawn_blocking(move || add_files(&core, &id, &dir, &named(files))).await.map_err(|e| e.to_string())
}

/// Adds one file from its bytes.
#[tauri::command]
async fn files_add_bytes(core: State<'_, C>, request: Request<'_>) -> Result<Value, String> {
    let header = |k: &str| {
        let raw = request.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("");
        urlencoding::decode(raw).map(|s| s.into_owned()).unwrap_or_default()
    };
    let (id, dir, name) = (header("x-id"), header("x-dir"), header_name(&request, "Pasted file"));
    let mut tmp = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut tmp, body_bytes(&request)?).map_err(|e| e.to_string())?;
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || add_files(&core, &id, &dir, &[(name, tmp.path().to_path_buf())])).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn files_stop() {
    STOP_UPLOAD.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn remote_edit_status(core: State<'_, C>) -> Value {
    core.remote_mgr()
        .map(|m| m.status())
        .unwrap_or_else(|| json!({ "host": { "enabled": false }, "client": { "enabled": false, "status": "off" } }))
}

#[tauri::command]
async fn remote_edit_set_host(core: State<'_, C>, enabled: bool, port: Option<u16>, rotate_token: Option<bool>, allow_lan: Option<bool>) -> Result<Value, String> {
    let Some(mgr) = core.remote_mgr() else {
        return Ok(json!({ "ok": false, "error": "Remote Edit is not initialized." }));
    };
    let rotate = rotate_token.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || mgr.set_host(enabled, port, rotate, allow_lan))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remote_edit_set_client(core: State<'_, C>, enabled: bool, url: String, token: String) -> Result<Value, String> {
    let Some(mgr) = core.remote_mgr() else {
        return Ok(json!({ "ok": false, "error": "Remote Edit is not initialized." }));
    };
    tauri::async_runtime::spawn_blocking(move || mgr.set_client(enabled, &url, &token))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remote_edit_test(core: State<'_, C>, url: String, token: String) -> Result<Value, String> {
    let Some(mgr) = core.remote_mgr() else {
        return Ok(json!({ "ok": false, "error": "Remote Edit is not initialized." }));
    };
    tauri::async_runtime::spawn_blocking(move || mgr.test_connection(&url, &token))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remote_edit_update_check(core: State<'_, C>) -> Result<Value, String> {
    let Some(rc) = core.remote_client() else {
        return Ok(json!({ "ok": false, "error": "Remote Edit is not connected." }));
    };
    tauri::async_runtime::spawn_blocking(move || rc.update_check())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remote_edit_update_install(core: State<'_, C>, version: String) -> Result<Value, String> {
    let Some(rc) = core.remote_client() else {
        return Ok(json!({ "ok": false, "error": "Remote Edit is not connected." }));
    };
    tauri::async_runtime::spawn_blocking(move || rc.update_install(&version))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remote_edit_host_health(core: State<'_, C>) -> Result<Value, String> {
    let Some(rc) = core.remote_client() else {
        return Ok(json!({ "ok": false, "error": "Remote Edit is not connected." }));
    };
    tauri::async_runtime::spawn_blocking(move || match rc.health() {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    })
    .await
    .map_err(|e| e.to_string())
}

/// A line from the window for the app log (~/Library/Logs/Content Desk/app.log): playback stalls and the like,
/// so a problem seen on screen leaves a trace.
#[tauri::command]
fn ui_log(line: String) {
    let line: String = line.chars().filter(|c| !c.is_control()).take(600).collect();
    eprintln!("ui: {line}");
}

/// Shows a file in the Finder (an export).
#[tauri::command]
fn reveal_path(path: String) -> bool {
    let p = PathBuf::from(&path);
    p.exists() && opener::reveal(&p)
}

#[tauri::command]
fn select_cover(core: State<'_, C>, id: String, choice: Option<Value>, mode: Option<String>) -> Value {
    let mode = Mode::parse(mode.as_deref());
    let choice: Option<LocalChoice> = choice.filter(|c| !c.is_null()).and_then(|c| serde_json::from_value(c).ok());
    let (changed, snap) = {
        let mut d = lock(&core.shared);
        let changed = d.select_cover(&id, choice, mode);
        (changed, d.smart.snapshot())
    };
    if changed {
        core.changed();
        core.schedule_sync();
    }
    core.emit_covers(Some(&id), None, mode);
    snap
}

#[tauri::command]
fn cover_settings(core: State<'_, C>, settings: serde_json::Map<String, Value>) -> Value {
    let snap = {
        let mut d = lock(&core.shared);
        let _ = d.smart.set_settings(&settings);
        d.smart.snapshot()
    };
    let _ = core.app.emit("desk:covers", json!({ "covers": snap, "id": null, "status": null, "mode": "x" }));
    snap
}

#[tauri::command]
fn consider_covers(core: State<'_, C>, id: String, mode: Option<String>) {
    core.inner().consider(&id, Mode::parse(mode.as_deref()));
}

#[tauri::command]
fn suggest_covers(core: State<'_, C>, id: String, mode: Option<String>) -> Value {
    let mode = Mode::parse(mode.as_deref());
    {
        let d = lock(&core.shared);
        if d.ws.article(&id).is_none() {
            return json!({ "ok": false, "error": "No such piece" });
        }
        if d.smart.bin.is_none() {
            return json!({ "ok": false, "error": "Codex isn’t installed (looked for the codex command)" });
        }
        if let Some(r) = &d.smart.running {
            return json!({ "ok": false, "error": format!("Codex is already drawing {}", if r.mode == "youtube" { "thumbnails" } else { "covers" }) });
        }
    }
    match wd_core::desk::start_generation(&core.shared, &id, mode, false, core.inner().cover_notify()) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
async fn cover_image(core: State<'_, C>, file: String) -> Result<Response, String> {
    let p = lock(&core.shared).smart.image_path(&file).map_err(|e| e.to_string())?;
    tokio::fs::read(&p).await.map(Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_image(core: State<'_, C>, hash: String, ext: String) -> Result<Response, String> {
    let p = lock(&core.shared).ws.image_path(&hash, &ext).map_err(|e| e.to_string())?;
    tokio::fs::read(&p).await.map(Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_image(core: State<'_, C>, request: Request<'_>) -> Value {
    let bytes = match body_bytes(&request) {
        Ok(b) => b,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    match lock(&core.shared).ws.save_image(bytes) {
        Ok((hash, ext)) => json!({ "ok": true, "image": { "hash": hash, "ext": ext } }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
async fn pick_images(core: State<'_, C>) -> Result<Value, String> {
    if opener::automated() {
        return Ok(json!({ "ok": true, "images": [] }));
    }
    let files = on_main(&core.app, macos::pick_images).await.unwrap_or_default();
    let (mut images, mut errors) = (vec![], vec![]);
    for f in files {
        let base = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let r = (|| -> anyhow::Result<(String, String)> {
            if std::fs::metadata(&f)?.len() > MAX_PICK_BYTES {
                anyhow::bail!("too large");
            }
            let bytes = std::fs::read(&f)?;
            lock(&core.shared).ws.save_image(&bytes)
        })();
        match r {
            Ok((hash, ext)) => images.push(json!({ "hash": hash, "ext": ext })),
            Err(e) => errors.push(format!("{base}: {e}")),
        }
    }
    Ok(json!({ "ok": errors.is_empty(), "images": images, "error": errors.join("; ") }))
}

#[tauri::command]
fn clipboard_write(text: Option<String>, html: Option<String>) -> bool {
    macos::copy_text(text.as_deref().unwrap_or(""), html.as_deref())
}

#[tauri::command]
fn clipboard_image(request: Request<'_>) -> bool {
    match body_bytes(&request) {
        Ok(b) if doc::is_png(b) => macos::copy_png(b),
        _ => false,
    }
}

/// Writes a rendered cover to the drag folder ahead of a drag. Returns its path.
#[tauri::command]
fn drag_prepare(core: State<'_, C>, request: Request<'_>) -> Result<String, String> {
    let bytes = body_bytes(&request)?;
    let name = safe_name(&header_name(&request, "cover"), &['.', '–'], 80, "cover");
    std::fs::create_dir_all(&core.drag_dir).map_err(|e| e.to_string())?;
    let file = core.drag_dir.join(format!("{name}.png"));
    std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
    Ok(file.display().to_string())
}

/// Runs on the main thread (sync command), while the mouse is still down from the page's dragstart.
#[tauri::command]
fn start_drag(core: State<'_, C>, window: tauri::WebviewWindow, what: Value) {
    let file = if let Some(img) = what.get("image") {
        let (h, e) = (img.get("hash").and_then(|v| v.as_str()).unwrap_or(""), img.get("ext").and_then(|v| v.as_str()).unwrap_or(""));
        lock(&core.shared).ws.image_path(h, e).ok()
    } else if let Some(f) = what.get("file").and_then(|v| v.as_str()) {
        let p = PathBuf::from(f);
        (p.parent() == Some(core.drag_dir.as_path())).then_some(p)
    } else {
        None
    };
    let Some(file) = file.filter(|f| f.exists()) else { return };
    let Some(mtm) = objc2::MainThreadMarker::new() else { return };
    if let Ok(ns) = window.ns_window() {
        macos::start_file_drag(ns, &file, Some(&core.icon), mtm);
    }
}

// ---- Menu -----------------------------------------------------------------------------------------------

// Only accept release assets from this repository. The updater also verifies their
// signatures against the key embedded in the installed app before replacement.
async fn run_app_update(app: &AppHandle, install: Option<String>, deferred_restart: bool) -> Result<Value, String> {
    use tauri_plugin_updater::UpdaterExt;
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.try_lock().map_err(|_| "An update check is already running.")?;
    let current = app.package_info().version.to_string();
    let updater = app.updater_builder().timeout(Duration::from_secs(120))
        .build().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(json!({"current":current}));
    };
    let expected = format!("https://github.com/WittorioJaro/content-desk/releases/download/v{}/Content-Desk-arm64.app.tar.gz", update.version);
    if update.download_url.as_str() != expected {
        return Err("Unexpected release URL. Check the GitHub release.".into());
    }
    let Some(version) = install else {
        return Ok(json!({"current":current, "available":update.version}));
    };
    if version != update.version { return Err("The release changed. Check for updates again.".into()); }
    let core = app.state::<C>().inner().clone();
    let idle = || {
        if core.recorder.busy() || core.edit.busy() || core.brands.busy() {
            return Err("Finish recording, transferring, editing or exporting first.".to_string());
        }
        lock(&core.shared).ws.flush().map_err(|e| e.to_string())
    };
    idle()?;
    let bytes = update.download(|_,_| {}, || {}).await.map_err(|e| e.to_string())?;
    idle()?;
    update.install(bytes).map_err(|e| e.to_string())?;
    if deferred_restart {
        let app2 = app.clone();
        tauri::async_runtime::spawn(async move {
            let _hold = _guard;
            tokio::time::sleep(Duration::from_millis(500)).await;
            app2.restart();
        });
        return Ok(json!({"current":current, "installed":version, "restarting":true}));
    }
    app.restart()
}

#[tauri::command]
async fn app_update(app: AppHandle, install: Option<String>) -> Result<Value, String> {
    run_app_update(&app, install, false).await
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, label: &str, accel: Option<&str>| MenuItem::with_id(app, id, label, true, accel);
    let sep = || PredefinedMenuItem::separator(app);
    let app_menu = Submenu::with_items(app, "Content Desk", true, &[
        &PredefinedMenuItem::about(app, Some("About Content Desk"), None)?,
        &item("app-update", "Check for Updates…", None)?,
        &sep()?,
        &item("sync", "Sync Settings…", Some("CmdOrCtrl+Comma"))?,
        &sep()?,
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::hide_others(app, None)?,
        &PredefinedMenuItem::show_all(app, None)?,
        &sep()?,
        &PredefinedMenuItem::quit(app, None)?,
    ])?;
    let file = Submenu::with_items(app, "File", true, &[
        &item("new", "New Project", Some("CmdOrCtrl+N"))?,
        &item("covers", "Generate Covers…", Some("CmdOrCtrl+K"))?,
        &sep()?,
        &item("check-inbox", "Check Inbox", Some("Shift+CmdOrCtrl+I"))?,
        &item("open-inbox", "Open Inbox Folder", None)?,
        &item("show-data", "Show Data in Finder", None)?,
        &sep()?,
        &PredefinedMenuItem::close_window(app, None)?,
    ])?;
    let edit = Submenu::with_items(app, "Edit", true, &[
        &PredefinedMenuItem::undo(app, None)?,
        &PredefinedMenuItem::redo(app, None)?,
        &sep()?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &PredefinedMenuItem::select_all(app, None)?,
        &sep()?,
        &item("copy-article", "Copy Article", Some("Shift+CmdOrCtrl+C"))?,
        &item("copy-title", "Copy Title", Some("Alt+Shift+CmdOrCtrl+C"))?,
        &item("copy-cover", "Copy Cover", Some("Alt+CmdOrCtrl+C"))?,
    ])?;
    let format = Submenu::with_items(app, "Format", true, &[
        &item("format-p", "Body Text", Some("Alt+CmdOrCtrl+Digit0"))?,
        &item("format-h1", "Heading", Some("Alt+CmdOrCtrl+Digit1"))?,
        &item("format-h2", "Subheading", Some("Alt+CmdOrCtrl+Digit2"))?,
        &sep()?,
        &item("insert-hr", "Insert Divider", Some("Alt+CmdOrCtrl+Minus"))?,
        &item("insert-image", "Insert Image…", Some("Alt+CmdOrCtrl+I"))?,
    ])?;
    let record = Submenu::with_items(app, "Record", true, &[
        &item("record-toggle", "Record / Stop", Some("CmdOrCtrl+R"))?,
        &item("mark-mistake", "Mark Mistake", Some("CmdOrCtrl+E"))?,
        &sep()?,
        &item("show-project", "Show Project Folder", Some("Shift+CmdOrCtrl+F"))?,
        &sep()?,
        &item("open-tethercam", "Open TetherCam on iPhone", None)?,
        &item("reinstall-tethercam", "Re-sign and Reinstall TetherCam", None)?,
    ])?;
    let view = Submenu::with_items(app, "View", true, &[
        &item("step-write", "Write", Some("CmdOrCtrl+Digit1"))?,
        &item("step-record", "Record", Some("CmdOrCtrl+Digit2"))?,
        &item("step-edit", "Edit & Export", Some("CmdOrCtrl+Digit3"))?,
        &item("step-publish", "Publish", Some("CmdOrCtrl+Digit4"))?,
        &item("step-brand", "Brand", Some("CmdOrCtrl+Digit5"))?,
        &sep()?,
        &item("next-video", "Next Video in the List", Some("Ctrl+Tab"))?,
        &item("previous-video", "Previous Video in the List", Some("Ctrl+Shift+Tab"))?,
        &sep()?,
        &item("articles", "Projects", Some("CmdOrCtrl+O"))?,
        &item("prompts", "Sparks", Some("CmdOrCtrl+I"))?,
        &item("momentum", "Momentum", Some("CmdOrCtrl+J"))?,
        &item("focus", "Focus", Some("CmdOrCtrl+Period"))?,
        &item("mode", "Switch Mode (X / YouTube)", Some("Shift+CmdOrCtrl+Y"))?,
        &sep()?,
        &item("zoom-reset", "Actual Size", Some("CmdOrCtrl+Digit0"))?,
        &item("zoom-in", "Zoom In", Some("CmdOrCtrl+Equal"))?,
        &item("zoom-out", "Zoom Out", Some("CmdOrCtrl+Minus"))?,
        &sep()?,
        &PredefinedMenuItem::fullscreen(app, None)?,
    ])?;
    let window = Submenu::with_items(app, "Window", true, &[
        &PredefinedMenuItem::minimize(app, None)?,
        &PredefinedMenuItem::maximize(app, None)?,
        &sep()?,
        &item("show-window", "Content Desk", None)?,
    ])?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &format, &record, &view, &window])
}

fn on_menu(app: &AppHandle, id: &str) {
    let core = app.state::<C>().inner().clone();
    let zoom = |f: &dyn Fn(f64) -> f64| {
        let mut z = mlock(&core.zoom);
        *z = f(*z).clamp(0.5, 3.0);
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_zoom(*z);
        }
    };
    match id {
        "check-inbox" => {
            core.import_inbox(true);
        }
        "open-inbox" => {
            let p = lock(&core.shared).ws.store.inbox_dir.clone();
            opener::open(p);
        }
        "show-data" => {
            let p = lock(&core.shared).ws.store.state_file.clone();
            opener::reveal(p);
        }
        "zoom-reset" => zoom(&|_| 1.0),
        "zoom-in" => zoom(&|z| z * 1.1),
        "zoom-out" => zoom(&|z| z / 1.1),
        "show-window" => core.focus_window(),
        "open-tethercam" => {
            if core.recorder.ensure().is_ok() {
                core.recorder.send(json!({ "c": "openOnPhone" }));
            }
        }
        "reinstall-tethercam" => {
            if core.recorder.ensure().is_ok() {
                core.recorder.send(json!({ "c": "reinstall" }));
            }
        }
        other => {
            core.focus_window();
            let _ = app.emit("desk:command", other);
        }
    }
}

// ---- Window ---------------------------------------------------------------------------------------------

#[tauri::command]
async fn open_gallery(app: AppHandle, id: String) -> Result<(), String> {
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') { return Err("Invalid project".into()); }
    let label = format!("gallery-{id}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    let gallery = WebviewWindowBuilder::new(&app, label, WebviewUrl::App("renderer/gallery.html".into()))
        .title("Motion Gallery").inner_size(1210., 800.).min_inner_size(880., 580.)
        .disable_drag_drop_handler()
        .on_navigation(|url| url.scheme()=="tauri" || url.host_str()==Some("tauri.localhost"))
        .build().map_err(|e| e.to_string())?;
    if std::env::var_os("WD_BENCH").is_some() {
        if let Ok(script) = std::env::var("WD_GALLERY_JS") {
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(2));
                if let Ok(js) = std::fs::read_to_string(script) { let _ = gallery.eval(&js); }
            });
        }
    }
    Ok(())
}

fn create_window(app: &AppHandle) -> tauri::Result<()> {
    let w = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("renderer/index.html".into()))
        .title("Content Desk")
        .inner_size(1280.0, 860.0)
        .min_inner_size(720.0, 520.0)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(20.0, 20.0))
        .visible(false)
        .disable_drag_drop_handler()
        .on_navigation(|url| url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost"))
        .build()?;
    // The page's own background, so the window never flashes white; then show it right away (the page
    // fades its content in while it boots, see body.booting).
    let dark = matches!(w.theme(), Ok(tauri::Theme::Dark));
    let bg = if dark { tauri::window::Color(0x14, 0x13, 0x12, 0xff) } else { tauri::window::Color(0xF6, 0xF3, 0xED, 0xff) };
    let _ = w.set_background_color(Some(bg));
    if std::env::var("WD_60FPS").is_err() {
        let _ = w.with_webview(|pw| unsafe { macos::unlock_frame_rate(pw.inner()) });
    }
    // Experiments: WD_WK_FEATURES="Key=0,Other=1" flips WebKit feature switches.
    if let Ok(spec) = std::env::var("WD_WK_FEATURES") {
        let _ = w.with_webview(move |pw| unsafe {
            let wanted: Vec<(String, bool)> = spec.split(',').filter_map(|kv| kv.split_once('=')).map(|(k, v)| (k.trim().to_string(), v.trim() == "1")).collect();
            let refs: Vec<(&str, bool)> = wanted.iter().map(|(k, v)| (k.as_str(), *v)).collect();
            eprintln!("webkit features set: {:?}", macos::set_webkit_features(pw.inner(), &refs));
        });
    }
    let _ = w.show();
    let _ = w.set_focus();
    Ok(())
}

static T0: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
/// WD_TIMING=1 prints how long each launch step took (from process start).
fn mark(what: &str) {
    if std::env::var_os("WD_TIMING").is_some() {
        eprintln!("[{:>5} ms] {what}", T0.get_or_init(std::time::Instant::now).elapsed().as_millis());
    }
}

/// Opened from Finder the app has no terminal, so its stderr (and the recorder engine's, which it forwards)
/// would vanish: send it to ~/Library/Logs/Content Desk/app.log, and record every panic with a backtrace there
/// and in crash.log, so an unexpected quit always leaves a trace.
fn install_crash_logging() {
    use std::io::{IsTerminal, Write};
    let Some(home) = std::env::var_os("HOME") else { return };
    let dir = Path::new(&home).join("Library/Logs/Content Desk");
    let _ = std::fs::create_dir_all(&dir);
    if !std::io::stderr().is_terminal() {
        let log = dir.join("app.log");
        if std::fs::metadata(&log).map(|m| m.len() > 8 << 20).unwrap_or(false) {
            let _ = std::fs::rename(&log, dir.join("app.1.log"));
        }
        if let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
            use std::os::fd::AsRawFd;
            extern "C" {
                fn dup2(from: i32, to: i32) -> i32;
            }
            // SAFETY: both are valid descriptors; fd 2 now points at the log (the File may close its own copy).
            unsafe { dup2(f.as_raw_fd(), 2) };
        }
        eprintln!("\n==== Content Desk {} started (pid {}) ====", env!("CARGO_PKG_VERSION"), std::process::id());
    }
    let crash = dir.join("crash.log");
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        let bt = std::backtrace::Backtrace::force_capture();
        let text = format!("\n==== panic in thread '{thread}' (pid {}) ====\n{info}\n{bt}\n", std::process::id());
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&crash) {
            let _ = f.write_all(text.as_bytes());
        }
        default(info);
    }));
}

fn main() {
    opener::init();
    install_crash_logging();
    T0.get_or_init(std::time::Instant::now);
    mark("main");
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            app_update, init, op, check_inbox, open_link, set_sync, sync_now, export_cover, reveal, select_cover, cover_settings, consider_covers, suggest_covers,
            cover_image, read_image, save_image, pick_images, clipboard_write, clipboard_image, drag_prepare, start_drag,
            rec_open, rec_close, rec_send, rec_snapshot, rec_move_take, edit_overview, edit_line, reveal_project, project_info,
            brand_call, open_gallery, edit_open, edit_leave, edit_state, edit_save, edit_start, edit_resume, edit_cancel, edit_run, edit_run_cancel, edit_download_export,
            remote_edit_status, remote_edit_set_host, remote_edit_set_client, remote_edit_test,
            remote_edit_update_check, remote_edit_update_install, remote_edit_host_health,
            files_list, files_add, files_add_bytes, files_stop,
            reveal_path, ui_log,
            harness::harness_report
        ])
        // The system serif, for the page's @font-face (the window can't read file: URLs).
        .register_uri_scheme_protocol("wdfont", |_ctx, req| {
            let name = req.uri().path().trim_start_matches('/');
            let file = match name {
                "NewYork.ttf" | "NewYorkItalic.ttf" => std::fs::read(Path::new("/System/Library/Fonts").join(name)).ok(),
                _ => None,
            };
            let b = tauri::http::Response::builder().header("Access-Control-Allow-Origin", "*");
            match file {
                Some(bytes) => b.header("Content-Type", "font/ttf").header("Cache-Control", "max-age=31536000").body(bytes).unwrap(),
                None => b.status(404).body(Vec::new()).unwrap(),
            }
        })
        // The Record step's live preview: the newest JPEG from the iPhone. `?after=<n>` waits (up to 1 s) for a
        // newer frame than n, so the window pulls frames as fast as it can draw them.
        // Deliver responder.respond on the main thread so it serializes with WebKit's stopURLSchemeTask.
        .register_asynchronous_uri_scheme_protocol("cdcam", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let core = app.state::<C>().inner().clone();
            let after: u64 = req.uri().query().and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("after="))).and_then(|v| v.parse().ok()).unwrap_or(0);
            tauri::async_runtime::spawn(async move {
                let b = tauri::http::Response::builder()
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Access-Control-Expose-Headers", "X-Seq")
                    .header("Cache-Control", "no-store");
                let r = match core.recorder.next_frame(after).await {
                    Some((seq, jpeg)) => b.header("Content-Type", "image/jpeg").header("X-Seq", seq.to_string()).body(jpeg.as_ref().clone()),
                    None => b.status(204).body(Vec::new()),
                };
                if let Ok(resp) = r {
                    let _ = app.run_on_main_thread(move || respond_safely(responder, resp));
                }
            });
        })
        // The Edit step's previews (proxies, graphics) for the window's <video> elements, with HTTP ranges.
        // File I/O runs on the blocking pool; responder.respond runs on the main thread (serializes with stopURLSchemeTask).
        .register_asynchronous_uri_scheme_protocol("cdmedia", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let core = app.state::<C>().inner().clone();
            let t0 = std::time::Instant::now();
            tauri::async_runtime::spawn_blocking(move || {
                let resp = core.edit.serve(&req);
                let _ = app.run_on_main_thread(move || {
                    // The whole trip, including the wait for the main thread: what the <video> actually waited.
                    let ms = t0.elapsed().as_millis();
                    if ms > 80 {
                        eprintln!("cdmedia: answered after {ms} ms ({})", req.uri().path().rsplit('/').next().unwrap_or("?"));
                    }
                    respond_safely(responder, resp)
                });
            });
        })
        .on_web_content_process_terminate(|webview| {
            // If WebKit's content process crashes/OOMs, reload the page so the UI recovers while Rust/recorder keep running.
            static LAST_RELOAD: AtomicU64 = AtomicU64::new(0);
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let prev = LAST_RELOAD.swap(now, Ordering::SeqCst);
            if now.saturating_sub(prev) >= 2 {
                eprintln!("WebContent process terminated; reloading page");
                let _ = webview.reload();
            } else {
                eprintln!("WebContent process terminated repeatedly; skipping reload");
            }
        })
        .menu(build_menu)
        .on_menu_event(|app, e| on_menu(app, e.id().as_ref()))
        .on_window_event(|w, e| {
            if w.label() != "main" { return; }
            // Closing the window keeps the app (and sync) running, like a Mac app; the Dock icon brings it back.
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = w.hide();
                let core = w.app_handle().state::<C>().inner().clone();
                core.flush_now();
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            mark("setup");
            // Window first: WebKit starts its processes and loads the page while the workspace loads.
            create_window(&handle)?;
            mark("window created");
            let drag_dir = std::env::temp_dir().join("Content Desk drag");
            let _ = std::fs::remove_dir_all(&drag_dir); // covers rendered for earlier drags
            let data_root = store::default_root();
            let desk = Desk::open(data_root.clone());
            mark("workspace loaded");
            let icon = app.path().resource_dir().map(|d| d.join("icon.icns")).unwrap_or_default();
            let edit = EditJobs::new(handle.clone(), data_root.clone());
            let core: C = Arc::new(Core {
                shared: Arc::new(Mutex::new(desk)),
                app: handle.clone(),
                sync: Mutex::new(SyncStatus { status: "off".into(), message: "Sync is off".into() }),
                sync_in_flight: AtomicBool::new(false),
                save_notify: Notify::new(),
                sync_notify: Notify::new(),
                sync_loop: Mutex::new(None),
                consider: Mutex::new(HashMap::new()),
                consider_seq: AtomicU64::new(0),
                cover_debounce: Duration::from_millis(std::env::var("WD_COVER_DEBOUNCE").ok().and_then(|v| v.parse().ok()).unwrap_or(6000)),
                zoom: Mutex::new(1.0),
                shown: AtomicBool::new(false),
                bridge: Mutex::new(None),
                watcher: Mutex::new(None),
                drag_dir,
                icon,
                projects: Mutex::new(Projects::load(&data_root)),
                recorder: Recorder::new(handle.clone()),
                edit: edit.clone(),
                brands: BrandJobs::new(data_root.clone(), Arc::new(move |event, payload| edit.emit(event, payload))),
                remote_edit: Mutex::new(None),
                quit_warned: Mutex::new(None),
                touched: Mutex::new(HashMap::new()),
            });
            {
                let projects_root = mlock(&core.projects).root().to_path_buf();
                core.edit.allow_default_roots(&projects_root);
                let cache_for_events = core.edit.remote_media_cache();
                if let Some(cache) = &cache_for_events {
                    let app_cache = handle.clone();
                    cache.set_progress_sink(Arc::new(move |val| {
                        let _ = app_cache.emit("desk:remote-cache", val);
                    }));
                }
                let app_emit = handle.clone();
                let edit_for_media = core.edit.clone();
                let mgr = remote_edit::RemoteEditManager::start(
                    data_root.clone(),
                    Arc::new(RemoteBackend::new(core.clone())),
                    Arc::new(move |ev, val| {
                        if ev == "edit:file" {
                            if let (Some(cache), Some(folder)) = (&cache_for_events, val["folder"].as_str()) {
                                cache.invalidate_mutable_for_folder(folder);
                            }
                        }
                        let _ = app_emit.emit(ev, val);
                    }),
                    Arc::new(move |up| {
                        edit_for_media.set_remote_media_upstream(up);
                    }),
                );
                *mlock(&core.remote_edit) = Some(mgr);
            }
            app.manage(core.clone());

            // Saver: coalesces keystrokes into one write after a short quiet period.
            let c = core.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    c.save_notify.notified().await;
                    loop {
                        tokio::select! {
                            _ = tokio::time::sleep(SAVE_DELAY) => break,
                            _ = c.save_notify.notified() => {}
                        }
                    }
                    c.flush_now();
                }
            });
            // Sync a few seconds after you stop typing.
            let c = core.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    c.sync_notify.notified().await;
                    loop {
                        tokio::select! {
                            _ = tokio::time::sleep(SYNC_DEBOUNCE) => break,
                            _ = c.sync_notify.notified() => {}
                        }
                    }
                    c.sync_now().await;
                }
            });

            match bridge::start(core.shared.clone(), Arc::new(AppHost(core.clone()))) {
                Ok(b) => *mlock(&core.bridge) = Some(b),
                Err(e) => eprintln!("Warning: could not start local agent bridge: {e}"),
            }
            if lock(&core.shared).ws.writable() {
                core.import_inbox(false);
                core.watch_inbox();
            }
            core.restart_sync_loop();
            harness::maybe_start(&handle);
            mark("setup done");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Content Desk");

    app.run(|app, event| match event {
        RunEvent::Reopen { .. } => {
            app.state::<C>().focus_window();
        }
        RunEvent::ExitRequested { api, .. } => {
            // Automated harness runs exit immediately once they write their report.
            if std::env::var_os("WD_PLAYBACK").is_some() || std::env::var_os("WD_BENCH").is_some() || std::env::var_os("WD_SHOTS").is_some() {
                return;
            }
            // Quitting mid-take would lose the Mac audio (the iPhone keeps its video) or stop a copy halfway.
            let core = app.state::<C>().inner().clone();
            if core.recorder.busy() {
                api.prevent_exit();
                core.focus_window();
                core.toast("error", "A take is still recording, copying or syncing. Quit again once it’s done.");
            } else if (core.edit.busy() || core.brands.busy())
                && !mlock(&core.quit_warned).replace(std::time::Instant::now()).is_some_and(|at| at.elapsed().as_secs() < 30)
            {
                api.prevent_exit();
                core.focus_window();
                core.toast("error", "An edit, export or style is still running and will stop if you quit. Quit again to stop it.");
            }
        }
        RunEvent::Exit => {
            let core = app.state::<C>().inner().clone();
            core.flush_now();
            core.recorder.shutdown();
            if let Some(cache) = core.edit.remote_media_cache() {
                cache.clear_all();
            }
            core.edit.shutdown();
            core.brands.shutdown();
            if let Some(mgr) = mlock(&core.remote_edit).take() {
                mgr.shutdown();
            }
            let bridge = mlock(&core.bridge).take();
            if let Some(b) = bridge {
                b.close();
            }
        }
        _ => {}
    });
}
