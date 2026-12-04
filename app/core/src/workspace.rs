//! Owns the in-memory state and is the only thing that writes state.json.
//!
//! Safety rule: if an existing state.json can't be read or decoded, the workspace opens read-only and
//! never writes (no edits, no inbox import, no sync), leaving the file untouched for recovery.
//!
//! Saving is coalesced by the host: every mutation marks the workspace dirty, and the host calls
//! [`Workspace::flush`] after a short quiet period (the app) or at the end of a command (the CLI).

use crate::doc;
use crate::inbox::{self, ImportResult};
use crate::model::{self, *};
use crate::spark::{self, NewSpark, Rating, Spark, Status as SparkStatus};
use crate::store::{write_atomic, Store, SyncConfig, SyncState};
use anyhow::{anyhow, bail, Result};
use chrono::NaiveDate;
use std::collections::HashSet;
use std::path::PathBuf;

pub const MAX_IMAGE_BYTES: usize = 20 << 20;

pub fn valid_server_url(text: &str) -> Option<url::Url> {
    let u = url::Url::parse(crate::jsstr::trim(text)).ok()?;
    if (u.scheme() == "http" || u.scheme() == "https") && u.host_str().map_or(false, |h| !h.is_empty()) {
        Some(u)
    } else {
        None
    }
}

pub struct Workspace {
    pub store: Store,
    pub state: AppState,
    pub load_error: Option<String>,
    pub device_id: String,
    pub sync_config: SyncConfig,
    pub sync_state: SyncState,
    pub confirmed_blobs: HashSet<String>,
    dirty: bool,
}

#[derive(Debug)]
pub struct SyncOutcome {
    pub conflicts: i64,
    pub needs_push: bool,
}

impl Workspace {
    pub fn open(store: Store) -> Workspace {
        let (state, load_error) = match store.load() {
            Ok(s) => (s, None),
            Err(e) => (AppState::default(), Some(format!("Couldn't read {} ({e}). The file was left untouched.", store.state_file.display()))),
        };
        let device_id = store.device_id();
        let sync_config = store.load_sync_config();
        let sync_state = store.load_sync_state();
        let mut ws = Workspace { store, state, load_error, device_id, sync_config, sync_state, confirmed_blobs: HashSet::new(), dirty: false };
        if ws.writable() {
            // v1 migration (saved with the next write): give old history this Mac's id, and mark a goal
            // changed from the default as set, so an empty server can't reset it.
            let dev = ws.device_id.clone();
            rename_device(&mut ws.state.accountability, LEGACY_DEVICE, &dev);
            let acc = &mut ws.state.accountability;
            if acc.goal_updated.is_none() && acc.daily_goal != DEFAULT_GOAL {
                acc.goal_updated = Some(1.0 - REF_EPOCH);
            }
        }
        ws
    }

    pub fn writable(&self) -> bool {
        self.load_error.is_none()
    }

    fn guard(&self) -> Result<()> {
        match &self.load_error {
            None => Ok(()),
            Some(e) => bail!("Writing is disabled: {e}"),
        }
    }

    pub fn pending_save(&self) -> bool {
        self.dirty
    }

    /// Writes state.json if anything changed. On failure the change stays in memory (and dirty).
    pub fn flush(&mut self) -> Result<()> {
        if !self.writable() || !self.dirty {
            return Ok(());
        }
        self.store.save(&self.state)?;
        self.dirty = false;
        Ok(())
    }

    fn mutate<R>(&mut self, f: impl FnOnce(&mut AppState, &str) -> R) -> Result<R> {
        self.guard()?;
        let dev = self.device_id.clone();
        let r = f(&mut self.state, &dev);
        self.dirty = true;
        Ok(r)
    }

    pub fn article(&self, id: &str) -> Option<&Article> {
        self.state.article(id)
    }

    pub fn new_article(&mut self) -> Result<String> {
        let t = now();
        let id = new_id();
        let a = Article { id: id.clone(), title: String::new(), body: String::new(), created: t, updated: t, youtube: None, posted: None };
        self.mutate(|s, _| s.articles.insert(0, a))?;
        Ok(id)
    }

    pub fn set_title(&mut self, id: &str, title: &str) -> Result<()> {
        self.mutate(|s, _| {
            if let Some(a) = s.article_mut(id) {
                if a.title != title {
                    a.title = title.to_string();
                    a.updated = now();
                }
            }
        })
    }

