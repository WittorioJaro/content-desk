//! Remote Editing over Tailscale (or opt-in LAN).
//!
//! Lets one Mac (e.g. a Mac mini holding the raw 4K footage and editing agent) share its Edit step
//! with another Mac (e.g. a MacBook):
//! - **Host (`RemoteHost`)**: authenticated HTTP/1.1 + SSE server restricted by default to loopback and
//!   Tailscale peers (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), with optional LAN opt-in, plus a constant-time
//!   256-bit Bearer token checked before reading any request body. Exposes Edit RPC (`/v1/edit/*`),
//!   Range-capable media streaming (`/v1/media/*`), and live events (`/v1/events`).
//! - **Client (`RemoteClient`)**: forwards Edit commands over HTTP, runs a reconnecting SSE listener that
//!   re-emits `edit:file`, `edit:job`, `edit:log`, `edit:run` (tagged with `_remote: true`) plus `edit:resync`
//!   on reconnect, and configures the local loopback `MediaServer` to proxy `/r/<local_token>/<gen>/*` to
//!   the host's `/v1/media/*` so the WebView's `127.0.0.1`-only CSP stays untouched.

use crate::editjob::Provider;
use crate::mediaserver::{serve_stream, write_empty, RemoteUpstream};
use crate::mlock;
use crate::projectfiles::persist_unique;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::Duration;
use tokio::sync::broadcast;
use wd_core::store::write_atomic_mode;

pub const DEFAULT_PORT: u16 = 8767;
const MAX_JSON_BODY: usize = 16 << 20;
const MAX_HEADER_BYTES: usize = 16 << 10;
const UPLOAD_DRAIN: u64 = 64 << 20;
const MAX_HOST_CONNS: usize = 64;
const SSE_KEEPALIVE: Duration = Duration::from_secs(15);

const ALLOWED_REMOTE_RUN_CMDS: &[&str] = &[
    "flat", "strip", "graphic", "proxy", "assets", "render", "gallery", "archive", "publish", "captions", "shorts", "sound",
];

// ---- Config ------------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub allow_lan: bool,
}

