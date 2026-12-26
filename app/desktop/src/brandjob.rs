//! The Brand page's engine. A brand is a kit folder in `<data>/editor/brands/<id>/`, made and changed only through
//! `cdedit brand …`. This module:
//!
//! - runs those commands for the page (`run`) and tells every window when a brand changed (`brand:changed`);
//! - starts, follows and stops the agent that designs a brand (one at a time, next to any edit), with the same
//!   choice of agent as the Edit step. It works on the brand's draft: videos see the result only once
//!   `cdedit brand finish` made it a version, so a stopped or failed job changes nothing;
//! - says what the agent is doing (`brand:log`) and when the draft or its examples changed (`brand:draft`), so the
//!   page can show the style as it takes shape.
//!
//! Everything the page asks for goes through `call(op, payload)`, the same whether this Mac or another one edits.

use crate::editjob::{configure_agent, editor_root, kill_group, normalize, now_iso, read_json, spawn_editor, toolkit_command, write_atomic, AgentRun, Provider};
use crate::mlock;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

/// What the page (here or on another Mac) may run. Files come in through `ref` and `logo`, never as a path.
const COMMANDS: &[&str] = &["list", "show", "preset", "set", "restore", "duplicate", "remove", "unremove", "use", "export-previews", "discard"];
/// Commands that change a brand's files, refused while its agent is at work on them.
const CHANGES: &[&str] = &["set", "restore", "remove", "discard"];
const MAX_REF_BYTES: usize = 10 << 20;
const REF_TYPES: &[&str] = &["png", "jpg", "jpeg", "webp", "svg"];

type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub struct BrandJobs {
    data_root: PathBuf,
    emit: Emit,
    job: Mutex<Option<Job>>,
    runs: Mutex<HashMap<u64, u32>>,
    seq: AtomicU64,
}