    pub fn set_body(&mut self, id: &str, body: &str, date: NaiveDate, record_words: bool) -> Result<()> {
        self.mutate(|s, dev| {
            let Some(a) = s.article_mut(id) else { return };
            if a.body == body {
                return;
            }
            let old = if record_words { word_count(&a.body) } else { 0 };
            a.body = body.to_string();
            a.updated = now();
            if record_words {
                record_edit(&mut s.accountability, old, word_count(body), dev, date);
            }
        })
    }

    pub fn set_youtube_title(&mut self, id: &str, title: &str) -> Result<()> {
        self.mutate(|s, _| {
            let Some(a) = s.article_mut(id) else { return };
            if a.youtube.as_ref().map_or(false, |y| y.title == title) {
                return;
            }
            let (t, b) = (a.title.clone(), a.body.clone());
            let y = a.youtube.get_or_insert(YouTubeDraft { title: t, body: b });
            y.title = title.to_string();
            a.updated = now();
        })
    }

    pub fn set_youtube_body(&mut self, id: &str, body: &str, date: NaiveDate, record_words: bool) -> Result<()> {
        self.mutate(|s, dev| {
            let Some(a) = s.article_mut(id) else { return };
            if a.youtube.as_ref().map_or(false, |y| y.body == body) {
                return;
            }
            let prev = match &a.youtube {
                Some(y) => y.body.clone(),
                None => a.body.clone(),
            };
            let (t, b) = (a.title.clone(), a.body.clone());
            let y = a.youtube.get_or_insert(YouTubeDraft { title: t, body: b });
            y.body = body.to_string();
            a.updated = now();
            if record_words {
                let old = word_count(&prev);
                record_edit(&mut s.accountability, old, word_count(body), dev, date);
            }
        })
    }

    /// Marks the X article or the YouTube video as posted (or not).
    pub fn set_posted(&mut self, id: &str, mode: Mode, on: bool) -> Result<()> {
        self.mutate(|s, _| {
            let Some(a) = s.article_mut(id) else { return };
            if a.is_posted(mode) == on {
                return;
            }
            let mut p = a.posted.clone().unwrap_or_default();
            let v = if on { Some(now()) } else { None };
            if mode.is_yt() { p.youtube = v } else { p.x = v }
            a.posted = if p.is_empty() { None } else { Some(p) };
            a.updated = now();
            if on {
                // The spark this piece was written from is now published.
                for i in s.ideas.iter_mut() {
                    if let Some(sp) = i.spark.as_mut().filter(|sp| sp.piece.as_deref() == Some(id) && sp.status == SparkStatus::Written) {
                        sp.status = SparkStatus::Published;
                        i.updated = Some(now());
                    }
                }
            }
        })
    }

    // ---- Images in pieces ------------------------------------------------------------------------

    /// Absolute path of a stored image, refusing anything that isn't a well-formed reference.
    pub fn image_path(&self, hash: &str, ext: &str) -> Result<PathBuf> {
        if !doc::is_valid_hash(hash) || !doc::IMAGE_EXTS.contains(&ext) {
            bail!("Not an image reference");
        }
        Ok(self.store.images_dir.join(doc::image_file(hash, ext)))
    }

