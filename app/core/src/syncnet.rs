//! One sync round trip with the configured server (port of `Workspace.syncOnce`).
//!
//! The lock is held only to take a snapshot and to fold the response in; uploads, the sync request and
//! downloads happen without it, so typing never waits on the network.

use crate::desk::{lock, Shared};
use crate::doc;
use crate::model::{self, AppState};
use crate::store::write_atomic;
use crate::workspace::valid_server_url;
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct SyncResult {
    pub conflicts: i64,
    pub needs_push: bool,
    pub blobs_downloaded: i64,
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(timeout).build()
}

fn cover_file_path(covers_dir: &std::path::Path, id: &str, file: Option<&str>, hash: &str) -> Option<PathBuf> {
    let rel = crate::covers::safe_cover_rel_path(id, file, Some(hash));
    let full = crate::covers::lexical_join(covers_dir, &rel);
    (full.starts_with(covers_dir) && rel.to_lowercase().ends_with(".png")).then_some(full)
}

/// (hash -> wanted local paths) for every cover and body image the state refers to.
fn referenced_blobs(st: &AppState, covers_dir: &std::path::Path, images_dir: &std::path::Path) -> Vec<(String, PathBuf)> {
    let mut out = vec![];
    for (id, cov) in &st.covers {
        for slot in [Some(&cov.slot), cov.youtube.as_ref()].into_iter().flatten() {
            let mut visit = |c: &model::CoverChoice| {
                if c.kind == "image" {
                    if let Some(h) = c.hash.as_deref().filter(|h| doc::is_valid_hash(h)) {
                        if let Some(p) = cover_file_path(covers_dir, id, c.file.as_deref(), h) {
                            out.push((h.to_string(), p));
                        }
                    }
                }
            };
            if let Some(s) = &slot.selected {
                visit(s);
            }
            for c in slot.suggestions.iter().flat_map(|s| s.covers.iter()) {
                visit(c);
            }
        }
    }
    for a in &st.articles {
        for body in [Some(&a.body), a.youtube.as_ref().map(|y| &y.body)].into_iter().flatten() {
            for img in doc::body_images(body) {
                out.push((img.hash.clone(), images_dir.join(doc::image_file(&img.hash, &img.ext))));
            }
        }
    }
    out
}

fn local_blob_map(refs: &[(String, PathBuf)]) -> HashMap<String, PathBuf> {
    let mut m = HashMap::new();
    for (h, p) in refs {
        if !m.contains_key(h) && p.exists() {
            m.insert(h.clone(), p.clone());
        }
    }
    m
}

fn upload_blob(a: &ureq::Agent, base: &url::Url, hash: &str, path: &PathBuf) -> bool {
    let Ok(bytes) = fs::read(path) else { return false };
    let Some(kind) = doc::sniff_image(&bytes) else { return false };
    if doc::sha256_hex(&bytes) != hash {
        return false;
    }
    let Ok(u) = base.join(&format!("v1/blobs/{hash}")) else { return false };
    matches!(a.put(u.as_str()).set("Content-Type", kind.mime).send_bytes(&bytes), Ok(r) if r.status() == 200)
}

fn status_of(r: std::result::Result<ureq::Response, ureq::Error>) -> Result<(u16, ureq::Response)> {
    match r {
        Ok(r) => Ok((r.status(), r)),
        Err(ureq::Error::Status(code, r)) => Ok((code, r)),
        Err(ureq::Error::Transport(t)) => {
            let msg = t.to_string();
            if msg.contains("timed out") || msg.contains("Timeout") {
                bail!("server did not answer")
            }
            bail!(t.message().map(str::to_string).unwrap_or(msg))
        }
    }
}

