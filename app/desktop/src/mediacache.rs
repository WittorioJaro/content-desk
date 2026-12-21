//! Local disk cache and prioritized background prefetcher for Remote Editing.
//!
//! Keeps remote projects feeling like local SSD editing:
//! - **Small files (<= 32 MiB)** — `api.mjs`, fonts, transcripts, `scene.mjs`/`scene.json`, images,
//!   animation `preview.mp4`/`preview.mov`, and B-roll/screen `ov-*.mp4` — are cached whole and atomically.
//! - **Large files (> 32 MiB)** — A-roll proxies (e.g. 486 MB) — are cached in 1 MiB aligned blocks
//!   matching `mp4.js`'s `BLOCK_SIZE`, using POSIX `pread`/`pwrite` (`FileExt`) so foreground seeks
//!   and background fills share one sparse file lock-free and deduplicated per block.
//! - **Automatic cleanup**: wiped on startup, LRU-evicted above `MAX_CACHE_BYTES` (2 GiB), paused on
//!   leaving Edit, and completely deleted on disconnecting Remote Edit or quitting the app.

use crate::mediaserver::{cache_control, content_type, parse_range, serve_stream, write_empty, RemoteUpstream};
use crate::mlock;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use wd_core::doc::sha256_hex;

pub const BLOCK_SIZE: u64 = 1 << 20; // 1 MiB (matches mp4.js BLOCK_SIZE)
const SMALL_FILE_MAX: u64 = 32 << 20; // 32 MiB whole-file threshold
const MAX_CACHE_BYTES: u64 = 2 << 30; // 2 GiB soft disk budget
const STREAM_BUF_BYTES: usize = 64 << 10;
const PREFETCH_WORKERS: usize = 3;

pub type CacheProgressSink = Arc<dyn Fn(Value) + Send + Sync>;

struct BlockFetchState {
    in_flight: HashSet<usize>,
    failed: HashMap<usize, Instant>,
}

struct ChunkedFile {
    remote_rest: String,
    file_size: u64,
    content_type: String,
    cache_control: String,
    path: PathBuf,
    file: File,
    num_blocks: usize,
    ready: Vec<AtomicBool>,
    cached_bytes: AtomicU64,
    state: Mutex<BlockFetchState>,
    cond: Condvar,
}

impl ChunkedFile {
    fn create(
        path: PathBuf,
        remote_rest: String,
        file_size: u64,
        ctype: String,
        cc: String,
    ) -> std::io::Result<Arc<Self>> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&path)?;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        let num_blocks = ((file_size + BLOCK_SIZE - 1) / BLOCK_SIZE).max(1) as usize;
        let ready = (0..num_blocks).map(|_| AtomicBool::new(false)).collect();
        Ok(Arc::new(Self {
            remote_rest,
            file_size,
            content_type: ctype,
            cache_control: cc,
            path,
            file,
            num_blocks,
            ready,
            cached_bytes: AtomicU64::new(0),
            state: Mutex::new(BlockFetchState {
                in_flight: HashSet::new(),
                failed: HashMap::new(),
            }),
            cond: Condvar::new(),
        }))
    }

    fn block_range(&self, idx: usize) -> (u64, u64) {
        let start = idx as u64 * BLOCK_SIZE;
        let end = (start + BLOCK_SIZE - 1).min(self.file_size.saturating_sub(1));
        (start, end)
    }

    fn is_ready(&self, idx: usize) -> bool {
        idx < self.num_blocks && self.ready[idx].load(Ordering::Acquire)
    }

    /// Ensures block `idx` is on disk, deduplicating concurrent callers via `Condvar`.
    fn ensure_block(
        &self,
        idx: usize,
        agent: &ureq::Agent,
        upstream: &RemoteUpstream,
        total_disk_bytes: &AtomicU64,
        cancelled: Option<&AtomicBool>,
    ) -> Result<(), String> {
        if idx >= self.num_blocks {
            return Err("Block out of bounds".into());
        }
        if self.is_ready(idx) {
            return Ok(());
        }

        // Wait if another thread is already fetching this block, else claim it.
        {
            let mut st = mlock(&self.state);
            while st.in_flight.contains(&idx) {
                if cancelled.map_or(false, |c| c.load(Ordering::SeqCst)) {
                    return Err("Cancelled".into());
                }
                let (next, _) = self
                    .cond
                    .wait_timeout(st, Duration::from_millis(200))
                    .unwrap_or_else(|e| e.into_inner());
                st = next;
                if self.is_ready(idx) {
                    return Ok(());
                }
            }
            if self.is_ready(idx) {
                return Ok(());
            }
            st.in_flight.insert(idx);
        }

        let (start, end) = self.block_range(idx);
        let want = (end - start + 1) as usize;
        let fetch_res = fetch_range_with_retry(agent, upstream, &self.remote_rest, start, end, want);

        let result = match fetch_res {
            Ok(bytes) => match self.file.write_all_at(&bytes, start) {
                Ok(()) => {
                    self.ready[idx].store(true, Ordering::Release);
                    self.cached_bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                    total_disk_bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                    Ok(())
                }
                Err(e) => Err(format!("Cache write failed: {e}")),
            },
            Err(e) => Err(e),
        };

        {
            let mut st = mlock(&self.state);
            st.in_flight.remove(&idx);
            if result.is_err() {
                st.failed.insert(idx, Instant::now());
            } else {
                st.failed.remove(&idx);
            }
            self.cond.notify_all();
        }
        result
    }

    fn read_slice(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
        self.file.read_exact_at(buf, offset)
    }
}

enum CacheEntryKind {
    Whole {
        path: PathBuf,
        len: u64,
    },
    Chunked(Arc<ChunkedFile>),
}

struct CacheEntry {
    kind: CacheEntryKind,
    remote_path_decoded: String,
    project_folder: Option<String>,
    mutable: bool,
    last_used: u64,
}