struct Job {
    id: String,
    /// None while its brand is being set up.
    pid: Option<u32>,
    cancelled: Arc<AtomicBool>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Request {
    /// The brand to change; none starts a new one.
    id: Option<String>,
    prompt: String,
    /// Pictures given along, by the names `ref` returned.
    refs: Vec<String>,
    logo: Option<String>,
    provider: Provider,
    model: Option<String>,
    effort: Option<String>,
}

/// The same rule as `isBrandId` in the toolkit: nothing else is ever joined to a path.
pub fn is_brand_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 48 && !id.starts_with('-') && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn ref_name_ok(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    stem.len() == 32 && stem.bytes().all(|b| b.is_ascii_hexdigit()) && REF_TYPES.contains(&ext)
}

fn from_base64(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0);
    for b in s.trim_end_matches('=').bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

fn fail(error: impl Into<String>) -> Value {
    json!({ "ok": false, "error": error.into() })
}

/// What an event of the agent's stream means for the page's log.
fn entries_of(v: &Value) -> Vec<Value> {
    let entry = |kind: &str, text: &str| json!({ "t": now_iso(), "kind": kind, "text": text });
    match v["type"].as_str() {
        Some(kind @ ("text" | "tool")) => v["text"].as_str().filter(|t| !t.trim().is_empty()).map(|t| vec![entry(kind, t)]).unwrap_or_default(),
        Some("assistant") => v["message"]["content"].as_array().into_iter().flatten().filter_map(|b| match b["type"].as_str() {
            Some("text") => b["text"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(|t| entry("text", t)),
            Some("tool_use") => {
                let (name, i) = (b["name"].as_str().unwrap_or("tool"), &b["input"]);
                Some(entry("tool", &match name {
                    "Bash" => i["description"].as_str().filter(|s| !s.is_empty()).or(i["command"].as_str()).unwrap_or("").chars().take(160).collect::<String>(),
                    "Read" | "Write" | "Edit" => format!("{name} {}", i["file_path"].as_str().and_then(|p| p.rsplit('/').next()).unwrap_or("")),
                    _ => name.to_string(),
                }))
            }
            _ => None,
        }).collect(),
        _ => Vec::new(),
    }
}

fn build_prompt(new: bool, name: &str, prompt: &str, refs: &[String], logo: bool, resumed: bool) -> String {
    let mut p = if new {
        format!("Design a complete brand style for videos. What the person asked for:\n\n{prompt}\n")
    } else if prompt.is_empty() {
        format!("The work on the style “{name}” stopped before it was finished. Go on from what is in draft/.\n")
    } else {
        format!("Change the style “{name}”. What the person asked for now:\n\n{prompt}\n\nStart from what is in draft/ and keep everything the request doesn’t touch.\n")
    };
    if !refs.is_empty() {
        p.push_str(&format!("\nPictures they gave along (look at each one): {}\n", refs.join(", ")));
    }
    if logo {
        p.push_str("\nTheir logo is in draft/brand/. Look at it: the colors and type have to sit well next to it.\n");
    }
    p.push_str(if resumed { "\nFollow your content-desk-brand instructions as before" } else { "\nFollow your content-desk-brand instructions" });
    p.push_str(": say what you’re doing with `cdedit brand status`, look at your own previews, and end with `cdedit brand finish`.");
    p
}

impl BrandJobs {
    pub fn new(data_root: PathBuf, emit: Emit) -> Arc<Self> {
        Arc::new(Self { data_root, emit, job: Mutex::new(None), runs: Mutex::new(HashMap::new()), seq: AtomicU64::new(1) })
    }

    fn brands(&self) -> PathBuf {
        self.data_root.join("editor/brands")
    }

    fn dir(&self, id: &str) -> Result<PathBuf, String> {
        let dir = self.brands().join(id);
        if !is_brand_id(id) || !dir.join("brand.json").is_file() || dir.is_symlink() {
            return Err("There’s no such style on this Mac.".into());
        }
        Ok(dir)
    }

    fn running(&self) -> Option<String> {
        mlock(&self.job).as_ref().map(|j| j.id.clone())
    }

    pub fn busy(&self) -> bool {
        mlock(&self.job).is_some()
    }

    pub fn shutdown(&self) {
        self.stop();
        for pid in mlock(&self.runs).values() {
            kill_group(*pid);
        }
    }

    /// One request of the page. Blocks until it's answered (a job's work goes on after `start` returns).
    pub fn call(self: &Arc<Self>, op: &str, payload: &Value) -> Value {
        match op {
            "run" => {
                let args: Vec<String> = payload["args"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(String::from)).collect();
                self.run(&args)
            }
            "start" => match serde_json::from_value::<Request>(payload.clone()) {
                Ok(r) => self.start(r).map(|id| json!({ "ok": true, "id": id })).unwrap_or_else(fail),
                Err(e) => fail(e.to_string()),
            },
            "stop" => json!({ "ok": true, "stopped": self.stop() }),
            "job" => self.dir(payload["id"].as_str().unwrap_or("")).map(|d| json!({ "ok": true, "job": self.job_of(&d), "log": log_tail(&d) })).unwrap_or_else(fail),
            "ref" => self.keep_ref(payload).map(|name| json!({ "ok": true, "ref": name })).unwrap_or_else(fail),
            "logo" => self.logo(payload["id"].as_str().unwrap_or(""), payload["ref"].as_str()).unwrap_or_else(fail),
            _ => fail("Unknown request"),
        }
    }

    // ---- toolkit commands ----------------------------------------------------------------------------------

    fn run(&self, args: &[String]) -> Value {
        let cmd = args.first().map(String::as_str).unwrap_or("");
        if !COMMANDS.contains(&cmd) {
            return fail("That isn’t something the Brand page can do.");
        }
        // Wherever the id is among the arguments.
        let about = |id: &str| args.iter().skip(1).any(|a| a == id || a.strip_prefix("--id=") == Some(id));
        if CHANGES.contains(&cmd) && self.running().is_some_and(|id| about(&id)) {
            return fail("The agent is working on this style. Stop it first, or wait until it’s done.");
        }
        match self.cdedit(args, &[]) {
            Ok(mut v) => {
                if cmd == "list" {
                    for b in v.as_array_mut().into_iter().flatten() {
                        let dir = b["id"].as_str().and_then(|id| self.dir(id).ok());
                        if let (Some(dir), Some(o)) = (dir, b.as_object_mut()) {
                            o.insert("job".into(), self.job_of(&dir));
                        }
                    }
                } else if cmd != "show" {
                    self.changed(v["id"].as_str().unwrap_or(""));
                }
                json!({ "ok": true, "data": v, "running": self.running() })
            }
            Err(e) => fail(e),
        }
    }

    fn changed(&self, id: &str) {
        (self.emit)("brand:changed", json!({ "id": id }));
    }

    /// `cdedit brand <args>`, with its answer parsed.
    fn cdedit(&self, args: &[String], env: &[(&str, &str)]) -> Result<Value, String> {
        let editor = editor_root().ok_or("The editing toolkit isn’t available.")?;
        let mut cmd = toolkit_command(&self.data_root, "node", &self.data_root)?;
        cmd.env_remove("CDEDIT_PROJECT").envs(env.iter().copied()).arg(editor.join("bin/cdedit.mjs")).arg("brand").args(args).arg("--json=compact");
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let key = self.seq.fetch_add(1, Ordering::SeqCst);
        mlock(&self.runs).insert(key, child.id());
        let mut stderr = child.stderr.take().ok_or("no output")?;
        let errors = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = stderr.read_to_string(&mut s);
            s
        });
        let mut out = String::new();
        let _ = child.stdout.take().ok_or("no output")?.read_to_string(&mut out);
        let status = child.wait();
        mlock(&self.runs).remove(&key);
        let errors = errors.join().unwrap_or_default();
        if !status.map_err(|e| e.to_string())?.success() {
            let why = errors.lines().find_map(|l| l.strip_prefix("✗ ")).or_else(|| errors.lines().rfind(|l| !l.trim().is_empty())).unwrap_or("The toolkit stopped.");
            return Err(why.chars().take(400).collect());
        }
        serde_json::from_str(&out).map_err(|e| format!("Unexpected answer from the toolkit: {e}"))
    }

