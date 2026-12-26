//! The Edit step's engine. The editing itself is done by an agent with the content-desk-edit skill
//! driving the `cdedit` toolkit (editor/ in the repo, Node). This module:
//!
//! - starts, follows and cancels that agent job for a project (one per project, a few projects at once, the rest
//!   in line: jobqueue.rs), relaying what it does to the window (`edit:log`) and keeping `Edit/job.json` honest
//!   when it exits;
//! - runs single `cdedit` commands for the window (re-render a graphic, export), streaming their output
//!   (`edit:run`);
//! - reads and saves `Edit/edit.json` for the window's small adjustments, refusing stale writes (`rev`);
//! - watches the Edit folder so the window follows the agent's changes (`edit:file`);
//! - serves the project's previews to the window's `<video>` elements (`cdmedia://`, with HTTP ranges).

use crate::jobqueue::{Entered, Queue, Refusal, Turn};
use crate::mediaserver::{MediaServer, RemoteUpstream};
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
use tokio::sync::broadcast;

pub struct EditJobs {
    app: AppHandle,
    data_root: PathBuf,
    /// Which projects have an agent, and which wait for one.
    line: Mutex<Queue<PathBuf, Ask>>,
    /// The agents that are running, by project.
    jobs: Mutex<HashMap<PathBuf, Job>>,
    /// Exports: a render uses the whole Mac, so only a few run at once.
    export_line: Mutex<Queue<PathBuf, tokio::sync::oneshot::Sender<u64>>>,
    /// The last line each export printed (its progress).
    exporting: Mutex<HashMap<PathBuf, Value>>,
    runs: Mutex<HashMap<(PathBuf, String), u32>>,
    watchers: Mutex<HashMap<PathBuf, notify::RecommendedWatcher>>,
    /// Project folders the window may read media from (opened in the Edit step this session).
    allowed: Arc<Mutex<Vec<PathBuf>>>,
    media_http: Option<MediaServer>,
    events: broadcast::Sender<(String, Value)>,
    seq: AtomicU64,
}

struct Job {
    ticket: u64,
    /// None while it's being started.
    pid: Option<u32>,
    cancelled: Arc<AtomicBool>,
}

/// What an edit was asked to do: kept in `Edit/queued.json` while it waits, so nothing about the project changes
/// (its timeline, brief, conversation) until the edit really starts, and so it can be started again after a quit.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Ask {
    /// Continue the interrupted session (`Edit/session.json`) with this message; else start with `brief`.
    pub interrupted: bool,
    pub message: Option<String>,
    pub brief: String,
    pub resume: bool,
    pub quick: bool,
    pub model: Option<String>,
    pub provider: Provider,
    pub effort: Option<String>,
}

pub const PARALLEL_EDITS: usize = 3;
pub const MAX_PARALLEL_EDITS: usize = 8;
const PARALLEL_EXPORTS: usize = 2;
const QUEUED: &str = "queued.json";

fn parallel_edits(settings: &Value) -> usize {
    settings["parallelEdits"].as_u64().map_or(PARALLEL_EDITS, |n| (n as usize).clamp(1, MAX_PARALLEL_EDITS))
}

/// Remembers an edit that hasn't started. `error`: why it couldn't, when its turn came.
fn write_queued(folder: &Path, ask: &Ask, error: Option<&str>) -> Result<(), String> {
    let mut v = serde_json::to_value(ask).map_err(|e| e.to_string())?;
    v["at"] = json!(now_iso());
    v["error"] = json!(error);
    write_atomic(&folder.join("Edit").join(QUEUED), &serde_json::to_vec_pretty(&v).unwrap()).map_err(|e| e.to_string())
}

/// The edit that waits (or was left waiting) for this project: `state` is `queued` with its `position`, or
/// `notStarted` once nothing is going to start it by itself.
fn read_queued(folder: &Path, position: Option<usize>) -> Value {
    let mut v = read_json(&folder.join("Edit").join(QUEUED));
    if let Some(o) = v.as_object_mut() {
        o.insert("state".into(), json!(if position.is_some() { "queued" } else { "notStarted" }));
        o.insert("position".into(), json!(position));
    }
    v
}

// ---- where things are ---------------------------------------------------------------------------------------

/// Installed releases carry the toolkit. Development binaries use the checkout.
pub fn editor_root() -> Option<PathBuf> {
    let p = std::env::var_os("CONTENT_DESK_EDITOR")
        .map(PathBuf::from)
        .or_else(|| {
            let kit = std::env::current_exe().ok()?.parent()?.parent()?.join("Resources/editor");
            kit.is_dir().then_some(kit)
        })
        .unwrap_or_else(|| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../editor")));
    let p = std::fs::canonicalize(&p).unwrap_or(p);
    p.join("bin/cdedit.mjs").exists().then_some(p)
}

fn skill_file(editor: &Path) -> PathBuf {
    editor.parent().unwrap_or(editor).join("agents/content-desk-edit/SKILL.md")
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Claude,
    Codex,
    Antigravity,
}

impl Provider {
    pub(crate) fn executable(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "agy",
        }
    }

    fn model(self, settings: &Value, quick: bool) -> &str {
        let (config, fallback) = match self {
            Self::Claude => (settings, "opus"),
            Self::Codex => (&settings["codex"], "gpt-6.3-astra"),
            Self::Antigravity => (&settings["antigravity"], "gemini-4-neon"),
        };
        let get = |key: &str| config[key].as_str().filter(|name| !name.trim().is_empty());
        quick.then(|| get("quickModel")).flatten().or_else(|| get("model")).unwrap_or(fallback)
    }

    fn efforts(self, model: &str) -> &'static [&'static str] {
        match self {
            Self::Claude => &["low", "medium", "high", "xhigh", "max"],
            Self::Codex => &["low", "medium", "high", "xhigh", "max", "ultra"],
            Self::Antigravity => {
                if model.starts_with("gemini-4-carbon") {
                    &["low", "medium", "high"]
                } else {
                    &["low", "medium", "high", "xhigh"]
                }
            }
        }
    }

    fn default_effort(self, _model: &str) -> &'static str {
        "high"
    }

    fn resolve_effort(self, model: &str, requested: Option<&str>) -> Option<&'static str> {
        let allowed = self.efforts(model);
        let raw = requested.map(str::trim).filter(|s| !s.is_empty())?;
        if let Some(&exact) = allowed.iter().find(|&&v| v.eq_ignore_ascii_case(raw)) {
            return Some(exact);
        }
        // Gracefully clamp when switching to a model whose max level is lower (e.g. max -> xhigh -> high).
        const ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];
        let want_rank = ORDER.iter().position(|&v| v.eq_ignore_ascii_case(raw))?;
        allowed.iter()
            .filter_map(|&v| ORDER.iter().position(|&o| o == v).map(|r| (r, v)))
            .filter(|(r, _)| *r <= want_rank)
            .max_by_key(|(r, _)| *r)
            .map(|(_, v)| v)
            .or_else(|| allowed.first().copied())
    }

    /// The model and effort a job runs with: what the person picked, never swapped for another. Settings and
    /// defaults only fill in what they left out.
    pub(crate) fn selection(self, settings: &Value, quick: bool, model: Option<&str>, effort: Option<&str>) -> (String, &'static str) {
        let raw = model.filter(|name| !name.trim().is_empty()).unwrap_or_else(|| self.model(settings, quick));
        let model = self.canonical_model(raw);
        let effort = self.resolve_effort(&model, effort).unwrap_or_else(|| self.default_effort(&model));
        (model, effort)
    }

    fn canonical_model(self, model: &str) -> String {
        if self == Self::Antigravity {
            for base in ["gemini-4-neon", "gemini-4-carbon"] {
                if model == base || model.starts_with(&format!("{base}-")) {
                    return base.to_string();
                }
            }
        }
        model.to_string()
    }

    fn cli_model(self, model: &str, effort: Option<&str>) -> String {
        if self == Self::Antigravity {
            let base = self.canonical_model(model);
            if matches!(base.as_str(), "gemini-4-neon" | "gemini-4-carbon") {
                let level = effort.unwrap_or_else(|| self.default_effort(&base));
                return format!("{base}-{level}");
            }
        }
        model.to_string()
    }

    fn models(self, settings: &Value) -> Vec<Value> {
        let builtins: &[(&str, &str, &str)] = match self {
            Self::Claude => &[
                ("opus", "Opus 5.5", "Flagship reasoning & complex edits"),
                ("fable", "Fable 5.2", "Creative pacing & narrative edits"),
            ],
            Self::Codex => &[
                ("gpt-6.3-astra", "GPT-6.3 Astra", "Frontier editing & motion scripting"),
                ("gpt-6.2-sol", "GPT-6.2 Sol", "Strong all-around editing"),
            ],
            Self::Antigravity => &[
                ("gemini-4-neon", "Gemini 4 Neon", "Flagship Gemini reasoning"),
                ("gemini-4-carbon", "Gemini 4 Carbon", "Deep long-horizon reasoning"),
            ],
        };
        let mut out: Vec<Value> = Vec::new();
        let configured = self.canonical_model(self.model(settings, false));
        if !builtins.iter().any(|(id, ..)| *id == configured) {
            out.push(json!({
                "id": configured,
                "label": configured,
                "blurb": "Configured in editor.json",
                "efforts": self.efforts(&configured),
                "defaultEffort": self.default_effort(&configured),
            }));
        }
        for (id, label, blurb) in builtins {
            out.push(json!({
                "id": id,
                "label": label,
                "blurb": blurb,
                "efforts": self.efforts(id),
                "defaultEffort": self.default_effort(id),
            }));
        }
        out
    }

    pub(crate) fn session<'a>(self, session: &'a Value, folder: &Path) -> Option<&'a str> {
        let owner = session.get("provider").cloned().unwrap_or(json!(Self::Claude));
        if owner != json!(self) || session["folder"] != json!(folder) { return None; }
        session["sessionId"].as_str().filter(|id| !id.is_empty() && !id.starts_with('-'))
    }

    fn from_session<'a>(session: &'a Value, folder: &Path) -> Option<(Self, &'a str)> {
        let provider = match session.get("provider") {
            None | Some(Value::Null) => Self::Claude,
            Some(v) => serde_json::from_value(v.clone()).ok()?,
        };
        let id = provider.session(session, folder)?;
        Some((provider, id))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RunMode {
    New,
    Quick,
    Revision,
    Continue { revision: bool },
}

fn default_phases() -> Vec<Value> {
    PHASES.iter().enumerate().map(|(i, (id, label))| {
        json!({ "id": id, "label": label, "state": if i == 0 { "active" } else { "pending" } })
    }).collect()
}

/// Keeps finished/skipped phases from an interrupted job and puts the failed or next phase back to active.
fn resumed_phases(prev_job: &Value) -> (String, Vec<Value>) {
    let Some(list) = prev_job.get("phases").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) else {
        return ("prepare".into(), default_phases());
    };
    let mut phases: Vec<Value> = list.clone();
    let mut has_active = false;
    for p in phases.iter_mut() {
        let state = p.get("state").and_then(|s| s.as_str()).unwrap_or("");
        if state == "failed" {
            if let Some(o) = p.as_object_mut() {
                o.insert("state".into(), json!("active"));
            }
            has_active = true;
        } else if state == "active" {
            has_active = true;
        }
    }
    if !has_active {
        if let Some(p) = phases.iter_mut().find(|p| p.get("state").and_then(|s| s.as_str()) == Some("pending")) {
            if let Some(o) = p.as_object_mut() {
                o.insert("state".into(), json!("active"));
            }
        } else if let Some(p) = phases.last_mut() {
            if let Some(o) = p.as_object_mut() {
                o.insert("state".into(), json!("active"));
            }
        }
    }
    let phase = phases.iter()
        .find(|p| p.get("state").and_then(|s| s.as_str()) == Some("active"))
        .and_then(|p| p.get("id").and_then(|id| id.as_str()))
        .or_else(|| prev_job.get("phase").and_then(|p| p.as_str()))
        .unwrap_or("prepare")
        .to_string();
    (phase, phases)
}

