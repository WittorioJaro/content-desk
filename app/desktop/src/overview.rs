//! The light status of a project, for the lists of videos: enough to say "Editing, 40 %" next to a picture, and
//! cheap enough to ask for every open video at once. Reads only; a project without a folder has no status.

use crate::mlock;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

/// More than anyone has open. Keeps one request from reading a whole disk of projects.
pub const MAX_IDS: usize = 300;

/// What only the running app knows (editjob.rs).
pub struct Live {
    pub running: bool,
    /// `Edit/queued.json` with its place in line, or null.
    pub queued: Value,
    pub exporting: Value,
}

fn read_json(p: &Path) -> Value {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}

fn stamp(p: &Path) -> Option<(SystemTime, u64)> {
    let m = std::fs::metadata(p).ok()?;
    Some((m.modified().ok()?, m.len()))
}

/// What the list needs from edit.json. Timelines get large, so it's kept until the file changes.
#[derive(Clone, Default)]
struct Timeline {
    duration: f64,
    /// The proxy (or take) the first clip comes from, and a moment in it.
    picture: Option<(PathBuf, f64)>,
    title: Option<String>,
    /// A short: where across the recording its frame is (0 to 1).
    vertical: Option<f64>,
}

fn timeline(folder: &Path) -> Option<Timeline> {
    static SEEN: LazyLock<Mutex<HashMap<PathBuf, ((SystemTime, u64), Timeline)>>> = LazyLock::new(Default::default);
    let file = folder.join("Edit/edit.json");
    let now = stamp(&file)?;
    if let Some((at, t)) = mlock(&SEEN).get(&file) {
        if *at == now {
            return Some(t.clone());
        }
    }
    let t = summarize(folder, &read_json(&file));
    mlock(&SEEN).insert(file, (now, t.clone()));
    Some(t)
}

fn summarize(folder: &Path, edit: &Value) -> Timeline {
    let clips = edit["clips"].as_array().map(Vec::as_slice).unwrap_or_default();
    let span = |c: &Value| (c["out"].as_f64().unwrap_or(0.0) - c["in"].as_f64().unwrap_or(0.0)).max(0.0);
    let picture = clips.first().and_then(|c| {
        let source = &edit["sources"][c["src"].as_str()?];
        let file = source["proxy"].as_str().or_else(|| source["path"].as_str())?;
        Some((folder.join(file), c["in"].as_f64().unwrap_or(0.0) + (span(c) / 2.0).min(1.5)))
    });
    let tall = edit["short"].is_object() && edit["height"].as_f64().unwrap_or(0.0) > edit["width"].as_f64().unwrap_or(0.0);
    let vertical = tall.then(|| {
        // The order the shared frame.mjs uses: the clip's framing, the short's, the face, the middle.
        let first = clips.first().unwrap_or(&Value::Null);
        let face = &edit["sources"][first["src"].as_str().unwrap_or_default()]["face"]["x"];
        first["reframe"]["x"].as_f64().or_else(|| edit["reframe"]["x"].as_f64()).or_else(|| face.as_f64()).unwrap_or(0.5).clamp(0.0, 1.0)
    });
    let title = edit["title"].as_str().filter(|t| !t.trim().is_empty()).map(String::from);
    Timeline { duration: clips.iter().map(span).sum(), picture, title, vertical }
}

/// The finished takes, oldest first.
fn takes(folder: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(folder.join("Recordings"))
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.starts_with("TAKE_"))
                .map(|n| folder.join("Recordings").join(&n).join(format!("{n}.mov")))
                .filter(|p| p.exists())
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

fn exports(folder: &Path) -> Vec<(SystemTime, PathBuf)> {
    let mut v: Vec<(SystemTime, PathBuf)> = std::fs::read_dir(folder.join("Exports"))
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "mp4" || x == "mov"))
                .filter_map(|p| Some((stamp(&p)?.0, p)))
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| b.cmp(a));
    v
}