    // ---- pictures ------------------------------------------------------------------------------------------

    fn refs_dir(&self) -> PathBuf {
        self.brands().join(".refs")
    }

    /// Keeps a picture until the request it belongs to starts. The page gets back a name, not a path.
    fn keep_ref(&self, p: &Value) -> Result<String, String> {
        let ext = p["name"].as_str().and_then(|n| n.rsplit_once('.')).map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
        if !REF_TYPES.contains(&ext.as_str()) {
            return Err("Pictures can be PNG, JPEG, WebP or SVG.".into());
        }
        let data = p["data"].as_str().unwrap_or("");
        if data.len() / 4 * 3 > MAX_REF_BYTES {
            return Err("That picture is too large (10 MB at most).".into());
        }
        let bytes = from_base64(data).filter(|b| !b.is_empty()).ok_or("That picture couldn’t be read.")?;
        let dir = self.refs_dir();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        // Pictures of requests that never started.
        for f in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let old = f.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d > Duration::from_secs(86400));
            if old {
                let _ = std::fs::remove_file(f.path());
            }
        }
        let name = format!("{}.{ext}", crate::mediaserver::random_token());
        std::fs::write(dir.join(&name), bytes).map_err(|e| e.to_string())?;
        Ok(name)
    }

    fn logo(&self, id: &str, file: Option<&str>) -> Result<Value, String> {
        self.dir(id)?;
        if self.running().as_deref() == Some(id) {
            return Err("The agent is working on this style. Stop it first, or wait until it’s done.".into());
        }
        let mut args = vec!["logo".to_string(), id.to_string()];
        if let Some(f) = file {
            if !ref_name_ok(f) {
                return Err("That picture couldn’t be read.".into());
            }
            args.push(format!("--file={}", self.refs_dir().join(f).display()));
        }
        let v = self.cdedit(&args, &[])?;
        self.changed(id);
        Ok(json!({ "ok": true, "data": v }))
    }

    // ---- the agent -----------------------------------------------------------------------------------------

    /// A brand's last job. One that says it runs when nothing does was cut off by a quit.
    fn job_of(&self, dir: &Path) -> Value {
        let mut job = read_json(&dir.join("job.json"));
        if job["state"] == "running" {
            if self.running().as_deref() != dir.file_name().and_then(|n| n.to_str()) {
                job["state"] = json!("stopped");
            } else if let Some(m) = read_json(&dir.join("status.json"))["message"].as_str() {
                job["message"] = json!(m);
            }
        }
        job
    }

    fn log(&self, dir: &Path, id: &str, entry: Value) {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("job.log")) {
            let _ = writeln!(f, "{entry}");
        }
        (self.emit)("brand:log", json!({ "id": id, "entry": entry }));
    }

    pub fn start(self: &Arc<Self>, r: Request) -> Result<String, String> {
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            // Taken before anything slow, so two requests can't both get through.
            let mut g = mlock(&self.job);
            if g.is_some() {
                return Err("Another style is being made right now. Wait for it or stop it first.".into());
            }
            *g = Some(Job { id: r.id.clone().unwrap_or_default(), pid: None, cancelled: cancelled.clone() });
        }
        let started = self.begin(r, cancelled);
        if started.is_err() {
            *mlock(&self.job) = None;
        }
        started
    }

    fn begin(self: &Arc<Self>, r: Request, cancelled: Arc<AtomicBool>) -> Result<String, String> {
        let prompt = r.prompt.trim().chars().take(8000).collect::<String>();
        if r.id.is_none() && prompt.is_empty() && r.refs.is_empty() && r.logo.is_none() {
            return Err("Describe the look first.".into());
        }
        if r.refs.iter().chain(&r.logo).any(|f| !ref_name_ok(f) || !self.refs_dir().join(f).is_file()) {
            return Err("One of the pictures is gone. Add it again.".into());
        }
        let editor = editor_root().ok_or("The editing toolkit isn’t available.")?;
        let protocol = editor.parent().unwrap_or(&editor).join("agents/content-desk-brand/SKILL.md");
        let instructions = std::fs::read_to_string(&protocol).map_err(|e| format!("{}: {e}", protocol.display()))?;
        // Before a folder is made: is the agent there at all?
        toolkit_command(&self.data_root, r.provider.executable(), &self.data_root)?;

        let text = |a: &str| a.to_string();
        let made_now = r.id.is_none();
        let id = match r.id.as_deref() {
            None => {
                let v = self.cdedit(&[text("new"), text("New style")], &[("CDEDIT_BRAND_PROMPT", &prompt)])?;
                v["id"].as_str().ok_or("The style’s folder couldn’t be made.")?.to_string()
            }
            // The built-in look and the person's own kit are never written to: the change goes into a copy.
            Some(id @ ("house" | "kit")) => {
                let v = self.cdedit(&[text("duplicate"), text(id)], &[])?;
                let id = v["id"].as_str().ok_or("The copy couldn’t be made.")?.to_string();
                self.cdedit(&[text("draft"), id.clone()], &[])?;
                id
            }
            Some(id) => {
                self.dir(id)?;
                self.cdedit(&[text("draft"), text(id)], &[])?;
                id.to_string()
            }
        };
        let dir = self.dir(&id)?;
        if let Some(j) = mlock(&self.job).as_mut() {
            j.id = id.clone();
        }
        let begun = self.launch(&r, &id, &dir, &prompt, &editor, &protocol, &instructions, cancelled);
        if begun.is_err() && made_now {
            let _ = std::fs::remove_dir_all(&dir);
        }
        begun.map(|_| id)
    }

    #[allow(clippy::too_many_arguments)]
    fn launch(self: &Arc<Self>, r: &Request, id: &str, dir: &Path, prompt: &str, editor: &Path, protocol: &Path, instructions: &str, cancelled: Arc<AtomicBool>) -> Result<(), String> {
        let mut refs = Vec::new();
        for f in &r.refs {
            std::fs::create_dir_all(dir.join("refs")).map_err(|e| e.to_string())?;
            std::fs::rename(self.refs_dir().join(f), dir.join("refs").join(f)).map_err(|e| e.to_string())?;
            refs.push(format!("refs/{f}"));
        }
        if let Some(f) = &r.logo {
            self.cdedit(&["logo".into(), id.into(), format!("--file={}", self.refs_dir().join(f).display())], &[])?;
        }
        let meta = read_json(&dir.join("brand.json"));
        let before = meta["version"].as_i64().unwrap_or(0);
        let session = read_json(&dir.join("session.json"));
        let resume_id = r.provider.session(&session, dir).map(String::from);
        let new = resume_id.is_none() && before == 0;
        // Going on with a style that never got finished, without its session: the first request is the brief.
        let brief = if new && prompt.is_empty() { meta["prompt"].as_str().unwrap_or("") } else { prompt };
        let has_logo = std::fs::read_dir(dir.join("draft/brand")).is_ok_and(|d| d.flatten().any(|f| f.file_name().to_string_lossy().starts_with("logo.")));
        let ask = build_prompt(new, meta["name"].as_str().unwrap_or("New style"), brief, &refs, has_logo, resume_id.is_some());
        let shim = self.data_root.join("editor/bin/cdedit");
        let tail = format!("Your working directory is the style’s folder. If cdedit is not on PATH, invoke \"{}\" directly.", shim.display());
        let task = if resume_id.is_some() { format!("{ask}\n{tail}") } else { format!("Content Desk brand protocol:\n{instructions}\n\nTask: {ask}\n{tail}") };

        let settings = read_json(&self.data_root.join("editor.json"));
        let (model, effort) = r.provider.selection(&settings, false, r.model.as_deref(), r.effort.as_deref());
        let mut cmd = toolkit_command(&self.data_root, r.provider.executable(), dir)?;
        cmd.env_remove("CDEDIT_PROJECT").env("CDEDIT_BRAND", id).env("CDEDIT_BRAND_PROMPT", prompt);
        // Fonts are fetched, and kept for all brands.
        let fonts = self.data_root.join("editor/fonts");
        let _ = std::fs::create_dir_all(&fonts);
        if r.provider == Provider::Codex {
            // Its sandbox has no network and can't write outside its folder.
            cmd.args(["-c", "sandbox_workspace_write.network_access=true", "-c", &format!("sandbox_workspace_write.writable_roots=[{}]", json!(fonts))]);
        }
        configure_agent(&mut cmd, &AgentRun {
            provider: r.provider, model: &model, effort: Some(effort), resume_id: resume_id.as_deref(), folder: dir, editor, protocol,
            prompt: &ask, task: &task, data: dir, brand: dir, libs: std::slice::from_ref(&fonts),
        });

        let _ = std::fs::remove_file(dir.join("status.json"));
        let _ = std::fs::remove_file(dir.join("job.log"));
        let job = json!({
            "state": "running", "startedAt": now_iso(), "prompt": prompt, "first": before == 0, "message": "Reading your request",
            "provider": r.provider, "model": model, "effort": effort,
        });
        let write_job = |job: &Value| write_atomic(&dir.join("job.json"), &serde_json::to_vec_pretty(job).unwrap_or_default()).map_err(|e| e.to_string());
        write_job(&job)?;
        let (mut child, scratch) = spawn_editor(&mut cmd, dir).map_err(|e| format!("Couldn’t start {}: {e}", r.provider.executable()))?;
        let pid = child.id();
        if let Some(j) = mlock(&self.job).as_mut() {
            j.pid = Some(pid);
        }
        // Stopped while its folder was being set up.
        if cancelled.load(Ordering::SeqCst) {
            kill_group(pid);
        }
        (self.emit)("brand:job", json!({ "id": id, "running": true }));

        let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
            kill_group(pid);
            return Err("The agent’s output couldn’t be read.".into());
        };
        let errors = Arc::new(Mutex::new(String::new()));
        let errs = errors.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok).filter(|l| !l.trim().is_empty()) {
                *mlock(&errs) = line;
            }
        });
        let over = Arc::new(AtomicBool::new(false));
        self.follow(id, dir, over.clone());

        let gone = over.clone();
        let (me, id, dir, provider) = (self.clone(), id.to_string(), dir.to_path_buf(), r.provider);
        std::thread::Builder::new().name("brand-agent".into()).spawn(move || {
            let mut result = Value::Null;
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                let event = normalize(provider, v);
                if event["type"] == "system" && event["subtype"] == "init" {
                    if let Some(sid) = event["session_id"].as_str().filter(|s| !s.is_empty() && !s.starts_with('-')) {
                        let _ = write_atomic(&dir.join("session.json"), json!({ "provider": provider, "sessionId": sid, "folder": dir }).to_string().as_bytes());
                    }
                }
                for e in entries_of(&event) {
                    me.log(&dir, &id, e);
                }
                if event["type"] == "result" {
                    result = event;
                }
            }
            let code = child.wait().ok().and_then(|s| s.code());
            let _ = scratch.close();
            over.store(true, Ordering::SeqCst);
            let mut job = read_json(&dir.join("job.json"));
            // A version is the proof: `brand finish` makes one only when every check passed.
            let version = read_json(&dir.join("brand.json"))["version"].as_i64().unwrap_or(0);
            let finished = version != before;
            let state = if finished { "done" } else if cancelled.load(Ordering::SeqCst) { "stopped" } else { "failed" };
            job["state"] = json!(state);
            job["endedAt"] = json!(now_iso());
            job["cost"] = result["total_cost_usd"].clone();
            job["version"] = json!(version);
            let said = result["result"].as_str().filter(|s| !s.trim().is_empty());
            job["reply"] = json!(said);
            job["message"] = json!(match state {
                "done" => "Ready".to_string(),
                "stopped" => "Stopped".to_string(),
                _ => {
                    let last = mlock(&errors).clone();
                    let why = said.map(String::from).or((!last.is_empty()).then_some(last)).unwrap_or_else(|| match code {
                        Some(0) => "The agent ended without finishing the style.".into(),
                        c => format!("The agent stopped (exit {}).", c.unwrap_or(-1)),
                    });
                    why.chars().take(600).collect()
                }
            });
            let _ = write_atomic(&dir.join("job.json"), &serde_json::to_vec_pretty(&job).unwrap_or_default());
            *mlock(&me.job) = None;
            (me.emit)("brand:job", json!({ "id": id, "running": false, "state": state }));
            if finished {
                me.changed(&id);
            }
        }).map_err(|e| {
            kill_group(pid);
            gone.store(true, Ordering::SeqCst);
            e.to_string()
        })?;
        Ok(())
    }

    /// Tells the page when the agent's draft, its examples or its status line changed, until the job is over.
    fn follow(self: &Arc<Self>, id: &str, dir: &Path, over: Arc<AtomicBool>) {
        let (me, id, dir) = (self.clone(), id.to_string(), dir.to_path_buf());
        std::thread::spawn(move || {
            let stamp = |f: &str| std::fs::metadata(dir.join(f)).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
            let look = || (["draft/tokens.json", "draft/background/scene.mjs", "draft/previews/index.json"].map(stamp), stamp("status.json"));
            let mut last = look();
            while !over.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(500));
                let now = look();
                if now != last {
                    let message = read_json(&dir.join("status.json"))["message"].clone();
                    (me.emit)("brand:draft", json!({ "id": id, "message": message, "changed": now.0 != last.0 }));
                    last = now;
                }
            }
        });
    }

    pub fn stop(&self) -> bool {
        let g = mlock(&self.job);
        let Some(j) = g.as_ref() else { return false };
        j.cancelled.store(true, Ordering::SeqCst);
        if let Some(pid) = j.pid {
            kill_group(pid);
        }
        true
    }
}

