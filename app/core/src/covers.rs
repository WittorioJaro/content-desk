//! Smart covers (port of the original JavaScript `smartcovers.js`).
//!
//! Once a piece has a title and a few sentences, the user's own Codex CLI generates three cover images
//! for it in the background, using Codex's built-in image generation. Three runs go in parallel, one
//! per art direction, and each image appears in the app as soon as it's ready.
//!
//! What leaves the Mac: only the title and the opening (~180 words) of the piece, sent by the Codex
//! CLI, and only while "Smart covers" is on. Settings stay local in covers.json; chosen covers and
//! completed suggestions sync across Macs via state.json + /v1/blobs/<sha256>.

use crate::doc;
use crate::model::{self, *};
use crate::store::write_atomic;
use anyhow::{anyhow, bail, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime};

pub const MAX_COVER_BYTES: usize = 20 << 20;
pub const MIN_WORDS: i64 = 60;
pub const REGEN_WORDS: i64 = 200;
pub const EXCERPT_WORDS: usize = 180;
pub const MAX_AUTO_RUNS: i64 = 4;
pub const TIMEOUT: Duration = Duration::from_secs(4 * 60);

pub struct Direction {
    pub name: &'static str,
    pub style: &'static str,
}

pub const DIRECTIONS: [Direction; 3] = [
    Direction { name: "Bold", style: "Bold geometric: flat shapes and color fields, Swiss-poster feel." },
    Direction { name: "Atmosphere", style: "Atmospheric scene: soft light, depth and haze, cinematic calm." },
    Direction { name: "Object", style: "Symbolic object close-up: tactile, hand-crafted materials, soft studio lighting." },
];

pub const YOUTUBE_DIRECTIONS: [Direction; 3] = [
    Direction { name: "Hook", style: "High-contrast hero shot: one unmistakable central subject in dramatic studio or rim lighting, clean background separation, bold color contrast that pops at small YouTube feed sizes." },
    Direction { name: "Story", style: "Cinematic curiosity frame: an intriguing scene or visual contrast that tells a story at a glance, strong rule-of-thirds composition, rich depth and atmosphere." },
    Direction { name: "Graphic", style: "Bold creator graphic: striking minimalist composition with vivid color blocking and an iconic visual metaphor, crisp poster-level punch." },
];

pub fn directions_for(mode: Mode) -> &'static [Direction; 3] {
    if mode.is_yt() { &YOUTUBE_DIRECTIONS } else { &DIRECTIONS }
}

fn search_dirs() -> Vec<PathBuf> {
    let h = crate::store::home();
    vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        h.join(".local/bin"),
        h.join(".npm-global/bin"),
        PathBuf::from("/usr/bin"),
    ]
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

pub fn find_codex() -> Option<PathBuf> {
    if let Ok(b) = std::env::var("WD_CODEX_BIN") {
        if !b.is_empty() {
            return Some(PathBuf::from(b));
        }
    }
    let path = std::env::var("PATH").unwrap_or_default();
    for dir in path.split(':').filter(|d| !d.is_empty()).map(PathBuf::from).chain(search_dirs()) {
        let p = dir.join("codex");
        if is_executable(&p) {
            return Some(p);
        }
    }
    None
}

pub fn codex_home() -> PathBuf {
    std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| crate::store::home().join(".codex"))
}

pub fn excerpt_of(body: &str, n: usize) -> String {
    let text = doc::plain_text(body);
    let words: Vec<&str> = crate::jsstr::trim(&text).split_whitespace().collect();
    let mut s = words.iter().take(n).copied().collect::<Vec<_>>().join(" ");
    if words.len() > n {
        s.push_str(" …");
    }
    s
}

