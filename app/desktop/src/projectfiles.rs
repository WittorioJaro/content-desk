//! Files in a project folder, for the window and for a paired Mac: list a folder, add a file to it.
//!
//! Everything stays inside the project: paths are relative, resolved, and refused when they lead out of it
//! (also through a link). Adding never overwrites, and a file appears only once it is complete.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

/// Pasted and dropped media for the edit, and the publishing kit. Made when first needed.
const MADE_ON_DEMAND: [&str; 2] = ["Media", "Publish"];
/// An unfinished upload (the archive skips these).
const PART: &str = ".desk-upload-";

/// A folder inside the project.
fn folder_in(project: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = Path::new(rel.trim_matches('/'));
    if rel.components().any(|c| !matches!(c, Component::Normal(n) if !n.to_string_lossy().starts_with('.'))) {
        return Err("That folder isn’t in this project.".into());
    }
    let root = std::fs::canonicalize(project).map_err(|e| e.to_string())?;
    let dir = root.join(rel);
    if MADE_ON_DEMAND.iter().any(|d| Path::new(d) == rel) {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    let real = std::fs::canonicalize(&dir).map_err(|_| "That folder isn’t in this project.".to_string())?;
    if !real.starts_with(&root) || !real.is_dir() {
        return Err("That folder isn’t in this project.".into());
    }
    Ok(real)
}

/// What Finder would show: no hidden files, folders first, then by name.
pub fn list(project: &Path, rel: &str) -> Result<Value, String> {
    let rel = rel.trim_matches('/');
    let root = std::fs::canonicalize(project).map_err(|e| e.to_string())?;
    let dir = folder_in(project, rel)?;
    let mut entries: Vec<(bool, String, Value)> = vec![];
    for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        // A link out of the project can't be opened from here, so it isn't offered.
        let Ok(real) = std::fs::canonicalize(e.path()) else { continue };
        if name.starts_with('.') || !real.starts_with(&root) {
            continue;
        }
        let Ok(m) = std::fs::metadata(&real) else { continue };
        let at = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
        let rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        entries.push((m.is_dir(), name.to_lowercase(), json!({
            "name": name, "rel": rel, "path": project.join(&rel), "dir": m.is_dir(),
            "size": if m.is_dir() { Value::Null } else { json!(m.len()) }, "mtime": at,
        })));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(json!({ "ok": true, "folder": project, "dir": rel, "entries": entries.into_iter().map(|e| e.2).collect::<Vec<_>>() }))
}

/// A name to save a file under: no path, not hidden, short enough for any volume.
fn file_name(name: &str) -> String {
    let clean: String = name.chars().map(|c| if matches!(c, '/' | ':' | '\\') { '-' } else { c }).filter(|c| !c.is_control()).collect();
    let clean = clean.trim().trim_start_matches('.').trim();
    if clean.is_empty() {
        return "File".into();
    }
    let (stem, ext) = match clean.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && e.len() <= 12 => (s, format!(".{e}")),
        _ => (clean, String::new()),
    };
    let mut end = stem.len().min(180);
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{ext}", stem[..end].trim())
}

/// Gives a finished temporary file its name in `dir`: "name.ext", or "name (2).ext" and so on when taken.
pub fn persist_unique(mut tmp: tempfile::TempPath, dir: &Path, name: &str) -> Result<PathBuf, String> {
    let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let ext = Path::new(name).extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    for n in 1..=1000u32 {
        let candidate = if n == 1 { dir.join(name) } else { dir.join(format!("{stem} ({n}){ext}")) };
        match tmp.persist_noclobber(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => tmp = e.path,
            Err(e) => return Err(e.error.to_string()),
        }
    }
    Err(format!("Too many files named {name}."))
}

fn added(project: &Path, dir: &str, file: &Path) -> Value {
    let dir = dir.trim_matches('/');
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let rel = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
    let size = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    json!({ "ok": true, "file": { "name": name, "path": project.join(&rel), "rel": rel, "size": size } })
}