fn log_tail(dir: &Path) -> Vec<Value> {
    let text = std::fs::read_to_string(dir.join("job.log")).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(200)..].iter().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// The kit folder of the brand a project's video uses, if that's one made here: what `edit.brand` says, or for an edit
/// that is only starting, its brief. None means this Mac's kit.
pub fn project_brand(data_root: &Path, editor: &Path, folder: &Path) -> Option<PathBuf> {
    let from_brief = || {
        let brief = std::fs::read_to_string(folder.join("Edit/brief.md")).ok()?;
        let line = brief.lines().find(|l| l.starts_with("Brand: "))?;
        Some(line.trim_end().strip_suffix(')')?.rsplit_once('(')?.1.to_string())
    };
    let id = read_json(&folder.join("Edit/edit.json"))["brand"].as_str().map(String::from).or_else(from_brief)?;
    if id == "house" {
        return Some(editor.join("kit"));
    }
    let dir = data_root.join("editor/brands").join(&id);
    (id != "kit" && is_brand_id(&id) && dir.join("tokens.json").is_file()).then_some(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    type Seen = Arc<Mutex<Vec<(String, Value)>>>;

    /// A data folder whose `claude` is `script`.
    fn desk(script: &str) -> (tempfile::TempDir, Arc<BrandJobs>, Seen) {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("editor/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("claude"), format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let seen: Seen = Arc::default();
        let s = seen.clone();
        let jobs = BrandJobs::new(tmp.path().to_path_buf(), Arc::new(move |e, v| mlock(&s).push((e.into(), v))));
        (tmp, jobs, seen)
    }

    fn wait(jobs: &BrandJobs) {
        for _ in 0..200 {
            if !jobs.busy() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("the job never ended");
    }

    const INIT: &str = r#"echo '{"type":"system","subtype":"init","session_id":"s-1"}'"#;

    #[test]
    fn a_job_works_on_its_own_draft_and_a_version_means_done() {
        // Stands in for the agent: notes how it was called, says something, and bumps the version as `finish` does.
        let (tmp, jobs, seen) = desk(&format!(
            "{INIT}\necho \"$PWD|$CDEDIT_BRAND|$CDEDIT_BRAND_PROMPT|$CDEDIT_PROJECT\" > called\nprintf '%s\\n' \"$@\" > args\n[ -f draft/tokens.json ] || exit 3\necho '{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"Picking type\"}}]}}}}'\nsed -i '' 's/\"version\": [0-9]*/\"version\": 7/' brand.json\necho '{{\"type\":\"result\",\"is_error\":false,\"result\":\"Made it.\"}}'"
        ));
        let r = jobs.call("start", &json!({ "prompt": "quiet and warm", "model": "claude-opus-5-6" }));
        assert_eq!(r["ok"], true, "{r}");
        let id = r["id"].as_str().unwrap().to_string();
        wait(&jobs);
        let dir = tmp.path().join("editor/brands").join(&id);
        let called = std::fs::read_to_string(dir.join("called")).unwrap();
        assert!(called.trim_end().ends_with(&format!("/{id}|{id}|quiet and warm|")), "{called}");
        let args = std::fs::read_to_string(dir.join("args")).unwrap();
        assert!(args.contains("agents/content-desk-brand/SKILL.md") && args.contains("quiet and warm") && args.contains("claude-opus-5-6"));
        assert!(!args.contains("--resume"));
        let state = jobs.call("job", &json!({ "id": id }));
        assert_eq!(state["job"]["state"], "done");
        assert_eq!(state["log"][0]["text"], "Picking type");
        assert!(mlock(&seen).iter().any(|(e, v)| e == "brand:changed" && v["id"] == json!(id)));

        // A change goes on in the same session, and one that makes no version has failed.
        let r = jobs.call("start", &json!({ "id": id, "prompt": "calmer" }));
        assert_eq!(r["ok"], true, "{r}");
        wait(&jobs);
        assert!(std::fs::read_to_string(dir.join("args")).unwrap().contains("--resume\ns-1"));
        assert_eq!(jobs.call("job", &json!({ "id": id }))["job"]["state"], "failed");
    }

    #[test]
    fn stopping_keeps_the_brand_as_it_was_and_only_one_job_runs() {
        let (_tmp, jobs, _) = desk(&format!("{INIT}\nsleep 30"));
        let r = jobs.call("start", &json!({ "prompt": "loud" }));
        let id = r["id"].as_str().unwrap().to_string();
        assert!(jobs.call("start", &json!({ "prompt": "another" }))["error"].as_str().unwrap().contains("Another style"));
        assert_eq!(jobs.call("run", &json!({ "args": ["remove", id] }))["ok"], false);
        assert_eq!(jobs.call("stop", &json!({}))["stopped"], true);
        wait(&jobs);
        let s = jobs.call("job", &json!({ "id": id }));
        assert_eq!(s["job"]["state"], "stopped");
        assert_eq!(jobs.call("stop", &json!({}))["stopped"], false);
    }

    #[test]
    fn the_page_cant_reach_outside_the_brands() {
        let (tmp, jobs, _) = desk("exit 0");
        std::fs::write(tmp.path().join("secret.png"), "x").unwrap();
        for id in ["../..", "..", "", "a/b", "/etc", "New", "-x"] {
            assert!(!is_brand_id(id), "{id}");
            assert_eq!(jobs.call("job", &json!({ "id": id }))["ok"], false);
            assert_eq!(jobs.call("start", &json!({ "id": id, "prompt": "x" }))["ok"], false);
        }
        assert!(!jobs.busy(), "a refused start leaves nothing running");
        assert_eq!(jobs.call("start", &json!({ "prompt": "x", "refs": ["../../../secret.png"] }))["ok"], false);
        for cmd in ["logo", "loop", "still", "finish", "new", "check"] {
            assert_eq!(jobs.call("run", &json!({ "args": [cmd, "x", "--file", "/etc/hosts"] }))["ok"], false);
        }
        assert_eq!(jobs.call("ref", &json!({ "name": "a.sh", "data": "aGk=" }))["ok"], false);
        let kept = jobs.call("ref", &json!({ "name": "../../a.PNG", "data": "aGk=" }));
        let name = kept["ref"].as_str().unwrap();
        assert!(ref_name_ok(name));
        assert_eq!(std::fs::read(tmp.path().join("editor/brands/.refs").join(name)).unwrap(), b"hi");
    }

    #[test]
    fn an_edit_uses_the_brand_its_video_names() {
        let tmp = tempfile::tempdir().unwrap();
        let (data, ed, proj) = (tmp.path().join("data"), tmp.path().join("ed"), tmp.path().join("proj"));
        std::fs::create_dir_all(data.join("editor/brands/signal")).unwrap();
        std::fs::write(data.join("editor/brands/signal/tokens.json"), "{}").unwrap();
        std::fs::create_dir_all(proj.join("Edit")).unwrap();
        assert_eq!(project_brand(&data, &ed, &proj), None);
        std::fs::write(proj.join("Edit/brief.md"), "Style: **full**\nBrand: **Signal** (signal)\n").unwrap();
        assert_eq!(project_brand(&data, &ed, &proj), Some(data.join("editor/brands/signal")));
        std::fs::write(proj.join("Edit/edit.json"), r#"{"brand":"house"}"#).unwrap();
        assert_eq!(project_brand(&data, &ed, &proj), Some(ed.join("kit")));
        std::fs::write(proj.join("Edit/edit.json"), r#"{"brand":"../../x"}"#).unwrap();
        assert_eq!(project_brand(&data, &ed, &proj), None);
    }
}
