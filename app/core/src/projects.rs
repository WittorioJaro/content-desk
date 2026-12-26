//! Project folders: every piece is a *project* with its own folder on this Mac, where everything made for it
//! goes (recordings now, edits and exports later):
//!
//! ```text
//! ~/Movies/Content Desk/            (the projects folder, per Mac)
//!   <Project title>/
//!     Article.md                    the X article, kept in step with the app
//!     Video.md                      the YouTube title + script
//!     Images/<sha256>.<ext>         images used in either
//!     Recordings/TAKE_…/            takes from the Record step (see recorder/)
//! ```
//!
//! Which folder belongs to which piece is kept in `projects.json` in the data folder. It is per Mac and never
//! synced: folders hold large media that stays on the Mac it was recorded on. A folder is made the first time
//! a project needs one, and follows the project's title (renamed while nothing is recording into it).

use crate::doc::{self, Block};
use crate::model::Article;
use crate::store;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Default, Clone)]
struct ProjectsFile {
    /// The projects folder, when not the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root: Option<String>,
    /// Piece id -> its folder.
    #[serde(default)]
    folders: BTreeMap<String, String>,
}

pub struct Projects {
    file: PathBuf,
    data: ProjectsFile,
}

/// `~/Movies/Content Desk`, or `CONTENT_DESK_PROJECTS` (for trying a build without touching your projects).
pub fn default_root() -> PathBuf {
    match std::env::var_os("CONTENT_DESK_PROJECTS") {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => store::home().join("Movies").join("Content Desk"),
    }
}

/// A folder name from a title: no path separators or control characters, not hidden, not too long.
pub fn folder_name(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| match c {
            '/' | ':' | '\\' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_start_matches('.').trim();
    let short: String = trimmed.chars().take(80).collect();
    let short = short.trim().trim_end_matches('.').trim().to_string();
    if short.is_empty() { "Untitled project".into() } else { short }
}

/// A project id is a piece's id, or `<piece id>/shorts/<slug>` for a short cut from its video. A short is a whole
/// project folder of its own, inside the video's: `<project>/Shorts/<slug>/`.
///
/// This is the only place ids become folders. A slug is lowercase letters, digits and single dashes, so it can
/// never name anything outside `Shorts/`.
pub fn split_id(id: &str) -> Option<(&str, Option<&str>)> {
    match id.split_once('/') {
        None => Some((id, None)),
        Some((piece, rest)) => {
            let slug = rest.strip_prefix("shorts/")?;
            (!piece.is_empty() && valid_slug(slug)).then_some((piece, Some(slug)))
        }
    }
}

pub fn valid_slug(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !s.starts_with('-')
        && !s.ends_with('-')
        && !s.contains("--")
}

const SHORTS: &str = "Shorts";

/// The shorts in a project folder, by slug.
pub fn shorts(folder: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(folder.join(SHORTS))
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| valid_slug(n))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// The title a project's folder is named after: the X title, else the YouTube title.
pub fn project_title(a: &Article) -> String {
    let x = a.title.trim();
    if !x.is_empty() {
        return x.to_string();
    }
    a.youtube.as_ref().map(|y| y.title.trim().to_string()).unwrap_or_default()
}

impl Projects {
    pub fn load(data_root: &Path) -> Projects {
        let file = data_root.join("projects.json");
        let data = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Projects { file, data }
    }

    fn save(&self) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(&self.data)?;
        store::write_atomic(&self.file, &bytes)
    }

    pub fn root(&self) -> PathBuf {
        self.data.root.as_ref().map(PathBuf::from).unwrap_or_else(default_root)
    }

    pub fn set_root(&mut self, root: Option<PathBuf>) -> Result<()> {
        self.data.root = root.map(|p| p.display().to_string());
        self.save()
    }

    /// The project's folder, if it has one that still exists. Takes a short's id too (`split_id`).
    pub fn folder(&self, id: &str) -> Option<PathBuf> {
        let (piece, short) = split_id(id)?;
        let mut p = PathBuf::from(self.data.folders.get(piece)?);
        if let Some(slug) = short {
            p = p.join(SHORTS).join(slug);
        }
        p.is_dir().then_some(p)
    }

    /// A free path for a folder named after `title` (adds " 2", " 3"… when taken by something else).
    fn free_path(&self, id: &str, title: &str) -> PathBuf {
        let root = self.root();
        let base = folder_name(title);
        for n in 1.. {
            let name = if n == 1 { base.clone() } else { format!("{base} {n}") };
            let p = root.join(&name);
            let ours = self.data.folders.get(id).map(PathBuf::from).as_deref() == Some(p.as_path());
            if ours || !p.exists() {
                return p;
            }
        }
        unreachable!()
    }

    /// The project's folder, made now if it has none (or it was deleted).
    pub fn ensure(&mut self, id: &str, title: &str) -> Result<PathBuf> {
        if let Some(p) = self.folder(id) {
            return Ok(p);
        }
        let p = self.free_path(id, title);
        fs::create_dir_all(&p).with_context(|| format!("create {}", p.display()))?;
        self.data.folders.insert(id.to_string(), p.display().to_string());
        self.save()?;
        Ok(p)
    }

    /// Renames the project's folder to match its title. Returns the new path if it moved.
    /// The caller makes sure nothing is being written into it.
    pub fn follow_title(&mut self, id: &str, title: &str) -> Result<Option<PathBuf>> {
        let Some(cur) = self.folder(id) else { return Ok(None) };
        // Only folders inside the projects folder are renamed (one you moved elsewhere is left alone).
        if cur.parent() != Some(self.root().as_path()) {
            return Ok(None);
        }
        let want = folder_name(title);
        let cur_name = cur.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if cur_name == want || (cur_name.starts_with(&want) && cur_name[want.len()..].trim().parse::<u32>().is_ok()) {
            return Ok(None);
        }
        let next = self.free_path(id, title);
        if next == cur {
            return Ok(None);
        }
        fs::rename(&cur, &next).with_context(|| format!("rename {} to {}", cur.display(), next.display()))?;
        self.data.folders.insert(id.to_string(), next.display().to_string());
        self.save()?;
        Ok(Some(next))
    }

    /// Forget a deleted piece (its folder stays on disk: it may hold recordings).
    pub fn forget(&mut self, id: &str) {
        if self.data.folders.remove(id).is_some() {
            let _ = self.save();
        }
    }
}