fn build_prompt(mode: RunMode, editor: &Path, note: Option<&str>) -> String {
    let note = note.map(str::trim).filter(|s| !s.is_empty());
    match mode {
        RunMode::Quick => format!(
            "Make the changes listed in Edit/brief.md, following your quick-change instructions: only what's asked, then `cdedit finish` with one line per note. The full editing instructions (read only the section a note needs) are at {}.",
            skill_file(editor).display()
        ),
        RunMode::Revision => concat!(
            "Read the latest request in Edit/brief.md and the project history in Edit/conversation.json. History is context only, never reapply old requests. ",
            "The brief already has the current timeline and, for each pinned note and the playhead, what is on screen, what is nearby, the zooms and the free room. Use that directly instead of running `cdedit timeline` or `cdedit at` for what it shows. ",
            "Run them only for what is missing, or when edit.json is no longer at the rev the brief names: the disk edit supersedes the brief and any remembered state. ",
            "Inspect the frames, transcript and project assets the request needs before acting. Follow the Revisions section. ",
            "When making several changes, batch them: timeline edits in one `cdedit batch`, graphics in one `cdedit graphic render id1 id2 ...`. ",
            "For a question, an ambiguous request or a text-only request (like timestamps), answer or ask for clarification without changing the cut, and if edit.json was not changed finish immediately with `cdedit finish --no-changes --summary \"...\"`. ",
            "For changes, verify the result, preserve unrelated manual work and end with `cdedit finish --summary \"...\"`. ",
            "Always reply directly to the person with the answer or specific changes and any limitations."
        ).into(),
        RunMode::Continue { revision: true } => match note {
            Some(msg) => format!(
                "The user paused the revision and left this instruction before resuming:\n\n{msg}\n\nFollow that instruction and continue the revision from where you left off without redoing completed work or discarding existing timeline edits, finish any remaining changes in Edit/brief.md, and end with `cdedit finish`."
            ),
            None => "The previous revision run was interrupted before finishing. Continue the revision from where you left off without redoing completed work or discarding existing timeline edits, finish any remaining changes in Edit/brief.md, and end with `cdedit finish`.".into(),
        },
        RunMode::Continue { revision: false } => match note {
            Some(msg) => format!(
                "The user paused the edit and left this instruction before resuming:\n\n{msg}\n\nFollow that instruction and continue the edit from where you left off: check what is already in Edit/ (edit.json, transcripts, proxies, graphics, screens) so you do not redo completed work, keep reporting phases with `cdedit status`, and end with `cdedit finish`."
            ),
            None => "The previous edit run was interrupted before finishing. Continue the edit from where you left off: check what is already in Edit/ (edit.json, transcripts, proxies, graphics, screens) so you do not redo completed work, keep reporting phases with `cdedit status`, and end with `cdedit finish`.".into(),
        },
        RunMode::New => "Edit this video. The project folder is your working directory and Edit/brief.md is what the person asked for. Follow your content-desk-edit instructions from start to finish, reporting each phase with `cdedit status`, and end with `cdedit finish`.".into(),
    }
}

fn build_task(mode: RunMode, instructions: &str, prompt: &str, cdedit_shim: &Path, protocol: &Path) -> String {
    if matches!(mode, RunMode::Continue { .. }) {
        format!(
            "{prompt}\nUse the project working directory. If cdedit is not on PATH, invoke \"{}\" directly. The editing protocol is at {}.",
            cdedit_shim.display(),
            protocol.display()
        )
    } else {
        format!(
            "Content Desk editing protocol:\n{instructions}\n\nTask: {prompt}\nUse the project working directory. If cdedit is not on PATH, invoke \"{}\" directly.",
            cdedit_shim.display()
        )
    }
}

/// One headless run of an editing agent's CLI: what it's told and which folders it may use.
pub(crate) struct AgentRun<'a> {
    pub provider: Provider,
    pub model: &'a str,
    pub effort: Option<&'a str>,
    pub resume_id: Option<&'a str>,
    /// Its working directory.
    pub folder: &'a Path,
    pub editor: &'a Path,
    /// The instructions file, and `task`: the same instructions with the prompt, for CLIs without a system prompt.
    pub protocol: &'a Path,
    pub prompt: &'a str,
    pub task: &'a str,
    /// `<data folder>/editor`, the brand kit and the B-roll libraries.
    pub data: &'a Path,
    pub brand: &'a Path,
    pub libs: &'a [PathBuf],
}