impl Default for HostConfig {
    fn default() -> Self {
        Self { enabled: false, port: DEFAULT_PORT, token: String::new(), allow_lan: false }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub token: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEditConfig {
    #[serde(default)]
    pub host: HostConfig,
    #[serde(default)]
    pub client: ClientConfig,
}

fn default_port() -> u16 {
    DEFAULT_PORT
}

pub fn load_config(data_root: &Path) -> RemoteEditConfig {
    let path = data_root.join("remote-edit.json");
    let mut cfg: RemoteEditConfig = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if cfg.host.port == 0 {
        cfg.host.port = DEFAULT_PORT;
    }
    cfg
}

pub fn save_config(data_root: &Path, cfg: &RemoteEditConfig) -> Result<(), String> {
    let path = data_root.join("remote-edit.json");
    let bytes = serde_json::to_vec_pretty(cfg).map_err(|e| e.to_string())?;
    write_atomic_mode(&path, &bytes, 0o600).map_err(|e| e.to_string())
}

pub fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    if let Ok(mut f) = File::open("/dev/urandom") {
        let _ = f.read_exact(&mut bytes);
    } else {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes[..16].copy_from_slice(&nanos.to_le_bytes());
        bytes[16..].copy_from_slice(&(!nanos).to_le_bytes());
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Splits an optional pairing string `http://host:8767#<token>` into `(base_url, token)`.
pub fn parse_pairing_input(raw_url: &str, raw_token: &str) -> (String, String) {
    let trimmed = raw_url.trim();
    let tok_in = raw_token.trim();
    if let Some((before, frag)) = trimmed.split_once('#') {
        let token = if tok_in.is_empty() { frag.trim() } else { tok_in };
        (before.trim().to_string(), token.to_string())
    } else {
        (trimmed.to_string(), tok_in.to_string())
    }
}

/// Validates and normalizes a Remote Edit host URL (`http://host:port` or `https://host:port`).
pub fn normalize_remote_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter the remote Mac’s URL (for example http://my-mac:8767).".into());
    }
    let with_scheme = if trimmed.contains("://") { trimmed.to_string() } else { format!("http://{trimmed}") };
    let parsed = url::Url::parse(&with_scheme).map_err(|_| "Invalid host URL (expected http://host:port).".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Remote Edit URL must use http:// or https://.".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Put the access token in the token field, not in the URL.".into());
    }
    if parsed.host_str().map(str::is_empty).unwrap_or(true) {
        return Err("Remote Edit URL is missing a hostname.".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Remote Edit URL should not contain query parameters or fragments.".into());
    }
    let mut out = format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap());
    if let Some(port) = parsed.port() {
        out.push_str(&format!(":{port}"));
    }
    let path = parsed.path().trim_end_matches('/');
    if !path.is_empty() {
        out.push_str(path);
    }
    Ok(out)
}

fn tailscale_bin() -> Option<PathBuf> {
    for candidate in [
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ] {
        let p = Path::new(candidate);
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    None
}

/// UI tests run a second host on this Mac: loopback only, and the person's Tailscale settings stay as they are.
fn loopback_only() -> bool {
    std::env::var_os("WD_REMOTE_LOOPBACK").is_some()
}

fn tailscale_serve_on(port: u16) -> bool {
    if loopback_only() {
        return true;
    }
    let Some(ts) = tailscale_bin() else { return false };
    std::process::Command::new(ts)
        .args(["serve", "--bg", "--tcp", &port.to_string(), &format!("tcp://127.0.0.1:{port}")])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn tailscale_serve_off(port: u16) {
    if loopback_only() {
        return;
    }
    let Some(ts) = tailscale_bin() else { return };
    let _ = std::process::Command::new(ts)
        .args(["serve", &format!("--tcp={port}"), "off"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

pub fn local_hostname() -> String {
    static CACHED: OnceLock<String> = OnceLock::new();
    CACHED
        .get_or_init(|| {
            // Prefer the Tailscale MagicDNS name so pairing links resolve directly over Tailscale.
            if let Some(ts) = tailscale_bin() {
                if let Ok(out) = std::process::Command::new(ts).args(["status", "--json"]).output() {
                    if out.status.success() {
                        if let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) {
                            if let Some(dns) = v["Self"]["DNSName"].as_str() {
                                let short = dns.trim_end_matches('.').split('.').next().unwrap_or("").trim();
                                if !short.is_empty() {
                                    return short.to_string();
                                }
                            }
                        }
                    }
                }
            }
            if let Ok(out) = std::process::Command::new("/usr/sbin/scutil").args(["--get", "LocalHostName"]).output() {
                if out.status.success() {
                    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !name.is_empty() {
                        return name;
                    }
                }
            }
            let mut buf = [0u8; 256];
            let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
            if rc == 0 {
                let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
                let name = String::from_utf8_lossy(&buf[..len]).trim().trim_end_matches(".local").to_string();
                if !name.is_empty() {
                    return name;
                }
            }
            "this-mac".into()
        })
        .clone()
}

// ---- Security: IP allowlist & constant-time token comparison -----------------------------------------------

/// By default (`allow_lan = false`), only loopback and Tailscale peers (`100.64.0.0/10`,
/// `fd7a:115c:a1e0::/48`) are permitted because Tailscale encrypts traffic with WireGuard.
/// Enabling `allow_lan` additionally permits RFC1918 private LAN and link-local peers.
pub fn is_allowed_peer(ip: IpAddr, allow_lan: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => is_allowed_v4(v4, allow_lan),
        IpAddr::V6(v6) => is_allowed_v6(v6, allow_lan),
    }
}

fn is_allowed_v4(v4: Ipv4Addr, allow_lan: bool) -> bool {
    let o = v4.octets();
    let tailscale = o[0] == 100 && (o[1] & 0b1100_0000) == 64; // 100.64.0.0/10
    v4.is_loopback() || tailscale || (allow_lan && (v4.is_private() || v4.is_link_local()))
}

fn is_allowed_v6(v6: Ipv6Addr, allow_lan: bool) -> bool {
    if let Some(v4) = v6.to_ipv4_mapped() {
        return is_allowed_v4(v4, allow_lan);
    }
    let s = v6.segments();
    let tailscale_v6 = s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0; // fd7a:115c:a1e0::/48
    let lan_v6 = (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80;
    v6.is_loopback() || tailscale_v6 || (allow_lan && lan_v6)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn allowed_remote_run(args: &[String]) -> bool {
    // `sound` takes files (import, use): from another Mac only ones inside the project, not any path on this one.
    if args.first().map(String::as_str) == Some("sound")
        && args.iter().skip(1).any(|a| {
            let v = a.strip_prefix("--").and_then(|f| f.split_once('=')).map_or(a.as_str(), |(_, v)| v);
            v.starts_with('/') || v.starts_with('~') || v.split(['/', '\\']).any(|part| part == "..")
        })
    {
        return false;
    }
    let Some(cmd) = args.first().map(String::as_str).filter(|c| ALLOWED_REMOTE_RUN_CMDS.contains(c)) else { return false };
    // The window never says where a file goes or which one to read: those would reach outside the project.
    let named = |a: &String| a.strip_prefix("--").is_some_and(|f| matches!(f.split('=').next().unwrap_or(f), "out" | "file" | "project"));
    if args.iter().any(named) {
        return false;
    }
    // Of the newer commands, only what the window asks for: `sound make`, for one, runs a script. The word has to come
    // right after the command, where nothing before it can shift what the toolkit takes for it.
    let sub = args.get(1).map(String::as_str).unwrap_or("");
    match cmd {
        "sound" => matches!(sub, "list" | "use" | "import" | "edit" | "delete" | "save"),
        "captions" => matches!(sub, "fonts" | "srt"),
        "shorts" => matches!(sub, "list" | "add" | "moments"),
        _ => true,
    }
}

// ---- Backend trait (implemented by Core in main.rs, and by mocks in tests) ---------------------------------

pub trait RemoteEditBackend: Send + Sync + 'static {
    fn host_name(&self) -> String;
    fn is_running(&self) -> bool;
    fn open(&self, id: &str) -> Value;
    fn state(&self, id: &str) -> Value;
    fn save(&self, id: &str, edit: Value, base_rev: i64) -> Value;
    fn start(
        &self,
        id: &str,
        brief: &str,
        resume: bool,
        quick: bool,
        model: Option<String>,
        provider: Provider,
        effort: Option<String>,
    ) -> Value;
    fn resume(&self, id: &str, message: Option<String>, model: Option<String>, effort: Option<String>) -> Value;
    fn cancel(&self, id: Option<&str>) -> bool;
    fn run(&self, id: &str, args: Vec<String>, tag: String) -> Value;
    fn cancel_run(&self, id: Option<&str>, tag: &str) -> bool;
    /// The files in a folder of the project.
    fn files(&self, id: &str, dir: &str) -> Value;
    /// Adds a file of `len` bytes to a folder of the project.
    fn add_file(&self, id: &str, dir: &str, name: &str, src: &mut dyn Read, len: u64) -> Value;
    fn allowed_roots(&self) -> Arc<Mutex<Vec<PathBuf>>>;
    fn subscribe(&self) -> broadcast::Receiver<(String, Value)>;
    /// The light status of many projects (overview.rs).
    fn overview(&self, _ids: &[String]) -> Value {
        json!({ "ok": false, "unsupported": true })
    }
    /// The line of edits: its limit, and starting or forgetting one that is left waiting.
    fn line(&self, _op: &str, _id: Option<&str>, _value: Option<usize>) -> Value {
        json!({ "ok": false, "unsupported": true })
    }
    /// One request of the Brand page (`BrandJobs::call`).
    fn brand(&self, _op: &str, _payload: &Value) -> Value {
        json!({ "ok": false, "error": "Styles are not supported by this host." })
    }
    fn update_check(&self) -> Value {
        json!({ "ok": false, "error": "Remote updates are not supported by this host." })
    }
    fn update_install(&self, _version: &str) -> Value {
        json!({ "ok": false, "error": "Remote updates are not supported by this host." })
    }
}

// ---- Host HTTP + SSE server --------------------------------------------------------------------------------

struct ConnGuard(Arc<AtomicUsize>);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

pub struct RemoteHost {
    port: u16,
    stop: Arc<AtomicBool>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl RemoteHost {
    pub fn start(port: u16, token: String, allow_lan: bool, backend: Arc<dyn RemoteEditBackend>) -> Result<Self, String> {
        if token.is_empty() {
            return Err("Host token cannot be empty.".into());
        }
        // When Tailscale-only (default), bind loopback and expose via `tailscale serve` so the macOS
        // Application Firewall needs no exception and the port is never reachable on local Wi-Fi/LAN.
        // Falls back to 0.0.0.0 (still IP-allowlist gated) if `tailscale serve` isn't available.
        let bind_addr = if !allow_lan && port != 0 && tailscale_serve_on(port) {
            "127.0.0.1"
        } else if !allow_lan && port == 0 {
            "127.0.0.1"
        } else {
            if port != 0 {
                tailscale_serve_off(port);
            }
            "0.0.0.0"
        };
        let listener = TcpListener::bind((bind_addr, port))
            .map_err(|e| format!("Could not listen on {bind_addr}:{port}: {e}"))?;
        let bound_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        listener.set_nonblocking(false).map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        let active_conns = Arc::new(AtomicUsize::new(0));
        let stop_bg = stop.clone();
        let tok = Arc::new(token);
        let handle = std::thread::Builder::new()
            .name("remote-edit-host".into())
            .spawn(move || {
                loop {
                    if stop_bg.load(Ordering::SeqCst) {
                        break;
                    }
                    let (stream, peer) = match listener.accept() {
                        Ok(pair) => pair,
                        Err(_) => {
                            if stop_bg.load(Ordering::SeqCst) {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(50));
                            continue;
                        }
                    };
                    if stop_bg.load(Ordering::SeqCst) {
                        break;
                    }
                    if active_conns.fetch_add(1, Ordering::SeqCst) >= MAX_HOST_CONNS {
                        active_conns.fetch_sub(1, Ordering::SeqCst);
                        let mut w = stream;
                        let _ = write_json(&mut w, "503 Service Unavailable", &json!({ "ok": false, "error": "Too many connections" }), "close");
                        continue;
                    }
                    let guard = ConnGuard(active_conns.clone());
                    let backend = backend.clone();
                    let tok = tok.clone();
                    let stop_c = stop_bg.clone();
                    if std::thread::Builder::new()
                        .name("remote-edit-conn".into())
                        .spawn(move || {
                            let _guard = guard;
                            handle_host_conn(stream, peer, &tok, allow_lan, &backend, &stop_c);
                        })
                        .is_err()
                    {
                        // Guard drops automatically and decrements active_conns.
                    }
                }
                drop(listener);
            })
            .map_err(|e| e.to_string())?;
        Ok(RemoteHost {
            port: bound_port,
            stop,
            accept_thread: Mutex::new(Some(handle)),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Stops accepting new connections and waits until the listening socket is fully closed.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], self.port)), Duration::from_millis(200));
        if let Some(h) = mlock(&self.accept_thread).take() {
            let _ = h.join();
        }
    }
}

impl Drop for RemoteHost {
    fn drop(&mut self) {
        self.stop();
    }
}

enum HeaderRead {
    Ok(String),
    Eof,
    TooLarge,
}

fn read_line_capped(reader: &mut BufReader<TcpStream>, remaining: &mut usize) -> HeaderRead {
    let mut line = Vec::new();
    loop {
        if *remaining == 0 {
            return HeaderRead::TooLarge;
        }
        let Ok(buf) = reader.fill_buf() else { return HeaderRead::Eof };
        if buf.is_empty() {
            return if line.is_empty() { HeaderRead::Eof } else { HeaderRead::Ok(String::from_utf8_lossy(&line).into_owned()) };
        }
        let max_scan = buf.len().min(*remaining);
        if let Some(pos) = buf[..max_scan].iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            line.extend_from_slice(&buf[..take]);
            reader.consume(take);
            *remaining -= take;
            return HeaderRead::Ok(String::from_utf8_lossy(&line).into_owned());
        }
        if buf.len() > *remaining {
            return HeaderRead::TooLarge;
        }
        let take = buf.len();
        line.extend_from_slice(&buf[..take]);
        reader.consume(take);
        *remaining -= take;
    }
}

fn handle_host_conn(
    stream: TcpStream,
    peer: SocketAddr,
    token: &str,
    allow_lan: bool,
    backend: &Arc<dyn RemoteEditBackend>,
    stop: &Arc<AtomicBool>,
) {
    let _ = stream.set_nodelay(true);
    if !is_allowed_peer(peer.ip(), allow_lan) {
        let mut w = stream;
        let _ = write_json(
            &mut w,
            "403 Forbidden",
            &json!({ "ok": false, "error": "Peer IP not allowed (Tailscale only by default)" }),
            "close",
        );
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let Ok(mut writer) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);

    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let mut hdr_budget = MAX_HEADER_BYTES;
        let req_line = match read_line_capped(&mut reader, &mut hdr_budget) {
            HeaderRead::Ok(s) => s,
            HeaderRead::Eof => return,
            HeaderRead::TooLarge => {
                let _ = write_json(&mut writer, "431 Request Header Fields Too Large", &json!({ "ok": false, "error": "Headers too large" }), "close");
                return;
            }
        };
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let mut parts = req_line.split_whitespace();
        let Some(method) = parts.next() else { return };
        let Some(target) = parts.next() else { return };
        let version = parts.next().unwrap_or("HTTP/1.1");
        let mut keep_alive = version.eq_ignore_ascii_case("HTTP/1.1");
        let mut auth_hdr: Option<String> = None;
        let mut range_hdr: Option<String> = None;
        let mut content_len: Option<usize> = None;
        let mut bad_cl = false;
        let mut has_transfer_encoding = false;

        loop {
            let line = match read_line_capped(&mut reader, &mut hdr_budget) {
                HeaderRead::Ok(s) => s,
                HeaderRead::Eof => return,
                HeaderRead::TooLarge => {
                    let _ = write_json(&mut writer, "431 Request Header Fields Too Large", &json!({ "ok": false, "error": "Headers too large" }), "close");
                    return;
                }
            };
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let v = v.trim();
                if k.eq_ignore_ascii_case("authorization") {
                    auth_hdr = Some(v.to_string());
                } else if k.eq_ignore_ascii_case("range") {
                    range_hdr = Some(v.to_string());
                } else if k.eq_ignore_ascii_case("content-length") {
                    match v.parse::<usize>() {
                        Ok(n) => content_len = Some(n),
                        Err(_) => bad_cl = true,
                    }
                } else if k.eq_ignore_ascii_case("transfer-encoding") {
                    has_transfer_encoding = true;
                } else if k.eq_ignore_ascii_case("connection") {
                    if v.eq_ignore_ascii_case("close") {
                        keep_alive = false;
                    } else if v.eq_ignore_ascii_case("keep-alive") {
                        keep_alive = true;
                    }
                }
            }
        }

        if stop.load(Ordering::SeqCst) {
            return;
        }

        // Authenticate BEFORE allocating or reading any request body.
        let provided = auth_hdr
            .as_deref()
            .and_then(|h| h.strip_prefix("Bearer ").or_else(|| h.strip_prefix("bearer ")))
            .unwrap_or("");
        if !ct_eq(provided.as_bytes(), token.as_bytes()) {
            let _ = write_json(&mut writer, "401 Unauthorized", &json!({ "ok": false, "error": "Invalid or missing access token" }), "close");
            return;
        }

        if bad_cl || has_transfer_encoding {
            let _ = write_json(&mut writer, "400 Bad Request", &json!({ "ok": false, "error": "Unsupported request framing" }), "close");
            return;
        }
        // An upload goes straight to disk, so it isn't held to the size of a JSON request.
        if method == "POST" && target.starts_with("/v1/files/add?") {
            let q: std::collections::HashMap<String, String> =
                url::form_urlencoded::parse(target.split_once('?').map_or("", |(_, q)| q).as_bytes()).into_owned().collect();
            let get = |k: &str| q.get(k).map(String::as_str).unwrap_or("");
            let resp = match content_len {
                Some(len) => {
                    let mut src = (&mut reader).take(len as u64);
                    let resp = backend.add_file(get("id"), get("dir"), get("name"), &mut src, len as u64);
                    // Refused early: read a little more, so the reason arrives before the connection closes.
                    let _ = std::io::copy(&mut src.take(UPLOAD_DRAIN), &mut std::io::sink());
                    resp
                }
                None => json!({ "ok": false, "error": "Missing upload size" }),
            };
            let _ = write_json(&mut writer, "200 OK", &resp, "close");
            return;
        }
        let body_len = content_len.unwrap_or(0);
        if body_len > MAX_JSON_BODY {
            let _ = write_json(&mut writer, "413 Payload Too Large", &json!({ "ok": false, "error": "Request body too large" }), "close");
            return;
        }
        let mut body = vec![0u8; body_len];
        if body_len > 0 && reader.read_exact(&mut body).is_err() {
            return;
        }

        let conn_hdr = if keep_alive { "keep-alive" } else { "close" };
        let path_only = target.split('?').next().unwrap_or(target);

        // SSE stream: GET /v1/events
        if method == "GET" && path_only == "/v1/events" {
            serve_sse(&mut writer, backend, stop);
            return;
        }

        // Media streaming: GET|HEAD /v1/media/<encoded-abs-path>
        if (method == "GET" || method == "HEAD") && path_only.starts_with("/v1/media/") {
            let rest = &path_only["/v1/media/".len()..];
            let decoded = urlencoding::decode(rest).map(|s| s.into_owned()).unwrap_or_default();
            let raw_path = PathBuf::from(if decoded.starts_with('/') { decoded } else { format!("/{decoded}") });
            let Ok(canon) = fs::canonicalize(&raw_path) else {
                if write_empty(&mut writer, "404 Not Found", conn_hdr).is_err() || !keep_alive {
                    return;
                }
                continue;
            };
            let allowed = backend.allowed_roots();
            if !mlock(&allowed).iter().any(|root| canon.starts_with(root)) {
                if write_empty(&mut writer, "403 Forbidden", conn_hdr).is_err() || !keep_alive {
                    return;
                }
                continue;
            }
            if serve_stream(&mut writer, &canon, method == "HEAD", range_hdr.as_deref(), conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        }

        // Health check: GET /v1/health
        if method == "GET" && path_only == "/v1/health" {
            let resp = json!({
                "ok": true,
                "host": backend.host_name(),
                "version": env!("CARGO_PKG_VERSION"),
                "running": backend.is_running(),
            });
            if write_json(&mut writer, "200 OK", &resp, conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        }

        // Edit, Files, and Update RPC endpoints
        if method == "POST" && (path_only.starts_with("/v1/edit/") || path_only == "/v1/files/list" || path_only.starts_with("/v1/update/") || path_only.starts_with("/v1/brand/")) {
            let payload: Value = if body.is_empty() {
                json!({})
            } else {
                match serde_json::from_slice(&body) {
                    Ok(v) => v,
                    Err(_) => {
                        if write_json(&mut writer, "400 Bad Request", &json!({ "ok": false, "error": "Invalid JSON body" }), conn_hdr).is_err() || !keep_alive {
                            return;
                        }
                        continue;
                    }
                }
            };
            let id = payload["id"].as_str().unwrap_or("");
            let opt_id = payload["id"].as_str().filter(|s| !s.is_empty());
            let resp = match path_only {
                "/v1/edit/open" => backend.open(id),
                "/v1/files/list" => backend.files(id, payload["dir"].as_str().unwrap_or("")),
                "/v1/edit/state" => backend.state(id),
                "/v1/edit/save" => {
                    let base_rev = payload["baseRev"].as_i64().unwrap_or(0);
                    backend.save(id, payload["edit"].clone(), base_rev)
                }
                "/v1/edit/start" => {
                    let brief = payload["brief"].as_str().unwrap_or("");
                    let resume = payload["resume"].as_bool().unwrap_or(false);
                    let quick = payload["quick"].as_bool().unwrap_or(false);
                    let model = payload["model"].as_str().map(String::from);
                    let provider: Provider = payload
                        .get("provider")
                        .filter(|v| !v.is_null())
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default();
                    let effort = payload["effort"].as_str().map(String::from);
                    backend.start(id, brief, resume, quick, model, provider, effort)
                }
                "/v1/edit/resume" => {
                    let message = payload["message"].as_str().map(String::from);
                    let model = payload["model"].as_str().map(String::from);
                    let effort = payload["effort"].as_str().map(String::from);
                    backend.resume(id, message, model, effort)
                }
                "/v1/edit/overview" => {
                    let ids: Vec<String> = payload["ids"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
                    backend.overview(&ids)
                }
                "/v1/edit/line" => backend.line(payload["op"].as_str().unwrap_or(""), opt_id, payload["value"].as_u64().map(|n| n as usize)),
                "/v1/edit/cancel" => json!({ "ok": true, "cancelled": backend.cancel(opt_id) }),
                "/v1/edit/run" => {
                    let args: Vec<String> = payload["args"]
                        .as_array()
                        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    if !allowed_remote_run(&args) {
                        if write_json(&mut writer, "403 Forbidden", &json!({ "ok": false, "error": "Command not permitted over remote edit" }), conn_hdr).is_err() || !keep_alive {
                            return;
                        }
                        continue;
                    }
                    let tag = payload["tag"].as_str().unwrap_or("").to_string();
                    let _ = writer.set_write_timeout(Some(Duration::from_secs(60)));
                    backend.run(id, args, tag)
                }
                "/v1/edit/cancel-run" => {
                    let tag = payload["tag"].as_str().unwrap_or("");
                    json!({ "ok": true, "cancelled": backend.cancel_run(opt_id, tag) })
                }
                op if op.starts_with("/v1/brand/") => {
                    let _ = writer.set_write_timeout(Some(Duration::from_secs(60)));
                    backend.brand(&op["/v1/brand/".len()..], &payload)
                }
                "/v1/update/check" => {
                    let _ = writer.set_write_timeout(Some(Duration::from_secs(150)));
                    backend.update_check()
                }
                "/v1/update/install" => {
                    let version = payload["version"].as_str().unwrap_or("").trim();
                    if version.is_empty() {
                        json!({ "ok": false, "error": "Missing update version." })
                    } else {
                        let _ = writer.set_write_timeout(Some(Duration::from_secs(180)));
                        backend.update_install(version)
                    }
                }
                _ => {
                    if write_json(&mut writer, "404 Not Found", &json!({ "ok": false, "error": "Unknown endpoint" }), conn_hdr).is_err() || !keep_alive {
                        return;
                    }
                    continue;
                }
            };
            if write_json(&mut writer, "200 OK", &resp, conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        }

        if write_json(&mut writer, "404 Not Found", &json!({ "ok": false, "error": "Not found" }), conn_hdr).is_err() || !keep_alive {
            return;
        }
    }
}

fn serve_sse(w: &mut TcpStream, backend: &Arc<dyn RemoteEditBackend>, stop: &Arc<AtomicBool>) {
    let _ = w.set_write_timeout(Some(Duration::from_secs(15)));
    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n: connected\n\n";
    if w.write_all(hdr.as_bytes()).is_err() || w.flush().is_err() {
        return;
    }
    let mut rx = backend.subscribe();
    let mut last_ka = std::time::Instant::now();
    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        match rx.try_recv() {
            Ok((event, payload)) => {
                let data = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
                let frame = format!("event: {event}\ndata: {data}\n\n");
                if w.write_all(frame.as_bytes()).is_err() || w.flush().is_err() {
                    return;
                }
                last_ka = std::time::Instant::now();
            }
            Err(broadcast::error::TryRecvError::Lagged(_)) => {
                if w.write_all(b"event: edit:resync\ndata: {}\n\n").is_err() || w.flush().is_err() {
                    return;
                }
                last_ka = std::time::Instant::now();
            }
            Err(broadcast::error::TryRecvError::Closed) => return,
            Err(broadcast::error::TryRecvError::Empty) => {
                if last_ka.elapsed() >= SSE_KEEPALIVE {
                    if w.write_all(b": keepalive\n\n").is_err() || w.flush().is_err() {
                        return;
                    }
                    last_ka = std::time::Instant::now();
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

fn write_json(w: &mut TcpStream, status: &str, body: &Value, conn: &str) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let hdr = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: {conn}\r\n\r\n",
        bytes.len()
    );
    w.write_all(hdr.as_bytes())?;
    w.write_all(&bytes)?;
    w.flush()
}

// ---- Remote Client -----------------------------------------------------------------------------------------

pub struct RemoteClient {
    base_url: String,
    token: String,
    host_label: Mutex<String>,
    rpc_agent: ureq::Agent,
    run_agent: ureq::Agent,
}

impl RemoteClient {
    pub fn new(base_url: String, token: String) -> Self {
        let host_label = url::Url::parse(&base_url)
            .ok()
            .and_then(|u| u.host_str().map(String::from))
            .unwrap_or_else(|| base_url.clone());
        Self {
            base_url,
            token,
            host_label: Mutex::new(host_label),
            rpc_agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(5))
                .timeout_read(Duration::from_secs(30))
                .timeout_write(Duration::from_secs(30))
                .build(),
            run_agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(5))
                .timeout_read(Duration::from_secs(12 * 3600))
                .timeout_write(Duration::from_secs(30))
                .build(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn host_label(&self) -> String {
        mlock(&self.host_label).clone()
    }

    pub fn set_host_label(&self, name: String) {
        if !name.trim().is_empty() {
            *mlock(&self.host_label) = name;
        }
    }

    pub fn health(&self) -> Result<Value, String> {
        let url = format!("{}/v1/health", self.base_url);
        let resp = self
            .rpc_agent
            .get(&url)
            .set("Authorization", &format!("Bearer {}", self.token))
            .call();
        let val = decode_response(resp)?;
        if let Some(h) = val["host"].as_str() {
            self.set_host_label(h.to_string());
        }
        Ok(val)
    }

    fn post(&self, agent: &ureq::Agent, path: &str, body: &Value) -> Result<Value, String> {
        let url = format!("{}{path}", self.base_url);
        let bytes = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        let resp = agent
            .post(&url)
            .set("Authorization", &format!("Bearer {}", self.token))
            .set("Content-Type", "application/json")
            .send_bytes(&bytes);
        decode_response(resp)
    }

    fn rewrite_state(&self, mut resp: Value, local_media_base: Option<&str>) -> Value {
        let Some(base) = local_media_base else {
            return json!({ "ok": false, "error": "Local media proxy is unavailable." });
        };
        if let Some(st) = resp.get_mut("state").and_then(|v| v.as_object_mut()) {
            st.insert("mediaBase".into(), json!(base));
            st.insert(
                "remote".into(),
                json!({
                    "host": self.host_label(),
                    "url": self.base_url,
                }),
            );
        }
        resp
    }

    pub fn open(&self, id: &str, local_media_base: Option<&str>) -> Value {
        match self.post(&self.rpc_agent, "/v1/edit/open", &json!({ "id": id })) {
            Ok(v) => self.rewrite_state(v, local_media_base),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    pub fn state(&self, id: &str, local_media_base: Option<&str>) -> Value {
        match self.post(&self.rpc_agent, "/v1/edit/state", &json!({ "id": id })) {
            Ok(v) => self.rewrite_state(v, local_media_base),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    pub fn save(&self, id: &str, edit: Value, base_rev: i64) -> Value {
        match self.post(&self.rpc_agent, "/v1/edit/save", &json!({ "id": id, "edit": edit, "baseRev": base_rev })) {
            Ok(v) => v,
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    pub fn start(
        &self,
        id: &str,
        brief: &str,
        resume: bool,
        quick: bool,
        model: Option<String>,
        provider: Provider,
        effort: Option<String>,
        local_media_base: Option<&str>,
    ) -> Value {
        let body = json!({
            "id": id,
            "brief": brief,
            "resume": resume,
            "quick": quick,
            "model": model,
            "provider": provider,
            "effort": effort,
        });
        match self.post(&self.rpc_agent, "/v1/edit/start", &body) {
            Ok(v) => self.rewrite_state(v, local_media_base),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    pub fn resume(
        &self,
        id: &str,
        message: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        local_media_base: Option<&str>,
    ) -> Value {
        let body = json!({ "id": id, "message": message, "model": model, "effort": effort });
        match self.post(&self.rpc_agent, "/v1/edit/resume", &body) {
            Ok(v) => self.rewrite_state(v, local_media_base),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    pub fn overview(&self, ids: &[String], local_media_base: Option<&str>) -> Value {
        let mut v = newer_reply(self.post(&self.rpc_agent, "/v1/edit/overview", &json!({ "ids": ids })), &self.host_label());
        v["mediaBase"] = json!(local_media_base);
        v["host"] = json!(self.host_label());
        v
    }

    pub fn line(&self, op: &str, id: Option<&str>, value: Option<usize>) -> Value {
        newer_reply(self.post(&self.rpc_agent, "/v1/edit/line", &json!({ "op": op, "id": id, "value": value })), &self.host_label())
    }

    pub fn cancel(&self, id: Option<&str>) -> bool {
        self.post(&self.rpc_agent, "/v1/edit/cancel", &json!({ "id": id }))
            .ok()
            .and_then(|v| v["cancelled"].as_bool())
            .unwrap_or(false)
    }

    pub fn run(&self, id: &str, args: Vec<String>, tag: String) -> Value {
        match self.post(&self.run_agent, "/v1/edit/run", &json!({ "id": id, "args": args, "tag": tag })) {
            Ok(v) => v,
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    pub fn cancel_run(&self, id: Option<&str>, tag: &str) -> bool {
        self.post(&self.rpc_agent, "/v1/edit/cancel-run", &json!({ "id": id, "tag": tag }))
            .ok()
            .and_then(|v| v["cancelled"].as_bool())
            .unwrap_or(false)
    }

    pub fn files(&self, id: &str, dir: &str) -> Value {
        files_reply(self.post(&self.rpc_agent, "/v1/files/list", &json!({ "id": id, "dir": dir })), &self.host_label())
    }

    pub fn brand(&self, op: &str, payload: &Value, local_media_base: Option<&str>) -> Value {
        let mut r = brand_reply(self.post(&self.run_agent, &format!("/v1/brand/{op}"), payload), &self.host_label());
        if let (Some(o), Some(base)) = (r.as_object_mut(), local_media_base) {
            o.insert("mediaBase".into(), json!(base));
            o.insert("host".into(), json!(self.host_label()));
        }
        r
    }

    pub fn update_check(&self) -> Value {
        update_reply(self.post(&self.run_agent, "/v1/update/check", &json!({})), &self.host_label())
    }

    pub fn update_install(&self, version: &str) -> Value {
        update_reply(
            self.post(&self.run_agent, "/v1/update/install", &json!({ "version": version })),
            &self.host_label(),
        )
    }

    /// Streams a file on this Mac into the project on the other one. `on` hears how many bytes went, and stops
    /// the upload by answering false.
    pub fn add_file(&self, id: &str, dir: &str, name: &str, from: &Path, on: &dyn Fn(u64) -> bool) -> Value {
        let send = || -> Result<Value, String> {
            let file = File::open(from).map_err(|e| format!("{name}: {e}"))?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if !meta.is_file() {
                return Err(format!("{name} is a folder. Add the files in it instead."));
            }
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("id", id).append_pair("dir", dir).append_pair("name", name).finish();
            let resp = self
                .run_agent
                .post(&format!("{}/v1/files/add?{query}", self.base_url))
                .set("Authorization", &format!("Bearer {}", self.token))
                .set("Content-Type", "application/octet-stream")
                .set("Content-Length", &meta.len().to_string())
                .send(Counted { inner: file.take(meta.len()), sent: 0, on });
            decode_response(resp)
        };
        files_reply(send(), &self.host_label())
    }

    /// Streams a remote export file into `dest_dir` atomically using `persist_noclobber`.
    pub fn download_export(&self, remote_path: &str, dest_dir: &Path) -> Result<PathBuf, String> {
        let file_name = Path::new(remote_path)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty() && *n != "." && *n != ".." && !n.contains('/'))
            .ok_or_else(|| "Invalid export filename.".to_string())?;
        fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
        let encoded: String = remote_path
            .trim_start_matches('/')
            .split('/')
            .map(|seg| urlencoding::encode(seg).into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let url = format!("{}/v1/media/{encoded}", self.base_url);
        let resp = self
            .run_agent
            .get(&url)
            .set("Authorization", &format!("Bearer {}", self.token))
            .call()
            .map_err(format_ureq_err)?;
        let expected_len: Option<u64> = resp.header("Content-Length").and_then(|v| v.parse().ok());
        let mut tmp = tempfile::Builder::new()
            .prefix(".content-desk-dl-")
            .suffix(".part")
            .tempfile_in(dest_dir)
            .map_err(|e| e.to_string())?;
        let mut reader = resp.into_reader();
        let copied = std::io::copy(&mut reader, tmp.as_file_mut())
            .map_err(|e| format!("Download interrupted: {e}"))?;
        if let Some(want) = expected_len {
            if copied != want {
                return Err(format!("Incomplete download ({copied} of {want} bytes)."));
            }
        }
        persist_unique(tmp.into_temp_path(), dest_dir, file_name)
    }
}

/// A reader that reports what it has read.
struct Counted<'a, R> {
    inner: R,
    sent: u64,
    on: &'a dyn Fn(u64) -> bool,
}

impl<R: Read> Read for Counted<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.sent += n as u64;
        if !(self.on)(self.sent) {
            return Err(std::io::Error::other("Stopped"));
        }
        Ok(n)
    }
}

/// A host from before 0.3 has no file access. Say what to do about it.
fn files_reply(r: Result<Value, String>, host: &str) -> Value {
    match r {
        Ok(v) => v,
        Err(e) if matches!(e.as_str(), "Unknown endpoint" | "Not found") => {
            json!({ "ok": false, "error": format!("Update Content Desk on {host} to use its files from here.") })
        }
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// A host from before 0.5 has no brands: its videos are in the built-in look or its own kit, as before.
fn brand_reply(r: Result<Value, String>, host: &str) -> Value {
    match r {
        Ok(v) => v,
        Err(e) if matches!(e.as_str(), "Unknown endpoint" | "Not found") => {
            json!({ "ok": false, "unsupported": true, "error": format!("Update Content Desk on {host} to use styles from here.") })
        }
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// A host from before 0.5 edits one video at a time and can't say what the others are doing.
fn newer_reply(r: Result<Value, String>, host: &str) -> Value {
    match r {
        Ok(v) => v,
        Err(e) if matches!(e.as_str(), "Unknown endpoint" | "Not found") => {
            json!({ "ok": false, "unsupported": true, "error": format!("Update Content Desk on {host} to edit several videos at once.") })
        }
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// A host from before 0.4 has no remote update endpoint. Say how to enable it.
fn update_reply(r: Result<Value, String>, host: &str) -> Value {
    match r {
        Ok(v) => v,
        Err(e) if matches!(e.as_str(), "Unknown endpoint" | "Not found") => {
            json!({
                "ok": false,
                "unsupported": true,
                "host": host,
                "error": format!("Update Content Desk on {host} once manually to enable remote updates from here.")
            })
        }
        Err(e) => json!({ "ok": false, "host": host, "error": e }),
    }
}

fn decode_response(resp: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    match resp {
        Ok(r) => serde_json::from_reader(r.into_reader()).map_err(|e| format!("Invalid response from remote Mac: {e}")),
        Err(ureq::Error::Status(401, _)) => Err("Access token rejected by remote Mac.".into()),
        Err(ureq::Error::Status(403, _)) => Err("Remote Mac rejected this connection (Tailscale required unless LAN is allowed).".into()),
        Err(ureq::Error::Status(code, r)) => {
            if let Ok(v) = serde_json::from_reader::<_, Value>(r.into_reader()) {
                if let Some(msg) = v["error"].as_str() {
                    return Err(msg.to_string());
                }
            }
            Err(format!("Remote Mac returned HTTP {code}."))
        }
        Err(e) => Err(format_ureq_err(e)),
    }
}

fn format_ureq_err(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(401, _) => "Access token rejected by remote Mac.".into(),
        ureq::Error::Status(403, _) => "Remote Mac rejected this connection.".into(),
        ureq::Error::Status(code, _) => format!("Remote Mac returned HTTP {code}."),
        ureq::Error::Transport(t) => {
            let msg = t.to_string();
            if msg.contains("timed out") || msg.contains("Timeout") {
                "Remote Mac did not answer in time.".into()
            } else {
                format!("Could not reach remote Mac: {}", t.message().unwrap_or(&msg))
            }
        }
    }
}

// ---- Manager (coordinates Host, Client, SSE watcher, config, and status events) ----------------------------

#[derive(Clone, Debug)]
struct ClientLiveState {
    status: String,
    message: String,
    host_name: Option<String>,
}

pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub struct RemoteEditManager {
    data_root: PathBuf,
    backend: Arc<dyn RemoteEditBackend>,
    emit_event: EventSink,
    set_media_upstream: Arc<dyn Fn(Option<RemoteUpstream>) + Send + Sync>,
    op_lock: Mutex<()>,
    config: Mutex<RemoteEditConfig>,
    host: Mutex<Option<RemoteHost>>,
    host_error: Mutex<Option<String>>,
    client: Mutex<Option<Arc<RemoteClient>>>,
    client_live: Mutex<ClientLiveState>,
    sse_stop: Mutex<Option<Arc<AtomicBool>>>,
    sse_gen: AtomicU64,
}

impl RemoteEditManager {
    pub fn start(
        data_root: PathBuf,
        backend: Arc<dyn RemoteEditBackend>,
        emit_event: EventSink,
        set_media_upstream: Arc<dyn Fn(Option<RemoteUpstream>) + Send + Sync>,
    ) -> Arc<Self> {
        let cfg = load_config(&data_root);
        let mgr = Arc::new(Self {
            data_root,
            backend,
            emit_event,
            set_media_upstream,
            op_lock: Mutex::new(()),
            config: Mutex::new(cfg.clone()),
            host: Mutex::new(None),
            host_error: Mutex::new(None),
            client: Mutex::new(None),
            client_live: Mutex::new(ClientLiveState {
                status: "off".into(),
                message: "Editing locally on this Mac".into(),
                host_name: None,
            }),
            sse_stop: Mutex::new(None),
            sse_gen: AtomicU64::new(0),
        });
        if cfg.host.enabled {
            let _ = mgr.apply_host_locked(&cfg.host);
        }
        if cfg.client.enabled && !cfg.client.url.is_empty() && !cfg.client.token.is_empty() {
            mgr.start_client_locked(cfg.client.url, cfg.client.token);
        }
        mgr
    }

    pub fn active_client(&self) -> Option<Arc<RemoteClient>> {
        mlock(&self.client).clone()
    }

    pub fn status(&self) -> Value {
        let cfg = mlock(&self.config).clone();
        let listening_port = mlock(&self.host).as_ref().map(|h| h.port());
        let host_error = mlock(&self.host_error).clone();
        let live = mlock(&self.client_live).clone();
        let host_name = self.backend.host_name();
        let port = listening_port.unwrap_or(cfg.host.port);
        let host_url = format!("http://{host_name}:{port}");
        let pairing = if !cfg.host.token.is_empty() {
            format!("{host_url}#{}", cfg.host.token)
        } else {
            String::new()
        };
        json!({
            "host": {
                "enabled": cfg.host.enabled,
                "port": cfg.host.port,
                "allowLan": cfg.host.allow_lan,
                "listening": listening_port.is_some(),
                "hostName": host_name,
                "url": host_url,
                "pairing": pairing,
                "error": host_error,
            },
            "client": {
                "enabled": cfg.client.enabled,
                "url": cfg.client.url,
                "hasToken": !cfg.client.token.is_empty(),
                "status": live.status,
                "message": live.message,
                "hostName": live.host_name,
            }
        })
    }

    fn emit_status(&self) {
        (self.emit_event)("desk:remote-edit", self.status());
    }

    fn apply_host_locked(&self, host_cfg: &HostConfig) -> Result<(), String> {
        let old_port = mlock(&self.host).as_ref().map(|h| h.port());
        if let Some(old) = mlock(&self.host).take() {
            old.stop();
        }
        *mlock(&self.host_error) = None;
        if !host_cfg.enabled {
            if let Some(p) = old_port {
                tailscale_serve_off(p);
            }
            return Ok(());
        }
        if let Some(p) = old_port.filter(|&p| p != host_cfg.port) {
            tailscale_serve_off(p);
        }
        match RemoteHost::start(host_cfg.port, host_cfg.token.clone(), host_cfg.allow_lan, self.backend.clone()) {
            Ok(h) => {
                *mlock(&self.host) = Some(h);
                Ok(())
            }
            Err(e) => {
                *mlock(&self.host_error) = Some(e.clone());
                Err(e)
            }
        }
    }

    pub fn set_host(self: &Arc<Self>, enabled: bool, port: Option<u16>, rotate_token: bool, allow_lan: Option<bool>) -> Value {
        let _op = mlock(&self.op_lock);
        let mut cfg = mlock(&self.config).clone();
        cfg.host.enabled = enabled;
        if let Some(p) = port {
            if p < 1024 {
                return json!({ "ok": false, "error": "Choose a port between 1024 and 65535.", "remote": self.status() });
            }
            cfg.host.port = p;
        }
        if let Some(lan) = allow_lan {
            cfg.host.allow_lan = lan;
        }
        if cfg.host.token.is_empty() || rotate_token {
            cfg.host.token = generate_token();
        }
        let apply_res = self.apply_host_locked(&cfg.host);
        if apply_res.is_ok() || !enabled {
            *mlock(&self.config) = cfg.clone();
            if let Err(e) = save_config(&self.data_root, &cfg) {
                return json!({ "ok": false, "error": e, "remote": self.status() });
            }
        } else {
            cfg.host.enabled = false;
            *mlock(&self.config) = cfg.clone();
            let _ = save_config(&self.data_root, &cfg);
        }
        self.emit_status();
        match apply_res {
            Ok(()) => json!({ "ok": true, "remote": self.status() }),
            Err(e) => json!({ "ok": false, "error": e, "remote": self.status() }),
        }
    }

    pub fn set_client(self: &Arc<Self>, enabled: bool, raw_url: &str, raw_token: &str) -> Value {
        let _op = mlock(&self.op_lock);
        let mut cfg = mlock(&self.config).clone();
        if !enabled {
            self.stop_client_locked();
            cfg.client.enabled = false;
            *mlock(&self.config) = cfg.clone();
            let _ = save_config(&self.data_root, &cfg);
            self.emit_status();
            return json!({ "ok": true, "remote": self.status() });
        }

        let (url_part, tok_part) = parse_pairing_input(raw_url, raw_token);
        let norm_url = match normalize_remote_url(&url_part) {
            Ok(u) => u,
            Err(e) => return json!({ "ok": false, "error": e, "remote": self.status() }),
        };
        let token = if !tok_part.is_empty() {
            tok_part
        } else if cfg.client.url == norm_url && !cfg.client.token.is_empty() {
            cfg.client.token.clone()
        } else {
            return json!({ "ok": false, "error": "Enter the access token or paste the pairing link from your other Mac.", "remote": self.status() });
        };

        let probe = RemoteClient::new(norm_url.clone(), token.clone());
        let health = match probe.health() {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "error": e, "remote": self.status() }),
        };

        cfg.client.enabled = true;
        cfg.client.url = norm_url.clone();
        cfg.client.token = token.clone();
        *mlock(&self.config) = cfg.clone();
        if let Err(e) = save_config(&self.data_root, &cfg) {
            return json!({ "ok": false, "error": e, "remote": self.status() });
        }
        self.start_client_locked(norm_url, token);
        if let Some(h) = health["host"].as_str() {
            if let Some(c) = self.active_client() {
                c.set_host_label(h.to_string());
            }
            let mut live = mlock(&self.client_live);
            live.host_name = Some(h.to_string());
        }
        self.emit_status();
        json!({ "ok": true, "remote": self.status(), "health": health })
    }

    pub fn test_connection(&self, raw_url: &str, raw_token: &str) -> Value {
        let cfg = mlock(&self.config).clone();
        let (url_part, tok_part) = parse_pairing_input(raw_url, raw_token);
        let norm_url = match normalize_remote_url(&url_part) {
            Ok(u) => u,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        let token = if !tok_part.is_empty() {
            tok_part
        } else if cfg.client.url == norm_url && !cfg.client.token.is_empty() {
            cfg.client.token
        } else {
            return json!({ "ok": false, "error": "Enter the access token or paste the pairing link." });
        };
        let probe = RemoteClient::new(norm_url, token);
        match probe.health() {
            Ok(v) => v,
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    fn stop_client_locked(&self) {
        let mut live = mlock(&self.client_live);
        self.sse_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(stop) = mlock(&self.sse_stop).take() {
            stop.store(true, Ordering::SeqCst);
        }
        *mlock(&self.client) = None;
        (self.set_media_upstream)(None);
        *live = ClientLiveState {
            status: "off".into(),
            message: "Editing locally on this Mac".into(),
            host_name: None,
        };
    }

    fn start_client_locked(self: &Arc<Self>, base_url: String, token: String) {
        self.stop_client_locked();
        let client = Arc::new(RemoteClient::new(base_url.clone(), token.clone()));
        let (gen, stop) = {
            let mut live = mlock(&self.client_live);
            let gen = self.sse_gen.fetch_add(1, Ordering::SeqCst) + 1;
            let stop = Arc::new(AtomicBool::new(false));
            *mlock(&self.sse_stop) = Some(stop.clone());
            *mlock(&self.client) = Some(client.clone());
            (self.set_media_upstream)(Some(RemoteUpstream {
                base_url: base_url.clone(),
                token: token.clone(),
            }));
            *live = ClientLiveState {
                status: "syncing".into(),
                message: format!("Connecting to {}…", client.host_label()),
                host_name: Some(client.host_label()),
            };
            (gen, stop)
        };

        let me = self.clone();
        let _ = std::thread::Builder::new().name("remote-edit-sse".into()).spawn(move || {
            me.sse_loop(gen, stop, client);
        });
    }

    fn is_sse_current(&self, gen: u64, stop: &AtomicBool) -> bool {
        !stop.load(Ordering::SeqCst) && self.sse_gen.load(Ordering::SeqCst) == gen
    }

    fn sse_loop(&self, gen: u64, stop: Arc<AtomicBool>, client: Arc<RemoteClient>) {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(Duration::from_secs(30))
            .build();
        let mut backoff = Duration::from_secs(1);
        let mut connected_once = false;

        while self.is_sse_current(gen, &stop) {
            if let Ok(h) = client.health() {
                if let Some(name) = h["host"].as_str() {
                    client.set_host_label(name.to_string());
                }
            }
            if !self.is_sse_current(gen, &stop) {
                break;
            }
            let url = format!("{}/v1/events", client.base_url());
            let resp = agent
                .get(&url)
                .set("Authorization", &format!("Bearer {}", client.token()))
                .set("Accept", "text/event-stream")
                .call();
            match resp {
                Ok(r) => {
                    backoff = Duration::from_secs(1);
                    let host = client.host_label();
                    {
                        let mut live = mlock(&self.client_live);
                        if !self.is_sse_current(gen, &stop) {
                            return;
                        }
                        live.status = "ok".into();
                        live.message = format!("Connected to {host}");
                        live.host_name = Some(host);
                    }
                    self.emit_status();
                    if connected_once && self.is_sse_current(gen, &stop) {
                        (self.emit_event)("edit:resync", json!({ "_remote": true }));
                    }
                    connected_once = true;

                    let mut reader = BufReader::new(r.into_reader());
                    let mut event_name = String::new();
                    let mut data_lines: Vec<String> = Vec::new();
                    loop {
                        if !self.is_sse_current(gen, &stop) {
                            return;
                        }
                        let mut line = String::new();
                        match reader.read_line(&mut line) {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {}
                        }
                        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                        if trimmed.is_empty() {
                            if !event_name.is_empty() && !data_lines.is_empty() && self.is_sse_current(gen, &stop) {
                                let joined = data_lines.join("\n");
                                if let Ok(mut val) = serde_json::from_str::<Value>(&joined) {
                                    if let Some(o) = val.as_object_mut() {
                                        o.insert("_remote".into(), json!(true));
                                    }
                                    (self.emit_event)(&event_name, val);
                                }
                            }
                            event_name.clear();
                            data_lines.clear();
                        } else if trimmed.starts_with(':') {
                            continue;
                        } else if let Some(ev) = trimmed.strip_prefix("event:") {
                            event_name = ev.trim().to_string();
                        } else if let Some(d) = trimmed.strip_prefix("data:") {
                            data_lines.push(d.trim_start().to_string());
                        }
                    }
                }
                Err(e) => {
                    let msg = format_ureq_err(e);
                    {
                        let mut live = mlock(&self.client_live);
                        if !self.is_sse_current(gen, &stop) {
                            return;
                        }
                        live.status = "error".into();
                        live.message = msg;
                    }
                    self.emit_status();
                }
            }
            if !self.is_sse_current(gen, &stop) {
                return;
            }
            let mut should_emit = false;
            {
                let mut live = mlock(&self.client_live);
                if !self.is_sse_current(gen, &stop) {
                    return;
                }
                if live.status == "ok" {
                    live.status = "syncing".into();
                    live.message = format!("Reconnecting to {}…", client.host_label());
                    should_emit = true;
                }
            }
            if should_emit {
                self.emit_status();
            }
            let wait_ms = backoff.as_millis() as u64;
            let mut slept = 0u64;
            while slept < wait_ms {
                if !self.is_sse_current(gen, &stop) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
                slept += 100;
            }
            backoff = (backoff * 2).min(Duration::from_secs(10));
        }
    }

    pub fn shutdown(&self) {
        let _op = mlock(&self.op_lock);
        self.stop_client_locked();
        if let Some(h) = mlock(&self.host).take() {
            h.stop();
        }
    }
}

// ---- Tests -------------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mediaserver::MediaServer;

    struct MockBackend {
        folder: PathBuf,
        allowed: Arc<Mutex<Vec<PathBuf>>>,
        events: broadcast::Sender<(String, Value)>,
        rev: Mutex<i64>,
        last_edit: Mutex<Value>,
        cancelled: AtomicBool,
    }

    impl MockBackend {
        fn new(folder: PathBuf) -> Arc<Self> {
            let canon = fs::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
            let (events, _) = broadcast::channel(64);
            Arc::new(Self {
                folder,
                allowed: Arc::new(Mutex::new(vec![canon])),
                events,
                rev: Mutex::new(1),
                last_edit: Mutex::new(json!({ "version": 1, "rev": 1, "clips": [] })),
                cancelled: AtomicBool::new(false),
            })
        }
    }

    impl RemoteEditBackend for MockBackend {
        fn host_name(&self) -> String { "test-mini".into() }
        fn is_running(&self) -> bool { false }
        fn open(&self, id: &str) -> Value {
            json!({
                "ok": true,
                "state": {
                    "id": id,
                    "folder": self.folder,
                    "edit": *mlock(&self.last_edit),
                    "mediaBase": "http://127.0.0.1:9999/old",
                }
            })
        }
        fn state(&self, id: &str) -> Value { self.open(id) }
        fn save(&self, _id: &str, mut edit: Value, base_rev: i64) -> Value {
            let mut r = mlock(&self.rev);
            if base_rev != *r {
                return json!({ "ok": false, "conflict": true, "rev": *r, "edit": *mlock(&self.last_edit) });
            }
            *r += 1;
            if let Some(o) = edit.as_object_mut() {
                o.insert("rev".into(), json!(*r));
            }
            *mlock(&self.last_edit) = edit;
            json!({ "ok": true, "rev": *r })
        }
        fn start(&self, id: &str, brief: &str, _resume: bool, _quick: bool, _model: Option<String>, _provider: Provider, _effort: Option<String>) -> Value {
            json!({ "ok": true, "state": { "id": id, "brief": brief, "folder": self.folder } })
        }
        fn resume(&self, id: &str, message: Option<String>, _model: Option<String>, _effort: Option<String>) -> Value {
            json!({ "ok": true, "state": { "id": id, "message": message, "folder": self.folder } })
        }
        fn files(&self, id: &str, dir: &str) -> Value {
            if id != "p1" { return json!({ "ok": false, "error": "No such project" }); }
            crate::projectfiles::list(&self.folder, dir).unwrap_or_else(|e| json!({ "ok": false, "error": e }))
        }
        fn add_file(&self, id: &str, dir: &str, name: &str, src: &mut dyn Read, len: u64) -> Value {
            if id != "p1" { return json!({ "ok": false, "error": "No such project" }); }
            crate::projectfiles::add_stream(&self.folder, dir, name, src, len).unwrap_or_else(|e| json!({ "ok": false, "error": e }))
        }
        fn cancel(&self, _id: Option<&str>) -> bool {
            self.cancelled.store(true, Ordering::SeqCst);
            true
        }
        fn run(&self, _id: &str, args: Vec<String>, tag: String) -> Value {
            let _ = self.events.send(("edit:run".into(), json!({ "folder": self.folder, "tag": tag, "line": "done" })));
            json!({ "ok": true, "code": 0, "out": args.join(" "), "error": "" })
        }
        fn cancel_run(&self, _id: Option<&str>, _tag: &str) -> bool { true }
        fn allowed_roots(&self) -> Arc<Mutex<Vec<PathBuf>>> { self.allowed.clone() }
        fn subscribe(&self) -> broadcast::Receiver<(String, Value)> { self.events.subscribe() }
        fn brand(&self, op: &str, payload: &Value) -> Value {
            json!({ "ok": true, "op": op, "got": payload })
        }
        fn update_check(&self) -> Value {
            json!({ "ok": true, "host": self.host_name(), "current": "0.3.0", "available": "0.4.0" })
        }
        fn update_install(&self, version: &str) -> Value {
            if version != "0.4.0" {
                return json!({ "ok": false, "host": self.host_name(), "error": "The release changed. Check for updates again." });
            }
            json!({ "ok": true, "host": self.host_name(), "current": "0.3.0", "installed": version, "restarting": true })
        }
    }

    #[test]
    fn peer_allowlist_defaults_to_tailscale_only_with_lan_opt_in() {
        // Default (allow_lan = false): loopback + Tailscale only
        assert!(is_allowed_peer(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), false));
        assert!(is_allowed_peer(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)), false));
        assert!(is_allowed_peer(IpAddr::V4(Ipv4Addr::new(100, 127, 255, 254)), false));
        assert!(!is_allowed_peer(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)), false));
        assert!(!is_allowed_peer(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), false));
        assert!(!is_allowed_peer(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)), false));
        assert!(is_allowed_peer(IpAddr::V6("fd7a:115c:a1e0::1".parse().unwrap()), false));
        assert!(!is_allowed_peer(IpAddr::V6("fd00::1".parse().unwrap()), false));
        // Opt-in LAN (allow_lan = true): adds private RFC1918 & ULA, still blocks public
        assert!(is_allowed_peer(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)), true));
        assert!(is_allowed_peer(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), true));
        assert!(!is_allowed_peer(IpAddr::V4(Ipv4Addr::new(100, 128, 0, 1)), true));
        assert!(!is_allowed_peer(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)), true));
        assert!(!is_allowed_peer(IpAddr::V6("2606:4700:4700::1111".parse().unwrap()), true));
    }

    #[test]
    fn pairing_and_url_normalization() {
        let (u, t) = parse_pairing_input("http://my-mac:8767#deadbeef", "");
        assert_eq!(u, "http://my-mac:8767");
        assert_eq!(t, "deadbeef");
        assert_eq!(normalize_remote_url("my-mac:8767/").unwrap(), "http://my-mac:8767");
        assert!(normalize_remote_url("ftp://my-mac:8767").is_err());
        assert!(normalize_remote_url("http://user:pass@my-mac:8767").is_err());
    }

    #[test]
    fn host_stop_and_immediate_rebind_for_token_rotation_succeeds() {
        let tmp = tempfile::tempdir().unwrap();
        let backend = MockBackend::new(tmp.path().to_path_buf());
        let h1 = RemoteHost::start(0, generate_token(), false, backend.clone()).unwrap();
        let port = h1.port();
        h1.stop();
        // Immediate rebind on the exact same port must succeed (no EADDRINUSE).
        let h2 = RemoteHost::start(port, generate_token(), false, backend).unwrap();
        assert_eq!(h2.port(), port);
        h2.stop();
    }

    #[test]
    fn end_to_end_remote_host_client_media_sse_and_export() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("Project");
        let outside = tmp.path().join("Secret");
        fs::create_dir_all(proj.join("Edit")).unwrap();
        fs::create_dir_all(proj.join("Exports")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let proxy_file = proj.join("Edit/proxy.mp4");
        fs::write(&proxy_file, b"0123456789abcdefghijklmnopqrstuvwxyz").unwrap();
        let export_file = proj.join("Exports/final.mp4");
        fs::write(&export_file, b"EXPORT_BYTES_123456").unwrap();
        let secret_file = outside.join("private.txt");
        fs::write(&secret_file, b"nope").unwrap();

        let backend = MockBackend::new(proj.clone());
        let token = generate_token();
        let host = RemoteHost::start(0, token.clone(), false, backend.clone()).unwrap();
        let base_url = format!("http://127.0.0.1:{}", host.port());

        // Wrong token rejected with 401
        let bad = RemoteClient::new(base_url.clone(), "wrong".into());
        assert!(bad.health().unwrap_err().contains("token"));

        // Valid client + local loopback MediaServer proxy
        let local_media = MediaServer::start(Arc::new(Mutex::new(vec![]))).unwrap();
        local_media.set_remote_upstream(Some(RemoteUpstream {
            base_url: base_url.clone(),
            token: token.clone(),
        }));
        let client = RemoteClient::new(base_url.clone(), token.clone());

        let health = client.health().unwrap();
        assert_eq!(health["ok"], true);
        assert_eq!(health["host"], "test-mini");

        // Open rewrites mediaBase to local loopback proxy & tags remote metadata
        let rbase = local_media.remote_base_url();
        let opened = client.open("proj-1", Some(&rbase));
        assert_eq!(opened["ok"], true);
        assert_eq!(opened["state"]["mediaBase"], rbase);
        assert_eq!(opened["state"]["remote"]["host"], "test-mini");

        // Missing local_media_base returns error instead of leaking host loopback URL
        let no_proxy = client.open("proj-1", None);
        assert_eq!(no_proxy["ok"], false);

        // Disallowed remote cdedit subcommand rejected
        let bad_run = client.run("proj-1", vec!["settings".into()], "t1".into());
        assert_eq!(bad_run["ok"], false);
        let ok_run = client.run("proj-1", vec!["assets".into()], "t2".into());
        assert_eq!(ok_run["ok"], true);
        let captions = client.run("proj-1", vec!["captions".into(), "srt".into()], "t3".into());
        assert_eq!(captions["ok"], true);

        // Optimistic-lock save + conflict handling
        let saved = client.save("proj-1", json!({ "version": 1, "clips": [1] }), 1);
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["rev"], 2);
        let conflict = client.save("proj-1", json!({ "version": 1, "clips": [2] }), 1);
        assert_eq!(conflict["ok"], false);
        assert_eq!(conflict["conflict"], true);

        // Remote media proxy streams ranges from host AND enforces host allowed_roots
        let addr = local_media.base_url().strip_prefix("http://").unwrap().split('/').next().unwrap();
        let proxy_path = rbase.strip_prefix(&format!("http://{addr}")).unwrap().to_string();
        let enc_ok = proxy_file
            .to_string_lossy()
            .trim_start_matches('/')
            .split('/')
            .map(|s| urlencoding::encode(s).into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let mut s = TcpStream::connect(addr).unwrap();
        write!(
            s,
            "GET {proxy_path}/{enc_ok} HTTP/1.1\r\nHost: localhost\r\nRange: bytes=10-15\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 206 Partial Content"), "{resp}");
        assert!(resp.contains("Content-Range: bytes 10-15/36"), "{resp}");
        assert!(resp.ends_with("\r\n\r\nabcdef"), "{resp}");

        let enc_secret = secret_file
            .to_string_lossy()
            .trim_start_matches('/')
            .split('/')
            .map(|s| urlencoding::encode(s).into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let mut s2 = TcpStream::connect(addr).unwrap();
        write!(s2, "GET {proxy_path}/{enc_secret} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        assert!(resp2.starts_with("HTTP/1.1 403 Forbidden"), "{resp2}");

        // Download export atomically without clobbering
        let dl_dir = tmp.path().join("Downloads");
        let got = client.download_export(&export_file.to_string_lossy(), &dl_dir).unwrap();
        assert_eq!(fs::read(&got).unwrap(), b"EXPORT_BYTES_123456");
        let got2 = client.download_export(&export_file.to_string_lossy(), &dl_dir).unwrap();
        assert_ne!(got, got2);

        // SSE receives live edit:file events tagged with _remote: true
        let seen: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_bg = seen.clone();
        let data_root = tmp.path().join("client-data");
        fs::create_dir_all(&data_root).unwrap();
        let mgr = RemoteEditManager::start(
            data_root,
            backend.clone(),
            Arc::new(move |ev, val| mlock(&seen_bg).push((ev.to_string(), val))),
            Arc::new(|_| {}),
        );
        let res = mgr.set_client(true, &base_url, &token);
        assert_eq!(res["ok"], true);
        for _ in 0..40 {
            if mlock(&seen).iter().any(|(e, v)| e == "desk:remote-edit" && v["client"]["status"] == "ok") {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = backend.events.send(("edit:file".into(), json!({ "folder": proj, "name": "edit.json" })));
        let mut got_ev = false;
        for _ in 0..40 {
            if mlock(&seen)
                .iter()
                .any(|(e, v)| e == "edit:file" && v["name"] == "edit.json" && v["_remote"] == true)
            {
                got_ev = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(got_ev, "expected _remote edit:file over SSE, got {:?}", *mlock(&seen));
        mgr.shutdown();
        host.stop();
    }

    #[test]
    fn project_files_over_remote() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("Project");
        fs::create_dir_all(proj.join("Media")).unwrap();
        fs::write(proj.join("Media/old.png"), b"old").unwrap();
        // Larger than the cap on JSON requests: an upload is streamed, not held in memory.
        let big = tmp.path().join("Ujęcie 1 & 2.mov");
        let bytes: Vec<u8> = (0..(MAX_JSON_BODY + 3_000_000)).map(|i| (i % 251) as u8).collect();
        fs::write(&big, &bytes).unwrap();

        let token = generate_token();
        let host = RemoteHost::start(0, token.clone(), false, MockBackend::new(proj.clone())).unwrap();
        let url = format!("http://127.0.0.1:{}", host.port());
        let client = RemoteClient::new(url.clone(), token);
        let go = |_: u64| true;

        let r = client.add_file("p1", "Media", "Ujęcie 1 & 2.mov", &big, &go);
        assert_eq!(r["file"]["rel"], "Media/Ujęcie 1 & 2.mov", "{r}");
        assert!(fs::read(proj.join("Media/Ujęcie 1 & 2.mov")).unwrap() == bytes);
        // The same name again is kept next to the first.
        fs::write(tmp.path().join("old.png"), b"new").unwrap();
        let r = client.add_file("p1", "Media", "old.png", &tmp.path().join("old.png"), &go);
        assert_eq!(r["file"]["rel"], "Media/old (2).png");
        assert_eq!(fs::read(proj.join("Media/old.png")).unwrap(), b"old");

        let l = client.files("p1", "Media");
        let names: Vec<&str> = l["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["old (2).png", "old.png", "Ujęcie 1 & 2.mov"]);

        // Refusals say why, also for a large file, and write nothing.
        let r = client.add_file("p1", "../..", "x.mov", &big, &go);
        assert_eq!(r["error"], "That folder isn’t in this project.", "{r}");
        assert_eq!(client.add_file("nope", "Media", "x.mov", &big, &go)["ok"], false);
        assert_eq!(client.files("p1", "../")["ok"], false);
        // Stopping part-way leaves no half file.
        assert_eq!(client.add_file("p1", "Media", "stopped.mov", &big, &|n| n < 1_000_000)["ok"], false);
        // Nobody without the token.
        let stranger = RemoteClient::new(url, "wrong".into());
        assert_eq!(stranger.files("p1", "")["ok"], false);
        assert_eq!(stranger.add_file("p1", "Media", "x.png", &tmp.path().join("old.png"), &go)["ok"], false);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(fs::read_dir(proj.join("Media")).unwrap().count(), 3);
        host.stop();
    }

    #[test]
    fn remote_host_update_endpoints_and_auth() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("Project");
        fs::create_dir_all(&proj).unwrap();

        let token = generate_token();
        let host = RemoteHost::start(0, token.clone(), false, MockBackend::new(proj)).unwrap();
        let url = format!("http://127.0.0.1:{}", host.port());
        let client = RemoteClient::new(url.clone(), token);

        let styles = client.brand("run", &json!({ "args": ["list"] }), Some("http://127.0.0.1:1/r"));
        assert_eq!((&styles["op"], &styles["got"]["args"][0]), (&json!("run"), &json!("list")));
        assert_eq!(styles["mediaBase"], "http://127.0.0.1:1/r");
        let old = brand_reply(Err("Not found".into()), "studio");
        assert!(old["unsupported"] == true && old["error"].as_str().unwrap().contains("Update Content Desk on studio"));

        let chk = client.update_check();
        assert_eq!(chk["ok"], true, "{chk}");
        assert_eq!(chk["host"], "test-mini");
        assert_eq!(chk["current"], "0.3.0");
        assert_eq!(chk["available"], "0.4.0");

        let bad_ver = client.update_install("0.9.9");
        assert_eq!(bad_ver["ok"], false, "{bad_ver}");
        let empty_ver = client.update_install("");
        assert_eq!(empty_ver["ok"], false, "{empty_ver}");

        let inst = client.update_install("0.4.0");
        assert_eq!(inst["ok"], true, "{inst}");
        assert_eq!(inst["installed"], "0.4.0");
        assert_eq!(inst["restarting"], true);

        let stranger = RemoteClient::new(url, "wrong".into());
        assert_eq!(stranger.brand("run", &json!({}), None)["ok"], false);
        assert_eq!(stranger.update_check()["ok"], false);
        assert_eq!(stranger.update_install("0.4.0")["ok"], false);

        // Several videos at once came with 0.5: the window hears "unsupported", and works without live status.
        let ids = vec!["A".to_string(), "A/shorts/tip".to_string()];
        assert_eq!(client.overview(&ids, Some("http://127.0.0.1:1/r"))["mediaBase"], "http://127.0.0.1:1/r");
        assert_eq!(client.line("limit", None, Some(2))["unsupported"], true, "a backend without it");
        let old = newer_reply(Err("Unknown endpoint".into()), "studio");
        assert_eq!((old["ok"].clone(), old["unsupported"].clone()), (json!(false), json!(true)));
        assert_eq!(newer_reply(Err("timed out".into()), "studio")["unsupported"], Value::Null, "only a missing endpoint means old");

        // Pre-0.4 host returns 404 / Not found -> friendly guidance.
        let old = update_reply(Err("Not found".into()), "studio");
        assert_eq!(old["ok"], false);
        assert_eq!(old["unsupported"], true);
        assert!(old["error"].as_str().unwrap().contains("studio"));

        host.stop();
    }

    #[test]
    fn shorts_can_be_made_from_another_mac() {
        assert!(allowed_remote_run(&["shorts".into(), "add".into()]));
        assert!(!allowed_remote_run(&["init".into()]));
    }

    #[test]
    fn a_remote_window_cannot_run_scripts_or_name_files() {
        let run = |a: &[&str]| allowed_remote_run(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        for ok in [&["captions", "srt", "--json", "compact"][..], &["captions", "fonts"], &["shorts", "moments"], &["render", "--progress", "json", "--codec", "hevc"], &["graphic", "render", "g1", "--preview"]] {
            assert!(run(ok), "{ok:?}");
        }
        for bad in [&["sound", "make", "Media/x.mjs"][..], &["sound", "new", "x"], &["sound"], &["sound", "--x", "list", "make", "Media/x.mjs"],
            &["captions", "srt", "--out", "/tmp/x"], &["captions", "on"], &["render", "--out=/tmp/x"], &["shorts", "propose", "--file", "/tmp/x"],
            &["shorts", "add", "--project", "/tmp"]] {
            assert!(!run(bad), "{bad:?}");
        }
    }

    #[test]
    fn sound_runs_remotely_but_only_on_the_projects_own_files() {
        let run = |a: &[&str]| allowed_remote_run(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert!(run(&["sound", "list", "--json", "compact"]));
        assert!(run(&["sound", "import", "Media/My ding.wav"]));
        assert!(run(&["sound", "edit", "a", "--name=Rain, take 2..."]));
        for bad in ["/etc/passwd", "~/x.wav", "../other/x.wav", "Media/../../x.wav", "--file=/etc/passwd", "--file=../x"] {
            assert!(!run(&["sound", "import", bad]), "{bad}");
        }
        assert!(!run(&["finish"]));
    }
}
