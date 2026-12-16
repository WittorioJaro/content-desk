//! Local loopback HTTP media server for the Edit step.
//!
//! Serving media over `127.0.0.1` instead of Tauri's `cdmedia://` custom URI scheme avoids AppKit main-thread
//! round trips and 8 MB buffer copies, lets WebKit's network process stream ranges natively over keep-alive TCP,
//! and exposes `Content-Range` to `fetch()` for the WebCodecs player.

use crate::mlock;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const STREAM_BUF_BYTES: usize = 64 << 10;

pub struct MediaServer {
    base_url: String,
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
        let tok = token.clone();
        std::thread::Builder::new().name("media-http".into()).spawn(move || {
            for conn in listener.incoming() {
                let Ok(stream) = conn else { continue };
                let allowed = allowed.clone();
                let tok = tok.clone();
                let _ = std::thread::Builder::new().name("media-conn".into()).spawn(move || {
                    handle_conn(stream, &tok, &allowed);
                });
            }
        })?;
        Ok(MediaServer {
            base_url,
            #[cfg(test)]
            token,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    #[cfg(test)]
    fn token(&self) -> &str {
        &self.token
    }
}

fn random_token() -> String {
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

fn cache_control(path: &Path) -> &'static str {
    // Proxies, graphics images and fonts are immutable or versioned via ?v=; scripts and JSON change on disk.
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("mp4") | Some("m4v") | Some("mov") | Some("jpg") | Some("jpeg") | Some("png") | Some("webp") | Some("ttf") | Some("otf") => {
            "private, max-age=3600"
        }
        _ => "no-cache",
    }
}

fn handle_conn(stream: TcpStream, token: &str, allowed: &Arc<Mutex<Vec<PathBuf>>>) {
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

        let path_only = target.split('?').next().unwrap_or(target);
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

fn write_empty(w: &mut TcpStream, status: &str, conn: &str) -> std::io::Result<()> {
    let hdr = format!(
        "HTTP/1.1 {status}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nConnection: {conn}\r\nContent-Length: 0\r\n\r\n"
    );
    w.write_all(hdr.as_bytes())
}

fn parse_range(hdr: &str, len: u64) -> Option<(u64, u64)> {
    let v = hdr.strip_prefix("bytes=")?;
    let first = v.split(',').next()?.trim();
    let (a, z) = first.split_once('-')?;
    let a: u64 = if a.is_empty() { len.saturating_sub(z.parse().ok()?) } else { a.parse().ok()? };
    let z: u64 = if z.is_empty() || first.starts_with('-') { len.saturating_sub(1) } else { z.parse().ok()? };
    Some((a, z.min(len.saturating_sub(1))))
}

fn serve_stream(w: &mut TcpStream, path: &Path, head_only: bool, range_hdr: Option<&str>, conn: &str) -> std::io::Result<()> {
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
}