/// Adds the arguments and environment of `run` to a command made for that provider's CLI.
pub(crate) fn configure_agent(cmd: &mut Command, r: &AgentRun) {
    let AgentRun { provider, model, effort, resume_id, folder, editor, protocol, prompt, task, brand, libs, .. } = *r;
    let executable = cmd.get_program().to_owned();
    let cli_model = provider.cli_model(model, effort);
    cmd.env("CDEDIT_AGENT", provider.executable()).env("CDEDIT_MODEL", &cli_model).env("CDEDIT_AGENT_BIN", executable);
    if let Some(level) = effort {
        cmd.env("CDEDIT_EFFORT", level);
    }
    match provider {
        Provider::Claude => {
            cmd.arg("-p").arg(prompt)
                .args(["--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"])
                .arg("--append-system-prompt-file").arg(protocol)
                .arg("--add-dir").arg(editor)
                .arg("--add-dir").arg(brand)
                .arg("--add-dir").arg(r.data);
            for library in libs.iter().filter(|dir| dir.exists()) {
                cmd.arg("--add-dir").arg(library);
            }
            if let Some(id) = resume_id { cmd.args(["--resume", id]); }
            cmd.args(["--model", &cli_model]);
            if let Some(level) = effort { cmd.args(["--effort", level]); }
        }
        Provider::Codex => {
            cmd.args(["exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write", "--model", &cli_model]);
            if let Some(level) = effort {
                cmd.args(["-c", &format!("model_reasoning_effort={level}")]);
            }
            cmd.arg("--add-dir").arg(r.data);
            if let Some(id) = resume_id { cmd.args(["resume", id]); }
            cmd.arg(task);
        }
        Provider::Antigravity => {
            // Print mode silently declines interactive shell confirmations. Keep the
            // terminal sandbox and expose the shim's actual JS imports as well.
            cmd.args(["--output-format", "stream-json", "--model", &cli_model, "--sandbox", "--mode", "auto"]);
            if let Some(level) = effort { cmd.args(["--effort", level]); }
            cmd.args(["--settings", r#"{"permissions":{"allow":["command(cdedit)"]}}"#])
                .arg("--add-dir").arg(r.data);
            cmd.arg("--add-dir").arg(editor);
            if let Some(root) = editor.parent() {
                cmd.arg("--add-dir").arg(root.join("app/ui/shared"));
                cmd.arg("--add-dir").arg(root.join("agents/content-desk-edit"));
                cmd.arg("--add-dir").arg(root.join("agents/content-desk-brand"));
            }
            if brand.is_dir() { cmd.arg("--add-dir").arg(brand); }
            for library in libs.iter().filter(|dir| dir.is_dir()) {
                cmd.arg("--add-dir").arg(library);
            }
            // The CLI can pick its last workspace root for shell commands.
            cmd.arg("--add-dir").arg(folder);
            if let Some(id) = resume_id { cmd.args(["--conversation", id]); }
            cmd.arg("-p").arg(format!("{task}\nUse project directory {} for every command and edit.", folder.display()));
        }
    }
}

pub(crate) fn normalize(provider: Provider, event: Value) -> Value {
    let init = |id: &Value| json!({"type":"system", "subtype":"init", "session_id":id});
    match provider {
        Provider::Claude => event,
        Provider::Codex => match event["type"].as_str() {
            Some("thread.started") => init(&event["thread_id"]),
            Some("item.started") if event["item"]["type"] == "command_execution" => {
                let command = event["item"]["command"].as_str().unwrap_or_default();
                json!({"type":"tool", "text":command.chars().take(160).collect::<String>()})
            }
            Some("item.completed") if event["item"]["type"] == "agent_message" => {
                json!({"type":"text", "text":event["item"]["text"]})
            }
            Some("turn.completed") => json!({"type":"result", "is_error":false}),
            Some("turn.failed") => json!({"type":"result", "is_error":true, "result":event["error"]["message"]}),
            Some("error") => json!({"type":"result", "is_error":true, "result":event["message"]}),
            _ => Value::Null,
        },
        Provider::Antigravity => match event["event"].as_str() {
            Some("init") => init(&event["conversation_id"]),
            Some("result") => {
                let result = &event["result"];
                let failed = result["status"] != "SUCCESS";
                json!({"type":"result", "is_error":failed, "num_turns":result["num_turns"],
                    "result":if failed { &result["error"] } else { &result["response"] }})
            }
            Some("step_update") if event["step_update"]["step_type"] == "agent_response" => {
                json!({"type":"text", "text":event["step_update"]["text_delta"]})
            }
            _ => Value::Null,
        },
    }
}

/// The short protocol for quick changes (notes from the editor): one change, no full workflow.
fn quick_file(editor: &Path) -> PathBuf {
    editor.parent().unwrap_or(editor).join("agents/content-desk-edit/QUICK.md")
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// Apps opened from the Finder get a bare PATH.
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

fn managed_codex(root: &Path) -> Option<PathBuf> {
    std::fs::read_dir(root).ok()?.flatten().filter_map(|entry| {
        let version = entry.file_name().into_string().ok()?;
        let parts = version.split('.').map(str::parse::<u32>).collect::<Result<Vec<_>, _>>().ok()?;
        let bin = entry.path().join("bin/codex");
        (parts.len() == 3 && bin.is_file() && root.join(format!(".{version}.verified.json")).is_file())
            .then_some((parts, bin))
    }).max_by_key(|(parts, _)| parts.clone()).map(|(_, bin)| bin)
}

fn managed_antigravity(root: &Path) -> Option<PathBuf> {
    let active = read_json(&root.join("active.json"));
    let release = active["releaseId"].as_str()?;
    if release.len() != 64 || !release.bytes().all(|byte| byte.is_ascii_hexdigit()) { return None; }
    let bin = root.join("versions").join(release).join("antigravity");
    bin.is_file().then_some(bin)
}

fn find_in(path: &str, exe: &str) -> Option<PathBuf> {
    let installed = path.split(':').map(|dir| Path::new(dir).join(exe)).find(|file| file.is_file());
    let platform = if cfg!(target_arch = "aarch64") { "darwin-arm64" } else { "darwin-x64" };
    match exe {
        "codex" => managed_codex(&home().join("Library/Application Support/OpenBot/provider-runtimes/codex").join(platform)).or(installed),
        "agy" => installed.or_else(|| managed_antigravity(&home().join(".t3/tools/antigravity-acp").join(platform))),
        _ => installed,
    }
}

pub(crate) fn read_json(p: &Path) -> Value {
    std::fs::read_to_string(p).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null)
}

// Keep the live turn in job.json. Snapshot only the conversation when another turn
// starts so tool logs and the original brief do not accumulate on every revision.
fn remember_turn(e: &Path, revision: bool) -> Result<(), String> {
    let path = e.join("conversation.json");
    let mut turns: Vec<Value> = if revision && path.exists() {
        serde_json::from_slice(&std::fs::read(&path).map_err(|x| x.to_string())?).map_err(|x| x.to_string())?
    } else { Vec::new() };
    let prev = read_json(&e.join("job.json"));
    if revision && prev["id"].is_string() && !turns.iter().any(|t| t["id"] == prev["id"]) {
        let mut turn = json!({});
        for key in ["id","provider","model","effort","revision","state","summary","result","message","startedAt","steering"] {
            if let Some(value) = prev.get(key) { turn[key] = value.clone(); }
        }
        let brief = prev["brief"].as_str().unwrap_or_default();
        turn["brief"] = json!(brief.split("\n---\nThe original brief:\n\n").next().unwrap_or_default());
        turns.push(turn);
    }
    write_atomic(&path, &serde_json::to_vec_pretty(&turns).unwrap()).map_err(|x| x.to_string())
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn write_atomic(p: &Path, bytes: &[u8]) -> std::io::Result<()> {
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

fn lock_timeline(dir: &Path) -> std::io::Result<std::fs::File> {
    let file = std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(dir.join("edit.json.lock"))?;
    file.lock()?;
    Ok(file)
}

/// The window's save of Edit/edit.json, refused (with what's there) unless the file is still at `base_rev`.
///
/// Never writes over what it can't check: a file that exists but can't be read or parsed is an error (the window
/// keeps its copy and tries again later), not "no file" — overwriting it would drop whatever the agent wrote. A
/// file that is gone while the window built on a saved rev (a new edit archived it to Edit/history/) is a
/// conflict with no edit: the window's old timeline must not come back as the new edit's.
fn save_edit(folder: &Path, mut edit: Value, base_rev: i64) -> Value {
    let _lock = match lock_timeline(&folder.join("Edit")) {
        Ok(lock) => lock,
        Err(e) => return json!({ "ok": false, "error": format!("Cannot lock timeline: {e}") }),
    };
    let file = folder.join("Edit/edit.json");
    let cur = match std::fs::read(&file) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "error": format!("edit.json can’t be read right now ({e}); not overwritten") }),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if base_rev > 0 {
                return json!({ "ok": false, "conflict": true, "edit": Value::Null });
            }
            Value::Null
        }
        Err(e) => return json!({ "ok": false, "error": format!("edit.json can’t be read right now ({e}); not overwritten") }),
    };
    let cur_rev = cur.get("rev").and_then(|v| v.as_i64()).unwrap_or(0);
    if !cur.is_null() && cur_rev != base_rev {
        return json!({ "ok": false, "conflict": true, "edit": cur });
    }
    let Some(o) = edit.as_object_mut() else {
        return json!({ "ok": false, "error": "not a timeline" });
    };
    let rev = o.get("rev").and_then(|v| v.as_i64()).unwrap_or(0).max(cur_rev + 1);
    o.insert("rev".into(), json!(rev));
    o.insert("updatedAt".into(), json!(now_iso()));
    match serde_json::to_vec_pretty(&edit).map_err(|e| e.to_string()).and_then(|b| write_atomic(&file, &b).map_err(|e| e.to_string())) {
        Ok(()) => json!({ "ok": true, "edit": edit }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// A new edit starts from a clean timeline: the current one moves to Edit/history/ (returned, to put back if the
/// agent doesn't start). An archive that already has that name is never overwritten.
fn archive_edit(edit_dir: &Path) -> Option<PathBuf> {
    let cur = edit_dir.join("edit.json");
    if !cur.exists() {
        return None;
    }
    let hist = edit_dir.join("history");
    let _ = std::fs::create_dir_all(&hist);
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let to = (0..1000)
        .map(|n| hist.join(if n == 0 { format!("edit-{stamp}.json") } else { format!("edit-{stamp}-{n}.json") }))
        .find(|p| !p.exists())?;
    std::fs::rename(&cur, &to).ok().map(|_| to)
}

/// Puts an archived timeline back when the agent never started (unless something wrote a new one meanwhile).
fn unarchive_edit(edit_dir: &Path, archived: &Path) {
    let cur = edit_dir.join("edit.json");
    if !cur.exists() {
        let _ = std::fs::rename(archived, cur);
    }
}

pub(crate) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The folders the window may load media from, for a project.
fn media_roots(data_root: &Path, kit: PathBuf, folder: &Path) -> Vec<PathBuf> {
    // The project, plus what the editor draws graphics with: the scene templates and api, the brand kit
    // (background, images) and the brand fonts. And the sound library, to listen to it.
    let mut roots = vec![folder.to_path_buf(), kit];
    // A short plays its video's recordings.
    roots.extend(parent_of_short(folder).map(Path::to_path_buf));
    for shared in ["brands", "fonts", "kit-cache", "motion/previews", "thumbs", "sounds"] {
        let dir = data_root.join("editor").join(shared);
        let _ = std::fs::create_dir_all(&dir); // made on first use, but a root has to exist to be resolved
        roots.push(dir);
    }
    if let Some(ed) = editor_root() {
        roots.push(ed.join("scenes"));
        roots.push(ed.join("kit")); // the house look, also when this Mac has a kit of its own
        roots.push(ed.join("lib/scene"));
    }
    roots
}

/// The project a short was made from (`<Project>/Shorts/<short>`). Its timeline plays that project's recordings.
fn parent_of_short(folder: &Path) -> Option<&Path> {
    let shorts = folder.parent()?;
    (shorts.file_name()? == "Shorts").then(|| shorts.parent())?
}

/// The recorded takes. A short has none of its own: it uses its video's.
fn takes(folder: &Path) -> Vec<String> {
    let own = own_takes(folder);
    match parent_of_short(folder) {
        Some(video) if own.is_empty() => own_takes(video),
        _ => own,
    }
}

fn own_takes(folder: &Path) -> Vec<String> {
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

pub(crate) fn kill_group(pid: u32) {
    // The agent and everything it started (node, ffmpeg) share its process group.
    let _ = Command::new("/bin/kill").args(["-TERM", &format!("-{pid}")]).status();
}

pub(crate) fn spawn_editor(cmd: &mut Command, edit: &Path) -> std::io::Result<(std::process::Child, tempfile::TempDir)> {
    let work = edit.join("work");
    std::fs::create_dir_all(&work)?;
    // A force-quit can bypass TempDir::drop. Only collect jobs with a dead provider process.
    for entry in std::fs::read_dir(&work)?.flatten() {
        let name = entry.file_name();
        let Some(token) = name.to_str().and_then(|s| s.strip_prefix(".desk-agent-")) else { continue };
        if token.len() != 12 || !token.bytes().all(|c| c.is_ascii_alphanumeric())
            || !entry.file_type()?.is_dir() { continue; }
        let Ok(owner) = std::fs::read_to_string(entry.path().join(".provider-pid")) else { continue };
        let Ok(pid) = owner.parse::<i32>() else { continue };
        // Signal zero checks liveness without sending a signal. Permission failures are live.
        if pid > 0 && unsafe { libc::kill(pid, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            std::fs::remove_dir_all(entry.path())?;
        }
    }
    let scratch = tempfile::Builder::new().prefix(".desk-agent-").rand_bytes(12).tempdir_in(work)?;
    let child = cmd.env("TMPDIR", scratch.path()).env("CDEDIT_WORK", scratch.path()).spawn()?;
    let _ = std::fs::write(scratch.path().join(".provider-pid"), child.id().to_string());
    Ok((child, scratch))
}

fn file_mtime_ms(p: &Path) -> Option<u64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    let ms = m.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    Some(ms as u64)
}

/// Disk mtimes for scene sources and rendered previews referenced by `edit.json`, so the viewer
/// immediately reloads re-rendered graphics in real time even when duration/filename did not change.
fn asset_mtimes(folder: &Path, edit: &Value) -> Value {
    let mut map = serde_json::Map::new();
    let Some(overlays) = edit.get("overlays").and_then(|v| v.as_array()) else {
        return Value::Object(map);
    };
    let mut record = |rel: &str| {
        if rel.is_empty() || map.contains_key(rel) {
            return;
        }
        let abs = if Path::new(rel).is_absolute() { PathBuf::from(rel) } else { folder.join(rel) };
        if let Some(ms) = file_mtime_ms(&abs) {
            map.insert(rel.to_string(), json!(ms));
        }
    };
    for o in overlays {
        for key in ["scene", "preview", "file"] {
            if let Some(rel) = o.get(key).and_then(|v| v.as_str()) {
                record(rel);
                if key == "scene" {
                    if let Some(parent) = Path::new(rel).parent() {
                        let cfg_rel = parent.join("scene.json").to_string_lossy().into_owned();
                        record(&cfg_rel);
                    }
                }
            }
        }
    }
    Value::Object(map)
}

fn watch_key(edit_dir: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(edit_dir).ok()?;
    let comps: Vec<&str> = rel.components().filter_map(|c| c.as_os_str().to_str()).collect();
    match comps.as_slice() {
        [name] if matches!(*name, "edit.json" | "job.json" | "brief.md" | "session.json" | "conversation.json" | "queued.json") => {
            Some((*name).to_string())
        }
        ["graphics", id, file]
            if !id.starts_with('.')
                && matches!(*file, "scene.mjs" | "scene.html" | "scene.json" | "preview.mp4" | "preview.mov") =>
        {
            Some(format!("graphics/{id}/{file}"))
        }
        _ => None,
    }
}

/// Archive commands that read or move the project's media, so nothing else may be changing it.
fn moves_media(args: &[String]) -> bool {
    args.first().map(String::as_str) == Some("archive") && args.get(1).is_some_and(|a| matches!(a.as_str(), "send" | "offload" | "restore" | "posted"))
}

/// The `cdedit` command on the agent's PATH (a two-line script into the checkout's toolkit).
fn shim(data_root: &Path, editor: &Path) -> Result<PathBuf, String> {
    let dir = data_root.join("editor/bin");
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

/// A program of the toolkit (node, an agent's CLI) set up to run in `folder`, in its own process group.
pub(crate) fn toolkit_command(data_root: &Path, program: &str, folder: &Path) -> Result<Command, String> {
    let editor = editor_root().ok_or("The editing toolkit isn’t available.")?;
    let shim = shim(data_root, &editor)?;
    let path = tool_path(&shim);
    let exe = find_in(&path, program).ok_or_else(|| format!("{program} isn’t installed (looked in {path})"))?;
    let mut cmd = Command::new(exe);
    cmd.current_dir(folder)
        .env("PATH", path)
        .env("CDEDIT_PROJECT", folder)
        .env("CONTENT_DESK_HOME", data_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    Ok(cmd)
}

impl EditJobs {
    pub fn new(app: AppHandle, data_root: PathBuf) -> Arc<EditJobs> {
        let allowed = Arc::new(Mutex::new(Vec::new()));
        let media_http = match MediaServer::start(allowed.clone()) {
            Ok(s) => Some(s),
            Err(e) => {
                eprintln!("mediaserver: failed to start ({e}); falling back to cdmedia://");
                None
            }
        };
        crate::overview::keep_thumbs_in(data_root.join("editor/thumbs"));
        let (events, _) = broadcast::channel(2048);
        let limit = parallel_edits(&read_json(&data_root.join("editor.json")));
        Arc::new(EditJobs {
            app,
            data_root,
            line: Mutex::new(Queue::new(limit)),
            jobs: Mutex::new(HashMap::new()),
            export_line: Mutex::new(Queue::new(PARALLEL_EXPORTS)),
            exporting: Mutex::new(HashMap::new()),
            runs: Mutex::new(HashMap::new()),
            watchers: Mutex::new(HashMap::new()),
            allowed,
            media_http,
            events,
            seq: AtomicU64::new(0),
        })
    }

    pub(crate) fn emit(&self, event: &str, payload: Value) {
        let _ = self.app.emit(event, payload.clone());
        let _ = self.events.send((event.to_string(), payload));
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(String, Value)> {
        self.events.subscribe()
    }

    pub fn allowed_roots(&self) -> Arc<Mutex<Vec<PathBuf>>> {
        self.allowed.clone()
    }

    pub fn media_base(&self) -> Option<String> {
        self.media_http.as_ref().map(|s| s.base_url().to_string())
    }

    pub fn remote_media_base(&self) -> Option<String> {
        self.media_http.as_ref().map(|s| s.remote_base_url().to_string())
    }

    pub fn remote_media_cache(&self) -> Option<Arc<crate::mediacache::RemoteMediaCache>> {
        self.media_http.as_ref().map(|s| s.remote_cache())
    }

    pub fn set_remote_media_upstream(&self, upstream: Option<RemoteUpstream>) {
        if let Some(s) = &self.media_http {
            s.set_remote_upstream(upstream);
        }
    }

    /// Pre-allows the projects root and shared editor assets at startup so remote clients
    /// don't hit 403s on in-flight media requests right after a host restart.
    pub fn allow_default_roots(&self, projects_root: &Path) {
        self.ensure_allowed(projects_root);
    }

    pub fn ensure_allowed(&self, folder: &Path) {
        let roots = media_roots(&self.data_root, self.brand_kit(), folder);
        let mut a = mlock(&self.allowed);
        for r in roots {
            let c = std::fs::canonicalize(&r).unwrap_or(r);
            if !a.contains(&c) {
                a.push(c);
            }
        }
    }

    /// An agent is editing this project.
    pub fn is_running(&self, folder: &Path) -> bool {
        mlock(&self.line).is_running(&folder.to_path_buf())
    }

    pub fn any_running(&self) -> bool {
        !mlock(&self.jobs).is_empty()
    }

    pub fn busy(&self) -> bool {
        !mlock(&self.line).is_empty() || !mlock(&self.export_line).is_empty() || !mlock(&self.runs).is_empty()
    }

    /// Something works in this folder, or is about to (also in a short inside it): don't move or rename it.
    pub fn in_use(&self, folder: &Path) -> bool {
        mlock(&self.line).keys().any(|f| f.starts_with(folder))
            || mlock(&self.export_line).keys().any(|f| f.starts_with(folder))
            || mlock(&self.runs).keys().any(|(f, _)| f.starts_with(folder))
    }

    pub fn limit(&self) -> usize {
        parallel_edits(&read_json(&self.data_root.join("editor.json")))
    }

    /// How many projects are edited at once. More start right away; fewer apply as the running ones end.
    pub fn set_limit(self: &Arc<Self>, n: usize) -> Result<usize, String> {
        let n = n.clamp(1, MAX_PARALLEL_EDITS);
        let file = self.data_root.join("editor.json");
        let mut settings = match std::fs::read(&file) {
            Ok(b) => serde_json::from_slice::<Value>(&b).map_err(|e| format!("editor.json can’t be read: {e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(e) => return Err(e.to_string()),
        };
        settings["parallelEdits"] = json!(n);
        write_atomic(&file, &serde_json::to_vec_pretty(&settings).unwrap()).map_err(|e| e.to_string())?;
        let next = mlock(&self.line).set_limit(n);
        self.start_next(next);
        Ok(n)
    }

    /// Makes the pictures the last overview missed, and says so when there are new ones.
    pub fn make_thumbs(self: &Arc<Self>) {
        let me = self.clone();
        std::thread::spawn(move || {
            let Some(ffmpeg) = find_in(&tool_path(&me.data_root.join("editor/bin")), "ffmpeg") else { return };
            if crate::overview::make_thumbs(&ffmpeg) {
                me.emit("edit:file", json!({ "folder": null, "name": "thumbs" }));
            }
        });
    }

    /// Tells the window something in the project changed that isn't watched.
    pub fn changed(&self, folder: &Path, name: &str) {
        self.emit("edit:file", json!({ "folder": folder, "name": name }));
    }

    /// What this project's edit and export are doing now, for the list of videos.
    pub fn live(&self, folder: &Path) -> crate::overview::Live {
        let key = folder.to_path_buf();
        let (running, position) = {
            let q = mlock(&self.line);
            (q.is_running(&key), q.position(&key))
        };
        crate::overview::Live { running, queued: read_queued(folder, position), exporting: self.export_state(folder) }
    }

    /// `{ waiting, last }` while the project is being exported or waits for it, else null.
    fn export_state(&self, folder: &Path) -> Value {
        let key = folder.to_path_buf();
        let q = mlock(&self.export_line);
        if let Some(n) = q.position(&key) {
            return json!({ "waiting": n });
        }
        if q.is_running(&key) {
            return json!({ "waiting": 0, "last": mlock(&self.exporting).get(folder) });
        }
        Value::Null
    }

    /// What's missing to run edit jobs on this Mac, if anything.
    pub fn toolkit(&self) -> Value {
        let Some(editor) = editor_root() else {
            return json!({ "ok": false, "error": "The editing toolkit (editor/) isn’t next to this build. Set CONTENT_DESK_EDITOR or rebuild from the checkout." });
        };
        let path = tool_path(&self.data_root.join("editor/bin"));
        let mut missing = vec![];
        for exe in ["node", "ffmpeg"] {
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
        let settings = read_json(&self.data_root.join("editor.json"));
        let providers = [Provider::Claude, Provider::Codex, Provider::Antigravity].map(|provider| {
            let exe = provider.executable();
            json!({ "id": provider, "exe": exe, "installed": find_in(&path, exe).is_some(),
                "model": provider.model(&settings, false), "quickModel": provider.model(&settings, true),
                "models": provider.models(&settings) })
        });
        json!({ "ok": true, "editor": editor, "kit": kit, "fonts": self.data_root.join("editor/fonts"), "providers": providers })
    }

    /// The brand kit folder (editor settings, else the default).
    fn brand_kit(&self) -> PathBuf {
        let settings = read_json(&self.data_root.join("editor.json"));
        settings.get("brandKit").and_then(|v| v.as_str()).map(PathBuf::from).unwrap_or_else(|| editor_root().unwrap_or_default().join("kit"))
    }

    fn command(&self, program: &str, folder: &Path) -> Result<Command, String> {
        toolkit_command(&self.data_root, program, folder)
    }

    // ---- state for the window ------------------------------------------------------------------------------

    /// Everything the Edit step shows for a project folder. Also starts following its Edit folder.
    pub fn open(self: &Arc<Self>, folder: &Path) -> Value {
        let edit = folder.join("Edit");
        // The media of an archived project is elsewhere: don't start an empty edit in its place.
        if read_json(&folder.join(".desk-archive.json"))["offloaded"].is_null() {
            let _ = std::fs::create_dir_all(&edit);
        }
        self.ensure_allowed(folder);
        self.ensure_watched(folder);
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
        let edit_val = read_json(&e.join("edit.json"));
        let mtimes = asset_mtimes(folder, &edit_val);
        let live = self.live(folder);
        json!({
            "folder": folder,
            "takes": takes(folder),
            "edit": edit_val,
            "assetMtimes": mtimes,
            "job": read_json(&e.join("job.json")),
            "brief": std::fs::read_to_string(e.join("brief.md")).ok(),
            "session": read_json(&e.join("session.json")),
            "conversation": read_json(&e.join("conversation.json")),
            "log": log,
            "running": live.running,
            "queued": live.queued,
            "exporting": live.exporting,
            // Other projects no longer keep this one from being edited. Older windows still read it.
            "busyElsewhere": false,
            "exports": exports(folder),
            "archived": read_json(&folder.join(".desk-archive.json")),
            "toolkit": self.toolkit(),
            "mediaBase": self.media_http.as_ref().map(|s| s.base_url()),
        })
    }

    pub fn ensure_watched(self: &Arc<Self>, folder: &Path) {
        let edit = folder.join("Edit");
        if edit.is_dir() {
            self.watch(&edit);
        }
    }

    fn watch(self: &Arc<Self>, dir: &Path) {
        use notify::{RecursiveMode, Watcher};
        let key_dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        if mlock(&self.watchers).contains_key(&key_dir) {
            return;
        }
        let me = self.clone();
        let edit_dir = dir.to_path_buf();
        let folder = dir.parent().unwrap_or(dir).to_path_buf();
        let pending: Arc<Mutex<HashMap<String, u64>>> = Arc::new(Mutex::new(HashMap::new()));
        let w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            for p in ev.paths {
                let Some(key) = watch_key(&edit_dir, &p) else { continue };
                let n = me.seq.fetch_add(1, Ordering::SeqCst) + 1;
                mlock(&pending).insert(key.clone(), n);
                let (me, pending, folder, key) = (me.clone(), pending.clone(), folder.clone(), key);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    if mlock(&pending).get(&key) != Some(&n) {
                        return;
                    }
                    me.emit("edit:file", json!({ "folder": folder, "name": key }));
                });
            }
        });
        // Projects being edited stay watched: their progress shows in the lists.
        let working: Vec<PathBuf> = mlock(&self.jobs).keys().map(|f| f.join("Edit")).map(|e| std::fs::canonicalize(&e).unwrap_or(e)).collect();
        if let Ok(mut w) = w {
            if w.watch(dir, RecursiveMode::Recursive).is_ok() {
                let mut map = mlock(&self.watchers);
                // Keep watcher count bounded if many projects are opened over a long session.
                if map.len() >= 16 {
                    if let Some(evict) = map.keys().find(|k| !working.contains(k)).cloned() {
                        map.remove(&evict);
                    }
                }
                map.insert(key_dir, w);
            }
        }
    }

    /// Saves the window's version of edit.json if nobody changed it since the window read `base_rev`.
    pub fn save(&self, folder: &Path, edit: Value, base_rev: i64) -> Value {
        save_edit(folder, edit, base_rev)
    }

    // ---- the agent ---------------------------------------------------------------------------------------

    fn log(&self, folder: &Path, kind: &str, text: &str) {
        let entry = json!({ "t": now_iso(), "kind": kind, "text": text });
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(folder.join("Edit/job.log")) {
            let _ = writeln!(f, "{entry}");
        }
        self.emit("edit:log", json!({ "folder": folder, "entry": entry }));
    }

    /// Starts the editing agent on a project with this brief. `resume`: continue the last session (revisions).
    /// `quick`: the person's notes from the editor, done in a fresh, small session with the quick-change protocol
    /// (QUICK.md): only what's asked, no phases, no re-reading the whole project.
    ///
    /// When enough projects are being edited already it waits in line, and starts by itself.
    pub fn start(self: &Arc<Self>, folder: &Path, brief: &str, resume: bool, quick: bool, model: Option<String>, provider: Provider, effort: Option<String>) -> Result<(), String> {
        self.ask(folder, Ask { brief: brief.into(), resume: resume || quick, quick, model, provider, effort, ..Ask::default() })
    }

    /// Resumes an interrupted editing session (see `begin_resume`), or waits in line to.
    pub fn resume(self: &Arc<Self>, folder: &Path, message: Option<String>, model: Option<String>, effort: Option<String>) -> Result<(), String> {
        self.ask(folder, Ask { interrupted: true, message, model, effort, ..Ask::default() })
    }

    /// Starts (or lines up) the edit that was left waiting when the app quit or that you took out of the line.
    pub fn start_queued(self: &Arc<Self>, folder: &Path) -> Result<(), String> {
        let ask = serde_json::from_value(read_json(&folder.join("Edit").join(QUEUED))).map_err(|_| "Nothing is waiting to start for this video.".to_string())?;
        self.ask(folder, ask)
    }

    /// Forgets an edit that hasn't started. The project is as it was before you asked for it.
    pub fn discard_queued(&self, folder: &Path) -> bool {
        let q = mlock(&self.line);
        let idle = q.position(&folder.to_path_buf()).is_none();
        if idle {
            let _ = std::fs::remove_file(folder.join("Edit").join(QUEUED));
        }
        drop(q);
        self.emit("edit:job", json!({ "folder": folder, "running": self.is_running(folder) }));
        idle
    }

    fn ask(self: &Arc<Self>, folder: &Path, ask: Ask) -> Result<(), String> {
        self.preflight(folder, &ask)?;
        let entered = {
            let mut q = mlock(&self.line);
            let entered = q.enter(folder.to_path_buf(), ask.clone());
            // Written while the line is held: its turn can't come before the note about it is there.
            if let Entered::Waiting(_) = entered {
                if let Err(e) = write_queued(folder, &ask, None) {
                    q.withdraw(&folder.to_path_buf());
                    return Err(e);
                }
            }
            entered
        };
        match entered {
            Entered::Start(ticket, ask) => self.begin(folder, ticket, &ask),
            Entered::Waiting(_) => {
                self.emit("edit:job", json!({ "folder": folder, "running": false, "state": "queued" }));
                Ok(())
            }
            Entered::Refused(why) => Err(match why {
                Refusal::Running => "An edit is already running for this project.",
                Refusal::Waiting => "This project is already waiting to be edited.",
                Refusal::Closed => "Content Desk is quitting.",
            }.into()),
        }
    }

    /// Starts an edit that has a place. Gives the place back if it doesn't get as far as a running agent.
    fn begin(self: &Arc<Self>, folder: &Path, ticket: u64, ask: &Ask) -> Result<(), String> {
        mlock(&self.jobs).insert(folder.to_path_buf(), Job { ticket, pid: None, cancelled: Arc::new(AtomicBool::new(false)) });
        let r = if ask.interrupted { self.begin_resume(folder, ticket, ask) } else { self.begin_start(folder, ticket, ask) };
        if let Err(e) = &r {
            // It may have got as far as saying it runs.
            if read_json(&folder.join("Edit/job.json"))["state"] == "running" {
                self.finished(folder, ticket, None, None, false, std::slice::from_ref(e));
            } else {
                self.release(folder, ticket);
            }
        }
        r
    }

    fn release(self: &Arc<Self>, folder: &Path, ticket: u64) {
        {
            let mut jobs = mlock(&self.jobs);
            if jobs.get(folder).is_some_and(|j| j.ticket == ticket) {
                jobs.remove(folder);
            }
        }
        let next = mlock(&self.line).finish(ticket);
        self.start_next(next);
    }

    /// Starts the edits whose turn it is, off this thread (it may be the one of the edit that just ended).
    fn start_next(self: &Arc<Self>, next: Vec<Turn<PathBuf, Ask>>) {
        for (folder, ticket, ask) in next {
            let me = self.clone();
            std::thread::spawn(move || {
                // Things may have changed while it waited (takes moved away, files being archived).
                let r = match me.preflight(&folder, &ask) {
                    Ok(()) => me.begin(&folder, ticket, &ask),
                    Err(e) => { me.release(&folder, ticket); Err(e) }
                };
                if let Err(e) = r {
                    let _ = write_queued(&folder, &ask, Some(&e));
                    me.emit("edit:job", json!({ "folder": folder, "running": false, "state": "failed" }));
                }
            });
        }
    }

    fn begin_start(self: &Arc<Self>, folder: &Path, ticket: u64, ask: &Ask) -> Result<(), String> {
        let Ask { brief, resume, quick, model, provider, effort, .. } = ask.clone();
        let mode = if quick { RunMode::Quick } else if resume { RunMode::Revision } else { RunMode::New };
        let settings = read_json(&self.data_root.join("editor.json"));
        let (model, effort) = provider.selection(&settings, quick, model.as_deref(), effort.as_deref());
        let cmd = self.command(provider.executable(), folder)?;
        // Anything missing has to show before the timeline below is put away.
        let editor = editor_root().ok_or("no toolkit")?;
        let protocol = if quick { quick_file(&editor) } else { skill_file(&editor) };
        std::fs::metadata(&protocol).map_err(|err| format!("{}: {err}", protocol.display()))?;

        let e = folder.join("Edit");
        std::fs::create_dir_all(&e).map_err(|x| x.to_string())?;
        remember_turn(&e, resume)?;
        write_atomic(&e.join("brief.md"), brief.as_bytes()).map_err(|x| x.to_string())?;

        let session = read_json(&e.join("session.json"));
        let resume_id = if resume && !quick { provider.session(&session, folder).map(str::to_string) } else { None };

        // A fresh job file (the agent's `cdedit status` calls move it along). A revision keeps the timeline.
        let job_id = format!("job-{}", chrono::Utc::now().timestamp_millis());
        let job = json!({
            "id": job_id, "state": "running", "startedAt": now_iso(), "updatedAt": now_iso(), "brief": brief,
            "revision": resume, "quick": quick, "phase": "prepare", "message": if quick { "Reading your notes" } else { "Starting the editor" },
            "progress": null, "phases": default_phases(), "log": [], "provider": provider, "model": model, "effort": effort,
        });
        write_atomic(&e.join("job.json"), serde_json::to_vec_pretty(&job).unwrap().as_slice()).map_err(|x| x.to_string())?;
        // A new edit starts from a clean timeline; the old one is kept in Edit/history/ (and put back if the
        // agent doesn't start: a failed start must not leave the project without its edit).
        let archived = if resume {
            None
        } else {
            let _ = std::fs::remove_file(e.join("job.log"));
            let _ = std::fs::remove_file(e.join("session.json"));
            let _lock = lock_timeline(&e).map_err(|err| err.to_string())?;
            let archived = archive_edit(&e);
            if archived.is_none() && e.join("edit.json").try_exists().map_err(|err| err.to_string())? {
                return Err("Cannot archive existing timeline".into());
            }
            archived
        };

        // It may never have been opened in the window (started from the list, or its turn came by itself).
        self.ensure_watched(folder);
        self.launch(cmd, folder, ticket, provider, &model, Some(effort), mode, resume_id.as_deref(), None, archived)
    }

    /// Resumes an interrupted editing session recorded in `Edit/session.json`, preserving `edit.json`, `job.log`,
    /// `brief.md`, and completed phases. Optional `message` steers the agent on the resumed turn.
    fn begin_resume(self: &Arc<Self>, folder: &Path, ticket: u64, ask: &Ask) -> Result<(), String> {
        let Ask { message, model, effort, .. } = ask.clone();
        let e = folder.join("Edit");
        let session = read_json(&e.join("session.json"));
        let (provider, session_id) = Provider::from_session(&session, folder)
            .ok_or_else(|| "No resumable session found for this project.".to_string())?;
        let session_id = session_id.to_string();
        let cmd = self.command(provider.executable(), folder)?;
        let prev_job = read_json(&e.join("job.json"));
        let was_revision = prev_job["revision"] == json!(true);
        let brief = std::fs::read_to_string(e.join("brief.md"))
            .ok()
            .or_else(|| prev_job["brief"].as_str().map(String::from))
            .unwrap_or_default();
        let settings = read_json(&self.data_root.join("editor.json"));
        let (model, effort) = provider.selection(&settings, false, model.as_deref(), effort.as_deref().or_else(|| prev_job["effort"].as_str()));
        let (phase, phases) = resumed_phases(&prev_job);
        let mut steering = prev_job["steering"].as_array().cloned().unwrap_or_default();
        if let Some(msg) = message.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            steering.push(json!(msg));
        }
        let job_id = format!("job-{}", chrono::Utc::now().timestamp_millis());
        let job = json!({
            "id": job_id, "state": "running", "startedAt": now_iso(), "updatedAt": now_iso(), "brief": brief,
            "revision": was_revision, "steering": steering, "quick": false, "phase": phase, "message": "Resuming the editor",
            "progress": null, "phases": phases,
            "log": prev_job.get("log").cloned().filter(|v| v.is_array()).unwrap_or_else(|| json!([])),
            "provider": provider, "model": model, "effort": effort,
        });
        write_atomic(&e.join("job.json"), serde_json::to_vec_pretty(&job).unwrap().as_slice()).map_err(|x| x.to_string())?;

        let note = message.as_deref().map(str::trim).filter(|s| !s.is_empty());
        self.launch(cmd, folder, ticket, provider, &model, Some(effort), RunMode::Continue { revision: was_revision }, Some(&session_id), note, None)
    }

    fn preflight(&self, folder: &Path, ask: &Ask) -> Result<(), String> {
        if self.archiving(folder) {
            return Err("This project’s files are being archived right now. Start the edit when that’s done.".into());
        }
        if mlock(&self.jobs).contains_key(folder) {
            return Err("An edit is already running for this project.".into());
        }
        if ask.interrupted && Provider::from_session(&read_json(&folder.join("Edit/session.json")), folder).is_none() {
            return Err("No resumable session found for this project.".into());
        }
        let tk = self.toolkit();
        if tk["ok"] != json!(true) {
            return Err(tk["error"].as_str().unwrap_or("The toolkit isn’t ready").to_string());
        }
        if !ask.resume && !ask.interrupted && own_takes(folder).is_empty() && parent_of_short(folder).is_some() {
            // Starting over would archive the short's timeline and cut the whole recording again.
            return Err("A short starts from its video’s timeline. Open it and ask for the change you want.".into());
        }
        if takes(folder).is_empty() {
            return Err("No takes yet: record some in the Record step first.".into());
        }
        Ok(())
    }

    fn launch(self: &Arc<Self>, mut cmd: Command, folder: &Path, ticket: u64, provider: Provider, model: &str, effort: Option<&str>, mode: RunMode, resume_id: Option<&str>, note: Option<&str>, archived: Option<PathBuf>) -> Result<(), String> {
        let editor = editor_root().ok_or("no toolkit")?;
        let settings = read_json(&self.data_root.join("editor.json"));
        let quick = mode == RunMode::Quick;
        let protocol = if quick { quick_file(&editor) } else { skill_file(&editor) };
        let instructions = std::fs::read_to_string(&protocol).map_err(|err| format!("{}: {err}", protocol.display()))?;
        let e = folder.join("Edit");

        let brand = crate::brandjob::project_brand(&self.data_root, &editor, folder).unwrap_or_else(|| self.brand_kit());
        let libs: Vec<PathBuf> = match settings.get("brollLibrary") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).map(PathBuf::from).collect(),
            Some(Value::String(s)) => vec![PathBuf::from(s)],
            _ => Vec::new(),
        };
        let prompt = build_prompt(mode, &editor, note);
        let task = build_task(mode, &instructions, &prompt, &self.data_root.join("editor/bin/cdedit"), &protocol);
        let data = self.data_root.join("editor");
        configure_agent(&mut cmd, &AgentRun {
            provider, model, effort, resume_id, folder, editor: &editor, protocol: &protocol, prompt: &prompt, task: &task,
            data: &data, brand: &brand, libs: &libs,
        });
        // Own scratch until the provider exits, including cancellation and nonzero exit.
        let (mut child, scratch) = spawn_editor(&mut cmd, &e).map_err(|err| {
            if let Some(a) = &archived {
                if let Ok(_lock) = lock_timeline(&e) { unarchive_edit(&e, a); }
            }
            let message = format!("Couldn’t start {}: {err}", provider.executable());
            self.finished(folder, ticket, None, None, false, std::slice::from_ref(&message));
            message
        })?;
        let pid = child.id();
        let stdout = child.stdout.take().ok_or("agent stdout missing")?;
        let stderr = child.stderr.take().ok_or("agent stderr missing")?;
        let cancelled = {
            let mut jobs = mlock(&self.jobs);
            let job = jobs.entry(folder.to_path_buf()).or_insert_with(|| Job { ticket, pid: None, cancelled: Arc::default() });
            job.pid = Some(pid);
            // Stopped while it was starting: there was no process to stop yet.
            if job.cancelled.load(Ordering::SeqCst) {
                kill_group(pid);
            }
            job.cancelled.clone()
        };
        // It isn't waiting any more, before the window reads the project again.
        let _ = std::fs::remove_file(e.join(QUEUED));
        let status_line = match mode {
            RunMode::Quick => "Working on your notes",
            RunMode::Revision => "Revision started",
            RunMode::Continue { .. } => "Edit resumed",
            RunMode::New => "Edit started",
        };
        self.log(folder, "status", status_line);
        if let Some(msg) = note {
            self.log(folder, "text", &format!("You: {msg}"));
        }
        self.emit("edit:job", json!({ "folder": folder, "running": true }));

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
                    let event = normalize(provider, v);
                    if !quick && event["type"] == "system" && event["subtype"] == "init" {
                        if let Some(id) = event["session_id"].as_str().filter(|id| !id.is_empty() && !id.starts_with('-')) {
                            let session = json!({ "provider": provider, "sessionId": id, "at": now_iso(), "folder": folder });
                            let _ = write_atomic(&folder.join("Edit/session.json"), session.to_string().as_bytes());
                        }
                    }
                    me.on_stream(&folder, &event, &mut result);
                }
                let status = child.wait().ok();
                if let Err(err) = scratch.close() {
                    me.log(&folder, "error", &format!("Could not clear agent scratch: {err}"));
                }
                let tail = mlock(&err_tail).clone();
                me.finished(&folder, ticket, status.and_then(|s| s.code()), result, cancelled.load(Ordering::SeqCst), &tail);
            })
            .map_err(|x| {
                kill_group(pid); // nobody would be listening to it
                x.to_string()
            })?;
        Ok(())
    }

    fn on_stream(&self, folder: &Path, v: &Value, result: &mut Option<Value>) {
        match v["type"].as_str() {
            Some(kind @ ("text" | "tool")) => {
                if let Some(text) = v["text"].as_str().filter(|text| !text.trim().is_empty()) {
                    self.log(folder, kind, text);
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
                            self.emit("edit:log", json!({ "folder": folder, "entry": entry }));
                        }
                        _ => {}
                    }
                }
            }
            Some("result") => *result = Some(v.clone()),
            _ => {}
        }
    }

    fn finished(self: &Arc<Self>, folder: &Path, ticket: u64, code: Option<i32>, result: Option<Value>, cancelled: bool, err_tail: &[String]) {
        let file = folder.join("Edit/job.json");
        let mut job = read_json(&file);
        let ready = job["ready"] == json!(true);
        let is_error = code != Some(0) || result.as_ref().map_or(true, |r| r["is_error"] != json!(false));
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
                        .filter(|result| result["is_error"] == true)
                        .and_then(|r| r["result"].as_str().map(String::from))
                        .filter(|s| !s.is_empty())
                        .or_else(|| err_tail.last().cloned())
                        .unwrap_or_else(|| if code == Some(0) && !ready {
                            "The agent exited without running cdedit finish. Check its permissions and the job log.".to_string()
                        } else { format!("The editor stopped (exit {}).", code.unwrap_or(-1)) });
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
        // Free before the window hears about it, and not before job.json says how it ended.
        self.release(folder, ticket);
        self.log(folder, "status", match state { "done" => "Edit ready", "cancelled" => "Stopped", _ => "The edit didn’t finish" });
        self.emit("edit:job", json!({ "folder": folder, "running": false, "state": state }));
    }

    /// Stops the project's agent, or takes its edit out of the line (it stays startable: `Edit/queued.json`).
    pub fn cancel_for(&self, folder: &Path) -> bool {
        if mlock(&self.line).withdraw(&folder.to_path_buf()).is_some() {
            self.emit("edit:job", json!({ "folder": folder, "running": false, "state": "notStarted" }));
            return true;
        }
        self.stop_agents(Some(folder))
    }

    fn stop_agents(&self, folder: Option<&Path>) -> bool {
        let jobs = mlock(&self.jobs);
        let mut any = false;
        for (_, j) in jobs.iter().filter(|(f, _)| folder.is_none_or(|want| f.as_path() == want)) {
            j.cancelled.store(true, Ordering::SeqCst);
            if let Some(pid) = j.pid {
                kill_group(pid);
            }
            any = true;
        }
        any
    }

    // ---- single toolkit commands ------------------------------------------------------------------------------

    /// Runs `cdedit <args>` for a project; stdout lines go to the window as `edit:run` { tag, line }.
    pub async fn run(self: &Arc<Self>, folder: &Path, args: Vec<String>, tag: String) -> Value {
        if moves_media(&args) && mlock(&self.line).keys().any(|f| f.starts_with(folder)) {
            return json!({ "ok": false, "error": "The agent is still editing this project, or is about to. Archive it when the edit is done." });
        }
        if moves_media(&args) && mlock(&self.export_line).keys().any(|f| f.starts_with(folder)) {
            return json!({ "ok": false, "error": "This project is being exported. Archive it when that’s done." });
        }
        if tag == "export" {
            return self.run_export(folder, args).await;
        }
        self.run_now(folder, args, tag).await
    }

    /// Renders the finished video, when it's this project's turn.
    async fn run_export(self: &Arc<Self>, folder: &Path, args: Vec<String>) -> Value {
        if self.archiving(folder) {
            return json!({ "ok": false, "error": "This project’s files are being archived right now. Export it when that’s done." });
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let entered = mlock(&self.export_line).enter(folder.to_path_buf(), tx);
        let ticket = match entered {
            Entered::Start(ticket, _) => ticket,
            Entered::Waiting(n) => {
                self.emit("edit:run", json!({ "folder": folder, "tag": "export", "line": json!({ "waiting": n }).to_string() }));
                match rx.await {
                    Ok(ticket) => ticket,
                    Err(_) => {
                        self.emit("edit:file", json!({ "folder": folder, "name": "exports" })); // the lists said it was waiting
                        return json!({ "ok": false, "cancelled": true, "error": "Stopped before it started." });
                    }
                }
            }
            Entered::Refused(_) => return json!({ "ok": false, "error": "Already running" }),
        };
        self.emit("edit:run", json!({ "folder": folder, "tag": "export", "line": json!({ "waiting": 0 }).to_string() }));
        let r = self.run_now(folder, args, "export".into()).await;
        mlock(&self.exporting).remove(folder);
        self.export_done(ticket);
        // The list of videos shows the new file (or that it stopped) without watching every Exports folder.
        self.emit("edit:file", json!({ "folder": folder, "name": "exports" }));
        r
    }

    fn export_done(&self, ticket: u64) {
        let mut q = mlock(&self.export_line);
        let mut next: VecDeque<_> = q.finish(ticket).into();
        while let Some((_, ticket, tx)) = next.pop_front() {
            // Nobody waits for it any more: pass its place on.
            if tx.send(ticket).is_err() {
                next.extend(q.finish(ticket));
            }
        }
    }

    async fn run_now(self: &Arc<Self>, folder: &Path, args: Vec<String>, tag: String) -> Value {
        let run_key = (folder.to_path_buf(), tag.clone());
        if mlock(&self.runs).contains_key(&run_key) {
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
        // Make the final duplicate check and registration indivisible. Never publish a placeholder PID.
        let (mut child, stdout, stderr) = {
            let mut runs = mlock(&self.runs);
            if runs.contains_key(&run_key) {
                return json!({ "ok": false, "error": "Already running" });
            }
            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => return json!({ "ok": false, "error": e.to_string() }),
            };
            let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
                let _ = child.kill();
                return json!({ "ok": false, "error": "Couldn’t capture cdedit output" });
            };
            runs.insert(run_key.clone(), child.id());
            (child, stdout, stderr)
        };
        let (me2, folder2, tag2) = (self.clone(), folder.to_path_buf(), tag.clone());
        let out_task = tauri::async_runtime::spawn_blocking(move || {
            let mut tail: VecDeque<String> = VecDeque::with_capacity(61);
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tag2 == "export" {
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        mlock(&me2.exporting).insert(folder2.clone(), v);
                    }
                }
                me2.emit("edit:run", json!({ "folder": folder2, "tag": tag2, "line": line }));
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
        mlock(&self.runs).remove(&run_key);
        match code {
            Ok(code) => {
                json!({ "ok": code == Some(0), "code": code, "out": out.unwrap_or_default(), "error": err.unwrap_or_default() })
            }
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        }
    }

    /// An archive command is copying or moving this project's media right now.
    pub fn archiving(&self, folder: &Path) -> bool {
        mlock(&self.runs).keys().any(|(f, tag)| tag == "archive" && (f == folder || parent_of_short(folder) == Some(f.as_path())))
    }

    pub fn cancel_run_for(&self, folder: Option<&Path>, tag: &str) -> bool {
        let mut killed = false;
        if tag == "export" {
            // Still in line: dropping its sender ends the wait.
            let mut q = mlock(&self.export_line);
            let waiting: Vec<PathBuf> = q.waiting().filter(|f| folder.is_none_or(|want| f.as_path() == want)).cloned().collect();
            for f in waiting {
                killed |= q.withdraw(&f).is_some();
            }
        }
        let runs = mlock(&self.runs);
        for ((f, t), pid) in runs.iter() {
            if t == tag && folder.map_or(true, |want| f.as_path() == want) {
                kill_group(*pid);
                killed = true;
            }
        }
        killed
    }

    pub fn shutdown(&self) {
        // What is still in line keeps its queued.json, and shows as not started next time.
        mlock(&self.line).close();
        mlock(&self.export_line).close();
        self.stop_agents(None);
        for pid in mlock(&self.runs).values() {
            kill_group(*pid);
        }
    }

    // ---- media for the window ---------------------------------------------------------------------------------

    /// Serves a file from an open project (`cdmedia://localhost/<url-encoded absolute path>`), with ranges.
    pub fn serve(&self, req: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
        let b = tauri::http::Response::builder()
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
            .header("Accept-Ranges", "bytes");
        let raw = req.uri().path();
        let decoded = urlencoding::decode(raw.trim_start_matches('/')).map(|s| s.into_owned()).unwrap_or_default();
        let path = PathBuf::from(if decoded.starts_with('/') { decoded } else { format!("/{decoded}") });
        let Ok(path) = std::fs::canonicalize(&path) else { return build_resp(b.status(404), Vec::new()) };
        if !mlock(&self.allowed).iter().any(|root| path.starts_with(root)) {
            return build_resp(b.status(403), Vec::new());
        }
        let range_hdr = req.headers().get("range").and_then(|v| v.to_str().ok());
        let t0 = std::time::Instant::now();
        let resp = serve_file(&path, range_hdr);
        // A slow read stalls preview playback: leave a trace (the window logs the stall itself).
        let ms = t0.elapsed().as_millis();
        if ms > 40 {
            eprintln!("cdmedia: {} ms for {} ({})", ms, path.file_name().and_then(|n| n.to_str()).unwrap_or("?"), range_hdr.unwrap_or("no range"));
        }
        resp
    }
}

