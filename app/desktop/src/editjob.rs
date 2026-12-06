//! The Edit step's engine. The editing itself is done by an agent (`claude -p` with the content-desk-edit skill)
//! driving the `cdedit` toolkit (editor/ in the repo, Node). This module:
//!
//! - starts, follows and cancels that agent job for a project (one at a time), relaying what it does to the
//!   window (`edit:log`) and keeping `Edit/job.json` honest when it exits;
//! - runs single `cdedit` commands for the window (re-render a graphic, export), streaming their output
//!   (`edit:run`);
//! - reads and saves `Edit/edit.json` for the window's small adjustments, refusing stale writes (`rev`);
//! - watches the Edit folder so the window follows the agent's changes (`edit:file`);
//! - serves the project's previews to the window's `<video>` elements (`cdmedia://`, with HTTP ranges).

use crate::mlock;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub struct EditJobs {
    app: AppHandle,
    data_root: PathBuf,
    job: Mutex<Option<Job>>,
    runs: Mutex<HashMap<String, u32>>,
    watcher: Mutex<Option<(PathBuf, notify::RecommendedWatcher)>>,
    /// Project folders the window may read media from (opened in the Edit step this session).
    allowed: Mutex<Vec<PathBuf>>,
    seq: AtomicU64,
}

struct Job {
    folder: PathBuf,
    pid: u32,
    cancelled: Arc<AtomicBool>,
}

// ---- where things are ---------------------------------------------------------------------------------------

/// editor/ in the checkout this app was built from (CONTENT_DESK_EDITOR overrides).
pub fn editor_root() -> Option<PathBuf> {
    let p = std::env::var_os("CONTENT_DESK_EDITOR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../editor")));
    let p = std::fs::canonicalize(&p).unwrap_or(p);
    p.join("bin/cdedit.mjs").exists().then_some(p)
}

fn skill_file(editor: &Path) -> PathBuf {
    editor.parent().unwrap_or(editor).join("agents/content-desk-edit/SKILL.md")
}

/// The model every editing job runs on (full edits, revisions and quick changes), unless editor.json overrides it.
const DEFAULT_MODEL: &str = "opus";

