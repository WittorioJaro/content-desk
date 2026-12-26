//! The Record step's engine: `content-desk-recorder`, a Swift helper (recorder/ in the repo) that talks to
//! TetherCam on the iPhone over USB, records the external mic on this Mac, transcribes live and syncs each take.
//! Apple's capture, speech and muxing frameworks have no Rust equivalent, so they stay native; this module runs
//! the helper and relays it to the window.
//!
//! - Commands go to its stdin as JSON lines (`send`).
//! - Its stdout carries framed messages: JSON events (re-emitted to the window as `rec:state`,
//!   `rec:transcript`, `rec:event`) and JPEG preview frames, which the window pulls from `cdcam://localhost/frame`.
//!
//! The helper starts the first time the Record step opens and keeps running (so takes finish copying and
//! syncing in the background). The microphone only runs while the Record step is open or a take is recording.

use crate::mlock;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

pub struct Recorder {
    app: AppHandle,
    proc: Mutex<Option<Proc>>,
    /// Latest preview frame and its sequence number (0 = none).
    frame: Mutex<Arc<Vec<u8>>>,
    seq: watch::Sender<u64>,
    state: Mutex<Option<String>>,
    transcript: Mutex<Option<String>>,
    busy: AtomicBool,
    visible: AtomicBool,
    project: Mutex<Option<PathBuf>>,
    generation: AtomicU32,
    restarts: AtomicU32,
}

struct Proc {
    child: Child,
    stdin: ChildStdin,
    generation: u32,
}

/// The helper binary: inside the app bundle next to the main executable, or a dev build in the checkout.
fn engine_path() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("CONTENT_DESK_RECORDER") {
        return Some(PathBuf::from(p));
    }
    let bundled = std::env::current_exe().ok()?.parent()?.join("content-desk-recorder");
    if bundled.exists() {
        return Some(bundled);
    }
    let dev = source_root()?.join(".build/release/content-desk-recorder");
    dev.exists().then_some(dev)
}

/// recorder/ in the checkout this app was built from: TetherCam's Xcode project lives there, and the helper
/// re-signs and reinstalls TetherCam from it when its 7-day signature runs out.
pub fn source_root() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("CONTENT_DESK_RECORDER_SOURCE") {
        return Some(PathBuf::from(p));
    }
    if let Some(bundle) = std::env::current_exe().ok().and_then(|exe| Some(exe.parent()?.parent()?.join("Resources/recorder"))) {
        if bundle.join("TetherCam.xcodeproj").is_dir() { return Some(bundle); }
    }
    let p = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../recorder"));
    let p = std::fs::canonicalize(&p).unwrap_or(p);
    p.join("TetherCam.xcodeproj").exists().then_some(p)
}

impl Recorder {
    pub fn new(app: AppHandle) -> Arc<Recorder> {
        let (seq, _) = watch::channel(0u64);
        Arc::new(Recorder {
            app,
            proc: Mutex::new(None),
            frame: Mutex::new(Arc::new(Vec::new())),
            seq,
            state: Mutex::new(None),
            transcript: Mutex::new(None),
            busy: AtomicBool::new(false),
            visible: AtomicBool::new(false),
            project: Mutex::new(None),
            generation: AtomicU32::new(0),
            restarts: AtomicU32::new(0),
        })
    }

    /// Recording, copying or syncing a take right now.
    pub fn busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    pub fn running(&self) -> bool {
        mlock(&self.proc).is_some()
    }

    pub fn cached(&self) -> Value {
        let parse = |s: &Option<String>| s.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or(Value::Null);
        json!({
            "running": self.running(),
            "state": parse(&mlock(&self.state)),
            "transcript": parse(&mlock(&self.transcript)),
            "engine": engine_path().is_some(),
        })
    }