fn build_resp(b: tauri::http::response::Builder, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    b.body(body).unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

const CDMEDIA_CHUNK_BYTES: u64 = 8 << 20;
const CDMEDIA_MAX_FULL_BYTES: u64 = 16 << 20;

fn serve_file(path: &Path, range_header: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    let b = tauri::http::Response::builder()
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
        .header("Accept-Ranges", "bytes");
    let Ok(mut f) = std::fs::File::open(path) else { return build_resp(b.status(404), Vec::new()) };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let ctype = crate::mediaserver::content_type(path);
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
    fn conversation_snapshots_each_turn_once_without_repeating_the_brief() {
        let dir = std::env::temp_dir().join(format!("desk-chat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        remember_turn(&dir, false).unwrap();
        let job = json!({"id":"one","brief":"fix it\n---\nThe original brief:\n\nold","result":"fixed","log":["tool"]});
        write_atomic(&dir.join("job.json"), job.to_string().as_bytes()).unwrap();
        remember_turn(&dir, true).unwrap();
        remember_turn(&dir, true).unwrap();
        assert_eq!(read_json(&dir.join("conversation.json")), json!([{"id":"one","brief":"fix it","result":"fixed"}]));
        remember_turn(&dir, false).unwrap();
        assert_eq!(read_json(&dir.join("conversation.json")), json!([]));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn managed_clis_follow_verified_versions_and_active_release() {
        let root = std::env::temp_dir().join(format!("cd-providers-{}", std::process::id()));
        for version in ["0.9.0", "0.10.0", "0.11.0"] {
            let bin = root.join(version).join("bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(bin.join("codex"), "").unwrap();
            if version != "0.11.0" { std::fs::write(root.join(format!(".{version}.verified.json")), "{}").unwrap(); }
        }
        assert_eq!(managed_codex(&root), Some(root.join("0.10.0/bin/codex")));
        let release = "a".repeat(64);
        let dir = root.join("versions").join(&release);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("antigravity"), "").unwrap();
        std::fs::write(root.join("active.json"), json!({"releaseId":release}).to_string()).unwrap();
        assert_eq!(managed_antigravity(&root), Some(dir.join("antigravity")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn agent_scratch_is_disposable_even_on_failure() {
        let edit = tempfile::tempdir().unwrap();
        let work = edit.path().join("work");
        let stale = work.join(".desk-agent-123456789abc");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join(".provider-pid"), "2147483647").unwrap();
        std::fs::write(work.join("unrelated"), "keep").unwrap();
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", r#"test "$TMPDIR" = "$CDEDIT_WORK" && touch "$TMPDIR/draft.mp4" && exit 7"#]);
        let (mut child, scratch) = spawn_editor(&mut cmd, edit.path()).unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(7));
        assert!(scratch.path().join("draft.mp4").exists());
        drop(scratch);
        assert!(work.join("unrelated").exists());
        assert_eq!(std::fs::read_dir(work).unwrap().count(), 1);
    }

    #[test]
    fn agent_settings_and_sessions_are_isolated() {
        let settings = json!({"model":"legacy", "quickModel":"fast", "codex":{"quickModel":"custom"}});
        assert_eq!(Provider::Claude.model(&settings, true), "fast");
        assert_eq!(Provider::Codex.model(&settings, false), "gpt-6.3-astra");
        assert_eq!(Provider::Codex.model(&settings, true), "custom");
        assert_eq!(Provider::Antigravity.model(&settings, true), "gemini-4-neon");
        assert_eq!(Provider::Antigravity.resolve_effort("gemini-4-carbon", Some("max")), Some("high"));
        assert_eq!(Provider::Antigravity.resolve_effort("gemini-4-neon", Some("max")), Some("xhigh"));
        assert_eq!(Provider::Antigravity.cli_model("gemini-4-neon", Some("xhigh")), "gemini-4-neon-xhigh");
        assert_eq!(Provider::Antigravity.cli_model("gemini-4-carbon-medium", Some("high")), "gemini-4-carbon-high");
        assert_eq!(Provider::Claude.resolve_effort("opus", Some("max")), Some("max"));
        assert_eq!(Provider::Codex.resolve_effort("gpt-6.3-astra", Some("ultra")), Some("ultra"));
        assert_eq!(Provider::Claude.resolve_effort("opus", Some("invalid")), None);
        let folder = Path::new("/project");
        let mut session = json!({"folder":folder,"sessionId":"one"});
        assert_eq!(Provider::Claude.session(&session, folder), Some("one"));
        assert_eq!(Provider::Codex.session(&session, folder), None);
        session["provider"] = json!(Provider::Codex);
        assert_eq!(Provider::Codex.session(&session, folder), Some("one"));
        assert_eq!(Provider::Codex.session(&session, Path::new("/moved")), None);
        assert_eq!(Provider::Antigravity.session(&session, folder), None);
        assert_eq!(Provider::from_session(&json!({"folder":folder,"sessionId":"legacy"}), folder), Some((Provider::Claude, "legacy")));
        assert_eq!(Provider::from_session(&session, folder), Some((Provider::Codex, "one")));
        assert_eq!(Provider::from_session(&json!({"provider":"antigravity","folder":folder,"sessionId":"conv-1"}), folder), Some((Provider::Antigravity, "conv-1")));
        assert_eq!(Provider::from_session(&json!({"provider":"unknown","folder":folder,"sessionId":"one"}), folder), None);
        assert_eq!(Provider::from_session(&json!({"provider":"codex","folder":folder,"sessionId":"-flag"}), folder), None);
    }

    #[test]
    fn resume_preserves_completed_phases_and_re_activates_failed_phase() {
        let prev = json!({
            "phase": "screens",
            "phases": [
                {"id": "prepare", "label": "Reading the takes", "state": "done"},
                {"id": "transcribe", "label": "Transcribing", "state": "skipped"},
                {"id": "screens", "label": "Recording screens", "state": "failed"},
                {"id": "finish", "label": "Making previews", "state": "pending"}
            ]
        });
        let (phase, phases) = resumed_phases(&prev);
        assert_eq!(phase, "screens");
        assert_eq!(phases[0]["state"], "done");
        assert_eq!(phases[1]["state"], "skipped");
        assert_eq!(phases[2]["state"], "active");
        assert_eq!(phases[3]["state"], "pending");

        // Stopped job keeps its already-active phase active.
        let stopped = json!({
            "phase": "screens",
            "phases": [
                {"id": "prepare", "label": "Reading the takes", "state": "done"},
                {"id": "screens", "label": "Recording screens", "state": "active"},
                {"id": "finish", "label": "Making previews", "state": "pending"}
            ]
        });
        let (phase, phases) = resumed_phases(&stopped);
        assert_eq!(phase, "screens");
        assert_eq!(phases[0]["state"], "done");
        assert_eq!(phases[1]["state"], "active");

        // Missing phases falls back to default.
        let (phase, phases) = resumed_phases(&Value::Null);
        assert_eq!(phase, "prepare");
        assert_eq!(phases.len(), PHASES.len());
        assert_eq!(phases[0]["state"], "active");
    }

    #[test]
    fn continue_prompt_distinguishes_initial_edit_from_revision() {
        let ed = Path::new("/repo/editor");
        let cont_init = build_prompt(RunMode::Continue { revision: false }, ed, None);
        assert!(cont_init.contains("Continue the edit from where you left off"));
        assert!(!cont_init.contains("**Revision**"));
        let cont_blank = build_prompt(RunMode::Continue { revision: false }, ed, Some("   \n  "));
        assert_eq!(cont_blank, cont_init);
        let steered = build_prompt(RunMode::Continue { revision: false }, ed, Some("Screen recording permissions are granted now. Skip the pricing page."));
        assert!(steered.contains("Screen recording permissions are granted now. Skip the pricing page."));
        assert!(steered.contains("continue the edit from where you left off"));
        let cont_rev = build_prompt(RunMode::Continue { revision: true }, ed, None);
        assert!(cont_rev.contains("Continue the revision from where you left off"));
        let steered_rev = build_prompt(RunMode::Continue { revision: true }, ed, Some("Keep the intro intact"));
        assert!(steered_rev.contains("Keep the intro intact"));
        assert!(steered_rev.contains("continue the revision from where you left off"));
        let task = build_task(RunMode::Continue { revision: false }, "LONG SKILL", &steered, Path::new("/shim/cdedit"), Path::new("/repo/SKILL.md"));
        assert!(!task.contains("LONG SKILL"));
        assert!(task.contains("Skip the pricing page."));
        assert!(task.contains("/shim/cdedit"));
        assert!(task.contains("/repo/SKILL.md"));
    }

    #[test]
    fn revision_prompt_uses_the_brief_batches_and_finishes_questions_early() {
        let prompt = build_prompt(RunMode::Revision, Path::new("/repo/editor"), None);
        for part in [
            "Edit/brief.md", "Edit/conversation.json", "never reapply old requests",
            "instead of running `cdedit timeline` or `cdedit at`", "the disk edit supersedes the brief",
            "`cdedit batch`", "`cdedit graphic render id1 id2 ...`",
            "if edit.json was not changed finish immediately with `cdedit finish --no-changes --summary \"...\"`",
            "end with `cdedit finish --summary \"...\"`", "preserve unrelated manual work",
        ] {
            assert!(prompt.contains(part), "missing {part:?} in: {prompt}");
        }
        // The full protocol still comes with it.
        let task = build_task(RunMode::Revision, "LONG SKILL", &prompt, Path::new("/shim/cdedit"), Path::new("/repo/SKILL.md"));
        assert!(task.contains("LONG SKILL") && task.contains(&prompt));
    }

    #[test]
    fn the_selected_model_and_effort_are_never_overridden() {
        let settings = json!({
            "model": "configured", "quickModel": "fast",
            "codex": {"model": "configured", "quickModel": "fast"},
            "antigravity": {"model": "configured", "quickModel": "fast"},
        });
        for provider in [Provider::Claude, Provider::Codex, Provider::Antigravity] {
            for entry in provider.models(&json!({})) {
                let model = entry["id"].as_str().unwrap();
                for &effort in provider.efforts(model) {
                    for quick in [false, true] {
                        assert_eq!(provider.selection(&settings, quick, Some(model), Some(effort)), (model.to_string(), effort));
                    }
                }
            }
            // Nothing picked: a revision takes the configured model, not the quick one.
            assert_eq!(provider.selection(&settings, false, None, None), ("configured".to_string(), "high"));
        }
    }

    #[test]
    fn conversation_drops_the_original_brief_but_keeps_the_revision_context() {
        let dir = tempfile::tempdir().unwrap();
        let request = "**Revision** of the existing edit.\n\nMessage:\nfix it\n\nCurrent playhead: 0:12.0.\n\nCurrent timeline (0:50, 1 clips, 1 overlays):\n  g1 graphic over 0:10.00–0:15.00\n";
        let job = json!({"id":"one","brief":format!("{request}\n---\nThe original brief:\n\nStyle: **standard**")});
        write_atomic(&dir.path().join("job.json"), job.to_string().as_bytes()).unwrap();
        remember_turn(dir.path(), true).unwrap();
        assert_eq!(read_json(&dir.path().join("conversation.json"))[0]["brief"], request);
    }

    #[test]
    fn agent_completion_requires_a_terminal_event() {
        let codex = |event| normalize(Provider::Codex, event);
        let agy = |event| normalize(Provider::Antigravity, event);
        assert_eq!(codex(json!({"type":"thread.started","thread_id":"thread"}))["session_id"], "thread");
        assert_eq!(codex(json!({"type":"turn.failed","error":{"message":"failed"}}))["result"], "failed");
        assert_eq!(codex(json!({"type":"turn.completed"}))["is_error"], false);
        assert_eq!(agy(json!({"event":"init","conversation_id":"conversation"}))["session_id"], "conversation");
        assert_eq!(agy(json!({"event":"result","result":{"status":"SUCCESS"}}))["is_error"], false);
        assert_eq!(agy(json!({"event":"result","result":{}}))["is_error"], true);
        assert!(agy(json!({"event":"step_update","step_update":{"step_type":"thinking"}})).is_null());
    }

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

    fn project(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cd-save-{tag}-{}-{}", std::process::id(), TMP_SEQ.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Edit")).unwrap();
        dir
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn desktop_and_node_share_the_same_exclusive_lock() {
        let dir = project("lock");
        let edit = dir.join("Edit");
        let lock = lock_timeline(&edit).unwrap();
        let try_node = || std::process::Command::new("node")
            .arg("-e")
            .arg(r#"const fs = require('fs');
                try { fs.closeSync(fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_NONBLOCK | 0x20)); }
                catch (e) { if (e.code === 'EAGAIN') process.exit(42); throw e; }"#)
            .arg(edit.join("edit.json.lock")).status().unwrap().code();
        assert_eq!(try_node(), Some(42));
        drop(lock);
        assert_eq!(try_node(), Some(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_refuses_stale_writes_and_bumps_rev() {
        let dir = project("stale");
        let file = dir.join("Edit/edit.json");
        std::fs::write(&file, json!({"version":1,"rev":3,"title":"agent"}).to_string()).unwrap();
        // Built on rev 2: refused, and the agent's file is handed back untouched.
        let r = save_edit(&dir, json!({"version":1,"rev":3,"title":"window"}), 2);
        assert_eq!(r["conflict"], true);
        assert_eq!(r["edit"]["title"], "agent");
        assert_eq!(read_json(&file)["title"], "agent");
        // Built on rev 3: saved, at a rev past it.
        let r = save_edit(&dir, json!({"version":1,"rev":3,"title":"window"}), 3);
        assert_eq!(r["ok"], true);
        assert_eq!(read_json(&file)["rev"], 4);
        assert_eq!(read_json(&file)["title"], "window");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_never_overwrites_an_edit_json_it_cannot_read() {
        let dir = project("garbled");
        let file = dir.join("Edit/edit.json");
        // Half-written by something that doesn't write atomically, or hand-edited with a typo.
        std::fs::write(&file, b"{\"version\":1,\"rev\":7,\"clips\":[").unwrap();
        let r = save_edit(&dir, json!({"version":1,"rev":2,"title":"window"}), 1);
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap().contains("not overwritten"), "{r}");
        assert_eq!(std::fs::read(&file).unwrap(), b"{\"version\":1,\"rev\":7,\"clips\":[");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_does_not_bring_back_a_timeline_a_new_edit_archived() {
        let dir = project("archived");
        let file = dir.join("Edit/edit.json");
        // The window last saved rev 5, then a new edit moved edit.json to history/.
        let r = save_edit(&dir, json!({"version":1,"rev":6,"title":"old"}), 5);
        assert_eq!(r["ok"], false);
        assert_eq!(r["conflict"], true);
        assert!(r["edit"].is_null());
        assert!(!file.exists());
        // No timeline ever saved (base 0): the first save writes it.
        let r = save_edit(&dir, json!({"version":1,"title":"first"}), 0);
        assert_eq!(r["ok"], true);
        assert_eq!(read_json(&file)["rev"], 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_edit_that_cannot_start_keeps_the_current_timeline() {
        let dir = project("archive");
        let e = dir.join("Edit");
        std::fs::write(e.join("edit.json"), b"{\"rev\":4}").unwrap();
        let first = archive_edit(&e).unwrap();
        assert!(!e.join("edit.json").exists());
        // Two archives in the same second never overwrite each other.
        std::fs::write(e.join("edit.json"), b"{\"rev\":5}").unwrap();
        let second = archive_edit(&e).unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read(&first).unwrap(), b"{\"rev\":4}");
        // The agent didn't start: the timeline goes back.
        unarchive_edit(&e, &second);
        assert_eq!(std::fs::read(e.join("edit.json")).unwrap(), b"{\"rev\":5}");
        // ...but never over one written meanwhile.
        unarchive_edit(&e, &first);
        assert_eq!(std::fs::read(e.join("edit.json")).unwrap(), b"{\"rev\":5}");
        assert!(first.exists());
        assert!(archive_edit(&dir.join("nowhere")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_short_uses_the_takes_of_its_video() {
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("Desk build");
        let short = video.join("Shorts/one-sheet");
        std::fs::create_dir_all(&short).unwrap();
        assert!(takes(&short).is_empty());
        std::fs::create_dir_all(video.join("Recordings/TAKE_1")).unwrap();
        std::fs::write(video.join("Recordings/TAKE_1/TAKE_1.mov"), "x").unwrap();
        assert_eq!((takes(&short), own_takes(&short).len()), (vec!["TAKE_1".to_string()], 0));
        assert_eq!(parent_of_short(&short), Some(video.as_path()));
        assert_eq!(parent_of_short(&video), None);
        assert!(takes(&video.join("Notes/one-sheet")).is_empty(), "only a short borrows takes");
    }

    #[test]
    fn media_comes_from_the_video_of_a_short_and_from_copied_brand_kits() {
        let dir = tempfile::tempdir().unwrap();
        let (data, video) = (dir.path().join("data"), dir.path().join("Desk build"));
        let roots = media_roots(&data, dir.path().join("my-kit"), &video.join("Shorts/one-sheet"));
        for r in [video, dir.path().join("my-kit"), data.join("editor/kit-cache"), data.join("editor/brands"), data.join("editor/sounds")] {
            assert!(roots.contains(&r), "{}", r.display());
        }
        assert!(data.join("editor/kit-cache").is_dir(), "made, so it can be resolved");
        assert!(!roots.contains(&dir.path().to_path_buf()) && !roots.contains(&data));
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