fn iso(t: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn only(v: &Value, keys: &[&str]) -> Value {
    let Some(o) = v.as_object() else { return Value::Null };
    keys.iter().filter_map(|k| Some((k.to_string(), o.get(*k)?.clone()))).collect::<serde_json::Map<_, _>>().into()
}

/// How far through its phases a job is (0 to 1).
fn done_part(job: &Value) -> Option<f64> {
    let phases = job["phases"].as_array().filter(|p| !p.is_empty())?;
    let over = phases.iter().filter(|p| matches!(p["state"].as_str(), Some("done" | "skipped"))).count() as f64;
    Some((over + job["progress"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0)) / phases.len() as f64).map(|x| x.min(1.0))
}

pub fn status(folder: &Path, live: Live) -> Value {
    let edit = timeline(folder);
    let takes = takes(folder);
    let exports = exports(folder);
    let job = read_json(&folder.join("Edit/job.json"));
    let label = job["phases"].as_array().and_then(|p| p.iter().find(|p| p["id"] == job["phase"])).map(|p| p["label"].clone());
    let mut slim = only(&job, &["id", "state", "phase", "message", "progress", "startedAt", "endedAt", "revision", "quick", "ready"]);
    if let Some(label) = label {
        slim["label"] = label;
    }
    if let Some(done) = done_part(&job) {
        slim["done"] = json!(done);
    }
    let picture = edit.as_ref().and_then(|t| t.picture.clone()).filter(|(f, _)| f.exists()).or_else(|| Some((takes.first()?.clone(), 1.5)));
    json!({
        "folder": folder,
        "takes": takes.len(),
        "timeline": edit.is_some(),
        "duration": edit.as_ref().map(|t| t.duration),
        "title": edit.as_ref().and_then(|t| t.title.clone()),
        "vertical": edit.as_ref().is_some_and(|t| t.vertical.is_some()),
        "editedAt": stamp(&folder.join("Edit/edit.json")).map(|(t, _)| iso(t)),
        "job": slim,
        "running": live.running,
        "queued": only(&live.queued, &["state", "position", "error", "at", "resume", "quick", "interrupted"]),
        "exporting": live.exporting,
        "exported": exports.first().map(|(t, p)| json!({ "path": p, "name": p.file_name().map(|n| n.to_string_lossy()), "at": iso(*t) })),
        "offloaded": !read_json(&folder.join(".desk-archive.json"))["offloaded"].is_null(),
        "thumb": picture.and_then(|(file, at)| thumb(&file, at, edit.as_ref().and_then(|t| t.vertical))),
    })
}

// ---- pictures ------------------------------------------------------------------------------------------------

/// Where the pictures are kept (in the data folder: a project you only listed is never written to).
static THUMBS: LazyLock<Mutex<Option<PathBuf>>> = LazyLock::new(Default::default);
/// To make: (video, moment, where a vertical frame is, picture), and the ones that can't be made.
type Wanted = (PathBuf, f64, Option<f64>, PathBuf);
static WANTED: LazyLock<Mutex<(Vec<Wanted>, HashSet<PathBuf>)>> = LazyLock::new(Default::default);

pub fn keep_thumbs_in(dir: PathBuf) {
    // There from the start: what the media server may serve is worked out from real paths.
    let _ = std::fs::create_dir_all(&dir);
    *mlock(&THUMBS) = Some(dir);
}

/// The picture of a video, if it's made. If not, it's put on the list for `make_thumbs`.
fn thumb(video: &Path, at: f64, vertical: Option<f64>) -> Option<PathBuf> {
    let dir = mlock(&THUMBS).clone()?;
    // By what the file is, not where: it stays the same when the project is renamed.
    let mut h = std::hash::DefaultHasher::new();
    (video.file_name(), stamp(video)?, at.to_bits()).hash(&mut h);
    if let Some(x) = vertical {
        x.to_bits().hash(&mut h);
    }
    let out = dir.join(format!("{:016x}.jpg", h.finish()));
    if out.exists() {
        return Some(out);
    }
    let mut w = mlock(&WANTED);
    if !w.1.contains(&out) && !w.0.iter().any(|(.., o)| *o == out) {
        w.0.push((video.to_path_buf(), at, vertical, out));
    }
    None
}

/// Makes the missing pictures, one after another. True if any was made. Only one caller works at a time.
pub fn make_thumbs(ffmpeg: &Path) -> bool {
    static BUSY: Mutex<()> = Mutex::new(());
    let Ok(_one) = BUSY.try_lock() else { return false };
    let mut any = false;
    loop {
        let Some((video, at, vertical, out)) = mlock(&WANTED).0.first().cloned() else { return any };
        let tmp = out.with_extension(format!("{}.jpg", std::process::id()));
        let _ = out.parent().map(std::fs::create_dir_all);
        let look = match vertical {
            Some(x) => format!("crop='min(iw,ih*9/16)':ih:'min(max(iw*{x:.4}-ow/2,0),iw-ow)':0,scale=270:-2"),
            None => "scale=480:-2".into(),
        };
        let grab = |at: f64| {
            std::process::Command::new(ffmpeg)
                .args(["-v", "error", "-y", "-ss", &format!("{at:.2}"), "-i"])
                .arg(&video)
                .args(["-frames:v", "1", "-vf", &look, "-q:v", "4"])
                .arg(&tmp)
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
                && tmp.exists()
        };
        let ok = (grab(at) || grab(0.0)) && std::fs::rename(&tmp, &out).is_ok();
        let _ = std::fs::remove_file(&tmp);
        let mut w = mlock(&WANTED);
        w.0.retain(|(.., o)| *o != out);
        if !ok {
            w.1.insert(out);
        }
        any |= ok;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn idle() -> Live {
        Live { running: false, queued: Value::Null, exporting: Value::Null }
    }

    #[test]
    fn says_where_a_project_is() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path();
        let v = status(f, idle());
        assert_eq!((v["takes"].clone(), v["timeline"].clone(), v["job"].clone()), (json!(0), json!(false), Value::Null));
        assert!(std::fs::read_dir(f).unwrap().next().is_none(), "looking changes nothing");

        for t in ["TAKE_2", "TAKE_1"] {
            std::fs::create_dir_all(f.join("Recordings").join(t)).unwrap();
        }
        std::fs::write(f.join("Recordings/TAKE_1/TAKE_1.mov"), "x").unwrap();
        std::fs::create_dir_all(f.join("Edit")).unwrap();
        std::fs::write(f.join("Edit/edit.json"), json!({ "clips": [{ "src": "A1", "in": 1.0, "out": 5.0 }, { "src": "A1", "in": 8, "out": 10.5 }] }).to_string()).unwrap();
        std::fs::write(f.join("Edit/job.json"), json!({ "state": "running", "phase": "cut", "progress": 0.5, "brief": "long", "log": [1], "phases": [{ "id": "prepare", "state": "done" }, { "id": "cut", "label": "Cutting", "state": "active" }] }).to_string()).unwrap();
        std::fs::create_dir_all(f.join("Exports")).unwrap();
        std::fs::write(f.join("Exports/Video.mp4"), "x").unwrap();
        std::fs::write(f.join("Exports/notes.txt"), "x").unwrap();
        let v = status(f, Live { running: true, queued: Value::Null, exporting: json!({ "waiting": 1 }) });
        assert_eq!(v["takes"], 1, "a take without its video isn't finished");
        assert_eq!(v["duration"], 6.5);
        assert_eq!(v["job"], json!({ "state": "running", "phase": "cut", "progress": 0.5, "label": "Cutting", "done": 0.75 }), "without the brief and the log");
        assert_eq!(v["exported"]["name"], "Video.mp4");
        assert_eq!(v["exporting"]["waiting"], 1);

        // A changed timeline is read again.
        std::fs::write(f.join("Edit/edit.json"), json!({ "clips": [{ "src": "A1", "in": 0, "out": 100.25 }] }).to_string()).unwrap();
        let v = status(f, idle());
        assert_eq!((v["duration"].clone(), v["vertical"].clone()), (json!(100.25), json!(false)));

        // A short says its name and that it's tall.
        std::fs::write(f.join("Edit/edit.json"), json!({ "title": "One sheet", "short": { "from": 0, "to": 30 }, "width": 1080, "height": 1920, "sources": { "A1": { "face": { "x": 0.7 } } }, "clips": [{ "src": "A1", "in": 0, "out": 30 }] }).to_string()).unwrap();
        let v = status(f, idle());
        assert_eq!((v["title"].clone(), v["vertical"].clone()), (json!("One sheet"), json!(true)));
        assert_eq!(timeline(f).unwrap().vertical, Some(0.7));
    }
}
