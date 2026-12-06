//! The workspace and the smart-cover store behind one lock, shared by the window, the sync loop, the
//! agent bridge and the cover generator. Nothing holds the lock across network or Codex calls.

use crate::covers::{self, SmartCovers};
use crate::model::Mode;
use crate::store::Store;
use crate::workspace::Workspace;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

pub struct Desk {
    pub ws: Workspace,
    pub smart: SmartCovers,
}

pub type Shared = Arc<Mutex<Desk>>;

impl Desk {
    /// Opens the data folder the way the app does at launch: load, fold legacy covers into state.json,
    /// and bring covers.json up to date with synced covers.
    pub fn open(root: PathBuf) -> Desk {
        let store = Store::new(root);
        let mut ws = Workspace::open(store);
        let mut smart = SmartCovers::open(&ws.store.root);
        if ws.writable() {
            ws.migrate_covers(smart.export_legacy_covers());
            let live = ws.state.articles.iter().map(|a| a.id.clone()).collect();
            smart.apply_synced_covers(&ws.state.covers, Some(&live));
        }
        Desk { ws, smart }
    }

    pub fn live_ids(&self) -> HashSet<String> {
        self.ws.state.articles.iter().map(|a| a.id.clone()).collect()
    }

    pub fn apply_synced_covers(&mut self) -> bool {
        let live = self.live_ids();
        self.smart.apply_synced_covers(&self.ws.state.covers, Some(&live))
    }

    /// After a generation finishes: store completed suggestions in state.json (so they sync).
    pub fn export_suggestions(&mut self, id: &str, mode: Mode) -> bool {
        if !self.ws.writable() {
            return false;
        }
        match self.smart.export_synced_suggestions(id, mode) {
            Some(s) => self.ws.set_cover_suggestions(id, s, mode).is_ok(),
            None => false,
        }
    }

    /// Chooses (or clears) the cover locally and in state.json.
    pub fn select_cover(&mut self, id: &str, choice: Option<covers::LocalChoice>, mode: Mode) -> bool {
        let synced = choice.as_ref().and_then(|c| self.smart.to_synced_choice(id, c));
        let clear = choice.is_none();
        self.smart.select(id, choice, mode);
        if self.ws.writable() && (clear || synced.is_some()) {
            return self.ws.set_cover_selected(id, synced, crate::model::now(), mode).is_ok();
        }
        false
    }
}

/// Locks, recovering from a poisoned lock (a panic elsewhere must not take the app down).
pub fn lock(s: &Shared) -> MutexGuard<'_, Desk> {
    s.lock().unwrap_or_else(|e| e.into_inner())
}

/// Callback for generation progress: (piece id, status, mode). Called without the lock held.
pub type CoverNotify = Arc<dyn Fn(&str, &str, Mode) + Send + Sync>;

/// Starts a Codex generation in the background. `notify` gets "running", "progress" and the final
/// status. Returns a handle that finishes when all directions are done.
pub fn start_generation(shared: &Shared, id: &str, mode: Mode, auto: bool, notify: CoverNotify) -> anyhow::Result<std::thread::JoinHandle<String>> {
    let job = {
        let mut d = lock(shared);
        let a = d.ws.article(id).cloned().ok_or_else(|| anyhow::anyhow!("No such piece"))?;
        d.smart.begin_generate(&a, mode, auto)?
    };
    notify(&job.id, "running", mode);
    let shared = shared.clone();
    std::thread::Builder::new()
        .name("cover-gen".into())
        .spawn(move || {
            let job = Arc::new(job);
            let n = covers::directions_for(mode).len();
            let mut workers = Vec::with_capacity(n);
            for i in 0..n {
                let job2 = job.clone();
                let shared2 = shared.clone();
                let notify2 = notify.clone();
                match std::thread::Builder::new().name("cover-dir".into()).spawn(move || {
                    let r = covers::run_direction(&job2, i);
                    let pending = lock(&shared2).smart.finish_one(&job2, i, r);
                    if pending > 0 {
                        notify2(&job2.id, "progress", job2.mode);
                    }
                }) {
                    Ok(h) => workers.push(h),
                    Err(e) => {
                        let pending = lock(&shared).smart.finish_one(&job, i, Err(format!("spawn failed: {e}")));
                        if pending > 0 {
                            notify(&job.id, "progress", job.mode);
                        }
                    }
                }
            }
            for w in workers {
                let _ = w.join();
            }
            let status = lock(&shared).smart.finish_generate(&job);
            notify(&job.id, &status, job.mode);
            status
        })
        .map_err(|e| anyhow::anyhow!("couldn't start cover generator thread: {e}"))
}
