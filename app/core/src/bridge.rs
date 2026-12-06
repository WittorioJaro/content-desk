//! Local agent bridge between the running app and agent processes (MCP server, CLI). Same protocol as
//! the original Electron app's bridge:
//!
//! - While the app runs it listens on 127.0.0.1:<ephemeral port> with a per-launch bearer token stored
//!   in `<root>/bridge.json` (mode 0600). Tool calls go through it, so edits appear in the open window
//!   immediately, never conflict with in-memory state, and trigger sync.
//! - When the app isn't running, callers fall back to direct disk access guarded by a short
//!   cooperative lockfile (`<root>/.agent.lock`).

use crate::desk::{lock, Desk, Shared};
use crate::tools::{self, Host};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_BODY_BYTES: u64 = 10 << 20;
const LOCK_STALE: Duration = Duration::from_secs(30);
const LOCK_WAIT: Duration = Duration::from_secs(5);

pub fn bridge_file(root: &Path) -> PathBuf {
    root.join("bridge.json")
}
fn lock_file(root: &Path) -> PathBuf {
    root.join(".agent.lock")
}

fn pid_alive(pid: i64) -> bool {
    if pid <= 0 || pid > i32::MAX as i64 {
        return false;
    }
    let r = unsafe { libc::kill(pid as i32, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

fn token_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub struct BridgeServer {
    pub port: u16,
    pub token: String,
    pub file: PathBuf,
    server: Arc<tiny_http::Server>,
}

impl BridgeServer {
    pub fn close(&self) {
        if let Ok(t) = fs::read_to_string(&self.file) {
            if let Ok(v) = serde_json::from_str::<Value>(&t) {
                if v.get("pid").and_then(|p| p.as_i64()) == Some(std::process::id() as i64) {
                    let _ = fs::remove_file(&self.file);
                }
            }
        }
        self.server.unblock();
    }
}

/// Starts the loopback bridge for a live desk. Each tool call runs on the bridge's own thread, one at a time.
pub fn start(shared: Shared, host: Arc<dyn Host>) -> Result<BridgeServer> {
    let root = lock(&shared).ws.store.root.clone();
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").map_err(|e| anyhow!("{e}"))?);
    let port = server.server_addr().to_ip().map(|a| a.port()).ok_or_else(|| anyhow!("no port"))?;
    let token = {
        let b: [u8; 32] = rand::random();
        hex::encode(b)
    };
    let file = bridge_file(&root);
    let _ = fs::create_dir_all(&root);
    let info = json!({ "pid": std::process::id(), "port": port, "token": token, "startedAt": chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string() });
    crate::store::write_atomic_mode(&file, serde_json::to_string_pretty(&info)?.as_bytes(), 0o600)?;
    let srv = server.clone();
    let tok = token.clone();
    let queue = Arc::new(Mutex::new(()));
    std::thread::Builder::new().name("wd-bridge".into()).spawn(move || {
        for req in srv.incoming_requests() {
            let shared = shared.clone();
            let host = host.clone();
            let tok = tok.clone();
            let queue = queue.clone();
            // Long tool calls (generate_covers with wait) must not block health checks.
            if let Err(e) = std::thread::Builder::new().name("wd-bridge-req".into()).spawn(move || handle(req, &shared, host.as_ref(), &tok, &queue)) {
                eprintln!("bridge: failed to spawn handler thread: {e}");
            }
        }
    })?;
    Ok(BridgeServer { port, token, file, server })
}

fn respond(req: tiny_http::Request, status: u16, body: Value) {
    let text = body.to_string();
    let h = tiny_http::Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap();
    let _ = req.respond(tiny_http::Response::from_string(text).with_status_code(status).with_header(h));
}

fn handle(mut req: tiny_http::Request, shared: &Shared, host: &dyn Host, token: &str, queue: &Mutex<()>) {
    let auth = req.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
    let bearer = auth.strip_prefix("Bearer ").unwrap_or("");
    if !token_eq(bearer, token) {
        return respond(req, 401, json!({ "ok": false, "error": "Unauthorized" }));
    }
    let method = req.method().as_str().to_string();
    let url = req.url().to_string();
    if method == "GET" && url == "/v1/health" {
        let w = lock(shared).ws.writable();
        return respond(req, 200, json!({ "ok": true, "pid": std::process::id(), "writable": w }));
    }
    if method == "POST" && (url == "/v1/tool" || url == "/v1/resource") {
        let mut buf = Vec::new();
        if req.as_reader().take(MAX_BODY_BYTES + 1).read_to_end(&mut buf).is_err() || buf.len() as u64 > MAX_BODY_BYTES {
            return respond(req, 400, json!({ "ok": false, "error": "Request body too large" }));
        }
        let body: Value = if buf.is_empty() {
            json!({})
        } else {
            match serde_json::from_slice(&buf) {
                Ok(v) => v,
                Err(_) => return respond(req, 400, json!({ "ok": false, "error": "Invalid JSON body" })),
            }
        };
        let _turn = queue.lock().unwrap_or_else(|e| e.into_inner());
        let result = if url == "/v1/tool" {
            let name = body.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let args = body.get("args").cloned().unwrap_or(json!({}));
            let r = tools::call_tool(shared, host, name, &args);
            if tools::tool_mutates(name) {
                let mut d = lock(shared);
                if d.ws.writable() {
                    let _ = d.ws.flush();
                }
            }
            r
        } else {
            tools::read_resource(shared, host, body.get("uri").and_then(|u| u.as_str()).unwrap_or(""))
        };
        return match result {
            Ok(v) => respond(req, 200, json!({ "ok": true, "result": v })),
            Err(e) => respond(req, 400, json!({ "ok": false, "error": e.to_string() })),
        };
    }
    respond(req, 404, json!({ "ok": false, "error": "Not found" }))
}

// ---- Client ------------------------------------------------------------------------------------------

pub struct BridgeInfo {
    pub port: u16,
    pub token: String,
}

pub fn read_bridge_info(root: &Path) -> Option<BridgeInfo> {
    let file = bridge_file(root);
    let v: Value = serde_json::from_str(&fs::read_to_string(&file).ok()?).ok()?;
    let port = v.get("port")?.as_u64()? as u16;
    let token = v.get("token")?.as_str()?.to_string();
    let pid = v.get("pid").and_then(|p| p.as_i64()).unwrap_or(0);
    if !pid_alive(pid) {
        let _ = fs::remove_file(&file);
        return None;
    }
    Some(BridgeInfo { port, token })
}

enum BridgeErr {
    Connection,
    Other(anyhow::Error),
}

fn request(info: &BridgeInfo, path: &str, payload: &Value, timeout: Duration) -> std::result::Result<(u16, Value), BridgeErr> {
    let agent = ureq::AgentBuilder::new().timeout(timeout).build();
    let r = agent
        .post(&format!("http://127.0.0.1:{}{path}", info.port))
        .set("Authorization", &format!("Bearer {}", info.token))
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string());
    let resp = match r {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(ureq::Error::Transport(t)) => {
            return Err(if matches!(t.kind(), ureq::ErrorKind::ConnectionFailed | ureq::ErrorKind::Io) && !t.to_string().contains("timed out") {
                BridgeErr::Connection
            } else {
                BridgeErr::Other(anyhow!("Bridge request timed out"))
            })
        }
    };
    let status = resp.status();
    let mut text = String::new();
    let _ = resp.into_reader().take(256 << 20).read_to_string(&mut text);
    match serde_json::from_str(&text) {
        Ok(v) => Ok((status, v)),
        Err(_) => Err(BridgeErr::Other(anyhow!("Bridge returned invalid JSON ({status}): {}", crate::jsstr::slice(&text, 200)))),
    }
}

/// Runs `f` against the data folder directly, holding the cooperative agent lock.
pub fn run_offline<T>(root: &Path, f: impl FnOnce(&Shared) -> Result<T>) -> Result<T> {
    let file = lock_file(root);
    let _ = fs::create_dir_all(root);
    let deadline = Instant::now() + LOCK_WAIT;
    loop {
        use std::os::unix::fs::OpenOptionsExt;
        match fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&file) {
            Ok(mut fd) => {
                use std::io::Write;
                let _ = fd.write_all(json!({ "pid": std::process::id(), "at": crate::model::unix_ms() as u64 }).to_string().as_bytes());
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = fs::metadata(&file).ok().and_then(|m| m.modified().ok()).map_or(false, |m| m.elapsed().unwrap_or_default() > LOCK_STALE)
                    || fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.get("pid").and_then(|p| p.as_i64())).map_or(false, |p| !pid_alive(p));
                if stale {
                    let _ = fs::remove_file(&file);
                    continue;
                }
                if Instant::now() > deadline {
                    bail!("Timed out waiting for another Content Desk agent command to finish.");
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(e.into()),
        }
    }
    let shared: Shared = Arc::new(Mutex::new(Desk::open(root.to_path_buf())));
    let r = f(&shared);
    {
        let mut d = lock(&shared);
        if d.ws.writable() && d.ws.pending_save() {
            let _ = d.ws.flush();
        }
    }
    let _ = fs::remove_file(&file);
    r
}

fn timeout_for(name: &str, args: &Value) -> Duration {
    if name == "generate_covers" && (args.get("wait") == Some(&json!(true)) || args.get("auto_select") == Some(&json!(true))) {
        return Duration::from_secs(300);
    }
    if name == "sync_now" {
        return Duration::from_secs(30);
    }
    Duration::from_secs(15)
}

fn via_bridge(root: &Path, path: &str, payload: &Value, timeout: Duration) -> Result<Option<Value>> {
    let Some(info) = read_bridge_info(root) else { return Ok(None) };
    match request(&info, path, payload, timeout) {
        Ok((200, data)) if data.get("ok") == Some(&json!(true)) => Ok(Some(data.get("result").cloned().unwrap_or(Value::Null))),
        Ok((401, _)) => Ok(None),
        Ok((status, data)) => bail!("{}", data.get("error").and_then(|e| e.as_str()).map(str::to_string).unwrap_or_else(|| format!("Content Desk bridge error ({status})"))),
        Err(BridgeErr::Connection) => Ok(None),
        Err(BridgeErr::Other(e)) => Err(e),
    }
}

/// Executes a tool against the running app if there is one, otherwise directly on disk.
pub fn dispatch_tool(root: &Path, name: &str, args: &Value) -> Result<Value> {
    if let Some(v) = via_bridge(root, "/v1/tool", &json!({ "name": name, "args": args }), timeout_for(name, args))? {
        return Ok(v);
    }
    run_offline(root, |s| tools::call_tool(s, &tools::Offline, name, args))
}

pub fn dispatch_resource(root: &Path, uri: &str) -> Result<Value> {
    if let Some(v) = via_bridge(root, "/v1/resource", &json!({ "uri": uri }), Duration::from_secs(15))? {
        return Ok(v);
    }
    run_offline(root, |s| tools::read_resource(s, &tools::Offline, uri))
}