pub fn prompt_for(title: &str, excerpt: &str, d: &Direction, mode: Mode) -> String {
    if mode.is_yt() {
        return format!("Use your built-in image_gen tool to create ONE YouTube video thumbnail concept, then reply with only the absolute path of the generated file. Generate exactly one image; don't read files or run other commands.

Format: widescreen 16:9 YouTube thumbnail (1920x1080 or 1536x864 if you can choose the size; otherwise an exact 16:9 landscape image, with the key focal point comfortably inside the 16:9 frame).
No watermarks, no YouTube UI chrome, no cluttered or tiny text (prefer purely visual storytelling; at most 2–3 bold, crisp words only if they clearly elevate the concept).
Style: scroll-stopping YouTube thumbnail concept. {} High contrast, instantly readable silhouette and focal point at small feed sizes, vivid intentional color grading.
Subject: a compelling visual hook for what this YouTube video is about.

Video title: {title}
Video script / notes:
{excerpt}
", d.style);
    }
    format!("Use your built-in image_gen tool to create ONE cover image for a blog article, then reply with only the absolute path of the generated file. Generate exactly one image; don't read files or run other commands.

Format: a very wide banner, exactly 5:2 (2000x800 pixels if you can choose the size; otherwise the widest landscape size, with everything important inside the middle 60% of the height so it can be cropped to 5:2).
Absolutely no text, letters, numbers, logos, signatures or watermarks anywhere in the image.
Style: minimalist but eye-catching editorial cover art. {} One clear focal point, generous negative space, a confident limited palette, poster-grade craft.
Subject: a visual metaphor for what the article is about (not its literal words).

Article title: {title}
Opening of the article:
{excerpt}
", d.style)
}

fn rel_cover_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^suggested/[A-Za-z0-9_-]+/[A-Za-z0-9._-]+\.png$").unwrap())
}

pub fn safe_cover_rel_path(article_id: &str, file: Option<&str>, hash: Option<&str>) -> String {
    if let Some(f) = file {
        if rel_cover_re().is_match(f) && !f.contains("..") {
            return f.to_string();
        }
    }
    let id = if article_id.is_empty() { "cover" } else { article_id };
    let safe_id: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    let h = hash.unwrap_or("cover");
    format!("suggested/{safe_id}/{}.png", crate::jsstr::slice(h, 16))
}

/// `path.resolve(base, rel)` without touching the file system.
pub fn lexical_join(base: &Path, rel: &str) -> PathBuf {
    let mut out = PathBuf::new();
    let start = if Path::new(rel).is_absolute() { PathBuf::from(rel) } else { base.join(rel) };
    for c in start.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn sha256_png_file(p: &Path) -> Option<String> {
    let b = fs::read(p).ok()?;
    doc::is_png(&b).then(|| doc::sha256_hex(&b))
}

fn is_png_file(p: &Path) -> bool {
    let mut b = [0u8; 8];
    fs::File::open(p).and_then(|mut f| f.read_exact(&mut b)).is_ok() && doc::is_png(&b)
}

fn is_writable_dir(p: &Path) -> bool {
    let Ok(m) = fs::metadata(p) else { return false };
    if !m.is_dir() {
        return false;
    }
    let c = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()).unwrap_or_default();
    unsafe { libc::access(c.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

/// An existing, writable temp directory (guards against a stale TMPDIR from an ephemeral shell).
pub fn resolve_temp_dir() -> PathBuf {
    let cur = std::env::temp_dir();
    if is_writable_dir(&cur) {
        return cur;
    }
    if let Ok(out) = Command::new("getconf").arg("DARWIN_USER_TEMP_DIR").stderr(Stdio::null()).output() {
        let p = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        if is_writable_dir(&p) {
            return p;
        }
    }
    for d in ["/tmp", "/var/tmp"] {
        if is_writable_dir(Path::new(d)) {
            return PathBuf::from(d);
        }
    }
    cur
}

fn fix_temp_env(cmd: &mut Command, tmp: &Path) {
    let cur = std::env::temp_dir();
    let bad = |k: &str| std::env::var_os(k).map_or(false, |v| !is_writable_dir(Path::new(&v)));
    if tmp != cur || bad("TMPDIR") {
        cmd.env("TMPDIR", tmp);
    }
    if bad("TMP") {
        cmd.env("TMP", tmp);
    }
    if bad("TEMP") {
        cmd.env("TEMP", tmp);
    }
}

pub struct CodexRun<'a> {
    pub bin: &'a Path,
    pub title: &'a str,
    pub excerpt: &'a str,
    pub direction: &'a Direction,
    pub mode: Mode,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub timeout: Duration,
}

/// One Codex run that generates one image. Returns the absolute path Codex saved it at (checked to be a
/// fresh PNG inside Codex's generated_images folder), or a readable error.
pub fn run_codex_image(r: &CodexRun) -> std::result::Result<PathBuf, String> {
    let started = SystemTime::now();
    let tmp = resolve_temp_dir();
    let work = tmp.join(format!("wd-covers-{:x}{:x}", std::process::id(), rand::random::<u64>()));
    fs::create_dir_all(&work).map_err(|e| format!("Couldn't start Codex ({e})"))?;
    let out = work.join("answer.txt");
    let mut cmd = Command::new(r.bin);
    cmd.args(["exec", "--ephemeral", "--skip-git-repo-check", "-s", "workspace-write", "-C"]).arg(&work).arg("-o").arg(&out);
    if let Some(m) = r.model.filter(|m| !m.is_empty()) {
        cmd.args(["-m", m]);
    }
    if let Some(e) = r.effort.filter(|m| !m.is_empty()) {
        cmd.args(["-c", &format!("model_reasoning_effort=\"{e}\"")]);
    }
    cmd.arg("-");
    let path = std::env::var("PATH").unwrap_or_default();
    let mut dirs: Vec<String> = search_dirs().iter().map(|d| d.display().to_string()).collect();
    dirs.push(path);
    cmd.env("PATH", dirs.join(":"));
    fix_temp_env(&mut cmd, &tmp);
    cmd.current_dir(&work).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
    let cleanup = || {
        let _ = fs::remove_dir_all(&work);
    };
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            cleanup();
            return Err(format!("Couldn't start Codex ({e})"));
        }
    };
    let prompt = prompt_for(r.title, r.excerpt, r.direction, r.mode);
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes());
    }
    let mut stderr_pipe = child.stderr.take();
    let err_reader = std::thread::Builder::new()
        .name("codex-stderr".into())
        .spawn(move || {
            let mut s = Vec::new();
            if let Some(p) = stderr_pipe.as_mut() {
                let _ = p.read_to_end(&mut s);
            }
            let s = String::from_utf8_lossy(&s).into_owned();
            let n = s.len();
            if n > 4000 { s[s.char_indices().map(|(i, _)| i).find(|&i| i >= n - 4000).unwrap_or(0)..].to_string() } else { s }
        })
        .ok();
    let deadline = Instant::now() + r.timeout;
    let mut killed = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() > deadline && !killed {
                    unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
                    killed = true;
                }
                std::thread::sleep(Duration::from_millis(150));
            }
            Err(_) => break None,
        }
    };
    let stderr = err_reader.and_then(|h| h.join().ok()).unwrap_or_default();
    let answer = fs::read_to_string(&out).map(|s| s.trim().to_string()).unwrap_or_default();
    cleanup();
    if killed {
        return Err("Codex took too long".into());
    }
    use std::os::unix::process::ExitStatusExt;
    let Some(status) = status else { return Err("Codex exited unexpectedly".into()) };
    if status.signal().is_some() {
        return Err("Codex took too long".into());
    }
    if !status.success() {
        static ERR: OnceLock<Regex> = OnceLock::new();
        let re = ERR.get_or_init(|| Regex::new(r"ERROR:? (.*)").unwrap());
        return Err(re.captures(&stderr).map(|c| c[1].to_string()).unwrap_or_else(|| format!("Codex exited with {}", status.code().unwrap_or(-1))));
    }
    static FILE: OnceLock<Regex> = OnceLock::new();
    let re = FILE.get_or_init(|| Regex::new(r#"(?i)/[^\s"'`]+\.png"#).unwrap());
    let Some(file) = re.find(&answer).map(|m| m.as_str().to_string()) else {
        static NOTOOL: OnceLock<Regex> = OnceLock::new();
        let nt = NOTOOL.get_or_init(|| Regex::new(r"(?i)no[_ ]tool|not available|unavailable").unwrap());
        return Err(if nt.is_match(&answer) { "Codex has no image tool here".into() } else { "Codex didn’t return an image".into() });
    };
    let root = codex_home().join("generated_images");
    let real = lexical_join(Path::new("/"), &file);
    let Ok(meta) = fs::metadata(&real) else { return Err("Codex’s image file is missing".into()) };
    let fresh = meta.modified().ok().map_or(false, |m| m + Duration::from_secs(5) >= started);
    if !real.starts_with(&root) || !is_png_file(&real) || !fresh {
        return Err("Codex returned an unexpected file".into());
    }
    Ok(real)
}

// ---- Local store (covers.json) -------------------------------------------------------------------------

/// A cover choice as the window and covers.json know it (adds the UI-only `at`, unix ms).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct LocalChoice {
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<CoverSeed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idea: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", serialize_with = "crate::jsnum::opt")]
    pub at: Option<f64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl LocalChoice {
    pub fn from_synced(c: &CoverChoice) -> LocalChoice {
        LocalChoice {
            kind: c.kind.clone(),
            name: c.name.clone(),
            style: c.style,
            variant: c.variant,
            seed: c.seed.clone(),
            file: c.file.clone(),
            hash: c.hash.clone(),
            idea: c.idea.clone(),
            at: None,
            extra: Map::new(),
        }
    }
    fn valid_hash(&self) -> Option<&str> {
        self.hash.as_deref().filter(|h| doc::is_valid_hash(h))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalSuggestions {
    #[serde(default)]
    pub status: String,
    #[serde(default, serialize_with = "crate::jsnum::num")]
    pub at: f64,
    #[serde(default)]
    pub pending: i64,
    #[serde(default)]
    pub covers: Vec<LocalChoice>,
    #[serde(default)]
    pub basis: LocalBasis,
    #[serde(default)]
    pub auto_runs: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct LocalBasis {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub words: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalSlot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<LocalChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none", serialize_with = "crate::jsnum::opt")]
    pub selected_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestions: Option<LocalSuggestions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub youtube: Option<Box<LocalSlot>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default = "yes")]
    pub smart: bool,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_effort")]
    pub effort: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
fn yes() -> bool {
    true
}
fn default_model() -> String {
    "gpt-6-luna".into()
}
fn default_effort() -> String {
    "low".into()
}
impl Default for Settings {
    fn default() -> Self {
        Settings { smart: true, model: default_model(), effort: default_effort(), extra: Map::new() }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct CoversFile {
    #[serde(default)]
    pub settings: Settings,
    #[serde(default)]
    pub articles: BTreeMap<String, LocalSlot>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Running {
    pub id: String,
    pub mode: &'static str,
}

pub struct SmartCovers {
    pub file: PathBuf,
    pub covers_dir: PathBuf,
    pub dir: PathBuf,
    pub data: CoversFile,
    pub running: Option<Running>,
    pub bin: Option<PathBuf>,
    /// Errors from the generation in progress (the first is shown).
    pub gen_errors: Vec<String>,
}

/// A generation in progress (everything the worker threads need, without the lock).
pub struct GenJob {
    pub id: String,
    pub mode: Mode,
    pub at: f64,
    pub title: String,
    pub excerpt: String,
    pub bin: PathBuf,
    pub model: String,
    pub effort: String,
    pub dir: PathBuf,
    pub prev: Vec<LocalChoice>,
}

impl SmartCovers {
    pub fn open(root: &Path) -> SmartCovers {
        let covers_dir = root.join("covers");
        let mut s = SmartCovers {
            file: root.join("covers.json"),
            dir: covers_dir.join("suggested"),
            covers_dir,
            data: CoversFile::default(),
            running: None,
            bin: find_codex(),
            gen_errors: vec![],
        };
        if let Ok(t) = fs::read_to_string(&s.file) {
            if let Ok(v) = serde_json::from_str::<Value>(&t) {
                if let Some(set) = v.get("settings").and_then(|x| x.as_object()) {
                    // {...defaults, ...settings}
                    let mut merged = serde_json::to_value(&s.data.settings).unwrap();
                    if let Some(m) = merged.as_object_mut() {
                        for (k, x) in set {
                            m.insert(k.clone(), x.clone());
                        }
                    }
                    if let Ok(st) = serde_json::from_value(merged) {
                        s.data.settings = st;
                    }
                }
                if let Some(arts) = v.get("articles").and_then(|x| x.as_object()) {
                    for (id, e) in arts {
                        if let Ok(slot) = serde_json::from_value::<LocalSlot>(e.clone()) {
                            s.data.articles.insert(id.clone(), slot);
                        }
                    }
                }
            }
        }
        let mut backfilled = false;
        let ids: Vec<String> = s.data.articles.keys().cloned().collect();
        for id in ids {
            let mut e = s.data.articles.remove(&id).unwrap();
            backfilled |= s.clean_slot(&mut e);
            if let Some(y) = e.youtube.as_mut() {
                backfilled |= s.clean_slot(y);
            }
            s.data.articles.insert(id, e);
        }
        if backfilled {
            let _ = s.save();
        }
        s
    }

    fn clean_slot(&self, slot: &mut LocalSlot) -> bool {
        let mut backfilled = false;
        if let Some(sug) = slot.suggestions.as_mut() {
            if sug.status == "running" {
                sug.status = "stale".into();
            }
            // early builds stored SVG designs; images replaced them
            if sug.covers.iter().any(|c| c.file.is_none()) {
                sug.status = "stale".into();
                sug.covers.clear();
            }
        }
        if slot.selected.as_ref().map_or(false, |s| s.kind != "gen" && s.file.is_none()) {
            slot.selected = None;
        }
        if let Some(sel) = slot.selected.as_mut() {
            if sel.kind == "image" && sel.valid_hash().is_none() {
                if let Some(h) = sel.file.as_deref().and_then(|f| self.hash_of_rel(f)) {
                    sel.hash = Some(h);
                    backfilled = true;
                }
            }
        }
        if let Some(sug) = slot.suggestions.as_mut() {
            for c in sug.covers.iter_mut() {
                if c.kind == "image" && c.valid_hash().is_none() {
                    if let Some(h) = c.file.as_deref().and_then(|f| self.hash_of_rel(f)) {
                        c.hash = Some(h);
                        backfilled = true;
                    }
                }
            }
        }
        backfilled
    }

    pub fn save(&self) -> Result<()> {
        let v = serde_json::to_value(&self.data)?;
        write_atomic(&self.file, serde_json::to_string_pretty(&v)?.as_bytes())
    }

    pub fn slot(&self, id: &str, mode: Mode) -> Option<&LocalSlot> {
        let e = self.data.articles.get(id)?;
        if mode.is_yt() { e.youtube.as_deref() } else { Some(e) }
    }

    pub fn slot_mut(&mut self, id: &str, mode: Mode) -> &mut LocalSlot {
        let e = self.data.articles.entry(id.to_string()).or_default();
        if mode.is_yt() { e.youtube.get_or_insert_with(Default::default) } else { e }
    }

    pub fn is_running(&self, id: &str, mode: Option<Mode>) -> bool {
        self.running.as_ref().map_or(false, |r| r.id == id && mode.map_or(true, |m| r.mode == m.as_str()))
    }

    pub fn hash_of_rel(&self, rel: &str) -> Option<String> {
        self.image_path(rel).ok().and_then(|p| sha256_png_file(&p))
    }

    pub fn snapshot(&self) -> Value {
        serde_json::json!({
            "settings": self.data.settings,
            "available": self.bin.is_some(),
            "articles": self.data.articles,
            "running": self.running,
        })
    }

    /// Absolute path of a stored cover image (relative to covers/), refusing anything outside it.
    pub fn image_path(&self, rel: &str) -> Result<PathBuf> {
        let p = lexical_join(&self.covers_dir, rel);
        let ok = p.starts_with(&self.covers_dir) && p != self.covers_dir && p.extension().map_or(false, |e| e.eq_ignore_ascii_case("png"));
        if !ok {
            bail!("Not a cover image");
        }
        Ok(p)
    }

    pub fn set_settings(&mut self, s: &Map<String, Value>) -> Result<()> {
        let mut merged = serde_json::to_value(&self.data.settings)?;
        if let Some(m) = merged.as_object_mut() {
            for (k, v) in s {
                m.insert(k.clone(), v.clone());
            }
        }
        self.data.settings = serde_json::from_value(merged)?;
        self.save()
    }

    pub fn select(&mut self, id: &str, choice: Option<LocalChoice>, mode: Mode) {
        let at = unix_ms();
        let next = choice.map(|c| {
            let mut n = c;
            n.at = Some(at);
            if n.kind == "image" && n.valid_hash().is_none() {
                if let Some(h) = n.file.as_deref().and_then(|f| self.hash_of_rel(f)) {
                    n.hash = Some(h);
                }
            }
            n
        });
        let s = self.slot_mut(id, mode);
        s.selected_at = Some(at);
        s.selected = next;
        let _ = self.save();
    }

    /// Imports an image file into covers/suggested/<id>/ as a PNG (converting other formats with `sips`).
    pub fn import_cover_file(&self, id: &str, file_path: &str, name: Option<&str>, mode: Mode) -> Result<LocalChoice> {
        let resolved = std::path::absolute(file_path).unwrap_or_else(|_| PathBuf::from(file_path));
        let buf = fs::read(&resolved).map_err(|e| anyhow!("Could not read cover image \"{file_path}\": {e}"))?;
        if buf.len() > MAX_COVER_BYTES {
            bail!("Cover image is too large (max {} MB)", MAX_COVER_BYTES >> 20);
        }
        let png = if doc::is_png(&buf) {
            buf
        } else {
            if doc::sniff_image(&buf).is_none() {
                bail!("File \"{file_path}\" is not a PNG, JPEG, GIF, or WebP image");
            }
            let tmpdir = resolve_temp_dir();
            let tmp = tmpdir.join(format!("wd-cover-conv-{}-{}.png", std::process::id(), unix_ms() as u64));
            let mut cmd = Command::new("sips");
            cmd.args(["-s", "format", "png"]).arg(&resolved).arg("--out").arg(&tmp).stdout(Stdio::null()).stderr(Stdio::null());
            fix_temp_env(&mut cmd, &tmpdir);
            let ok = cmd.status().map(|s| s.success()).unwrap_or(false);
            let out = if ok { fs::read(&tmp).ok() } else { None };
            let _ = fs::remove_file(&tmp);
            let out = out.ok_or_else(|| anyhow!("Cover images must be PNG (automatic conversion from other formats requires macOS sips)"))?;
            if !doc::is_png(&out) {
                bail!("Converted cover image is not a valid PNG");
            }
            if out.len() > MAX_COVER_BYTES {
                bail!("Converted cover PNG is too large (max {} MB)", MAX_COVER_BYTES >> 20);
            }
            out
        };
        let hash = doc::sha256_hex(&png);
        let safe_id: String = id.to_uppercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
        let prefix = if mode.is_yt() { "yt-" } else { "" };
        let rel = format!("suggested/{safe_id}/{prefix}cover-{}.png", &hash[..12]);
        let dest = self.image_path(&rel)?;
        if let Some(p) = dest.parent() {
            fs::create_dir_all(p)?;
        }
        if !dest.exists() {
            write_atomic(&dest, &png)?;
        }
        let name = name.map(crate::jsstr::trim).filter(|n| !n.is_empty()).unwrap_or("Custom cover");
        Ok(LocalChoice { kind: "image".into(), file: Some(rel), hash: Some(hash), name: Some(name.to_string()), ..Default::default() })
    }

    /// Clean CoverChoice for state.json / sync (omits UI-only `at`, ensures safe path & hash).
    pub fn to_synced_choice(&self, id: &str, c: &LocalChoice) -> Option<CoverChoice> {
        match c.kind.as_str() {
            "gen" => Some(CoverChoice { kind: "gen".into(), style: c.style, variant: c.variant, seed: c.seed.clone(), name: c.name.clone(), ..Default::default() }),
            "image" => {
                let hash = match c.valid_hash() {
                    Some(h) => h.to_string(),
                    None => c.file.as_deref().and_then(|f| self.hash_of_rel(f))?,
                };
                Some(CoverChoice {
                    kind: "image".into(),
                    file: Some(safe_cover_rel_path(id, c.file.as_deref(), Some(&hash))),
                    hash: Some(hash),
                    name: c.name.clone(),
                    idea: c.idea.clone(),
                    ..Default::default()
                })
            }
            _ => None,
        }
    }

    pub fn export_synced_suggestions(&self, id: &str, mode: Mode) -> Option<CoverSuggestions> {
        let s = self.slot(id, mode)?.suggestions.as_ref()?;
        if s.status != "ready" || s.covers.is_empty() {
            return None;
        }
        let covers: Vec<CoverChoice> = s.covers.iter().filter_map(|c| self.to_synced_choice(id, c)).collect();
        if covers.is_empty() {
            return None;
        }
        Some(CoverSuggestions {
            at: from_unix_ms(if s.at != 0.0 { s.at } else { unix_ms() }),
            basis: Basis { title: s.basis.title.clone(), words: s.basis.words },
            covers,
            auto_runs: s.auto_runs,
        })
    }

    /// Legacy local covers.json entries in AppState.covers shape for one-time migration.
    pub fn export_legacy_covers(&self) -> BTreeMap<String, ArticleCover> {
        let mut out = BTreeMap::new();
        let export = |id: &str, src: &LocalSlot, mode: Mode| -> CoverSlot {
            let mut cov = CoverSlot::default();
            if let Some(sel) = &src.selected {
                if let Some(s) = self.to_synced_choice(id, sel) {
                    cov.selected = Some(s);
                    let at = src.selected_at.or(sel.at).unwrap_or_else(unix_ms);
                    cov.selected_at = Some(from_unix_ms(at));
                }
            } else if let Some(at) = src.selected_at {
                cov.selected_at = Some(from_unix_ms(at));
            }
            cov.suggestions = self.export_synced_suggestions(id, mode);
            cov
        };
        for (id, e) in &self.data.articles {
            let mut cov = ArticleCover { slot: export(id, e, Mode::X), youtube: None };
            if let Some(y) = &e.youtube {
                let yt = export(id, y, Mode::Youtube);
                if !yt.is_empty() {
                    cov.youtube = Some(yt);
                }
            }
            if !cov.is_empty() {
                out.insert(id.to_uppercase(), cov);
            }
        }
        out
    }

    /// Folds synced cover state from state.json into local covers.json and cleans up stale files.
    pub fn apply_synced_covers(&mut self, synced: &BTreeMap<String, ArticleCover>, live: Option<&HashSet<String>>) -> bool {
        let before = self.data.articles.clone();
        for (id, cov) in synced {
            let running_x = self.is_running(id, Some(Mode::X));
            let running_y = self.is_running(id, Some(Mode::Youtube));
            {
                let e = self.data.articles.entry(id.clone()).or_default();
                apply_slot(id, e, &cov.slot, running_x);
                if let Some(y) = &cov.youtube {
                    let dst = e.youtube.get_or_insert_with(Default::default);
                    apply_slot(id, dst, y, running_y);
                }
            }
            let e = &self.data.articles[id];
            let any_running = e.suggestions.as_ref().map_or(false, |s| s.status == "running")
                || e.youtube.as_ref().and_then(|y| y.suggestions.as_ref()).map_or(false, |s| s.status == "running");
            if !self.is_running(id, None) && !any_running {
                self.prune_unused_files(id);
            }
        }
        if let Some(live) = live {
            let gone: Vec<String> = self.data.articles.keys().filter(|id| !synced.contains_key(*id) && !live.contains(*id) && !self.is_running(id, None)).cloned().collect();
            for id in gone {
                self.data.articles.remove(&id);
                let _ = fs::remove_dir_all(self.dir.join(&id));
            }
        }
        let changed = self.data.articles != before;
        if changed {
            let _ = self.save();
        }
        changed
    }

    pub fn prune_unused_files(&self, id: &str) {
        let Some(e) = self.data.articles.get(id) else { return };
        let dir = self.dir.join(id);
        if !dir.exists() {
            return;
        }
        let mut keep = HashSet::new();
        for s in [Some(e), e.youtube.as_deref()].into_iter().flatten() {
            if let Some(f) = s.selected.as_ref().and_then(|c| c.file.as_deref()) {
                keep.insert(basename(f));
            }
            for c in s.suggestions.iter().flat_map(|x| x.covers.iter()) {
                if let Some(f) = c.file.as_deref() {
                    keep.insert(basename(f));
                }
            }
        }
        if let Ok(rd) = fs::read_dir(&dir) {
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().into_owned();
                if name.to_lowercase().ends_with(".png") && !keep.contains(&name) {
                    let _ = fs::remove_file(ent.path());
                }
            }
        }
    }

    pub fn forget(&mut self, id: &str) {
        if self.data.articles.remove(id).is_none() {
            return;
        }
        let _ = self.save();
        let _ = fs::remove_dir_all(self.dir.join(id));
    }

    /// Should this article get (new) suggestions now for the given mode?
    pub fn wants(&self, a: &Article, mode: Mode) -> bool {
        if !self.data.settings.smart || self.bin.is_none() {
            return false;
        }
        let (title, body) = a.draft(mode);
        let title = crate::jsstr::trim(title);
        if title.is_empty() {
            return false;
        }
        let words = word_count(body);
        if words < MIN_WORDS {
            return false;
        }
        let Some(s) = self.slot(&a.id, mode).and_then(|s| s.suggestions.as_ref()) else { return true };
        match s.status.as_str() {
            "stale" => return true,
            "running" => return false,
            _ => {}
        }
        if s.auto_runs >= MAX_AUTO_RUNS {
            return false;
        }
        if s.status == "error" {
            return unix_ms() - s.at > 10.0 * 60.0 * 1000.0;
        }
        crate::jsstr::trim(&s.basis.title) != title || words - s.basis.words >= REGEN_WORDS
    }

    /// Marks a generation as running and returns the job for the worker threads.
    pub fn begin_generate(&mut self, a: &Article, mode: Mode, auto: bool) -> Result<GenJob> {
        let Some(bin) = self.bin.clone() else { bail!("Codex isn’t installed (looked for the codex command)") };
        if let Some(r) = &self.running {
            bail!("Codex is already drawing {}", if r.mode == "youtube" { "thumbnails" } else { "covers" });
        }
        let id = a.id.clone();
        let (raw_title, raw_body) = a.draft(mode);
        let at = unix_ms();
        let n = directions_for(mode).len() as i64;
        let words = word_count(raw_body);
        let slot = self.slot_mut(&id, mode);
        let prev = slot.suggestions.take();
        slot.suggestions = Some(LocalSuggestions {
            status: "running".into(),
            at,
            pending: n,
            covers: vec![],
            basis: LocalBasis { title: raw_title.to_string(), words },
            auto_runs: prev.as_ref().map_or(0, |p| p.auto_runs) + auto as i64,
            error: None,
            extra: Map::new(),
        });
        self.running = Some(Running { id: id.clone(), mode: mode.as_str() });
        self.gen_errors.clear();
        let _ = self.save();
        let dir = self.dir.join(&id);
        let _ = fs::create_dir_all(&dir);
        Ok(GenJob {
            id,
            mode,
            at,
            title: crate::jsstr::trim(raw_title).to_string(),
            excerpt: excerpt_of(raw_body, EXCERPT_WORDS),
            bin,
            model: self.data.settings.model.clone(),
            effort: self.data.settings.effort.clone(),
            dir,
            prev: prev.map(|p| p.covers).unwrap_or_default(),
        })
    }

    /// Records one finished direction. Returns how many are still pending.
    pub fn finish_one(&mut self, job: &GenJob, index: usize, result: std::result::Result<PathBuf, String>) -> i64 {
        let dirs = directions_for(job.mode);
        let d = &dirs[index];
        let item = result.and_then(|dest| {
            let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let mut item = LocalChoice {
                kind: "image".into(),
                file: Some(format!("suggested/{}/{name}", job.id)),
                name: Some(d.name.to_string()),
                idea: Some(d.style.to_string()),
                ..Default::default()
            };
            item.hash = sha256_png_file(&dest);
            Ok(item)
        });
        let mut errors = std::mem::take(&mut self.gen_errors);
        let slot = self.slot_mut(&job.id, job.mode);
        let sug = slot.suggestions.get_or_insert_with(Default::default);
        match item {
            Ok(item) => {
                sug.covers.push(item);
                sug.covers.sort_by_key(|c| dirs.iter().position(|d| Some(d.name) == c.name.as_deref()).unwrap_or(99));
            }
            Err(e) => errors.push(e),
        }
        sug.pending -= 1;
        let pending = sug.pending;
        self.gen_errors = errors;
        if pending > 0 {
            let _ = self.save();
        }
        pending
    }

    /// Ends a generation. Returns the final status ("ready" or "error").
    pub fn finish_generate(&mut self, job: &GenJob) -> String {
        let errors = std::mem::take(&mut self.gen_errors);
        let slot = self.slot_mut(&job.id, job.mode);
        let sug = slot.suggestions.get_or_insert_with(Default::default);
        sug.status = if sug.covers.is_empty() { "error".into() } else { "ready".into() };
        if let Some(first) = errors.into_iter().next() {
            sug.error = Some(first);
        }
        sug.at = unix_ms();
        let status = sug.status.clone();
        // drop the previous round's images from this slot, except any chosen cover/thumbnail
        let e = &self.data.articles[&job.id];
        let mut keep: HashSet<String> = HashSet::new();
        if let Some(f) = e.selected.as_ref().and_then(|s| s.file.clone()) {
            keep.insert(f);
        }
        if let Some(f) = e.youtube.as_ref().and_then(|y| y.selected.as_ref()).and_then(|s| s.file.clone()) {
            keep.insert(f);
        }
        for c in &job.prev {
            if let Some(f) = &c.file {
                if !keep.contains(f) {
                    let _ = fs::remove_file(self.covers_dir.join(f));
                }
            }
        }
        self.running = None;
        let _ = self.save();
        status
    }
}

fn basename(f: &str) -> String {
    f.rsplit('/').next().unwrap_or(f).to_string()
}

fn apply_slot(id: &str, dst: &mut LocalSlot, src: &CoverSlot, running: bool) {
    if let Some(sel_at) = src.selected_at {
        let at = to_unix_ms(sel_at).round();
        dst.selected_at = Some(at);
        dst.selected = src.selected.as_ref().map(|s| {
            let mut c = LocalChoice::from_synced(s);
            c.at = Some(at);
            if c.kind == "image" {
                c.file = Some(safe_cover_rel_path(id, c.file.as_deref(), c.hash.as_deref()));
            }
            c
        });
    }
    if let Some(sug) = &src.suggestions {
        if dst.suggestions.as_ref().map_or(true, |s| s.status != "running") && !running {
            let covers = sug
                .covers
                .iter()
                .map(|c| {
                    let mut l = LocalChoice::from_synced(c);
                    if l.kind == "image" {
                        l.file = Some(safe_cover_rel_path(id, l.file.as_deref(), l.hash.as_deref()));
                    }
                    l
                })
                .collect();
            dst.suggestions = Some(LocalSuggestions {
                status: "ready".into(),
                at: to_unix_ms(sug.at).round(),
                pending: 0,
                covers,
                basis: LocalBasis { title: sug.basis.title.clone(), words: sug.basis.words },
                auto_runs: sug.auto_runs,
                error: None,
                extra: Map::new(),
            });
        }
    }
}

/// Runs one direction (blocking): Codex, then moves the image into the job's folder.
pub fn run_direction(job: &GenJob, index: usize) -> std::result::Result<PathBuf, String> {
    let d = &directions_for(job.mode)[index];
    let src = run_codex_image(&CodexRun {
        bin: &job.bin,
        title: &job.title,
        excerpt: &job.excerpt,
        direction: d,
        mode: job.mode,
        model: Some(&job.model),
        effort: Some(&job.effort),
        timeout: TIMEOUT,
    })?;
    let prefix = if job.mode.is_yt() { "yt-" } else { "" };
    let name = format!("{prefix}{}-{}.png", job.at as u64, index + 1);
    let dest = job.dir.join(&name);
    if fs::rename(&src, &dest).is_err() {
        fs::copy(&src, &dest).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&src);
    }
    if let Some(parent) = src.parent() {
        let _ = fs::remove_dir(parent); // Codex's per-run folder, if now empty
    }
    Ok(dest)
}

pub use model::unix_ms as now_ms;
