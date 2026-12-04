//! Local-only persistence. Same layout as the original Electron app, so data carries over unchanged:
//!
//! ```text
//! ~/Library/Application Support/ContentDesk/   (override with CONTENT_DESK_HOME; WRITING_DESK_HOME still works)
//!   state.json        articles, ideas, goal + per-Mac word history
//!   inbox/            drop .txt / .md files with ideas here
//!   inbox/imported/   processed inbox files are moved here
//!   covers/           default PNG export folder
//!   images/           images placed in pieces (<sha256>.<ext>, synced by hash)
//!   device-id         random id for this Mac
//!   sync.json         sync server URL + on/off
//!   sync-state.json   what the server last confirmed (detects conflicting edits)
//!   projects.json     which folder on this Mac belongs to which project (see projects.rs; never synced)
//! ```
//!
//! Content Desk was called Writing Desk: its folder (…/WritingDesk) is moved to …/ContentDesk on first launch,
//! and a link is left at the old path.

use crate::model::{self, AppState};
use anyhow::{Context, Result};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

pub fn default_root() -> PathBuf {
    let env = std::env::var("CONTENT_DESK_HOME").ok().filter(|e| !e.is_empty()).or_else(|| std::env::var("WRITING_DESK_HOME").ok());
    if let Some(env) = env {
        if !env.is_empty() {
            let p = if env == "~" {
                home()
            } else if let Some(rest) = env.strip_prefix("~/") {
                home().join(rest)
            } else {
                PathBuf::from(env)
            };
            return std::path::absolute(&p).unwrap_or(p);
        }
    }
    let support = home().join("Library").join("Application Support");
    let root = support.join("ContentDesk");
    migrate_from_writing_desk(&support.join("WritingDesk"), &root);
    root
}

/// Moves Writing Desk's data folder to Content Desk's (once), leaving a link behind for anything that still
/// uses the old path.
fn migrate_from_writing_desk(old: &Path, new: &Path) {
    let is_real_dir = fs::symlink_metadata(old).map(|m| m.is_dir()).unwrap_or(false);
    if new.exists() || !is_real_dir {
        return;
    }
    if fs::rename(old, new).is_ok() {
        let _ = std::os::unix::fs::symlink(new, old);
    }
}

/// Write to a temp file in the same folder, then rename: a crash never leaves a half-written file.
pub fn write_atomic(file: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = tmp_name(file);
    fs::write(&tmp, bytes).with_context(|| format!("write {}", tmp.display()))?;
    fs::rename(&tmp, file).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        anyhow::Error::from(e).context(format!("rename to {}", file.display()))
    })
}

pub fn write_atomic_mode(file: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = tmp_name(file);
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(&tmp)?;
    f.write_all(bytes)?;
    drop(f);
    fs::rename(&tmp, file)?;
    Ok(())
}

fn tmp_name(file: &Path) -> PathBuf {
    let n = model::unix_ms() as u64;
    let r: u32 = rand::random();
    let mut s = file.as_os_str().to_owned();
    s.push(format!(".{}.{n}.{r:x}.tmp", std::process::id()));
    PathBuf::from(s)
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    #[serde(rename = "serverURL")]
    pub server_url: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, Default)]
pub struct SyncState {
    pub base: BTreeMap<String, u64>,
    pub last_sync: Option<f64>,
}

#[derive(Clone, Debug)]
pub struct Store {
    pub root: PathBuf,
    pub state_file: PathBuf,
    pub inbox_dir: PathBuf,
    pub imported_dir: PathBuf,
    pub covers_dir: PathBuf,
    pub images_dir: PathBuf,
    pub device_id_file: PathBuf,
    pub sync_config_file: PathBuf,
    pub sync_state_file: PathBuf,
}

impl Store {
    pub fn new(root: PathBuf) -> Store {
        let inbox = root.join("inbox");
        let s = Store {
            state_file: root.join("state.json"),
            imported_dir: inbox.join("imported"),
            inbox_dir: inbox,
            covers_dir: root.join("covers"),
            images_dir: root.join("images"),
            device_id_file: root.join("device-id"),
            sync_config_file: root.join("sync.json"),
            sync_state_file: root.join("sync-state.json"),
            root,
        };
        for d in [&s.root, &s.inbox_dir, &s.imported_dir, &s.covers_dir, &s.images_dir] {
            let _ = fs::create_dir_all(d);
        }
        s
    }

    /// Missing file -> empty state. Unreadable/invalid file -> error (the caller opens read-only).
    pub fn load(&self) -> Result<AppState> {
        if !self.state_file.exists() {
            return Ok(AppState::default());
        }
        let text = fs::read_to_string(&self.state_file)?;
        let v: Value = serde_json::from_str(&text)?;
        model::decode_state(&v)
    }

    pub fn save(&self, state: &AppState) -> Result<()> {
        write_atomic(&self.state_file, model::to_json(state, true).as_bytes())
    }

    pub fn device_id(&self) -> String {
        if let Ok(s) = fs::read_to_string(&self.device_id_file) {
            let s = s.trim();
            if !s.is_empty() {
                return s.to_string();
            }
        }
        let id = model::new_id();
        let _ = fs::write(&self.device_id_file, &id);
        id
    }

    pub fn load_sync_config(&self) -> SyncConfig {
        let v: Option<Value> = fs::read_to_string(&self.sync_config_file).ok().and_then(|t| serde_json::from_str(&t).ok());
        let v = v.unwrap_or(Value::Null);
        SyncConfig {
            server_url: v.get("serverURL").and_then(|s| s.as_str()).unwrap_or("").to_string(),
            enabled: v.get("enabled").and_then(|s| s.as_bool()) == Some(true),
        }
    }

    pub fn save_sync_config(&self, c: &SyncConfig) -> Result<()> {
        write_atomic(&self.sync_config_file, model::to_json(c, true).as_bytes())
    }

    pub fn load_sync_state(&self) -> SyncState {
        let Some(v) = fs::read_to_string(&self.sync_state_file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else {
            return SyncState::default();
        };
        let mut out = SyncState::default();
        if let Some(b) = v.get("base").and_then(|b| b.as_object()) {
            for (k, x) in b {
                let n = match x {
                    Value::Number(n) => n.as_u64().or_else(|| n.to_string().parse().ok()),
                    Value::String(s) => s.parse().ok(),
                    _ => None,
                };
                if let Some(n) = n {
                    out.base.insert(k.to_uppercase(), n);
                }
            }
        }
        out.last_sync = v.get("lastSync").and_then(|x| x.as_f64());
        out
    }

    pub fn save_sync_state(&self, s: &SyncState) -> Result<()> {
        let mut m = serde_json::Map::new();
        m.insert("base".into(), serde_json::to_value(&s.base)?);
        if let Some(l) = s.last_sync {
            m.insert("lastSync".into(), crate::jsnum::value(l));
        }
        write_atomic(&self.sync_state_file, serde_json::to_string_pretty(&Value::Object(m))?.as_bytes())
    }
}