/// Markdown for a draft, with images pointing at `Images/` in the project folder. Returns the text and the
/// images it uses.
pub fn markdown(title: &str, body: &str) -> (String, Vec<doc::ImageRef>) {
    let mut out = String::new();
    let t = title.trim();
    if !t.is_empty() {
        out.push_str("# ");
        out.push_str(t);
        out.push_str("\n\n");
    }
    let mut images = vec![];
    for block in doc::parse_body(body) {
        match block {
            Block::H1(s) | Block::H2(s) if s.trim().is_empty() => {}
            Block::H1(s) => out.push_str(&format!("## {s}\n\n")),
            Block::H2(s) => out.push_str(&format!("### {s}\n\n")),
            Block::Hr => out.push_str("---\n\n"),
            Block::Img { alt, hash, ext } => {
                out.push_str(&format!("![{alt}](Images/{hash}.{ext})\n\n"));
                images.push(doc::ImageRef { hash, ext });
            }
            Block::P(s) if s.trim().is_empty() => {}
            Block::P(s) => {
                out.push_str(&s);
                out.push_str("\n\n");
            }
        }
    }
    (out.trim_end().to_string() + "\n", images)
}

/// Writes the project's drafts into its folder (`Article.md`, `Video.md`, `Images/`), only what changed.
pub fn write_drafts(folder: &Path, a: &Article, images_dir: &Path) -> Result<()> {
    let mut drafts: Vec<(&str, String, Vec<doc::ImageRef>)> = vec![];
    if !a.title.trim().is_empty() || !doc::plain_text(&a.body).trim().is_empty() {
        let (md, imgs) = markdown(&a.title, &a.body);
        drafts.push(("Article.md", md, imgs));
    }
    if let Some(y) = &a.youtube {
        if !y.title.trim().is_empty() || !doc::plain_text(&y.body).trim().is_empty() {
            let (md, imgs) = markdown(&y.title, &y.body);
            drafts.push(("Video.md", md, imgs));
        }
    }
    for (name, md, imgs) in drafts {
        let file = folder.join(name);
        if fs::read_to_string(&file).ok().as_deref() != Some(md.as_str()) {
            store::write_atomic(&file, md.as_bytes())?;
        }
        for img in imgs {
            let src = images_dir.join(doc::image_file(&img.hash, &img.ext));
            let dst = folder.join("Images").join(doc::image_file(&img.hash, &img.ext));
            if src.exists() && !dst.exists() {
                fs::create_dir_all(folder.join("Images"))?;
                fs::copy(&src, &dst)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(folder_name("  Hello: world/again  "), "Hello- world-again");
        assert_eq!(folder_name("..."), "Untitled project");
        assert_eq!(folder_name(""), "Untitled project");
        assert_eq!(folder_name(".hidden"), "hidden");
        assert_eq!(folder_name(&"x".repeat(200)).len(), 80);
    }

    #[test]
    fn ensure_and_follow() {
        let tmp = std::env::temp_dir().join(format!("cd-projects-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let mut p = Projects::load(&tmp);
        p.set_root(Some(tmp.join("Projects"))).unwrap();
        let a = p.ensure("a", "My video").unwrap();
        assert_eq!(a, tmp.join("Projects/My video"));
        let b = p.ensure("b", "My video").unwrap();
        assert_eq!(b, tmp.join("Projects/My video 2"));
        assert_eq!(p.ensure("a", "Other").unwrap(), a, "an existing folder is kept");
        assert_eq!(p.follow_title("b", "My video").unwrap(), None, "numbered duplicate already matches");
        let moved = p.follow_title("a", "Renamed").unwrap().unwrap();
        assert_eq!(moved, tmp.join("Projects/Renamed"));
        assert!(moved.is_dir() && !a.exists());
        let again = Projects::load(&tmp);
        assert_eq!(again.folder("a").unwrap(), moved);
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn ids_of_shorts() {
        assert_eq!(split_id("AB-12"), Some(("AB-12", None)));
        assert_eq!(split_id("AB-12/shorts/first-tip"), Some(("AB-12", Some("first-tip"))));
        let long = format!("A/shorts/{}", "x".repeat(65));
        for bad in [
            "A/", "A/shorts", "A/shorts/", "/shorts/x", "A/other/x", "A/shorts/..", "A/shorts/.", "A/shorts/a.b", "A/shorts/a/b",
            "A/shorts/../../x", "A/shorts/a\\b", "A/shorts/Up", "A/shorts/-a", "A/shorts/a-", "A/shorts/a--b", "A/shorts/a b", "A/shorts/é", &long,
        ] {
            assert_eq!(split_id(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_short_lives_in_its_videos_folder() {
        let tmp = std::env::temp_dir().join(format!("cd-shorts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let mut p = Projects::load(&tmp);
        p.set_root(Some(tmp.join("Projects"))).unwrap();
        assert_eq!(p.folder("a/shorts/tip"), None);
        let a = p.ensure("a", "My video").unwrap();
        assert_eq!(p.folder("a/shorts/tip"), None, "looking never makes one");
        assert!(!a.join("Shorts").exists());
        for n in ["tip", "another-one", "Not A Slug", ".hidden"] {
            fs::create_dir_all(a.join("Shorts").join(n)).unwrap();
        }
        fs::write(a.join("Shorts/file"), "").unwrap();
        assert_eq!(p.folder("a/shorts/tip").unwrap(), a.join("Shorts/tip"));
        assert_eq!(p.folder("a/shorts/../.."), None);
        assert_eq!(shorts(&a), ["another-one", "tip"]);
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn md() {
        let h = "a".repeat(64);
        let (md, imgs) = markdown("Title", &format!("# \n# Head\nText\n\n---\n![x](wd-image:{h}.png)"));
        assert_eq!(md, format!("# Title\n\n## Head\n\nText\n\n---\n\n![x](Images/{h}.png)\n"));
        assert_eq!(imgs.len(), 1);
    }
}