pub struct RemoteMediaCache {
    root: PathBuf,
    agent: Arc<ureq::Agent>,
    entries: Mutex<HashMap<String, CacheEntry>>,
    in_flight_whole: Mutex<HashMap<String, Arc<(Mutex<bool>, Condvar)>>>,
    total_bytes: AtomicU64,
    use_tick: AtomicU64,
    fg_inflight: AtomicUsize,
    prefetch_gen: AtomicU64,
    prefetch_cancel: Mutex<Option<Arc<AtomicBool>>>,
    progress_sink: Mutex<Option<CacheProgressSink>>,
}

impl RemoteMediaCache {
    pub fn new() -> Arc<Self> {
        let root = std::env::temp_dir().join("content-desk-remote-cache");
        Self::new_at(root)
    }

    pub fn new_at(root: PathBuf) -> Arc<Self> {
        let _ = fs::remove_dir_all(&root);
        let _ = fs::create_dir_all(&root);
        let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
        let agent = Arc::new(
            ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(5))
                .timeout_read(Duration::from_secs(45))
                .timeout_write(Duration::from_secs(30))
                .max_idle_connections(32)
                .max_idle_connections_per_host(16)
                .build(),
        );
        Arc::new(Self {
            root,
            agent,
            entries: Mutex::new(HashMap::new()),
            in_flight_whole: Mutex::new(HashMap::new()),
            total_bytes: AtomicU64::new(0),
            use_tick: AtomicU64::new(1),
            fg_inflight: AtomicUsize::new(0),
            prefetch_gen: AtomicU64::new(0),
            prefetch_cancel: Mutex::new(None),
            progress_sink: Mutex::new(None),
        })
    }

    pub fn set_progress_sink(&self, sink: CacheProgressSink) {
        *mlock(&self.progress_sink) = Some(sink);
    }

    fn emit_progress(&self, val: Value) {
        if let Some(sink) = mlock(&self.progress_sink).clone() {
            sink(val);
        }
    }

    fn cache_key(upstream: &RemoteUpstream, rest: &str, query: Option<&str>) -> String {
        let rest_dec = urlencoding::decode(rest).map(|s| s.into_owned()).unwrap_or_else(|_| rest.to_string());
        let mut s = format!("{}|{}", upstream.base_url.trim_end_matches('/'), rest_dec.trim_start_matches('/'));
        if let Some(q) = query.filter(|q| !q.is_empty()) {
            let q_dec = urlencoding::decode(q).map(|s| s.into_owned()).unwrap_or_else(|_| q.to_string());
            s.push('?');
            s.push_str(&q_dec);
        }
        sha256_hex(s.as_bytes())
    }

    fn is_mutable_path(decoded: &str) -> bool {
        let lower = decoded.to_ascii_lowercase();
        lower.ends_with(".json") || lower.ends_with(".mjs") || lower.ends_with(".js") || lower.ends_with(".html") || lower.ends_with(".md")
    }

    fn touch(&self) -> u64 {
        self.use_tick.fetch_add(1, Ordering::Relaxed)
    }

    /// Cancels background prefetch workers without deleting cached files (used when leaving Edit tab).
    pub fn pause_prefetch(&self) {
        self.prefetch_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(c) = mlock(&self.prefetch_cancel).take() {
            c.store(true, Ordering::SeqCst);
        }
    }

    /// Cancels all background workers and deletes every cached file from disk.
    pub fn clear_all(&self) {
        self.pause_prefetch();
        let mut map = mlock(&self.entries);
        for (_, e) in map.drain() {
            match e.kind {
                CacheEntryKind::Whole { path, .. } => {
                    let _ = fs::remove_file(&path);
                }
                CacheEntryKind::Chunked(cf) => {
                    let _ = fs::remove_file(&cf.path);
                }
            }
        }
        drop(map);
        self.total_bytes.store(0, Ordering::Relaxed);
        let _ = fs::remove_dir_all(&self.root);
        let _ = fs::create_dir_all(&self.root);
        let _ = fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700));
        self.emit_progress(json!({ "active": false, "done": false, "cachedBytes": 0, "totalBytes": 0 }));
    }

    /// Drops cached mutable files (`.json`, `.mjs`, `.html`) under `folder` after an `edit:file` event.
    pub fn invalidate_mutable_for_folder(&self, folder: &str) {
        let mut map = mlock(&self.entries);
        let mut to_remove = Vec::new();
        for (k, e) in map.iter() {
            if e.mutable && e.remote_path_decoded.starts_with(folder) {
                to_remove.push(k.clone());
            }
        }
        for k in to_remove {
            if let Some(e) = map.remove(&k) {
                if let CacheEntryKind::Whole { path, len } = e.kind {
                    let _ = fs::remove_file(&path);
                    self.total_bytes.fetch_sub(len.min(self.total_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
                }
            }
        }
    }

    fn evict_if_needed(&self, protect_project: Option<&str>) {
        if self.total_bytes.load(Ordering::Relaxed) <= MAX_CACHE_BYTES {
            return;
        }
        let mut map = mlock(&self.entries);
        while self.total_bytes.load(Ordering::Relaxed) > MAX_CACHE_BYTES {
            // Prefer evicting entries from inactive projects first, then oldest overall.
            let victim = map
                .iter()
                .filter(|(_, e)| protect_project.map_or(true, |p| e.project_folder.as_deref() != Some(p)))
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
                .or_else(|| map.iter().min_by_key(|(_, e)| e.last_used).map(|(k, _)| k.clone()));
            let Some(k) = victim else { break };
            if let Some(e) = map.remove(&k) {
                let sz = match e.kind {
                    CacheEntryKind::Whole { path, len } => {
                        let _ = fs::remove_file(&path);
                        len
                    }
                    CacheEntryKind::Chunked(cf) => {
                        let _ = fs::remove_file(&cf.path);
                        cf.cached_bytes.load(Ordering::Relaxed)
                    }
                };
                let cur = self.total_bytes.load(Ordering::Relaxed);
                self.total_bytes.store(cur.saturating_sub(sz), Ordering::Relaxed);
            }
        }
    }

    /// Serves a remote media request through the local SSD cache.
    pub fn serve_remote(
        self: &Arc<Self>,
        w: &mut TcpStream,
        upstream: &RemoteUpstream,
        method: &str,
        rest: &str,
        query: Option<&str>,
        range_hdr: Option<&str>,
        conn: &str,
    ) -> std::io::Result<()> {
        struct FgGuard<'a>(&'a AtomicUsize);
        impl<'a> Drop for FgGuard<'a> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        self.fg_inflight.fetch_add(1, Ordering::SeqCst);
        let _fg = FgGuard(&self.fg_inflight);

        let key = Self::cache_key(upstream, rest, query);
        let decoded = urlencoding::decode(rest).map(|s| s.into_owned()).unwrap_or_default();
        let abs_decoded = if decoded.starts_with('/') { decoded } else { format!("/{decoded}") };

        // 1. Fast path: already in cache!
        if let Some(hit) = self.lookup_hit(&key) {
            return match hit {
                Hit::Whole(path) => serve_stream(w, &path, method == "HEAD", range_hdr, conn),
                Hit::Chunked(cf) => self.serve_chunked(w, &cf, upstream, method == "HEAD", range_hdr, conn),
            };
        }

        // 2. Cache miss for non-Range GET of a small file (scripts, JSON, fonts, images, transcripts):
        //    download whole file atomically once, cache it, and serve from disk.
        if method == "GET" && range_hdr.is_none() {
            match self.fetch_and_cache_whole(upstream, rest, query, &key, &abs_decoded, None, None) {
                Ok(WholeOutcome::Cached(path)) => {
                    return serve_stream(w, &path, false, None, conn);
                }
                Ok(WholeOutcome::TooLarge(cf)) => {
                    return self.serve_chunked(w, &cf, upstream, false, None, conn);
                }
                Ok(WholeOutcome::HttpStatus(code, status_text)) => {
                    return write_empty(w, &format!("{code} {status_text}"), conn);
                }
                Err(_) => return write_empty(w, "502 Bad Gateway", conn),
            }
        }

        // 3. Cache miss for HEAD or Range request (MP4/MOV videos):
        //    probe HEAD to learn exact file size and classify Whole vs Chunked!
        let head = match self.head_remote(upstream, rest, query) {
            Ok(h) => h,
            Err(HeadErr::Status(code, text)) => return write_empty(w, &format!("{code} {text}"), conn),
            Err(HeadErr::Transport) => return write_empty(w, "502 Bad Gateway", conn),
        };

        if method == "HEAD" {
            let common = format!(
                "Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nAccept-Ranges: bytes\r\nContent-Type: {}\r\nCache-Control: {}\r\nConnection: {conn}\r\n",
                head.content_type, head.cache_control
            );
            let hdr = format!("HTTP/1.1 200 OK\r\n{common}Content-Length: {}\r\n\r\n", head.len);
            return w.write_all(hdr.as_bytes());
        }

        if head.len <= SMALL_FILE_MAX {
            match self.fetch_and_cache_whole(upstream, rest, query, &key, &abs_decoded, None, None) {
                Ok(WholeOutcome::Cached(path)) => {
                    return serve_stream(w, &path, false, range_hdr, conn);
                }
                Ok(WholeOutcome::TooLarge(cf)) => {
                    return self.serve_chunked(w, &cf, upstream, false, range_hdr, conn);
                }
                Ok(WholeOutcome::HttpStatus(code, text)) => {
                    return write_empty(w, &format!("{code} {text}"), conn);
                }
                Err(_) => return write_empty(w, "502 Bad Gateway", conn),
            }
        }

        // Large file (> 32 MiB): create or get ChunkedFile and serve requested range from 1 MiB blocks!
        let cf = match self.get_or_create_chunked(&key, rest, &abs_decoded, None, head.len, head.content_type, head.cache_control) {
            Ok(c) => c,
            Err(_) => return write_empty(w, "500 Internal Server Error", conn),
        };
        self.serve_chunked(w, &cf, upstream, false, range_hdr, conn)
    }

    fn lookup_hit(&self, key: &str) -> Option<Hit> {
        let mut map = mlock(&self.entries);
        let e = map.get_mut(key)?;
        e.last_used = self.touch();
        match &e.kind {
            CacheEntryKind::Whole { path, .. } => {
                if path.exists() {
                    Some(Hit::Whole(path.clone()))
                } else {
                    map.remove(key);
                    None
                }
            }
            CacheEntryKind::Chunked(cf) => Some(Hit::Chunked(cf.clone())),
        }
    }

    fn get_or_create_chunked(
        &self,
        key: &str,
        rest: &str,
        abs_decoded: &str,
        project_folder: Option<String>,
        file_size: u64,
        ctype: String,
        cc: String,
    ) -> std::io::Result<Arc<ChunkedFile>> {
        let mut map = mlock(&self.entries);
        if let Some(e) = map.get_mut(key) {
            e.last_used = self.touch();
            if let CacheEntryKind::Chunked(cf) = &e.kind {
                if cf.file_size == file_size {
                    return Ok(cf.clone());
                }
            }
        }
        let path = self.root.join(format!("{key}.chunks"));
        let cf = ChunkedFile::create(path, rest.to_string(), file_size, ctype, cc)?;
        map.insert(
            key.to_string(),
            CacheEntry {
                kind: CacheEntryKind::Chunked(cf.clone()),
                remote_path_decoded: abs_decoded.to_string(),
                project_folder,
                mutable: false,
                last_used: self.touch(),
            },
        );
        Ok(cf)
    }

    fn serve_chunked(
        self: &Arc<Self>,
        w: &mut TcpStream,
        cf: &Arc<ChunkedFile>,
        upstream: &RemoteUpstream,
        head_only: bool,
        range_hdr: Option<&str>,
        conn: &str,
    ) -> std::io::Result<()> {
        let len = cf.file_size;
        let common = format!(
            "Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nAccept-Ranges: bytes\r\nContent-Type: {}\r\nCache-Control: {}\r\nConnection: {conn}\r\n",
            cf.content_type, cf.cache_control
        );
        let (start, end, hdr) = match range_hdr.and_then(|h| parse_range(h, len)) {
            Some((a, z)) if a <= z && a < len => {
                let want = z - a + 1;
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\n{common}Content-Range: bytes {a}-{z}/{len}\r\nContent-Length: {want}\r\n\r\n"
                );
                (a, z, hdr)
            }
            Some(_) => {
                let hdr = format!("HTTP/1.1 416 Range Not Satisfiable\r\n{common}Content-Range: bytes */{len}\r\nContent-Length: 0\r\n\r\n");
                return w.write_all(hdr.as_bytes());
            }
            None => {
                let hdr = format!("HTTP/1.1 200 OK\r\n{common}Content-Length: {len}\r\n\r\n");
                (0, len.saturating_sub(1), hdr)
            }
        };

        if head_only || len == 0 {
            return w.write_all(hdr.as_bytes());
        }

        let b0 = (start / BLOCK_SIZE) as usize;
        let b1 = (end / BLOCK_SIZE) as usize;

        // Ensure the very first block BEFORE writing HTTP 206 headers so an upstream error cleanly returns 502!
        if cf.ensure_block(b0, &self.agent, upstream, &self.total_bytes, None).is_err() {
            return write_empty(w, "502 Bad Gateway", conn);
        }

        // Kick 2-block lookahead asynchronously right behind the playhead!
        for next_b in (b1 + 1)..=(b1 + 2).min(cf.num_blocks.saturating_sub(1)) {
            if !cf.is_ready(next_b) {
                let cf_bg = cf.clone();
                let agent_bg = self.agent.clone();
                let up_bg = upstream.clone();
                let me = self.clone();
                let _ = std::thread::Builder::new().name("media-lookahead".into()).spawn(move || {
                    let _ = cf_bg.ensure_block(next_b, &agent_bg, &up_bg, &me.total_bytes, None);
                });
            }
        }

        w.write_all(hdr.as_bytes())?;
        let mut pos = start;
        let mut buf = [0u8; STREAM_BUF_BYTES];
        for b in b0..=b1 {
            if b > b0 && cf.ensure_block(b, &self.agent, upstream, &self.total_bytes, None).is_err() {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            let block_end = ((b as u64 + 1) * BLOCK_SIZE - 1).min(end);
            while pos <= block_end {
                let take = ((block_end - pos + 1) as usize).min(buf.len());
                cf.read_slice(pos, &mut buf[..take])?;
                w.write_all(&buf[..take])?;
                pos += take as u64;
            }
        }
        Ok(())
    }

    fn head_remote(&self, upstream: &RemoteUpstream, rest: &str, query: Option<&str>) -> Result<HeadMeta, HeadErr> {
        let base = upstream.base_url.trim_end_matches('/');
        let url = match query {
            Some(q) if !q.is_empty() => format!("{base}/v1/media/{rest}?{q}"),
            _ => format!("{base}/v1/media/{rest}"),
        };
        let mut last_err = HeadErr::Transport;
        for attempt in 0..2 {
            let resp = self
                .agent
                .head(&url)
                .set("Authorization", &format!("Bearer {}", upstream.token))
                .call();
            match resp {
                Ok(r) => {
                    let len = r.header("Content-Length").and_then(|v| v.parse::<u64>().ok()).ok_or(HeadErr::Transport)?;
                    let ctype = r.header("Content-Type").unwrap_or("application/octet-stream").to_string();
                    let cc = r.header("Cache-Control").unwrap_or("private, max-age=3600").to_string();
                    return Ok(HeadMeta { len, content_type: ctype, cache_control: cc });
                }
                Err(ureq::Error::Status(code, r)) => {
                    return Err(HeadErr::Status(code, r.status_text().to_string()));
                }
                Err(_) => {
                    last_err = HeadErr::Transport;
                    if attempt == 0 {
                        std::thread::sleep(Duration::from_millis(200));
                    }
                }
            }
        }
        Err(last_err)
    }

    fn fetch_and_cache_whole(
        &self,
        upstream: &RemoteUpstream,
        rest: &str,
        query: Option<&str>,
        key: &str,
        abs_decoded: &str,
        project_folder: Option<String>,
        cancelled: Option<&AtomicBool>,
    ) -> Result<WholeOutcome, String> {
        // Deduplicate concurrent whole-file downloads of the exact same key!
        let waiter = {
            let mut inflight = mlock(&self.in_flight_whole);
            if let Some(pair) = inflight.get(key) {
                Some(pair.clone())
            } else {
                inflight.insert(key.to_string(), Arc::new((Mutex::new(false), Condvar::new())));
                None
            }
        };
        if let Some(pair) = waiter {
            let (lock, cv) = &*pair;
            let mut done = mlock(lock);
            while !*done {
                if cancelled.map_or(false, |c| c.load(Ordering::SeqCst)) {
                    return Err("Cancelled".into());
                }
                let (next, _) = cv.wait_timeout(done, Duration::from_millis(200)).unwrap_or_else(|e| e.into_inner());
                done = next;
            }
            if let Some(Hit::Whole(p)) = self.lookup_hit(key) {
                return Ok(WholeOutcome::Cached(p));
            }
            if let Some(Hit::Chunked(cf)) = self.lookup_hit(key) {
                return Ok(WholeOutcome::TooLarge(cf));
            }
        }

        struct WholeGuard<'a>(&'a RemoteMediaCache, String);
        impl<'a> Drop for WholeGuard<'a> {
            fn drop(&mut self) {
                if let Some(pair) = mlock(&self.0.in_flight_whole).remove(&self.1) {
                    let (lock, cv) = &*pair;
                    *mlock(lock) = true;
                    cv.notify_all();
                }
            }
        }
        let _guard = WholeGuard(self, key.to_string());

        let base = upstream.base_url.trim_end_matches('/');
        let url = match query {
            Some(q) if !q.is_empty() => format!("{base}/v1/media/{rest}?{q}"),
            _ => format!("{base}/v1/media/{rest}"),
        };

        let mut resp_opt = None;
        for attempt in 0..2 {
            if cancelled.map_or(false, |c| c.load(Ordering::SeqCst)) {
                return Err("Cancelled".into());
            }
            match self
                .agent
                .get(&url)
                .set("Authorization", &format!("Bearer {}", upstream.token))
                .call()
            {
                Ok(r) => {
                    resp_opt = Some(r);
                    break;
                }
                Err(ureq::Error::Status(code, r)) => {
                    return Ok(WholeOutcome::HttpStatus(code, r.status_text().to_string()));
                }
                Err(_) => {
                    if attempt == 0 {
                        std::thread::sleep(Duration::from_millis(200));
                    }
                }
            }
        }
        let resp = resp_opt.ok_or_else(|| "Upstream transport error".to_string())?;
        let content_len = resp.header("Content-Length").and_then(|v| v.parse::<u64>().ok());
        let ctype = resp
            .header("Content-Type")
            .map(str::to_string)
            .unwrap_or_else(|| content_type(Path::new(abs_decoded)).to_string());
        let cc = resp
            .header("Cache-Control")
            .map(str::to_string)
            .unwrap_or_else(|| cache_control(Path::new(abs_decoded)).to_string());

        if let Some(len) = content_len {
            if len > SMALL_FILE_MAX {
                drop(resp);
                let cf = self
                    .get_or_create_chunked(key, rest, abs_decoded, project_folder, len, ctype, cc)
                    .map_err(|e| e.to_string())?;
                return Ok(WholeOutcome::TooLarge(cf));
            }
        }

        // Preserve file extension so `serve_stream` infers the exact same Content-Type & Cache-Control!
        let ext = Path::new(abs_decoded)
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| e.len() <= 8 && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or("bin");
        let dest = self.root.join(format!("{key}.{ext}"));
        let mut tmp = tempfile::Builder::new()
            .prefix(".dl-")
            .suffix(".part")
            .tempfile_in(&self.root)
            .map_err(|e| e.to_string())?;
        let mut reader = resp.into_reader();
        let mut copied: u64 = 0;
        let mut buf = [0u8; STREAM_BUF_BYTES];
        loop {
            if cancelled.map_or(false, |c| c.load(Ordering::SeqCst)) {
                return Err("Cancelled".into());
            }
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            tmp.as_file_mut().write_all(&buf[..n]).map_err(|e| e.to_string())?;
            copied += n as u64;
            if copied > SMALL_FILE_MAX {
                return Err("File exceeded small-file cache cap".into());
            }
        }
        if let Some(want) = content_len {
            if copied != want {
                return Err(format!("Incomplete download ({copied}/{want})"));
            }
        }
        let _ = tmp.as_file().set_permissions(fs::Permissions::from_mode(0o600));
        tmp.persist(&dest).map_err(|e| e.error.to_string())?;

        self.total_bytes.fetch_add(copied, Ordering::Relaxed);
        mlock(&self.entries).insert(
            key.to_string(),
            CacheEntry {
                kind: CacheEntryKind::Whole { path: dest.clone(), len: copied },
                remote_path_decoded: abs_decoded.to_string(),
                project_folder: project_folder.clone(),
                mutable: Self::is_mutable_path(abs_decoded),
                last_used: self.touch(),
            },
        );
        self.evict_if_needed(project_folder.as_deref());
        Ok(WholeOutcome::Cached(dest))
    }

    /// Prioritized background prefetcher for a remotely opened project:
    /// 1) `api.mjs`, fonts, transcripts, `scene.mjs` + `scene.json` + scene images
    /// 2) All overlay `preview.mp4`/`preview.mov`/`ov-*.mp4` files
    /// 3) All A-roll proxy files in 1 MiB blocks (yielding whenever foreground requests are active)
    pub fn prefetch_project(self: &Arc<Self>, upstream: RemoteUpstream, state: &Value) {
        let Some(folder) = state["folder"].as_str().filter(|s| !s.is_empty()).map(String::from) else {
            return;
        };
        let gen = self.prefetch_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let cancel = Arc::new(AtomicBool::new(false));
        if let Some(old) = mlock(&self.prefetch_cancel).replace(cancel.clone()) {
            old.store(true, Ordering::SeqCst);
        }

        let plan = build_prefetch_plan(&folder, state);
        if plan.tier1.is_empty() && plan.tier2.is_empty() && plan.proxies.is_empty() {
            return;
        }

        let me = self.clone();
        let _ = std::thread::Builder::new()
            .name("remote-prefetch".into())
            .spawn(move || {
                me.run_prefetch(gen, cancel, upstream, folder, plan);
            });
    }

    fn run_prefetch(
        self: &Arc<Self>,
        gen: u64,
        cancel: Arc<AtomicBool>,
        upstream: RemoteUpstream,
        folder: String,
        plan: PrefetchPlan,
    ) {
        let is_alive = || !cancel.load(Ordering::SeqCst) && self.prefetch_gen.load(Ordering::SeqCst) == gen;
        let overlays_total = plan.tier2.len();
        let overlays_done = Arc::new(AtomicUsize::new(0));
        let cached_bytes = Arc::new(AtomicU64::new(0));
        let total_bytes = Arc::new(AtomicU64::new(0));

        let emit = |me: &Self, done: bool| {
            me.emit_progress(json!({
                "active": true,
                "folder": folder,
                "done": done,
                "overlaysReady": overlays_done.load(Ordering::Relaxed),
                "overlaysTotal": overlays_total,
                "cachedBytes": cached_bytes.load(Ordering::Relaxed),
                "totalBytes": total_bytes.load(Ordering::Relaxed),
            }));
        };
        emit(self, false);

        // Tier 1: tiny critical files (api.mjs, fonts, transcripts, scene.mjs, scene.json)
        let extra_images: Arc<Mutex<Vec<PrefetchItem>>> = Arc::new(Mutex::new(Vec::new()));
        self.prefetch_whole_batch(&plan.tier1, &upstream, &folder, &cancel, gen, |item, path| {
            // If this is a scene.json, also discover any `props.image` to prefetch immediately!
            if item.abs_path.ends_with("/scene.json") {
                if let Ok(text) = fs::read_to_string(path) {
                    if let Ok(v) = serde_json::from_str::<Value>(&text) {
                        if let Some(img) = v["props"]["image"].as_str().filter(|s| !s.is_empty()) {
                            let img_abs = if img.starts_with('/') {
                                img.to_string()
                            } else {
                                let dir = item.abs_path.rsplit_once('/').map(|(d, _)| d).unwrap_or(&folder);
                                format!("{dir}/{img}")
                            };
                            mlock(&extra_images).push(PrefetchItem { abs_path: img_abs, query: None });
                        }
                    }
                }
            }
        });
        if !is_alive() {
            return;
        }
        let imgs = std::mem::take(&mut *mlock(&extra_images));
        if !imgs.is_empty() {
            self.prefetch_whole_batch(&imgs, &upstream, &folder, &cancel, gen, |_, _| {});
        }
        if !is_alive() {
            return;
        }

        // Tier 2: all overlay preview videos (typically 15-30 MB total — makes animations instant!)
        self.prefetch_whole_batch(&plan.tier2, &upstream, &folder, &cancel, gen, |_, path| {
            if let Ok(m) = fs::metadata(path) {
                cached_bytes.fetch_add(m.len(), Ordering::Relaxed);
                total_bytes.fetch_add(m.len(), Ordering::Relaxed);
            }
            overlays_done.fetch_add(1, Ordering::Relaxed);
        });
        if !is_alive() {
            return;
        }
        emit(self, false);

        // Tier 3: large A-roll proxies (chunked 1 MiB blocks, yielding to foreground playback/scrubs!)
        let mut chunked_list: Vec<Arc<ChunkedFile>> = Vec::new();
        for item in &plan.proxies {
            if !is_alive() {
                return;
            }
            let rest = encode_remote_path(&item.abs_path);
            let key = Self::cache_key(&upstream, &rest, item.query.as_deref());
            if let Some(Hit::Chunked(cf)) = self.lookup_hit(&key) {
                total_bytes.fetch_add(cf.file_size, Ordering::Relaxed);
                cached_bytes.fetch_add(cf.cached_bytes.load(Ordering::Relaxed), Ordering::Relaxed);
                chunked_list.push(cf);
                continue;
            }
            if let Some(Hit::Whole(p)) = self.lookup_hit(&key) {
                if let Ok(m) = fs::metadata(&p) {
                    total_bytes.fetch_add(m.len(), Ordering::Relaxed);
                    cached_bytes.fetch_add(m.len(), Ordering::Relaxed);
                }
                continue;
            }
            let Ok(head) = self.head_remote(&upstream, &rest, item.query.as_deref()) else {
                continue;
            };
            total_bytes.fetch_add(head.len, Ordering::Relaxed);
            if head.len <= SMALL_FILE_MAX {
                if let Ok(WholeOutcome::Cached(_)) = self.fetch_and_cache_whole(
                    &upstream,
                    &rest,
                    item.query.as_deref(),
                    &key,
                    &item.abs_path,
                    Some(folder.clone()),
                    Some(&cancel),
                ) {
                    cached_bytes.fetch_add(head.len, Ordering::Relaxed);
                }
            } else if let Ok(cf) = self.get_or_create_chunked(
                &key,
                &rest,
                &item.abs_path,
                Some(folder.clone()),
                head.len,
                head.content_type,
                head.cache_control,
            ) {
                chunked_list.push(cf);
            }
        }

        let mut last_emit = Instant::now();
        for cf in chunked_list {
            for b in 0..cf.num_blocks {
                if !is_alive() {
                    return;
                }
                // Yield politely while foreground scrubbing or playback is fetching!
                while self.fg_inflight.load(Ordering::SeqCst) > 0 && is_alive() {
                    std::thread::sleep(Duration::from_millis(60));
                }
                if !is_alive() {
                    return;
                }
                let was_ready = cf.is_ready(b);
                if !was_ready {
                    let _ = cf.ensure_block(b, &self.agent, &upstream, &self.total_bytes, Some(&cancel));
                    if cf.is_ready(b) {
                        let (s, e) = cf.block_range(b);
                        cached_bytes.fetch_add(e - s + 1, Ordering::Relaxed);
                    }
                }
                if last_emit.elapsed() >= Duration::from_millis(400) {
                    emit(self, false);
                    last_emit = Instant::now();
                }
            }
        }

        if is_alive() {
            emit(self, true);
        }
    }

    fn prefetch_whole_batch<F>(
        self: &Arc<Self>,
        items: &[PrefetchItem],
        upstream: &RemoteUpstream,
        folder: &str,
        cancel: &Arc<AtomicBool>,
        gen: u64,
        on_done: F,
    ) where
        F: Fn(&PrefetchItem, &Path) + Send + Sync,
    {
        if items.is_empty() {
            return;
        }
        let idx = AtomicUsize::new(0);
        let on_done = &on_done;
        let workers = PREFETCH_WORKERS.min(items.len());
        std::thread::scope(|s| {
            for _ in 0..workers {
                let idx = &idx;
                let me = self.clone();
                let cancel = cancel.clone();
                let upstream = upstream.clone();
                s.spawn(move || loop {
                    if cancel.load(Ordering::SeqCst) || me.prefetch_gen.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    let i = idx.fetch_add(1, Ordering::SeqCst);
                    if i >= items.len() {
                        return;
                    }
                    let item = &items[i];
                    let rest = encode_remote_path(&item.abs_path);
                    let key = Self::cache_key(&upstream, &rest, item.query.as_deref());
                    if let Some(Hit::Whole(p)) = me.lookup_hit(&key) {
                        on_done(item, &p);
                        continue;
                    }
                    if let Ok(WholeOutcome::Cached(p)) = me.fetch_and_cache_whole(
                        &upstream,
                        &rest,
                        item.query.as_deref(),
                        &key,
                        &item.abs_path,
                        Some(folder.to_string()),
                        Some(&cancel),
                    ) {
                        on_done(item, &p);
                    }
                });
            }
        });
    }
}

