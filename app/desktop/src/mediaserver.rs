//! Local loopback HTTP media server for the Edit step.
//!
//! Serving media over `127.0.0.1` instead of Tauri's `cdmedia://` custom URI scheme avoids AppKit main-thread
//! round trips and 8 MB buffer copies, lets WebKit's network process stream ranges natively over keep-alive TCP,
//! and exposes `Content-Range` to `fetch()` for the WebCodecs player.
//!
//! Also proxies `/r/<token>/<gen>/<encoded-remote-path>` to a configured Remote Edit host (`/v1/media/...`),
//! so the WebView's strict `127.0.0.1`-only CSP stays intact, bearer credentials never leave Rust, and WebKit's
//! cache keys are automatically isolated per remote host / reconnect generation.

use crate::mlock;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const STREAM_BUF_BYTES: usize = 64 << 10;

#[derive(Clone, Debug)]
pub struct RemoteUpstream {
    pub base_url: String,
    pub token: String,
}

pub struct MediaServer {
    base_url: String,
    remote_prefix: String,
    remote: Arc<Mutex<Option<RemoteUpstream>>>,
    remote_gen: Arc<AtomicU64>,
    #[cfg(test)]
    token: String,
}

impl MediaServer {
    /// Starts a loopback HTTP server on an ephemeral port, restricted to `allowed` roots and a per-session token.
    pub fn start(allowed: Arc<Mutex<Vec<PathBuf>>>) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let token = random_token();
        let base_url = format!("http://127.0.0.1:{port}/{token}");
        let remote_prefix = format!("http://127.0.0.1:{port}/r/{token}");
        let remote: Arc<Mutex<Option<RemoteUpstream>>> = Arc::new(Mutex::new(None));
        let remote_gen = Arc::new(AtomicU64::new(1));
        let agent = Arc::new(
            ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(5))
                .timeout_read(Duration::from_secs(60))
                .timeout_write(Duration::from_secs(30))
                .build(),
        );
        let tok = token.clone();
        let rem = remote.clone();
        let rgen = remote_gen.clone();
        std::thread::Builder::new().name("media-http".into()).spawn(move || {
            for conn in listener.incoming() {
                let Ok(stream) = conn else { continue };
                let allowed = allowed.clone();
                let tok = tok.clone();
                let rem = rem.clone();
                let rgen = rgen.clone();
                let agent = agent.clone();
                let _ = std::thread::Builder::new().name("media-conn".into()).spawn(move || {
                    handle_conn(stream, &tok, &allowed, &rem, &rgen, &agent);
                });
            }
        })?;
        Ok(MediaServer {
            base_url,
            remote_prefix,
            remote,
            remote_gen,
            #[cfg(test)]
            token,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn remote_base_url(&self) -> String {
        let gen = self.remote_gen.load(Ordering::SeqCst);
        format!("{}/{gen}", self.remote_prefix)
    }

    pub fn set_remote_upstream(&self, upstream: Option<RemoteUpstream>) {
        self.remote_gen.fetch_add(1, Ordering::SeqCst);
        *mlock(&self.remote) = upstream;
    }

    #[cfg(test)]
    fn token(&self) -> &str {
        &self.token
    }
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut f) = File::open("/dev/urandom") {
        let _ = f.read_exact(&mut bytes);
    } else {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes[..16].copy_from_slice(&nanos.to_le_bytes());
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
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
    }
}

pub fn cache_control(path: &Path) -> &'static str {
    // Proxies, graphics images and fonts are immutable or versioned via ?v=; scripts and JSON change on disk.
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("mp4") | Some("m4v") | Some("mov") | Some("jpg") | Some("jpeg") | Some("png") | Some("webp") | Some("ttf") | Some("otf") => {
            "private, max-age=3600"
        }
        _ => "no-cache",
    }
}

fn has_dot_or_unsafe_segment(encoded_rest: &str) -> bool {
    if encoded_rest.is_empty() {
        return true;
    }
    for seg in encoded_rest.split('/') {
        let Ok(dec) = urlencoding::decode(seg) else { return true };
        if dec == "." || dec == ".." || dec.contains('/') || dec.contains('\\') || dec.contains('\0') {
            return true;
        }
    }
    false
}