/// One round trip with the configured server. Only ever contacts that URL.
pub fn sync_once(shared: &Shared, timeout: Duration) -> Result<SyncResult> {
    // Phase 1: snapshot (locked)
    let (base, sent_state, sent_bases, covers_dir, images_dir, confirmed) = {
        let d = lock(shared);
        if !d.ws.writable() {
            bail!("Writing is disabled: {}", d.ws.load_error.clone().unwrap_or_default());
        }
        let base = valid_server_url(&d.ws.sync_config.server_url).ok_or_else(|| anyhow!("Sync server URL isn't valid (expected http://host:port)"))?;
        (base, d.ws.state.clone(), d.ws.sync_state.base.clone(), d.ws.store.covers_dir.clone(), d.ws.store.images_dir.clone(), d.ws.confirmed_blobs.clone())
    };
    let mut base = base;
    if !base.path().ends_with('/') {
        let p = format!("{}/", base.path());
        base.set_path(&p);
    }
    let a = agent(timeout);
    let mut newly_confirmed: HashSet<String> = HashSet::new();

    // Phase 2: upload blobs the server lacks
    let refs = referenced_blobs(&sent_state, &covers_dir, &images_dir);
    let local = local_blob_map(&refs);
    let to_check: Vec<&String> = local.keys().filter(|h| !confirmed.contains(*h)).collect();
    let mut blobs_supported = true;
    if !to_check.is_empty() {
        let u = base.join("v1/blobs/missing")?;
        let (code, resp) = status_of(a.post(u.as_str()).set("Content-Type", "application/json").send_string(&json!({ "hashes": to_check }).to_string()))?;
        if code == 404 {
            blobs_supported = false;
        } else if code == 200 {
            let data: Value = serde_json::from_str(&resp.into_string()?)?;
            let missing: HashSet<String> = data.get("missing").and_then(|m| m.as_array()).map(|m| m.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
            for h in &to_check {
                if !missing.contains(*h) {
                    newly_confirmed.insert((*h).clone());
                }
            }
            for h in &missing {
                if let Some(p) = local.get(h) {
                    if upload_blob(&a, &base, h, p) {
                        newly_confirmed.insert(h.clone());
                    }
                }
            }
        }
    }

    // Phase 3: the sync request
    let body = json!({ "state": serde_json::to_value(&sent_state)?, "bases": sent_bases });
    let u = base.join("v1/sync")?;
    let (code, resp) = status_of(a.post(u.as_str()).set("Content-Type", "application/json").send_string(&serde_json::to_string(&body)?))?;
    let mut text = String::new();
    std::io::Read::read_to_string(&mut resp.into_reader().take_limit(256 << 20), &mut text)?;
    if code != 200 {
        bail!("Server returned {code}: {}", crate::jsstr::slice(&text, 300));
    }
    let raw: Value = serde_json::from_str(&text)?;
    let caps: HashSet<&str> = raw.get("capabilities").and_then(|c| c.as_array()).map(|c| c.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
    let supports_covers = caps.contains("covers") || raw.get("state").and_then(|s| s.as_object()).map_or(false, |s| s.contains_key("covers"));
    let supports_youtube = caps.contains("youtube");
    let supports_posted = caps.contains("posted");
    let mut response = model::decode_state(raw.get("state").unwrap_or(&Value::Null))?;
    let conflicts = match raw.get("conflicts") {
        Some(Value::Number(n)) => n.as_f64().map(|f| f as i64).unwrap_or(0),
        _ => 0,
    };
    if !supports_covers {
        response.covers = sent_state.covers.clone();
    }
    if !caps.contains("sparks") {
        // An older server drops spark records and taste rules; keep ours.
        let sent_sparks: HashMap<&str, &model::Idea> = sent_state.ideas.iter().map(|i| (i.id.as_str(), i)).collect();
        for r in response.ideas.iter_mut() {
            if r.spark.is_none() {
                if let Some(s) = sent_sparks.get(r.id.as_str()).filter(|s| s.last_change() >= r.last_change()) {
                    r.spark = s.spark.clone();
                }
            }
        }
        if response.taste.is_none() {
            response.taste = sent_state.taste.clone();
        }
    }
    let mut base_overrides: Option<BTreeMap<String, u64>> = None;
    if !supports_posted || !supports_youtube {
        // Older servers drop fields they don't know; keep ours locally and keep each article's base at the
        // server's raw fingerprint so upgrading the server later fast-forwards them cleanly.
        let sent_by: HashMap<&str, &model::Article> = sent_state.articles.iter().map(|a| (a.id.as_str(), a)).collect();
        for r in response.articles.iter_mut() {
            let Some(s) = sent_by.get(r.id.as_str()) else { continue };
            let restore_posted = !supports_posted && s.posted.is_some() && r.posted.is_none();
            let restore_youtube = !supports_youtube && s.youtube.is_some() && r.youtube.is_none();
            if restore_posted || restore_youtube {
                base_overrides.get_or_insert_with(BTreeMap::new).insert(r.id.clone(), crate::merge::fingerprint(r));
                if restore_posted {
                    r.posted = s.posted.clone();
                }
                if restore_youtube {
                    r.youtube = s.youtube.clone();
                }
            }
        }
        if !supports_youtube && supports_covers {
            let live: HashSet<String> = response.articles.iter().map(|a| a.id.clone()).collect();
            for (id, scov) in &sent_state.covers {
                if let Some(syt) = &scov.youtube {
                    if live.contains(id) && response.covers.get(id).map_or(true, |c| c.youtube.is_none()) {
                        response.covers.entry(id.clone()).or_default().youtube = Some(syt.clone());
                    }
                }
            }
        }
    }

    // Phase 4: fold in (locked)
    let (outcome, after_refs) = {
        let mut d = lock(shared);
        d.ws.confirmed_blobs.extend(newly_confirmed.drain());
        let out = d.ws.apply_sync(&sent_state, &sent_bases, &response, conflicts, base_overrides)?;
        let refs = referenced_blobs(&d.ws.state, &covers_dir, &images_dir);
        (out, refs)
    };

    // Phase 5: backfill / download blobs (unlocked)
    let mut downloaded = 0;
    if blobs_supported && supports_covers {
        if let Some(missing) = raw.get("missingBlobs").and_then(|m| m.as_array()).filter(|m| !m.is_empty()) {
            let local = local_blob_map(&after_refs);
            let mut d_unconfirm = vec![];
            for h in missing.iter().filter_map(|x| x.as_str()) {
                d_unconfirm.push(h.to_string());
                if let Some(p) = local.get(h) {
                    if upload_blob(&a, &base, h, p) {
                        newly_confirmed.insert(h.to_string());
                    }
                }
            }
            let mut d = lock(shared);
            for h in d_unconfirm {
                d.ws.confirmed_blobs.remove(&h);
            }
        }
        let mut needed: Vec<(String, Vec<PathBuf>)> = vec![];
        for (h, p) in after_refs {
            if p.exists() {
                continue;
            }
            match needed.iter_mut().find(|(x, _)| *x == h) {
                Some((_, ps)) => {
                    if !ps.contains(&p) {
                        ps.push(p)
                    }
                }
                None => needed.push((h, vec![p])),
            }
        }
        for (hash, paths) in needed {
            let Ok(u) = base.join(&format!("v1/blobs/{hash}")) else { continue };
            let Ok(r) = a.get(u.as_str()).call() else { continue };
            if r.status() != 200 {
                continue;
            }
            let mut buf = vec![];
            if std::io::Read::read_to_end(&mut r.into_reader().take_limit(64 << 20), &mut buf).is_err() {
                continue;
            }
            if doc::sniff_image(&buf).is_none() || doc::sha256_hex(&buf) != hash {
                continue;
            }
            for full in paths {
                if let Some(parent) = full.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = write_atomic(&full, &buf);
            }
            newly_confirmed.insert(hash);
            downloaded += 1;
        }
    }
    if !newly_confirmed.is_empty() {
        lock(shared).ws.confirmed_blobs.extend(newly_confirmed);
    }
    Ok(SyncResult { conflicts: outcome.conflicts, needs_push: outcome.needs_push, blobs_downloaded: downloaded })
}

trait TakeLimit: std::io::Read + Sized {
    fn take_limit(self, n: u64) -> std::io::Take<Self> {
        self.take(n)
    }
}
impl<R: std::io::Read> TakeLimit for R {}