enum Hit {
    Whole(PathBuf),
    Chunked(Arc<ChunkedFile>),
}

enum WholeOutcome {
    Cached(PathBuf),
    TooLarge(Arc<ChunkedFile>),
    HttpStatus(u16, String),
}

struct HeadMeta {
    len: u64,
    content_type: String,
    cache_control: String,
}

enum HeadErr {
    Status(u16, String),
    Transport,
}

struct PrefetchItem {
    abs_path: String,
    query: Option<String>,
}

struct PrefetchPlan {
    tier1: Vec<PrefetchItem>,
    tier2: Vec<PrefetchItem>,
    proxies: Vec<PrefetchItem>,
}

fn encode_remote_path(abs_path: &str) -> String {
    abs_path
        .trim_start_matches('/')
        .split('/')
        .map(|seg| urlencoding::encode(seg).into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn abs_in(folder: &str, p: &str) -> String {
    if p.starts_with('/') {
        p.to_string()
    } else {
        format!("{}/{p}", folder.trim_end_matches('/'))
    }
}

fn build_prefetch_plan(folder: &str, state: &Value) -> PrefetchPlan {
    let mut tier1 = Vec::new();
    let mut tier2 = Vec::new();
    let mut proxies = Vec::new();
    let mut seen = HashSet::new();

    let mut push = |list: &mut Vec<PrefetchItem>, abs_path: String, query: Option<String>| {
        let dedup = format!("{abs_path}|{}", query.as_deref().unwrap_or(""));
        if seen.insert(dedup) {
            list.push(PrefetchItem { abs_path, query });
        }
    };

    // Toolkit scene API + brand fonts
    if let Some(ed) = state["toolkit"]["editor"].as_str().filter(|s| !s.is_empty()) {
        push(&mut tier1, format!("{}/lib/scene/api.mjs", ed.trim_end_matches('/')), None);
    }
    if let Some(fonts) = state["toolkit"]["fonts"].as_str().filter(|s| !s.is_empty()) {
        let fbase = fonts.trim_end_matches('/');
        for font in [
            "Rubik-400.ttf",
            "Rubik-500.ttf",
            "Rubik-600.ttf",
            "Rubik-700.ttf",
            "Rubik-800.ttf",
            "Rubik-Italic-500.ttf",
            "Rubik-Italic-600.ttf",
            "Rubik-Italic-700.ttf",
            "FiraMono-400.ttf",
            "FiraMono-500.ttf",
        ] {
            push(&mut tier1, format!("{fbase}/{font}"), None);
        }
    }

    let edit = &state["edit"];
    let mtimes = &state["assetMtimes"];
    if let Some(srcs) = edit["sources"].as_object() {
        for (src_id, info) in srcs {
            push(&mut tier1, abs_in(folder, &format!("Edit/transcripts/{src_id}.json")), None);
            if let Some(proxy) = info["proxy"].as_str().filter(|s| !s.is_empty()) {
                push(&mut proxies, abs_in(folder, proxy), None);
            }
        }
    }

    if let Some(overlays) = edit["overlays"].as_array() {
        for o in overlays {
            let stamp = overlay_stamp(o, mtimes);
            let q = if stamp.is_empty() { None } else { Some(format!("v={}", urlencoding::encode(&stamp))) };
            if let Some(scene) = o["scene"].as_str().filter(|s| !s.is_empty() && !s.ends_with(".html")) {
                let s_abs = abs_in(folder, scene);
                let dir = s_abs.rsplit_once('/').map(|(d, _)| d).unwrap_or(folder);
                push(&mut tier1, s_abs.clone(), q.clone());
                push(&mut tier1, format!("{dir}/scene.json"), q.clone());
                if let Some(img) = o["props"]["image"].as_str().filter(|s| !s.is_empty() && !s.starts_with("http")) {
                    push(&mut tier1, abs_in(dir, img), None);
                }
            }
            if let Some(prev) = o["preview"].as_str().filter(|s| !s.is_empty()).or_else(|| o["file"].as_str().filter(|s| !s.is_empty())) {
                let pq = if !stamp.is_empty() {
                    q.clone()
                } else if let Some(p) = o["preview"].as_str().filter(|s| !s.is_empty()) {
                    Some(format!("v={}", urlencoding::encode(p)))
                } else {
                    None
                };
                push(&mut tier2, abs_in(folder, prev), pq);
            }
        }
    }

    PrefetchPlan { tier1, tier2, proxies }
}

fn overlay_stamp(o: &Value, mtimes: &Value) -> String {
    let scene = o["scene"].as_str().unwrap_or("");
    let scene_cfg = if !scene.is_empty() {
        scene.rsplit_once('/').map(|(d, _)| format!("{d}/scene.json")).unwrap_or_default()
    } else {
        String::new()
    };
    let mt = |k: &str| {
        if k.is_empty() {
            String::new()
        } else {
            match &mtimes[k] {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => String::new(),
            }
        }
    };
    let rendered = match &o["rendered"] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    };
    [
        o["renderedAt"].as_str().unwrap_or("").to_string(),
        rendered,
        mt(scene),
        mt(&scene_cfg),
        mt(o["preview"].as_str().unwrap_or("")),
        mt(o["file"].as_str().unwrap_or("")),
    ]
    .join("|")
}

fn fetch_range_with_retry(
    agent: &ureq::Agent,
    upstream: &RemoteUpstream,
    rest: &str,
    start: u64,
    end: u64,
    want: usize,
) -> Result<Vec<u8>, String> {
    let base = upstream.base_url.trim_end_matches('/');
    let url = format!("{base}/v1/media/{rest}");
    let range = format!("bytes={start}-{end}");
    let mut last_err = String::new();
    for attempt in 0..2 {
        let resp = agent
            .get(&url)
            .set("Authorization", &format!("Bearer {}", upstream.token))
            .set("Range", &range)
            .call();
        match resp {
            Ok(r) if r.status() == 206 || r.status() == 200 => {
                let mut buf = Vec::with_capacity(want);
                let reader = r.into_reader();
                match reader.take(want as u64).read_to_end(&mut buf) {
                    Ok(n) if n == want => return Ok(buf),
                    Ok(n) => last_err = format!("Short range read ({n}/{want})"),
                    Err(e) => last_err = format!("Range read failed: {e}"),
                }
            }
            Ok(r) => last_err = format!("Unexpected HTTP {}", r.status()),
            Err(ureq::Error::Status(code, _)) => return Err(format!("HTTP {code}")),
            Err(e) => last_err = e.to_string(),
        }
        if attempt == 0 {
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    #[test]
    fn whole_file_cache_serves_second_request_from_disk_without_hitting_upstream() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = b"hello remote cache world";
        std::thread::spawn(move || {
            for conn in listener.incoming().flatten() {
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let mut s = conn;
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                let _ = r.read_line(&mut line);
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
                        break;
                    }
                }
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(hdr.as_bytes());
                let _ = s.write_all(body);
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let cache = RemoteMediaCache::new_at(tmp.path().join("cache"));
        let upstream = RemoteUpstream {
            base_url: format!("http://127.0.0.1:{port}"),
            token: "tok".into(),
        };

        let do_req = || {
            let local_l = TcpListener::bind("127.0.0.1:0").unwrap();
            let lp = local_l.local_addr().unwrap().port();
            let cache_c = cache.clone();
            let up_c = upstream.clone();
            let t = std::thread::spawn(move || {
                let (mut sock, _) = local_l.accept().unwrap();
                cache_c.serve_remote(&mut sock, &up_c, "GET", "Users/demo/scene.json", None, None, "close").unwrap();
            });
            let mut client = TcpStream::connect(("127.0.0.1", lp)).unwrap();
            let mut out = String::new();
            client.read_to_string(&mut out).unwrap();
            t.join().unwrap();
            out
        };

        let r1 = do_req();
        assert!(r1.ends_with("\r\n\r\nhello remote cache world"), "{r1}");
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let r2 = do_req();
        assert!(r2.ends_with("\r\n\r\nhello remote cache world"), "{r2}");
        assert_eq!(hits.load(Ordering::SeqCst), 1, "second request must hit local SSD cache");

        // Invalidate mutable JSON files under /Users/demo -> next request refetches
        cache.invalidate_mutable_for_folder("/Users/demo");
        let r3 = do_req();
        assert!(r3.ends_with("\r\n\r\nhello remote cache world"), "{r3}");
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // clear_all wipes disk cache
        cache.clear_all();
        assert_eq!(fs::read_dir(tmp.path().join("cache")).unwrap().count(), 0);
    }

    #[test]
    fn chunked_file_caches_1mb_blocks_and_serves_ranges_across_boundaries() {
        let data: Vec<u8> = (0..(BLOCK_SIZE as usize + 50_000)).map(|i| (i % 251) as u8).collect();
        let data_arc = Arc::new(data.clone());
        let range_hits = Arc::new(AtomicUsize::new(0));
        let rh_bg = range_hits.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for conn in listener.incoming().flatten() {
                let mut s = conn;
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut req_line = String::new();
                if r.read_line(&mut req_line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut range_hdr = None;
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        if k.eq_ignore_ascii_case("range") {
                            range_hdr = Some(v.trim().to_string());
                        }
                    }
                }
                rh_bg.fetch_add(1, Ordering::SeqCst);
                let (a, z) = parse_range(range_hdr.as_deref().unwrap(), data_arc.len() as u64).unwrap();
                let slice = &data_arc[a as usize..=z as usize];
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes {a}-{z}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    data_arc.len(),
                    slice.len()
                );
                let _ = s.write_all(hdr.as_bytes());
                let _ = s.write_all(slice);
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let cache = RemoteMediaCache::new_at(tmp.path().join("cache"));
        let upstream = RemoteUpstream {
            base_url: format!("http://127.0.0.1:{port}"),
            token: "tok".into(),
        };
        let cf = cache
            .get_or_create_chunked(
                "k1",
                "Users/demo/proxy.mp4",
                "/Users/demo/proxy.mp4",
                None,
                data.len() as u64,
                "video/mp4".into(),
                "private, max-age=3600".into(),
            )
            .unwrap();

        // Request spanning the 1 MiB block boundary (last 100 bytes of block 0 + first 100 bytes of block 1)
        let start = BLOCK_SIZE - 100;
        let end = BLOCK_SIZE + 99;
        let do_range = || {
            let local_l = TcpListener::bind("127.0.0.1:0").unwrap();
            let lp = local_l.local_addr().unwrap().port();
            let cache_c = cache.clone();
            let cf_c = cf.clone();
            let up_c = upstream.clone();
            let t = std::thread::spawn(move || {
                let (mut sock, _) = local_l.accept().unwrap();
                cache_c
                    .serve_chunked(&mut sock, &cf_c, &up_c, false, Some(&format!("bytes={start}-{end}")), "close")
                    .unwrap();
            });
            let mut client = TcpStream::connect(("127.0.0.1", lp)).unwrap();
            let mut out = Vec::new();
            client.read_to_end(&mut out).unwrap();
            t.join().unwrap();
            let split = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            out[split + 4..].to_vec()
        };

        let got1 = do_range();
        assert_eq!(got1, &data[start as usize..=end as usize]);
        assert_eq!(range_hits.load(Ordering::SeqCst), 2, "fetches block 0 and block 1 once");

        let got2 = do_range();
        assert_eq!(got2, &data[start as usize..=end as usize]);
        assert_eq!(range_hits.load(Ordering::SeqCst), 2, "second read hits local SSD with zero upstream calls");
    }
}