    /// Stores image bytes by content hash (once). Returns (hash, ext).
    pub fn save_image(&self, bytes: &[u8]) -> Result<(String, String)> {
        self.guard()?;
        let kind = doc::sniff_image(bytes).ok_or_else(|| anyhow!("That file isn’t a PNG, JPEG, GIF or WebP image"))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            bail!("Images can be up to {} MB (this one is {:.1} MB)", MAX_IMAGE_BYTES >> 20, bytes.len() as f64 / 1048576.0);
        }
        let hash = doc::sha256_hex(bytes);
        let full = self.image_path(&hash, kind.ext)?;
        if !full.exists() {
            write_atomic(&full, bytes)?;
        }
        Ok((hash, kind.ext.to_string()))
    }

    pub fn delete_article(&mut self, id: &str) -> Result<()> {
        self.mutate(|s, _| {
            s.articles.retain(|a| a.id != id);
            s.tombstones.insert(id.to_string(), now());
            s.covers.remove(id);
            // A piece deleted before it was posted gives its spark back to the backlog.
            for i in s.ideas.iter_mut() {
                if let Some(sp) = i.spark.as_mut().filter(|sp| sp.piece.as_deref() == Some(id)) {
                    sp.piece = None;
                    if sp.status == SparkStatus::Written {
                        sp.status = SparkStatus::Backlog;
                        i.done = false;
                    }
                    i.updated = Some(now());
                }
            }
        })
    }

    pub fn set_cover_selected(&mut self, id: &str, choice: Option<CoverChoice>, at: f64, mode: Mode) -> Result<()> {
        self.mutate(|s, _| {
            let cov = s.covers.entry(id.to_uppercase()).or_default();
            let slot = cov.slot_mut(mode);
            slot.selected = choice;
            slot.selected_at = Some(at);
        })
    }

    pub fn set_cover_suggestions(&mut self, id: &str, sug: CoverSuggestions, mode: Mode) -> Result<()> {
        self.mutate(|s, _| {
            let cov = s.covers.entry(id.to_uppercase()).or_default();
            cov.slot_mut(mode).suggestions = Some(sug);
        })
    }

    /// One-time fold of legacy local covers.json entries into state.json (only for live articles).
    pub fn migrate_covers(&mut self, legacy: std::collections::BTreeMap<String, ArticleCover>) -> bool {
        if !self.writable() {
            return false;
        }
        let live: HashSet<String> = self.state.articles.iter().map(|a| a.id.clone()).collect();
        let mut changed = false;
        for (id, l) in legacy {
            if !live.contains(&id) {
                continue;
            }
            let mut cur = self.state.covers.get(&id).cloned().unwrap_or_default();
            let mut dirty = false;
            if cur.slot.selected_at.is_none() && (l.slot.selected.is_some() || l.slot.selected_at.is_some()) {
                if l.slot.selected.is_some() {
                    cur.slot.selected = l.slot.selected.clone();
                }
                cur.slot.selected_at = Some(l.slot.selected_at.unwrap_or_else(now));
                dirty = true;
            }
            if cur.slot.suggestions.is_none() && l.slot.suggestions.is_some() {
                cur.slot.suggestions = l.slot.suggestions.clone();
                dirty = true;
            }
            if dirty {
                self.state.covers.insert(id, cur);
                changed = true;
            }
        }
        if changed {
            self.dirty = true;
            let _ = self.flush();
        }
        changed
    }

    pub fn set_goal(&mut self, goal: f64) -> Result<()> {
        self.mutate(|s, _| {
            s.accountability.daily_goal = (goal.round() as i64).max(50);
            s.accountability.goal_updated = Some(now());
        })
    }

    /// A line you wrote yourself (in the app): straight to the backlog as your own note.
    pub fn add_idea(&mut self, text: &str, source: &str) -> Result<Option<String>> {
        let Some(t) = spark::clean(text) else { return Ok(None) };
        let id = new_id();
        let source = if source.is_empty() { "added in app".to_string() } else { source.to_string() };
        let idea = Idea { id: id.clone(), text: t, source, added: now(), done: false, updated: None, spark: Some(Spark::own_note()) };
        self.mutate(|s, _| s.ideas.push(idea))?;
        Ok(Some(id))
    }

    /// Delivers a checked spark (see [`spark::validate_new`]) as `new`, waiting for a rating.
    pub fn add_spark(&mut self, n: &NewSpark, added_by: &str) -> Result<String> {
        spark::validate_new(n).map_err(|e| anyhow!(e))?;
        let id = new_id();
        let sp = Spark {
            context: n.context.clone(),
            question: n.question.clone(),
            source: n.source.clone(),
            spark_type: Some(n.spark_type.clone()),
            theme: n.theme.clone(),
            series: n.series.clone(),
            wildcard: n.wildcard,
            ..Spark::with_status(SparkStatus::New)
        };
        let idea = Idea { id: id.clone(), text: n.tension.clone(), source: added_by.to_string(), added: now(), done: false, updated: None, spark: Some(sp) };
        self.mutate(|s, _| s.ideas.push(idea))?;
        Ok(id)
    }

    /// Changes one spark and stamps it, keeping `done` in step with its status. Errors if it doesn't exist.
    pub fn edit_spark(&mut self, id: &str, f: impl FnOnce(&mut Idea)) -> Result<()> {
        self.guard()?;
        let Some(i) = self.state.ideas.iter_mut().find(|i| i.id == id) else { bail!("Spark not found: {id}") };
        f(i);
        i.done = i.status().is_done();
        i.updated = Some(now());
        self.dirty = true;
        Ok(())
    }

    /// Your rating. A new spark moves on: fire to the backlog, meh and no out of the way. A dropped spark
    /// rated fire comes back to the backlog. `reason` / `make_it_fire` of None leave what's there.
    pub fn rate_spark(&mut self, id: &str, rating: Rating, reason: Option<String>, make_it_fire: Option<String>) -> Result<()> {
        self.edit_spark(id, |i| {
            let sp = i.spark_mut();
            sp.rating = Some(rating);
            sp.rated_at = Some(now());
            if reason.is_some() {
                sp.reason = reason.filter(|r| !r.is_empty());
            }
            if make_it_fire.is_some() {
                sp.make_it_fire = make_it_fire.filter(|r| !r.is_empty());
            }
            sp.status = match (sp.status, rating) {
                (SparkStatus::New | SparkStatus::Dropped, Rating::Fire) => SparkStatus::Backlog,
                (SparkStatus::New, _) => SparkStatus::Dropped,
                (s, _) => s,
            };
        })
    }

    pub fn set_spark_status(&mut self, id: &str, status: SparkStatus) -> Result<()> {
        self.edit_spark(id, |i| i.spark_mut().status = status)
    }

    /// Starts an empty piece from a spark (you write it) and links the two.
    pub fn spark_to_piece(&mut self, id: &str) -> Result<String> {
        if !self.state.ideas.iter().any(|i| i.id == id) {
            bail!("Spark not found: {id}");
        }
        let piece = self.new_article()?;
        self.edit_spark(id, |i| {
            let sp = i.spark_mut();
            sp.piece = Some(piece.clone());
            sp.status = SparkStatus::Written;
        })?;
        Ok(piece)
    }

    /// Taste rules, as edited by you ("you") or proposed by an agent.
    pub fn set_taste(&mut self, text: &str, by: &str) -> Result<()> {
        let t = TasteRules { by: by.to_string(), text: text.trim().to_string(), updated: now() };
        self.mutate(|s, _| s.taste = Some(t))
    }

    /// Imports the inbox, saving before any file is archived.
    pub fn import_inbox(&mut self) -> Result<ImportResult> {
        self.guard()?;
        let store = self.store.clone();
        let mut state = self.state.clone();
        let mut saved_ok = false;
        let r = inbox::import(&store, &mut state, &mut |s| {
            store.save(s)?;
            saved_ok = true;
            Ok(())
        });
        if saved_ok {
            // what's on disk now matches `state`
            self.dirty = false;
        }
        self.state = state;
        Ok(r)
    }

    // ---- Sync config --------------------------------------------------------------------------------

    pub fn set_sync_config(&mut self, server_url: &str, enabled: bool) -> Result<()> {
        let c = SyncConfig { server_url: crate::jsstr::trim(server_url).to_string(), enabled };
        if c.enabled && valid_server_url(&c.server_url).is_none() {
            bail!("Sync server URL isn't valid (expected http://host:port)");
        }
        self.store.save_sync_config(&c)?;
        if self.sync_config.server_url != c.server_url {
            self.confirmed_blobs.clear();
        }
        self.sync_config = c;
        Ok(())
    }

    pub fn sync_enabled(&self) -> bool {
        self.sync_config.enabled && valid_server_url(&self.sync_config.server_url).is_some()
    }

    /// Folds a server response into local state and saves it.
    pub fn apply_sync(
        &mut self,
        sent_state: &AppState,
        sent_bases: &std::collections::BTreeMap<String, u64>,
        response: &AppState,
        conflicts: i64,
        base_overrides: Option<std::collections::BTreeMap<String, u64>>,
    ) -> Result<SyncOutcome> {
        self.guard()?;
        let (state, mut base) = crate::merge::reconcile(&self.state, sent_state, response, sent_bases);
        self.state = state;
        if let Some(ov) = base_overrides {
            for (id, raw) in ov {
                let fin = self.state.article(&id);
                let resp = response.article(&id);
                match (fin, resp) {
                    (Some(f), Some(r)) if crate::merge::fingerprint(f) == crate::merge::fingerprint(r) => {
                        base.insert(id, raw);
                    }
                    _ => {
                        if let Some(b) = sent_bases.get(&id) {
                            base.insert(id, *b);
                        } else {
                            base.insert(id, raw);
                        }
                    }
                }
            }
        }
        self.dirty = true;
        self.flush()?;
        self.sync_state = SyncState { base, last_sync: Some(now()) };
        self.store.save_sync_state(&self.sync_state)?;
        let needs_push = self.state != crate::merge::normalized(response);
        Ok(SyncOutcome { conflicts, needs_push })
    }
}

pub fn today() -> NaiveDate {
    model::today()
}