fn handle_conn(
    stream: TcpStream,
    token: &str,
    allowed: &Arc<Mutex<Vec<PathBuf>>>,
    remote: &Arc<Mutex<Option<RemoteUpstream>>>,
    remote_gen: &Arc<AtomicU64>,
    agent: &ureq::Agent,
) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let Ok(mut writer) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);

    loop {
        let mut req_line = String::new();
        match reader.read_line(&mut req_line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let mut parts = req_line.split_whitespace();
        let Some(method) = parts.next() else { return };
        let Some(target) = parts.next() else { return };
        let version = parts.next().unwrap_or("HTTP/1.1");
        let mut keep_alive = version.eq_ignore_ascii_case("HTTP/1.1");
        let mut range_hdr: Option<String> = None;

        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let v = v.trim();
                if k.eq_ignore_ascii_case("range") {
                    range_hdr = Some(v.to_string());
                } else if k.eq_ignore_ascii_case("connection") {
                    if v.eq_ignore_ascii_case("close") {
                        keep_alive = false;
                    } else if v.eq_ignore_ascii_case("keep-alive") {
                        keep_alive = true;
                    }
                }
            }
        }

        let conn_hdr = if keep_alive { "keep-alive" } else { "close" };
        if method == "OPTIONS" {
            let resp = format!(
                "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nConnection: {conn_hdr}\r\nContent-Length: 0\r\n\r\n"
            );
            if writer.write_all(resp.as_bytes()).is_err() || !keep_alive {
                return;
            }
            continue;
        }
        if method != "GET" && method != "HEAD" {
            if write_empty(&mut writer, "405 Method Not Allowed", conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        }

        let (path_only, query) = match target.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (target, None),
        };

        // Remote proxy route: /r/<token>/<gen>/<encoded-remote-path>
        if let Some(after_tok) = path_only
            .strip_prefix("/r/")
            .and_then(|s| s.strip_prefix(token))
            .and_then(|s| s.strip_prefix('/'))
        {
            let Some((gen_str, rest)) = after_tok.split_once('/') else {
                if write_empty(&mut writer, "400 Bad Request", conn_hdr).is_err() || !keep_alive {
                    return;
                }
                continue;
            };
            let cur_gen = remote_gen.load(Ordering::SeqCst);
            if gen_str.parse::<u64>().ok() != Some(cur_gen) {
                if write_empty(&mut writer, "409 Conflict", conn_hdr).is_err() || !keep_alive {
                    return;
                }
                continue;
            }
            if has_dot_or_unsafe_segment(rest) {
                if write_empty(&mut writer, "400 Bad Request", conn_hdr).is_err() || !keep_alive {
                    return;
                }
                continue;
            }
            let up = mlock(remote).clone();
            let Some(upstream) = up else {
                if write_empty(&mut writer, "503 Service Unavailable", conn_hdr).is_err() || !keep_alive {
                    return;
                }
                continue;
            };
            if proxy_remote(&mut writer, agent, &upstream, method, rest, query, range_hdr.as_deref(), conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        }

        // Local route: /<token>/<encoded-local-path>
        let Some(rest) = path_only.strip_prefix('/').and_then(|s| s.strip_prefix(token)).and_then(|s| s.strip_prefix('/')) else {
            if write_empty(&mut writer, "403 Forbidden", conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        };
        let decoded = urlencoding::decode(rest).map(|s| s.into_owned()).unwrap_or_default();
        let raw_path = PathBuf::from(if decoded.starts_with('/') { decoded } else { format!("/{decoded}") });
        let Ok(canon) = std::fs::canonicalize(&raw_path) else {
            if write_empty(&mut writer, "404 Not Found", conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        };
        if !mlock(allowed).iter().any(|root| canon.starts_with(root)) {
            if write_empty(&mut writer, "403 Forbidden", conn_hdr).is_err() || !keep_alive {
                return;
            }
            continue;
        }

        if serve_stream(&mut writer, &canon, method == "HEAD", range_hdr.as_deref(), conn_hdr).is_err() || !keep_alive {
            return;
        }
    }
}

fn proxy_remote(
    w: &mut TcpStream,
    agent: &ureq::Agent,
    upstream: &RemoteUpstream,
    method: &str,
    rest: &str,
    query: Option<&str>,
    range_hdr: Option<&str>,
    conn: &str,
) -> std::io::Result<()> {
    let base = upstream.base_url.trim_end_matches('/');
    let url = match query {
        Some(q) if !q.is_empty() => format!("{base}/v1/media/{rest}?{q}"),
        _ => format!("{base}/v1/media/{rest}"),
    };
    let mut req = if method == "HEAD" { agent.head(&url) } else { agent.get(&url) };
    req = req.set("Authorization", &format!("Bearer {}", upstream.token));
    if let Some(r) = range_hdr {
        req = req.set("Range", r);
    }
    let resp = match req.call() {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(_) => return write_empty(w, "502 Bad Gateway", conn),
    };
    let status = resp.status();
    let status_text = resp.status_text();
    let ctype = resp.header("Content-Type").unwrap_or("application/octet-stream");
    let cc = resp.header("Cache-Control").unwrap_or("no-cache");
    let content_range = resp.header("Content-Range").map(str::to_string);
    let content_len: Option<u64> = resp.header("Content-Length").and_then(|v| v.parse().ok());

    let mut hdr = format!(
        "HTTP/1.1 {status} {status_text}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nAccept-Ranges: bytes\r\nContent-Type: {ctype}\r\nCache-Control: {cc}\r\n"
    );
    if let Some(cr) = &content_range {
        hdr.push_str(&format!("Content-Range: {cr}\r\n"));
    }
    if let Some(len) = content_len {
        hdr.push_str(&format!("Content-Length: {len}\r\nConnection: {conn}\r\n\r\n"));
        w.write_all(hdr.as_bytes())?;
        if method == "HEAD" || len == 0 {
            return Ok(());
        }
        let mut reader = resp.into_reader();
        return copy_body(&mut reader, w, len);
    }
    // Upstream omitted Content-Length: stream until EOF and close this loopback connection.
    hdr.push_str("Connection: close\r\n\r\n");
    w.write_all(hdr.as_bytes())?;
    if method != "HEAD" {
        let mut reader = resp.into_reader();
        let mut buf = [0u8; STREAM_BUF_BYTES];
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            w.write_all(&buf[..n])?;
        }
    }
    Err(std::io::ErrorKind::ConnectionReset.into())
}