/// The short protocol for quick changes (notes from the editor): one change, no full workflow.
fn quick_file(editor: &Path) -> PathBuf {
    editor.parent().unwrap_or(editor).join("agents/content-desk-edit/QUICK.md")
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// Apps opened from the Finder get a bare PATH; the toolkit needs node, ffmpeg, mlx_whisper, uvx and claude.
fn tool_path(shim_dir: &Path) -> String {
    let h = home();
    let mut dirs: Vec<String> = vec![
        shim_dir.display().to_string(),
        h.join(".local/bin").display().to_string(),
        h.join(".claude/local").display().to_string(),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
        "/usr/bin".into(),
        "/bin".into(),
        "/usr/sbin".into(),
        "/sbin".into(),
    ];
    if let Ok(p) = std::env::var("PATH") {
        for d in p.split(':') {
            if !d.is_empty() && !dirs.iter().any(|x| x == d) {
                dirs.push(d.into());
            }
        }
    }
    dirs.join(":")
}

fn find_in(path: &str, exe: &str) -> Option<PathBuf> {
    path.split(':').map(|d| Path::new(d).join(exe)).find(|p| p.is_file())
}

fn read_json(p: &Path) -> Value {
    std::fs::read_to_string(p).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null)
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn write_atomic(p: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp = p.with_file_name(format!(".{name}.tmp-{}-{n}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    if let Err(e) = std::fs::rename(&tmp, p) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn takes(folder: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(folder.join("Recordings"))
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.starts_with("TAKE_") && folder.join("Recordings").join(n).join(format!("{n}.mov")).exists())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

fn kill_group(pid: u32) {
    // The agent and everything it started (node, ffmpeg) share its process group.
    let _ = Command::new("/bin/kill").args(["-TERM", &format!("-{pid}")]).status();
}

impl EditJobs {
    pub fn new(app: AppHandle, data_root: PathBuf) -> Arc<EditJobs> {
        Arc::new(EditJobs {
            app,
            data_root,
            job: Mutex::new(None),
            runs: Mutex::new(HashMap::new()),
            watcher: Mutex::new(None),
            allowed: Mutex::new(Vec::new()),
            seq: AtomicU64::new(0),
        })
    }

    pub fn running(&self) -> Option<PathBuf> {
        mlock(&self.job).as_ref().map(|j| j.folder.clone())
    }

    pub fn busy(&self) -> bool {
        mlock(&self.job).is_some() || !mlock(&self.runs).is_empty()
    }

    /// The `cdedit` command on the agent's PATH (a two-line script into the checkout's toolkit).
    fn shim(&self, editor: &Path) -> Result<PathBuf, String> {
        let dir = self.data_root.join("editor/bin");
        let file = dir.join("cdedit");
        let body = format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", editor.join("bin/cdedit.mjs").display());
        if std::fs::read_to_string(&file).ok().as_deref() != Some(body.as_str()) {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            std::fs::write(&file, &body).map_err(|e| e.to_string())?;
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755));
        }
        Ok(dir)
    }

    /// What's missing to run edit jobs on this Mac, if anything.
    pub fn toolkit(&self) -> Value {
        let Some(editor) = editor_root() else {
            return json!({ "ok": false, "error": "The editing toolkit (editor/) isn’t next to this build. Set CONTENT_DESK_EDITOR or rebuild from the checkout." });
        };
        let path = tool_path(&self.data_root.join("editor/bin"));
        let mut missing = vec![];
        for exe in ["node", "ffmpeg", "claude"] {
            if find_in(&path, exe).is_none() {
                missing.push(exe);
            }
        }
        if !editor.join("node_modules/@napi-rs/canvas").exists() {
            return json!({ "ok": false, "error": format!("Run `npm install` in {} first.", editor.display()) });
        }
        if !missing.is_empty() {
            return json!({ "ok": false, "error": format!("Missing on this Mac: {} (see `cdedit doctor`).", missing.join(", ")) });
        }
        let kit = self.brand_kit();
        json!({ "ok": true, "editor": editor, "kit": kit, "fonts": self.data_root.join("editor/fonts") })
    }

    /// The brand kit folder (editor settings, else the default).
    fn brand_kit(&self) -> PathBuf {
        let settings = read_json(&self.data_root.join("editor.json"));
        settings.get("brandKit").and_then(|v| v.as_str()).map(PathBuf::from).unwrap_or_else(|| home().join("Documents/Projects/victorjaro-site/assets"))
    }

    fn command(&self, program: &str, folder: &Path) -> Result<Command, String> {
        let editor = editor_root().ok_or("The editing toolkit isn’t available.")?;
        let shim = self.shim(&editor)?;
        let path = tool_path(&shim);
        let exe = find_in(&path, program).ok_or_else(|| format!("{program} isn’t installed (looked in {path})"))?;
        let mut cmd = Command::new(exe);
        cmd.current_dir(folder)
            .env("PATH", path)
            .env("CDEDIT_PROJECT", folder)
            .env("CONTENT_DESK_HOME", &self.data_root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        Ok(cmd)
    }

    // ---- state for the window ------------------------------------------------------------------------------

    /// Everything the Edit step shows for a project folder. Also starts following its Edit folder.
    pub fn open(self: &Arc<Self>, folder: &Path) -> Value {
        let edit = folder.join("Edit");
        let _ = std::fs::create_dir_all(&edit);
        {
            // The project, plus what the editor draws graphics with: the scene templates and api, the brand kit
            // (background, images) and the brand fonts.
            let mut roots = vec![folder.to_path_buf(), self.brand_kit(), self.data_root.join("editor/fonts")];
            if let Some(ed) = editor_root() {
                roots.push(ed.join("scenes"));
                roots.push(ed.join("lib/scene"));
            }
            let mut a = mlock(&self.allowed);
            for r in roots {
                let c = std::fs::canonicalize(&r).unwrap_or(r);
                if !a.contains(&c) {
                    a.push(c);
                }
            }
        }
        self.watch(&edit);
        self.state(folder)
    }

    pub fn state(&self, folder: &Path) -> Value {
        let e = folder.join("Edit");
        let log: Vec<Value> = std::fs::read_to_string(e.join("job.log"))
            .unwrap_or_default()
            .lines()
            .rev()
            .take(400)
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        json!({
            "folder": folder,
            "takes": takes(folder),
            "edit": read_json(&e.join("edit.json")),
            "job": read_json(&e.join("job.json")),
            "brief": std::fs::read_to_string(e.join("brief.md")).ok(),
            "session": read_json(&e.join("session.json")),
            "log": log,
            "running": self.running().as_deref() == Some(folder),
            "busyElsewhere": self.running().map_or(false, |f| f != folder),
            "exports": exports(folder),
            "toolkit": self.toolkit(),
        })
    }

    fn watch(self: &Arc<Self>, dir: &Path) {
        use notify::{RecursiveMode, Watcher};
        if mlock(&self.watcher).as_ref().map(|(d, _)| d.as_path()) == Some(dir) {
            return;
        }
        let me = self.clone();
        let folder = dir.parent().unwrap_or(dir).to_path_buf();
        let pending: Arc<Mutex<HashMap<String, u64>>> = Arc::new(Mutex::new(HashMap::new()));
        let w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            for p in ev.paths {
                let Some(name) = p.file_name().and_then(|n| n.to_str()) else { continue };
                if !matches!(name, "edit.json" | "job.json" | "brief.md") {
                    continue;
                }
                let n = me.seq.fetch_add(1, Ordering::SeqCst) + 1;
                mlock(&pending).insert(name.to_string(), n);
                let (me, pending, folder, name) = (me.clone(), pending.clone(), folder.clone(), name.to_string());
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    if mlock(&pending).get(&name) != Some(&n) {
                        return;
                    }
                    let _ = me.app.emit("edit:file", json!({ "folder": folder, "name": name }));
                });
            }
        });
        if let Ok(mut w) = w {
            if w.watch(dir, RecursiveMode::NonRecursive).is_ok() {
                *mlock(&self.watcher) = Some((dir.to_path_buf(), w));
            }
        }
    }

    /// Saves the window's version of edit.json if nobody changed it since the window read `base_rev`.
    pub fn save(&self, folder: &Path, mut edit: Value, base_rev: i64) -> Value {
        let file = folder.join("Edit/edit.json");
        let cur = read_json(&file);
        let cur_rev = cur.get("rev").and_then(|v| v.as_i64()).unwrap_or(0);
        if !cur.is_null() && cur_rev != base_rev {
            return json!({ "ok": false, "conflict": true, "edit": cur });
        }
        if let Some(o) = edit.as_object_mut() {
            let rev = o.get("rev").and_then(|v| v.as_i64()).unwrap_or(0).max(cur_rev + 1);
            o.insert("rev".into(), json!(rev));
            o.insert("updatedAt".into(), json!(now_iso()));
        }
        match serde_json::to_vec_pretty(&edit).map_err(|e| e.to_string()).and_then(|b| write_atomic(&file, &b).map_err(|e| e.to_string())) {
            Ok(()) => json!({ "ok": true, "edit": edit }),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    // ---- the agent ---------------------------------------------------------------------------------------

    fn log(&self, folder: &Path, kind: &str, text: &str) {
        let entry = json!({ "t": now_iso(), "kind": kind, "text": text });
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(folder.join("Edit/job.log")) {
            let _ = writeln!(f, "{entry}");
        }
        let _ = self.app.emit("edit:log", json!({ "folder": folder, "entry": entry }));
    }

    /// Starts the editing agent on a project with this brief. `resume`: continue the last session (revisions).
    /// `quick`: the person's notes from the editor, done in a fresh, small session with the quick-change protocol
    /// (QUICK.md): only what's asked, no phases, no re-reading the whole project.
    pub fn start(self: &Arc<Self>, folder: &Path, brief: &str, resume: bool, quick: bool, model: Option<String>) -> Result<(), String> {
        let resume = resume || quick;
        if let Some(f) = self.running() {
            return Err(if f == folder { "An edit is already running for this project.".into() } else { "Another project is being edited right now. Wait for it or stop it first.".into() });
        }
        let tk = self.toolkit();
        if tk["ok"] != json!(true) {
            return Err(tk["error"].as_str().unwrap_or("The toolkit isn’t ready").to_string());
        }
        if takes(folder).is_empty() {
            return Err("No takes yet: record some in the Record step first.".into());
        }
        let editor = editor_root().ok_or("no toolkit")?;
        let e = folder.join("Edit");
        std::fs::create_dir_all(&e).map_err(|x| x.to_string())?;
        write_atomic(&e.join("brief.md"), brief.as_bytes()).map_err(|x| x.to_string())?;

        let session = read_json(&e.join("session.json"));
        // Claude keeps sessions per working directory: one from before the folder moved (or was renamed) can't be
        // resumed, so the revision starts a fresh session (everything it needs is in the project's files).
        let same_folder = session.get("folder").and_then(|v| v.as_str()) == Some(&folder.display().to_string());
        let resume_id = if resume && !quick && same_folder { session.get("sessionId").and_then(|v| v.as_str()).map(String::from) } else { None };
        // A fresh job file (the agent's `cdedit status` calls move it along). A revision keeps the timeline.
        let job_id = format!("job-{}", chrono::Utc::now().timestamp_millis());
        let phases: Vec<Value> = PHASES.iter().enumerate().map(|(i, (id, label))| json!({ "id": id, "label": label, "state": if i == 0 { "active" } else { "pending" } })).collect();
        let job = json!({
            "id": job_id, "state": "running", "startedAt": now_iso(), "updatedAt": now_iso(), "brief": brief,
            "revision": resume, "quick": quick, "phase": "prepare", "message": if quick { "Reading your notes" } else { "Starting the editor" },
            "progress": null, "phases": phases, "log": [],
        });
        write_atomic(&e.join("job.json"), serde_json::to_vec_pretty(&job).unwrap().as_slice()).map_err(|x| x.to_string())?;
        if !resume {
            let _ = std::fs::remove_file(e.join("job.log"));
            let _ = std::fs::remove_file(e.join("session.json"));
            // A new edit starts from a clean timeline; the old one is kept in Edit/history/.
            let cur = e.join("edit.json");
            if cur.exists() {
                let hist = e.join("history");
                let _ = std::fs::create_dir_all(&hist);
                let _ = std::fs::rename(&cur, hist.join(format!("edit-{}.json", chrono::Local::now().format("%Y%m%d-%H%M%S"))));
            }
        }

        let settings = read_json(&self.data_root.join("editor.json"));
        let brand = self.brand_kit();
        let libs: Vec<PathBuf> = match settings.get("brollLibrary") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).map(PathBuf::from).collect(),
            Some(Value::String(s)) => vec![PathBuf::from(s)],
            _ => vec![PathBuf::from("/Volumes/Media/Youtube/LongForm/B-roll")],
        };
        let quick_prompt = format!(
            "Make the changes listed in Edit/brief.md, following your quick-change instructions: only what's asked, then `cdedit finish` with one line per note. The full editing instructions (read only the section a note needs) are at {}.",
            skill_file(&editor).display()
        );
        let prompt = if quick {
            quick_prompt.as_str()
        } else if resume_id.is_some() || resume {
            "The person asked for changes to this edit. Read Edit/brief.md (it starts with **Revision**) and follow the Revisions section of your instructions: change only what's asked, then `cdedit finish` with a short summary of what changed."
        } else {
            "Edit this video. The project folder is your working directory and Edit/brief.md is what the person asked for. Follow your content-desk-edit instructions from start to finish, reporting each phase with `cdedit status`, and end with `cdedit finish`."
        };
        let mut cmd = self.command("claude", folder)?;
        cmd.arg("-p").arg(prompt)
            .args(["--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"])
            .arg("--append-system-prompt-file").arg(if quick { quick_file(&editor) } else { skill_file(&editor) })
            .arg("--add-dir").arg(&editor)
            .arg("--add-dir").arg(&brand)
            .arg("--add-dir").arg(&self.data_root.join("editor"));
        for l in &libs {
            if l.exists() {
                cmd.arg("--add-dir").arg(l);
            }
        }
        if let Some(id) = &resume_id {
            cmd.arg("--resume").arg(id);
        }
        // Every job runs on Opus unless editor.json says otherwise ("model"; "quickModel" for quick changes only).
        let setting = |k: &str| settings.get(k).and_then(|v| v.as_str()).filter(|m| !m.is_empty()).map(String::from);
        let model = model
            .filter(|m| !m.is_empty())
            .or_else(|| if quick { setting("quickModel") } else { None })
            .or_else(|| setting("model"))
            .or_else(|| Some(DEFAULT_MODEL.to_string()));
        if let Some(m) = model {
            cmd.arg("--model").arg(m);
        }
        let mut child = cmd.spawn().map_err(|x| format!("Couldn’t start claude: {x}"))?;
        let pid = child.id();
        let stdout = child.stdout.take().ok_or("claude stdout missing")?;
        let stderr = child.stderr.take().ok_or("claude stderr missing")?;
        let cancelled = Arc::new(AtomicBool::new(false));
        *mlock(&self.job) = Some(Job { folder: folder.to_path_buf(), pid, cancelled: cancelled.clone() });
        self.log(folder, "status", if quick { "Working on your notes" } else if resume { "Revision started" } else { "Edit started" });
        let _ = self.app.emit("edit:job", json!({ "folder": folder, "running": true }));

        let err_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        {
            let t = err_tail.clone();
            if let Err(e) = std::thread::Builder::new().name("edit-stderr".into()).spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let mut g = mlock(&t);
                    g.push(line);
                    let n = g.len();
                    if n > 40 {
                        g.drain(0..n - 40);
                    }
                }
            }) {
                eprintln!("editjob: stderr reader spawn failed: {e}");
            }
        }
        let me = self.clone();
        let folder = folder.to_path_buf();
        std::thread::Builder::new()
            .name("edit-agent".into())
            .spawn(move || {
                let mut result: Option<Value> = None;
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                    me.on_stream(&folder, &v, &mut result);
                }
                let status = child.wait().ok();
                let tail = mlock(&err_tail).clone();
                me.finished(&folder, status.and_then(|s| s.code()), result, cancelled.load(Ordering::SeqCst), &tail);
            })
            .map_err(|x| x.to_string())?;
        Ok(())
    }

    fn on_stream(&self, folder: &Path, v: &Value, result: &mut Option<Value>) {
        match v["type"].as_str() {
            Some("system") if v["subtype"] == "init" => {
                if let Some(id) = v["session_id"].as_str() {
                    let _ = write_atomic(&folder.join("Edit/session.json"), json!({ "sessionId": id, "at": now_iso(), "folder": folder.display().to_string() }).to_string().as_bytes());
                }
            }
            Some("assistant") => {
                for b in v["message"]["content"].as_array().into_iter().flatten() {
                    match b["type"].as_str() {
                        Some("text") => {
                            let t = b["text"].as_str().unwrap_or("").trim();
                            if !t.is_empty() {
                                self.log(folder, "text", t);
                            }
                        }
                        Some("tool_use") => {
                            let i = &b["input"];
                            let name = b["name"].as_str().unwrap_or("tool");
                            let text = match name {
                                "Bash" => i["description"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| i["command"].as_str().unwrap_or("").chars().take(160).collect()),
                                "Read" | "Write" | "Edit" => format!("{name} {}", i["file_path"].as_str().map(|p| p.rsplit('/').next().unwrap_or(p)).unwrap_or("")),
                                _ => name.to_string(),
                            };
                            let detail = if name == "Bash" { i["command"].as_str().unwrap_or("").chars().take(600).collect::<String>() } else { String::new() };
                            let entry = json!({ "t": now_iso(), "kind": "tool", "text": text, "detail": detail, "tool": name });
                            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(folder.join("Edit/job.log")) {
                                let _ = writeln!(f, "{entry}");
                            }
                            let _ = self.app.emit("edit:log", json!({ "folder": folder, "entry": entry }));
                        }
                        _ => {}
                    }
                }
            }
            Some("result") => *result = Some(v.clone()),
            _ => {}
        }
    }

    fn finished(&self, folder: &Path, code: Option<i32>, result: Option<Value>, cancelled: bool, err_tail: &[String]) {
        {
            let mut g = mlock(&self.job);
            if g.as_ref().map(|j| j.folder.as_path()) == Some(folder) {
                *g = None;
            }
        }
        let file = folder.join("Edit/job.json");
        let mut job = read_json(&file);
        let ready = job["ready"] == json!(true);
        let is_error = result.as_ref().map_or(true, |r| r["is_error"] == json!(true));
        let state = if cancelled { "cancelled" } else if ready && !is_error { "done" } else { "failed" };
        if let Some(o) = job.as_object_mut() {
            o.insert("state".into(), json!(state));
            o.insert("endedAt".into(), json!(now_iso()));
            if let Some(r) = &result {
                o.insert("cost".into(), r["total_cost_usd"].clone());
                o.insert("turns".into(), r["num_turns"].clone());
                if let Some(t) = r["result"].as_str() {
                    o.insert("result".into(), json!(t));
                }
            }
            match state {
                "cancelled" => {
                    o.insert("message".into(), json!("Stopped"));
                }
                "failed" => {
                    let why = result
                        .as_ref()
                        .and_then(|r| r["result"].as_str().map(String::from))
                        .filter(|s| !s.is_empty())
                        .or_else(|| err_tail.last().cloned())
                        .unwrap_or_else(|| format!("The editor stopped (exit {}).", code.unwrap_or(-1)));
                    let why: String = if ready { why } else { format!("Didn’t finish. {why}") };
                    o.insert("message".into(), json!(why.chars().take(600).collect::<String>()));
                    if let Some(ph) = o.get_mut("phases").and_then(|p| p.as_array_mut()) {
                        for p in ph.iter_mut() {
                            if p["state"] == "active" {
                                p["state"] = json!("failed");
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        if !job.is_null() {
            let _ = write_atomic(&file, serde_json::to_vec_pretty(&job).unwrap().as_slice());
        }
        self.log(folder, "status", match state { "done" => "Edit ready", "cancelled" => "Stopped", _ => "The edit didn’t finish" });
        let _ = self.app.emit("edit:job", json!({ "folder": folder, "running": false, "state": state }));
    }

    pub fn cancel(&self) -> bool {
        let g = mlock(&self.job);
        if let Some(j) = g.as_ref() {
            j.cancelled.store(true, Ordering::SeqCst);
            kill_group(j.pid);
            return true;
        }
        false
    }

    // ---- single toolkit commands ------------------------------------------------------------------------------

    /// Runs `cdedit <args>` for a project; stdout lines go to the window as `edit:run` { tag, line }.
    pub async fn run(self: &Arc<Self>, folder: &Path, args: Vec<String>, tag: String) -> Value {
        if mlock(&self.runs).contains_key(&tag) {
            return json!({ "ok": false, "error": "Already running" });
        }
        let editor = match editor_root() {
            Some(e) => e,
            None => return json!({ "ok": false, "error": "The editing toolkit isn’t available." }),
        };
        let mut cmd = match self.command("node", folder) {
            Ok(c) => c,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        cmd.arg(editor.join("bin/cdedit.mjs")).args(&args).arg("--project").arg(folder);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return json!({ "ok": false, "error": e.to_string() }),
        };
        let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
            let _ = child.kill();
            return json!({ "ok": false, "error": "Couldn’t capture cdedit output" });
        };
        mlock(&self.runs).insert(tag.clone(), child.id());
        let (app, folder2, tag2) = (self.app.clone(), folder.to_path_buf(), tag.clone());
        let out_task = tauri::async_runtime::spawn_blocking(move || {
            let mut tail: VecDeque<String> = VecDeque::with_capacity(61);
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let _ = app.emit("edit:run", json!({ "folder": folder2, "tag": tag2, "line": line }));
                if tail.len() >= 60 {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
            tail.into_iter().collect::<Vec<_>>().join("\n")
        });
        let err_task = tauri::async_runtime::spawn_blocking(move || {
            let mut tail: VecDeque<String> = VecDeque::with_capacity(13);
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if tail.len() >= 12 {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
            tail.into_iter().collect::<Vec<_>>().join("\n")
        });
        let wait_task = tauri::async_runtime::spawn_blocking(move || child.wait().ok().and_then(|s| s.code()));
        let (code, out, err) = tokio::join!(wait_task, out_task, err_task);
        mlock(&self.runs).remove(&tag);
        match code {
            Ok(code) => {
                json!({ "ok": code == Some(0), "code": code, "out": out.unwrap_or_default(), "error": err.unwrap_or_default() })
            }
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        }
    }

    pub fn cancel_run(&self, tag: &str) -> bool {
        match mlock(&self.runs).get(tag) {
            Some(pid) => {
                kill_group(*pid);
                true
            }
            None => false,
        }
    }

    pub fn shutdown(&self) {
        self.cancel();
        for pid in mlock(&self.runs).values() {
            kill_group(*pid);
        }
    }

    // ---- media for the window ---------------------------------------------------------------------------------

    /// Serves a file from an open project (`cdmedia://localhost/<url-encoded absolute path>`), with ranges.
    pub fn serve(&self, req: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
        let b = tauri::http::Response::builder().header("Access-Control-Allow-Origin", "*").header("Accept-Ranges", "bytes");
        let raw = req.uri().path();
        let decoded = urlencoding::decode(raw.trim_start_matches('/')).map(|s| s.into_owned()).unwrap_or_default();
        let path = PathBuf::from(if decoded.starts_with('/') { decoded } else { format!("/{decoded}") });
        let Ok(path) = std::fs::canonicalize(&path) else { return build_resp(b.status(404), Vec::new()) };
        if !mlock(&self.allowed).iter().any(|root| path.starts_with(root)) {
            return build_resp(b.status(403), Vec::new());
        }
        let range_hdr = req.headers().get("range").and_then(|v| v.to_str().ok());
        serve_file(&path, range_hdr)
    }
}

fn build_resp(b: tauri::http::response::Builder, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    b.body(body).unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

const CDMEDIA_CHUNK_BYTES: u64 = 8 << 20;
const CDMEDIA_MAX_FULL_BYTES: u64 = 16 << 20;

fn serve_file(path: &Path, range_header: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    let b = tauri::http::Response::builder().header("Access-Control-Allow-Origin", "*").header("Accept-Ranges", "bytes");
    let Ok(mut f) = std::fs::File::open(path) else { return build_resp(b.status(404), Vec::new()) };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let ctype = match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("wav") => "audio/wav",
        Some("caf") => "audio/x-caf",
        Some("json") => "application/json",
        Some("js") | Some("mjs") => "text/javascript",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    };
    let b = b.header("Content-Type", ctype).header("Cache-Control", "no-cache");
    let range = range_header.and_then(|v| v.strip_prefix("bytes=")).and_then(|v| {
        let (a, z) = v.split_once('-')?;
        let a: u64 = if a.is_empty() { len.saturating_sub(z.parse().ok()?) } else { a.parse().ok()? };
        let z: u64 = if z.is_empty() || v.starts_with('-') { len.saturating_sub(1) } else { z.parse().ok()? };
        Some((a, z.min(len.saturating_sub(1))))
    });
    match range {
        Some((a, z)) if a <= z && a < len => {
            // Open-ended ranges get a few MB at a time; WebKit asks for the rest as it plays.
            let z = z.min(a.saturating_add(CDMEDIA_CHUNK_BYTES - 1));
            let want = z - a + 1;
            if f.seek(SeekFrom::Start(a)).is_err() {
                return build_resp(b.status(500), Vec::new());
            }
            let mut buf = Vec::with_capacity(want as usize);
            if f.take(want).read_to_end(&mut buf).is_err() {
                return build_resp(b.status(500), Vec::new());
            }
            if buf.is_empty() {
                return build_resp(b.status(416).header("Content-Range", format!("bytes */{len}")), Vec::new());
            }
            let end = a + buf.len() as u64 - 1;
            build_resp(b.status(206).header("Content-Range", format!("bytes {a}-{end}/{len}")).header("Content-Length", buf.len().to_string()), buf)
        }
        Some(_) => build_resp(b.status(416).header("Content-Range", format!("bytes */{len}")), Vec::new()),
        None if len > CDMEDIA_MAX_FULL_BYTES => {
            // Never read a multi-GB media file into memory on a non-Range request: serve a bounded 206 prefix.
            let want = CDMEDIA_CHUNK_BYTES.min(len);
            let mut buf = Vec::with_capacity(want as usize);
            if f.take(want).read_to_end(&mut buf).is_err() {
                return build_resp(b.status(500), Vec::new());
            }
            let end = buf.len().saturating_sub(1) as u64;
            build_resp(b.status(206).header("Content-Range", format!("bytes 0-{end}/{len}")).header("Content-Length", buf.len().to_string()), buf)
        }
        None => {
            let mut buf = Vec::with_capacity(len as usize);
            let _ = f.take(CDMEDIA_MAX_FULL_BYTES).read_to_end(&mut buf);
            build_resp(b.status(200).header("Content-Length", buf.len().to_string()), buf)
        }
    }
}

const PHASES: [(&str, &str); 10] = [
    ("prepare", "Reading the takes"),
    ("transcribe", "Transcribing"),
    ("cut", "Cutting pauses and bad takes"),
    ("plan", "Planning the edit"),
    ("graphics", "Making graphics"),
    ("broll", "Placing B-roll"),
    ("screens", "Recording screens"),
    ("look", "Color and sound"),
    ("review", "Checking the result"),
    ("finish", "Making previews"),
];

fn exports(folder: &Path) -> Vec<Value> {
    let mut v: Vec<(std::time::SystemTime, Value)> = std::fs::read_dir(folder.join("Exports"))
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter(|e| e.path().extension().map_or(false, |x| x == "mp4" || x == "mov"))
                .filter_map(|e| {
                    let m = e.metadata().ok()?;
                    let t = m.modified().ok()?;
                    Some((t, json!({ "path": e.path(), "name": e.file_name().to_string_lossy(), "size": m.len(), "at": chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339() })))
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| b.0.cmp(&a.0));
    v.into_iter().map(|(_, x)| x).take(8).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_atomic_handles_concurrent_writes() {
        let dir = std::env::temp_dir().join(format!("cd-atomic-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("state.json");
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let p = file.clone();
                std::thread::spawn(move || {
                    for j in 0..20 {
                        write_atomic(&p, format!("{i}:{j}").as_bytes()).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert!(file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn serve_file_caps_non_range_large_files() {
        let dir = std::env::temp_dir().join(format!("cd-media-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let small = dir.join("small.json");
        std::fs::write(&small, b"{\"ok\":true}").unwrap();
        let r_small = serve_file(&small, None);
        assert_eq!(r_small.status(), 200);
        assert_eq!(r_small.body().as_slice(), b"{\"ok\":true}");

        // Sparse 20 MiB file: non-Range must return 206 capped at CDMEDIA_CHUNK_BYTES (8 MiB), never the full file.
        let large = dir.join("big.mov");
        let f = std::fs::File::create(&large).unwrap();
        let total = 20 << 20;
        f.set_len(total).unwrap();
        drop(f);
        let r_large = serve_file(&large, None);
        assert_eq!(r_large.status(), 206);
        assert_eq!(r_large.body().len() as u64, CDMEDIA_CHUNK_BYTES);
        assert_eq!(
            r_large.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some(format!("bytes 0-{}/{total}", CDMEDIA_CHUNK_BYTES - 1).as_str())
        );

        let r_range = serve_file(&large, Some("bytes=100-199"));
        assert_eq!(r_range.status(), 206);
        assert_eq!(r_range.body().len(), 100);

        let r_bad = serve_file(&large, Some("bytes=99999999-"));
        assert_eq!(r_bad.status(), 416);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mlock_recovers_from_poison() {
        let m = Arc::new(Mutex::new(41));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let mut g = m2.lock().unwrap();
            *g = 42;
            panic!("boom");
        })
        .join();
        assert!(m.is_poisoned());
        assert_eq!(*mlock(&m), 42);
    }
}
