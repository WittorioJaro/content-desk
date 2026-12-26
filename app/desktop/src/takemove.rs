//! Moving a finished take to another video. Several videos are recorded in one sitting, so a take can end up with
//! the wrong one.

use serde_json::Value;
use std::path::{Path, PathBuf};

fn valid_take(name: &str) -> bool {
    name.len() <= 80 && name.strip_prefix("TAKE_").is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

/// The timeline in `folder` uses a file of this take. One that can't be read counts as using it.
fn uses(folder: &Path, take: &str) -> bool {
    fn mentions(v: &Value, needle: &str) -> bool {
        match v {
            Value::String(s) => s.contains(needle),
            Value::Array(a) => a.iter().any(|v| mentions(v, needle)),
            Value::Object(o) => o.values().any(|v| mentions(v, needle)),
            _ => false,
        }
    }
    let file = folder.join("Edit/edit.json");
    match std::fs::read(&file) {
        Ok(b) => serde_json::from_slice(&b).map_or(true, |v| mentions(&v, &format!("Recordings/{take}/"))),
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
    }
}

/// Moves `Recordings/<take>/` (video, sound, transcript, marks) from one project folder to another.
pub fn move_take(from: &Path, to: &Path, take: &str) -> Result<PathBuf, String> {
    if !valid_take(take) {
        return Err("That isn’t a take.".into());
    }
    if from == to {
        return Err("The take is already in this video.".into());
    }
    let src = from.join("Recordings").join(take);
    if !src.is_dir() {
        return Err("That take isn’t here any more.".into());
    }
    if !src.join(format!("{take}.mov")).is_file() {
        return Err("That take isn’t finished yet. Sync it first, then move it.".into());
    }
    let shorts = wd_core::projects::shorts(from).into_iter().map(|s| from.join("Shorts").join(s));
    if std::iter::once(from.to_path_buf()).chain(shorts).any(|f| uses(&f, take)) {
        return Err("This video’s edit already uses that take, so it stays here.".into());
    }
    let archive: Value = std::fs::read(to.join(".desk-archive.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    if !archive["offloaded"].is_null() {
        return Err("The other video’s files are in the archive. Bring them back first.".into());
    }
    let dst = to.join("Recordings").join(take);
    if dst.symlink_metadata().is_ok() {
        return Err("The other video already has a take with this name.".into());
    }
    std::fs::create_dir_all(to.join("Recordings")).map_err(|e| e.to_string())?;
    // One rename: the take is in one video or the other, never half in both.
    std::fs::rename(&src, &dst).map_err(|e| match e.kind() {
        std::io::ErrorKind::CrossesDevices => "The other video is on another disk. Move the take in Finder.".to_string(),
        _ => format!("Couldn’t move the take: {e}"),
    })?;
    Ok(dst)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn two() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("A"), dir.path().join("B"));
        for t in ["TAKE_1", "TAKE_12"] {
            fs::create_dir_all(a.join("Recordings").join(t)).unwrap();
            fs::write(a.join("Recordings").join(t).join(format!("{t}.mov")), t).unwrap();
            fs::write(a.join("Recordings").join(t).join(format!("{t}_transcript.json")), "{}").unwrap();
        }
        fs::create_dir_all(a.join("Edit")).unwrap();
        fs::create_dir_all(&b).unwrap();
        (dir, a, b)
    }

    #[test]
    fn everything_of_the_take_moves() {
        let (_d, a, b) = two();
        assert_eq!(move_take(&a, &b, "TAKE_1").unwrap(), b.join("Recordings/TAKE_1"));
        assert_eq!(fs::read_to_string(b.join("Recordings/TAKE_1/TAKE_1.mov")).unwrap(), "TAKE_1");
        assert!(b.join("Recordings/TAKE_1/TAKE_1_transcript.json").exists());
        assert!(!a.join("Recordings/TAKE_1").exists());
        assert!(a.join("Recordings/TAKE_12").exists());
        assert!(move_take(&a, &b, "TAKE_1").is_err(), "it's gone from here");
    }

    #[test]
    fn a_take_in_the_edit_stays() {
        let (_d, a, b) = two();
        fs::write(a.join("Edit/edit.json"), json!({ "sources": { "A1": { "path": "Recordings/TAKE_12/TAKE_12.mov" } } }).to_string()).unwrap();
        assert!(move_take(&a, &b, "TAKE_12").unwrap_err().contains("already uses"));
        assert!(a.join("Recordings/TAKE_12/TAKE_12.mov").exists());
        move_take(&a, &b, "TAKE_1").expect("one whose name only starts the same can move");
        fs::write(a.join("Edit/edit.json"), "{ half").unwrap();
        assert!(move_take(&a, &b, "TAKE_12").is_err(), "a timeline that can't be read might use it");
        fs::remove_file(a.join("Edit/edit.json")).unwrap();
        fs::create_dir_all(a.join("Shorts/tip/Edit")).unwrap();
        fs::write(a.join("Shorts/tip/Edit/edit.json"), json!({ "sources": { "A1": { "path": a.join("Recordings/TAKE_12/TAKE_12.mov") } } }).to_string()).unwrap();
        assert!(move_take(&a, &b, "TAKE_12").is_err(), "nor one a short is cut from");
        fs::write(a.join("Shorts/tip/Edit/edit.json"), json!({ "sources": { "A1": { "path": "../../Recordings/TAKE_12/TAKE_12.mov" } } }).to_string()).unwrap();
        assert!(move_take(&a, &b, "TAKE_12").is_err(), "written the way `cdedit shorts` does");
    }

    #[test]
    fn unfinished_taken_and_made_up_names_are_refused() {
        let (_d, a, b) = two();
        fs::remove_file(a.join("Recordings/TAKE_1/TAKE_1.mov")).unwrap();
        assert!(move_take(&a, &b, "TAKE_1").unwrap_err().contains("finished"));
        fs::create_dir_all(b.join("Recordings/TAKE_12")).unwrap();
        assert!(move_take(&a, &b, "TAKE_12").unwrap_err().contains("already has"));
        assert!(a.join("Recordings/TAKE_12/TAKE_12.mov").exists());
        for bad in ["../A", "TAKE_", "TAKE_../x", "TAKE_1/..", "Imported", ""] {
            assert!(move_take(&a, &b, bad).is_err(), "{bad}");
        }
        assert!(move_take(&a, &a, "TAKE_12").is_err());
    }
}