/// Adds `len` bytes from `src` as a new file.
pub fn add_stream(project: &Path, dir: &str, name: &str, src: &mut dyn Read, len: u64) -> Result<Value, String> {
    let to = folder_in(project, dir)?;
    let mut tmp = tempfile::Builder::new().prefix(PART).suffix(".part").tempfile_in(&to).map_err(|e| e.to_string())?;
    let copied = std::io::copy(&mut src.take(len), tmp.as_file_mut()).map_err(|e| format!("Upload stopped: {e}"))?;
    if copied != len {
        return Err(format!("Upload stopped early ({copied} of {len} bytes)."));
    }
    tmp.as_file_mut().flush().map_err(|e| e.to_string())?;
    // Temporary files are private. This one becomes an ordinary file of the project.
    use std::os::unix::fs::PermissionsExt;
    let _ = tmp.as_file().set_permissions(std::fs::Permissions::from_mode(0o644));
    persist_unique(tmp.into_temp_path(), &to, &file_name(name)).map(|f| added(project, dir, &f))
}

/// Adds a copy of a file on this Mac (instant, and no extra space, on the same APFS volume).
pub fn add_copy(project: &Path, dir: &str, name: &str, from: &Path) -> Result<Value, String> {
    let to = folder_in(project, dir)?;
    if !from.is_file() {
        return Err(format!("{name} is a folder. Add the files in it instead."));
    }
    // An empty reservation would stop APFS from cloning, so only the name is taken from it.
    let path = tempfile::Builder::new().prefix(PART).suffix(".part").tempfile_in(&to).map_err(|e| e.to_string())?.path().to_path_buf();
    let tmp = tempfile::TempPath::try_from_path(&path).map_err(|e| e.to_string())?;
    std::fs::copy(from, &path).map_err(|e| format!("{name}: {e}"))?;
    persist_unique(tmp, &to, &file_name(name)).map(|f| added(project, dir, &f))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(t.path().join("p/Recordings/TAKE_1")).unwrap();
        std::fs::write(t.path().join("p/Video.md"), "script").unwrap();
        std::fs::write(t.path().join("p/.desk-archive.json"), "{}").unwrap();
        std::fs::write(t.path().join("secret.txt"), "outside").unwrap();
        t
    }

    #[test]
    fn stays_inside_the_project() {
        let t = project();
        let p = t.path().join("p");
        std::os::unix::fs::symlink(t.path(), p.join("way out")).unwrap();
        for bad in ["..", "../", "Media/../..", "way out", ".hidden", "Recordings/../../", "nope"] {
            assert!(list(&p, bad).is_err(), "listed {bad}");
            assert!(add_stream(&p, bad, "x.txt", &mut &b"x"[..], 1).is_err(), "wrote to {bad}");
        }
        let v = list(&p, "").unwrap();
        let names: Vec<&str> = v["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Recordings", "Video.md"], "no hidden files and no links out");
        // An absolute folder is read as one in the project, so it can't name anything outside.
        assert!(list(&p, "/etc").is_err());
    }

    #[test]
    fn adds_without_overwriting() {
        let t = project();
        let p = t.path().join("p");
        let a = add_stream(&p, "Media", "shot.png", &mut &b"one"[..], 3).unwrap();
        let b = add_stream(&p, "Media", "../../shot.png", &mut &b"two"[..], 3).unwrap();
        assert_eq!(a["file"]["rel"], "Media/shot.png");
        assert_eq!(b["file"]["rel"], "Media/-..-shot.png", "a path in the name is only a name");
        let c = add_copy(&p, "Media", "shot.png", &t.path().join("secret.txt")).unwrap();
        assert_eq!(c["file"]["rel"], "Media/shot (2).png");
        assert_eq!(std::fs::read(p.join("Media/shot.png")).unwrap(), b"one");
        assert_eq!(std::fs::read(p.join("Media/shot (2).png")).unwrap(), b"outside");
        assert!(add_copy(&p, "Media", "folder", t.path()).is_err());
    }

    #[test]
    fn an_interrupted_upload_leaves_nothing() {
        let t = project();
        let p = t.path().join("p");
        assert!(add_stream(&p, "Media", "clip.mov", &mut &b"half"[..], 100).is_err());
        assert_eq!(std::fs::read_dir(p.join("Media")).unwrap().count(), 0);
    }

    #[test]
    fn names() {
        assert_eq!(file_name("a/b:c.png"), "a-b-c.png");
        assert_eq!(file_name("..\u{0}hidden"), "hidden");
        assert_eq!(file_name("  "), "File");
        assert_eq!(file_name("Zrzut ekranu 2026.png"), "Zrzut ekranu 2026.png");
        let long = file_name(&format!("{}.mov", "ż".repeat(300)));
        assert!(long.len() < 200 && long.ends_with(".mov"));
    }
}