    /// Starts the helper if it isn't running. Returns an error message if it can't.
    pub fn ensure(self: &Arc<Self>) -> Result<(), String> {
        if self.running() {
            return Ok(());
        }
        let exe = engine_path().ok_or("The recorder isn’t part of this build. Rebuild the app with `make install`.")?;
        let mut cmd = Command::new(&exe);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(src) = source_root() {
            cmd.env("CONTENT_DESK_RECORDER_SOURCE", src);
        }
        let mut child = cmd.spawn().map_err(|e| format!("Couldn’t start the recorder: {e}"))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *mlock(&self.proc) = Some(Proc { child, stdin, generation });

        std::thread::Builder::new()
            .name("recorder-stderr".into())
            .spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    eprintln!("{line}");
                }
            })
            .ok();
        let me = self.clone();
        std::thread::Builder::new().name("recorder-stdout".into()).spawn(move || me.read_loop(stdout, generation)).ok();

        // Bring the new process up to date.
        if let Some(p) = mlock(&self.project).clone() {
            self.send(json!({ "c": "project", "path": p }));
        }
        if self.visible.load(Ordering::SeqCst) {
            self.send(json!({ "c": "visible", "on": true }));
        }
        let _ = self.app.emit("rec:engine", json!({ "running": true }));
        Ok(())
    }

    pub fn send(&self, cmd: Value) {
        // Mark busy optimistically right when starting a take so quitting in the first ~40 ms before the
        // engine's state frame arrives can't bypass the busy guard or SIGKILL the engine mid-start.
        if matches!(cmd.get("c").and_then(|v| v.as_str()), Some("record" | "start")) {
            self.busy.store(true, Ordering::SeqCst);
        }
        let mut g = mlock(&self.proc);
        if let Some(p) = g.as_mut() {
            let mut line = serde_json::to_vec(&cmd).unwrap_or_default();
            line.push(b'\n');
            if p.stdin.write_all(&line).and_then(|_| p.stdin.flush()).is_err() {
                eprintln!("recorder: stdin closed");
            }
        }
    }

    pub fn set_project(self: &Arc<Self>, folder: Option<PathBuf>) {
        *mlock(&self.project) = folder.clone();
        self.send(json!({ "c": "project", "path": folder }));
    }

    /// This take is being recorded, copied or synced (as far as the recorder last said).
    pub fn take_busy(&self, id: &str) -> bool {
        let state = self.cached();
        let take = state["state"]["takes"].as_array().and_then(|t| t.iter().find(|t| t["id"] == id).cloned());
        take.is_some_and(|t| !matches!(t["status"].as_str(), Some("done" | "failed")))
    }

    /// Takes moved on disk: the recorder reads the open project's again.
    pub fn reload_takes(self: &Arc<Self>) {
        if let Some(p) = self.project() {
            self.send(json!({ "c": "project", "path": null }));
            self.send(json!({ "c": "project", "path": p }));
        }
    }

    pub fn project(&self) -> Option<PathBuf> {
        mlock(&self.project).clone()
    }

    pub fn set_visible(self: &Arc<Self>, on: bool) {
        self.visible.store(on, Ordering::SeqCst);
        if on {
            self.restarts.store(0, Ordering::SeqCst);
        }
        self.send(json!({ "c": "visible", "on": on }));
    }

    /// Stops the helper at quit. Closes stdin so `Bridge.appGone()` runs; never SIGKILLs while busy so an
    /// in-flight take always finishes stopping, copying and syncing on its own.
    pub fn shutdown(&self) {
        if let Some(mut p) = mlock(&self.proc).take() {
            drop(p.stdin); // the helper exits when its stdin closes, or drains an active take via appGone
            if self.busy() {
                return;
            }
            for _ in 0..20 {
                if matches!(p.child.try_wait(), Ok(Some(_))) || self.busy() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            if !self.busy() {
                let _ = p.child.kill();
            }
        }
    }

    /// The newest preview frame after `after` (waits up to a second for one). None = no new frame.
    pub async fn next_frame(&self, after: u64) -> Option<(u64, Arc<Vec<u8>>)> {
        let mut rx = self.seq.subscribe();
        let seq = tokio::time::timeout(Duration::from_secs(1), async {
            rx.wait_for(|s| *s > after && *s != 0).await.map(|s| *s).ok()
        })
        .await
        .ok()
        .flatten()?;
        Some((seq, mlock(&self.frame).clone()))
    }

    fn read_loop(self: Arc<Self>, out: impl Read, generation: u32) {
        let mut r = BufReader::with_capacity(1 << 20, out);
        let mut head = [0u8; 5];
        loop {
            if r.read_exact(&mut head).is_err() {
                break;
            }
            let len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
            if len == 0 || len > 64 << 20 {
                eprintln!("recorder: bad frame length {len}");
                break;
            }
            let mut payload = vec![0u8; len - 1];
            if r.read_exact(&mut payload).is_err() {
                break;
            }
            match head[4] {
                1 => self.on_json(payload),
                2 => {
                    *mlock(&self.frame) = Arc::new(payload);
                    self.seq.send_modify(|s| *s += 1);
                }
                _ => {}
            }
        }
        // The helper exited.
        let mine = {
            let mut g = mlock(&self.proc);
            if g.as_ref().map(|p| p.generation) == Some(generation) {
                if let Some(mut p) = g.take() {
                    match p.child.wait() {
                        Ok(st) => eprintln!("recorder: engine exited ({st})"),
                        Err(e) => eprintln!("recorder: engine exited (wait failed: {e})"),
                    }
                }
                true
            } else {
                false
            }
        };
        if !mine {
            return;
        }
        self.busy.store(false, Ordering::SeqCst);
        let _ = self.app.emit("rec:engine", json!({ "running": false }));
        // Came down unexpectedly while you're on the Record step: bring it back (a few times at most).
        if self.visible.load(Ordering::SeqCst) && self.restarts.fetch_add(1, Ordering::SeqCst) < 3 {
            std::thread::sleep(Duration::from_secs(1));
            if let Err(e) = self.ensure() {
                let _ = self.app.emit("desk:toast", json!({ "kind": "error", "text": e }));
            }
        }
    }

    fn on_json(&self, payload: Vec<u8>) {
        let Ok(text) = String::from_utf8(payload) else { return };
        // Only the event kind and the busy flag are needed here; the window gets the JSON as it is.
        #[derive(serde::Deserialize)]
        struct Head {
            t: String,
            #[serde(default)]
            busy: bool,
        }
        let Ok(h) = serde_json::from_str::<Head>(&text) else { return };
        let raw = || serde_json::value::RawValue::from_string(text.clone()).ok();
        match h.t.as_str() {
            "state" => {
                self.busy.store(h.busy, Ordering::SeqCst);
                if let Some(r) = raw() {
                    let _ = self.app.emit("rec:state", r);
                }
                *mlock(&self.state) = Some(text);
            }
            "transcript" => {
                if let Some(r) = raw() {
                    let _ = self.app.emit("rec:transcript", r);
                }
                *mlock(&self.transcript) = Some(text);
            }
            _ => {
                if let Some(r) = raw() {
                    let _ = self.app.emit("rec:event", r);
                }
            }
        }
    }
}