pub fn write_empty(w: &mut TcpStream, status: &str, conn: &str) -> std::io::Result<()> {
    let hdr = format!(
        "HTTP/1.1 {status}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nConnection: {conn}\r\nContent-Length: 0\r\n\r\n"
    );
    w.write_all(hdr.as_bytes())
}

pub fn parse_range(hdr: &str, len: u64) -> Option<(u64, u64)> {
    let v = hdr.strip_prefix("bytes=")?;
    let first = v.split(',').next()?.trim();
    let (a, z) = first.split_once('-')?;
    let a: u64 = if a.is_empty() { len.saturating_sub(z.parse().ok()?) } else { a.parse().ok()? };
    let z: u64 = if z.is_empty() || first.starts_with('-') { len.saturating_sub(1) } else { z.parse().ok()? };
    Some((a, z.min(len.saturating_sub(1))))
}

pub fn serve_stream(w: &mut TcpStream, path: &Path, head_only: bool, range_hdr: Option<&str>, conn: &str) -> std::io::Result<()> {
    let Ok(mut f) = File::open(path) else {
        return write_empty(w, "404 Not Found", conn);
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let ctype = content_type(path);
    let cc = cache_control(path);
    let common = format!(
        "Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nAccept-Ranges: bytes\r\nContent-Type: {ctype}\r\nCache-Control: {cc}\r\nConnection: {conn}\r\n"
    );

    let (start, want, hdr) = match range_hdr.and_then(|h| parse_range(h, len)) {
        Some((a, z)) if a <= z && a < len => {
            let want = z - a + 1;
            let hdr = format!(
                "HTTP/1.1 206 Partial Content\r\n{common}Content-Range: bytes {a}-{z}/{len}\r\nContent-Length: {want}\r\n\r\n"
            );
            (a, want, hdr)
        }
        Some(_) => {
            let hdr = format!("HTTP/1.1 416 Range Not Satisfiable\r\n{common}Content-Range: bytes */{len}\r\nContent-Length: 0\r\n\r\n");
            return w.write_all(hdr.as_bytes());
        }
        None => {
            let hdr = format!("HTTP/1.1 200 OK\r\n{common}Content-Length: {len}\r\n\r\n");
            (0, len, hdr)
        }
    };

    w.write_all(hdr.as_bytes())?;
    if head_only || want == 0 {
        return Ok(());
    }
    if start > 0 {
        f.seek(SeekFrom::Start(start))?;
    }
    copy_body(&mut f, w, want)
}

fn copy_body(f: &mut impl Read, w: &mut impl Write, mut rem: u64) -> std::io::Result<()> {
    let mut buf = [0u8; STREAM_BUF_BYTES];
    while rem > 0 {
        let take = (rem as usize).min(buf.len());
        let n = f.read(&mut buf[..take])?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        w.write_all(&buf[..n])?;
        rem -= n as u64;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncated_body_must_close_the_connection() {
        let err = copy_body(&mut &b"abc"[..], &mut Vec::new(), 4).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn loopback_server_serves_ranges_and_enforces_token() {
        let dir = std::env::temp_dir().join(format!("cd-http-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("clip.mp4");
        std::fs::write(&file, b"0123456789abcdef").unwrap();
        let canon_dir = std::fs::canonicalize(&dir).unwrap();
        let allowed = Arc::new(Mutex::new(vec![canon_dir]));
        let srv = MediaServer::start(allowed).unwrap();
        let addr = srv.base_url().strip_prefix("http://").unwrap().split('/').next().unwrap();

        let req = |path: &str, extra: &str| {
            let mut s = TcpStream::connect(addr).unwrap();
            write!(s, "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{extra}\r\n").unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        };

        let enc = urlencoding::encode(&file.display().to_string()).into_owned();
        let r_ok = req(&format!("/{}/{enc}", srv.token()), "Range: bytes=4-9\r\n");
        assert!(r_ok.starts_with("HTTP/1.1 206 Partial Content"), "{r_ok}");
        assert!(r_ok.contains("Content-Range: bytes 4-9/16"));
        assert!(r_ok.ends_with("\r\n\r\n456789"));

        let r_bad_tok = req(&format!("/wrong/{enc}"), "");
        assert!(r_bad_tok.starts_with("HTTP/1.1 403 Forbidden"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_media_proxy_injects_bearer_blocks_dot_segments_and_isolates_gen() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let up_port = upstream_listener.local_addr().unwrap().port();
        let seen_auth = Arc::new(Mutex::new(String::new()));
        let seen_auth_bg = seen_auth.clone();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = upstream_listener.accept() {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                let _ = r.read_line(&mut line);
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        if k.eq_ignore_ascii_case("authorization") {
                            *mlock(&seen_auth_bg) = v.trim().to_string();
                        }
                    }
                }
                let _ = s.write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes 2-5/10\r\nContent-Length: 4\r\nConnection: close\r\n\r\n2345",
                );
            }
        });

        let srv = MediaServer::start(Arc::new(Mutex::new(vec![]))).unwrap();
        let addr = srv.base_url().strip_prefix("http://").unwrap().split('/').next().unwrap();
        let gen1 = srv.remote_base_url();
        let path1 = gen1.strip_prefix(&format!("http://{addr}")).unwrap().to_string();

        // Without upstream configured -> 503
        let mut s0 = TcpStream::connect(addr).unwrap();
        write!(s0, "GET {path1}/Users/demo/clip.mp4 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut out0 = String::new();
        s0.read_to_string(&mut out0).unwrap();
        assert!(out0.starts_with("HTTP/1.1 503"), "{out0}");

        srv.set_remote_upstream(Some(RemoteUpstream {
            base_url: format!("http://127.0.0.1:{up_port}"),
            token: "secret-tok".into(),
        }));
        let gen2 = srv.remote_base_url();
        assert_ne!(gen1, gen2);
        let path2 = gen2.strip_prefix(&format!("http://{addr}")).unwrap().to_string();

        // Stale generation -> 409 Conflict
        let mut s_stale = TcpStream::connect(addr).unwrap();
        write!(s_stale, "GET {path1}/Users/demo/clip.mp4 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut out_stale = String::new();
        s_stale.read_to_string(&mut out_stale).unwrap();
        assert!(out_stale.starts_with("HTTP/1.1 409"), "{out_stale}");

        // Dot traversal segment rejected -> 400 Bad Request
        let mut s_dot = TcpStream::connect(addr).unwrap();
        write!(s_dot, "GET {path2}/%2e%2e/events HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut out_dot = String::new();
        s_dot.read_to_string(&mut out_dot).unwrap();
        assert!(out_dot.starts_with("HTTP/1.1 400"), "{out_dot}");

        // Valid range request -> 206 + bearer injected
        let mut s1 = TcpStream::connect(addr).unwrap();
        write!(
            s1,
            "GET {path2}/Users/demo/clip.mp4 HTTP/1.1\r\nHost: localhost\r\nRange: bytes=2-5\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut out1 = String::new();
        s1.read_to_string(&mut out1).unwrap();
        assert!(out1.starts_with("HTTP/1.1 206 Partial Content"), "{out1}");
        assert!(out1.contains("Content-Range: bytes 2-5/10"), "{out1}");
        assert!(out1.ends_with("\r\n\r\n2345"), "{out1}");
        assert_eq!(*mlock(&seen_auth), "Bearer secret-tok");
    }
}
