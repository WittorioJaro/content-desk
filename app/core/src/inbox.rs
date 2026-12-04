//! Ideas inbox: plain .txt / .md files dropped into `inbox/`, one idea per line.
//! Leading bullets (-, *, •, 1.) are stripped; lines starting with # are ignored; case-insensitive
//! duplicates are skipped. A file is moved to `inbox/imported/` only *after* its ideas were saved.

use crate::model::{self, AppState, Idea};
use crate::spark::Spark;
use crate::store::Store;
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::sync::OnceLock;

pub fn parse(text: &str) -> Vec<String> {
    static BULLET: OnceLock<Regex> = OnceLock::new();
    let bullet = BULLET.get_or_init(|| Regex::new(r"^([-*•]|\d+[.)])\s+").unwrap());
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = vec![];
    for raw in text.split('\n') {
        let line = crate::jsstr::trim(raw);
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = bullet.replace(line, "");
        let line = crate::jsstr::trim(&line);
        if !line.is_empty() {
            out.push(line.to_string());
        }
    }
    out
}

pub fn is_inbox_file(name: &str) -> bool {
    let l = name.to_lowercase();
    l.ends_with(".txt") || l.ends_with(".md")
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub added: i64,
    pub archived: Vec<String>,
    pub errors: Vec<String>,
    pub added_ids: Vec<String>,
}

/// read -> add ideas -> persist -> archive, one file at a time.
pub fn import(store: &Store, state: &mut AppState, persist: &mut dyn FnMut(&AppState) -> anyhow::Result<()>) -> ImportResult {
    let mut result = ImportResult::default();
    let mut files: Vec<String> = match fs::read_dir(&store.inbox_dir) {
        Ok(rd) => rd
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| is_inbox_file(n))
            .collect(),
        Err(e) => {
            result.errors.push(format!("Couldn't list inbox: {e}"));
            return result;
        }
    };
    files.sort();
    for name in files {
        let file = store.inbox_dir.join(&name);
        let text = match fs::read(&file) {
            Ok(b) => String::from_utf8_lossy(&b).into_owned(),
            Err(e) => {
                result.errors.push(format!("{name}: couldn't read ({e}); left in inbox"));
                continue;
            }
        };
        let mut next = state.clone();
        let mut seen: HashSet<String> = next.ideas.iter().map(|i| i.text.to_lowercase()).collect();
        let mut ids = vec![];
        for line in parse(&text) {
            let low = line.to_lowercase();
            if seen.contains(&low) {
                continue;
            }
            seen.insert(low);
            let id = model::new_id();
            next.ideas.push(Idea { id: id.clone(), text: line, source: name.clone(), added: model::now(), done: false, updated: None, spark: Some(Spark::own_note()) });
            ids.push(id);
        }
        if let Err(e) = persist(&next) {
            result.errors.push(format!("{name}: couldn't save ideas ({e}); left in inbox"));
            break;
        }
        *state = next;
        result.added += ids.len() as i64;
        result.added_ids.extend(ids);
        let mut dest = store.imported_dir.join(&name);
        if dest.exists() {
            dest = store.imported_dir.join(format!("{}-{name}", (model::unix_ms() / 1000.0).floor() as i64));
        }
        match fs::rename(&file, &dest) {
            Ok(()) => result.archived.push(name),
            Err(e) => result.errors.push(format!("{name}: ideas saved but couldn't archive ({e}); a retry will skip duplicates")),
        }
    }
    result
}
