//! Merge rules: a faithful port of `WritingDeskCore/Sync.swift` (via the original JavaScript `sync.js`,
//! kept in tests/reference), so this app and the Swift sync server agree exactly. Fingerprints are FNV-1a 64-bit.

use crate::jsstr;
use crate::model::*;
use std::collections::{BTreeMap, HashMap};

const FNV_INIT: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

fn fnv_step(mut h: u64, bytes: &[u8]) -> u64 {
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(FNV_PRIME);
    }
    h
}

/// Content fingerprint (title + body, plus optional YouTube draft and posted marks).
pub fn fingerprint(a: &Article) -> u64 {
    let mut h = fnv_step(FNV_INIT, a.title.as_bytes());
    h = fnv_step(h, &[0xff]);
    h = fnv_step(h, a.body.as_bytes());
    if let Some(y) = &a.youtube {
        h = fnv_step(h, &[0xfe]);
        h = fnv_step(h, y.title.as_bytes());
        h = fnv_step(h, &[0xff]);
        h = fnv_step(h, y.body.as_bytes());
    }
    if let Some(p) = &a.posted {
        if p.x.is_some() {
            h = fnv_step(h, &[0xfd, 0x78]);
        }
        if p.youtube.is_some() {
            h = fnv_step(h, &[0xfd, 0x79]);
        }
    }
    h
}

/// True if `a` wins over `b` (ties keep `a`).
fn article_a_wins(a: &Article, b: &Article) -> bool {
    if a.updated != b.updated {
        return a.updated > b.updated;
    }
    fingerprint(a) >= fingerprint(b)
}
fn newer_article<'a>(a: &'a Article, b: &'a Article) -> &'a Article {
    if article_a_wins(a, b) { a } else { b }
}
fn idea_a_wins(a: &Idea, b: &Idea) -> bool {
    if a.last_change() != b.last_change() {
        return a.last_change() > b.last_change();
    }
    if a.done != b.done {
        return a.done;
    }
    // A copy from a build (or server) that doesn't know sparks yet must not erase the spark record.
    if a.spark.is_some() != b.spark.is_some() {
        return a.spark.is_some();
    }
    jsstr::ge(&a.text, &b.text)
}

/// Taste rules: the newest edit wins (ties broken by text, so every Mac agrees).
pub fn merge_taste(a: Option<&TasteRules>, b: Option<&TasteRules>) -> Option<TasteRules> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if x.updated != y.updated { if x.updated > y.updated { x } else { y } } else if jsstr::ge(&x.text, &y.text) { x } else { y }.clone()),
        (Some(x), None) | (None, Some(x)) => Some(x.clone()),
        (None, None) => None,
    }
}

/// Canonical ordering: newest articles first, ideas in the order they arrived.
pub fn normalize(s: &mut AppState) {
    s.articles.sort_by(|a, b| {
        if a.created != b.created {
            b.created.partial_cmp(&a.created).unwrap_or(std::cmp::Ordering::Equal)
        } else {
            jsstr::cmp(&a.id, &b.id)
        }
    });
    s.ideas.sort_by(|a, b| {
        if a.added != b.added {
            a.added.partial_cmp(&b.added).unwrap_or(std::cmp::Ordering::Equal)
        } else {
            jsstr::cmp(&a.id, &b.id)
        }
    });
}
pub fn normalized(s: &AppState) -> AppState {
    let mut o = s.clone();
    normalize(&mut o);
    o
}

fn choice_sort_key(c: Option<&CoverChoice>) -> String {
    let Some(c) = c else { return String::new() };
    if c.kind == "gen" {
        format!(
            "gen:{}:{}:{}:{}",
            c.style.unwrap_or(0),
            c.variant.unwrap_or(0),
            c.seed.as_ref().map(|s| s.hash).unwrap_or(0),
            c.name.as_deref().unwrap_or("")
        )
    } else {
        format!("img:{}:{}:{}", c.hash.as_deref().unwrap_or(""), c.file.as_deref().unwrap_or(""), c.name.as_deref().unwrap_or(""))
    }
}

fn merge_slot(a: &CoverSlot, b: &CoverSlot) -> CoverSlot {
    let mut out = CoverSlot::default();
    match (a.selected_at, b.selected_at) {
        (Some(x), Some(y)) if x != y => {
            let w = if x > y { a } else { b };
            out.selected = w.selected.clone();
            out.selected_at = w.selected_at;
        }
        (Some(_), None) => {
            out.selected = a.selected.clone();
            out.selected_at = a.selected_at;
        }
        (None, Some(_)) => {
            out.selected = b.selected.clone();
            out.selected_at = b.selected_at;
        }
        _ => {
            out.selected_at = a.selected_at.or(b.selected_at);
            out.selected = if jsstr::ge(&choice_sort_key(a.selected.as_ref()), &choice_sort_key(b.selected.as_ref())) {
                a.selected.clone()
            } else {
                b.selected.clone()
            };
        }
    }
    out.suggestions = match (&a.suggestions, &b.suggestions) {
        (Some(sa), Some(sb)) => {
            let picked = if sa.at != sb.at {
                if sa.at > sb.at { sa } else { sb }
            } else {
                let ka: Vec<String> = sa.covers.iter().map(|c| choice_sort_key(Some(c))).collect();
                let kb: Vec<String> = sb.covers.iter().map(|c| choice_sort_key(Some(c))).collect();
                if jsstr::ge(&ka.join("|"), &kb.join("|")) { sa } else { sb }
            };
            let mut p = picked.clone();
            p.auto_runs = sa.auto_runs.max(sb.auto_runs);
            Some(p)
        }
        (Some(s), None) | (None, Some(s)) => Some(s.clone()),
        (None, None) => None,
    };
    out
}

pub fn merge_cover(a: &ArticleCover, b: &ArticleCover) -> ArticleCover {
    let slot = merge_slot(&a.slot, &b.slot);
    let yt = match (&a.youtube, &b.youtube) {
        (Some(x), Some(y)) => Some(merge_slot(x, y)),
        (Some(x), None) | (None, Some(x)) => Some(x.clone()),
        _ => None,
    };
    ArticleCover { slot, youtube: yt.filter(|y| !y.is_empty()) }
}

/// Insertion-ordered map by id, like a JS `Map`.
struct Ordered<T> {
    items: Vec<T>,
    index: HashMap<String, usize>,
}
impl<T> Ordered<T> {
    fn new() -> Self {
        Ordered { items: vec![], index: HashMap::new() }
    }
}

pub fn merge(x: &AppState, y: &AppState) -> AppState {
    let mut tombstones = x.tombstones.clone();
    for (k, t) in &y.tombstones {
        let cur = tombstones.get(k).copied().unwrap_or(*t);
        tombstones.insert(k.clone(), cur.max(*t));
    }

    let mut arts: Ordered<Article> = Ordered::new();
    for a in x.articles.iter().chain(y.articles.iter()) {
        match arts.index.get(&a.id) {
            Some(&i) => {
                if !article_a_wins(&arts.items[i], a) {
                    arts.items[i] = a.clone();
                }
            }
            None => {
                arts.index.insert(a.id.clone(), arts.items.len());
                arts.items.push(a.clone());
            }
        }
    }
    let mut ideas: Ordered<Idea> = Ordered::new();
    for i in x.ideas.iter().chain(y.ideas.iter()) {
        match ideas.index.get(&i.id) {
            Some(&k) => {
                if !idea_a_wins(&ideas.items[k], i) {
                    ideas.items[k] = i.clone();
                }
            }
            None => {
                ideas.index.insert(i.id.clone(), ideas.items.len());
                ideas.items.push(i.clone());
            }
        }
    }

    let live: Vec<Article> = arts.items.into_iter().filter(|a| tombstones.get(&a.id).map_or(true, |t| a.updated > *t)).collect();
    let live_ids: std::collections::HashSet<&str> = live.iter().map(|a| a.id.as_str()).collect();

    let mut covers = BTreeMap::new();
    let keys: std::collections::BTreeSet<&String> = x.covers.keys().chain(y.covers.keys()).collect();
    for id in keys {
        let cov = match (x.covers.get(id), y.covers.get(id)) {
            (Some(a), Some(b)) => merge_cover(a, b),
            (Some(a), None) | (None, Some(a)) => a.clone(),
            _ => continue,
        };
        if !cov.is_empty() && (live_ids.contains(id.as_str()) || !tombstones.contains_key(id)) {
            covers.insert(id.clone(), cov);
        }
    }

    let mut by_device: BTreeMap<String, Days> = BTreeMap::new();
    for src in [&x.accountability.by_device, &y.accountability.by_device] {
        for (dev, days) in src {
            let t = by_device.entry(dev.clone()).or_default();
            for (k, v) in days {
                let cur = t.get(k).copied().unwrap_or(*v);
                t.insert(k.clone(), cur.max(*v));
            }
        }
    }
    let (gx, gy) = (&x.accountability, &y.accountability);
    let mut acc = Accountability { by_device, daily_goal: DEFAULT_GOAL, goal_updated: None };
    match (gx.goal_updated, gy.goal_updated) {
        (Some(a), Some(b)) if a != b => {
            if a > b {
                acc.daily_goal = gx.daily_goal;
                acc.goal_updated = Some(a);
            } else {
                acc.daily_goal = gy.daily_goal;
                acc.goal_updated = Some(b);
            }
        }
        (Some(a), None) => {
            acc.daily_goal = gx.daily_goal;
            acc.goal_updated = Some(a);
        }
        (None, Some(b)) => {
            acc.daily_goal = gy.daily_goal;
            acc.goal_updated = Some(b);
        }
        (a, _) => {
            acc.daily_goal = gx.daily_goal.max(gy.daily_goal);
            acc.goal_updated = a;
        }
    }

    let taste = merge_taste(x.taste.as_ref(), y.taste.as_ref());
    let mut out = AppState { articles: live, ideas: ideas.items, accountability: acc, tombstones, covers, taste };
    normalize(&mut out);
    out
}

fn fnv_string(s: &str) -> u64 {
    fnv_step(FNV_INIT, s.as_bytes())
}

/// Deterministic id for a conflict copy, so retrying the same sync never creates duplicates.
pub fn conflict_id(a: &Article) -> String {
    let h1 = fnv_string(&a.id);
    let h2 = fingerprint(a) ^ 0x9E3779B97F4A7C15;
    let mut bytes = [0u8; 16];
    for i in 0..8 {
        bytes[i] = ((h1 >> (8 * i)) & 0xff) as u8;
        bytes[8 + i] = ((h2 >> (8 * i)) & 0xff) as u8;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode_upper(bytes);
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// Insertion-ordered article map used by server_merge / reconcile.
struct ById {
    order: Vec<String>,
    map: HashMap<String, Article>,
}
impl ById {
    fn from(list: &[Article]) -> Self {
        let mut s = ById { order: vec![], map: HashMap::new() };
        for a in list {
            s.set(a.clone());
        }
        s
    }
    fn set(&mut self, a: Article) {
        if !self.map.contains_key(&a.id) {
            self.order.push(a.id.clone());
        }
        self.map.insert(a.id.clone(), a);
    }
    fn get(&self, id: &str) -> Option<&Article> {
        self.map.get(id)
    }
    fn into_vec(mut self) -> Vec<Article> {
        self.order.iter().filter_map(|id| self.map.remove(id)).collect()
    }
}

/// The server's merge (the real server is Swift; used for tests).
pub fn server_merge(stored: &AppState, incoming: &AppState, bases: &BTreeMap<String, u64>) -> (AppState, i64) {
    let mut out = merge(stored, incoming);
    let mut by_id = ById::from(&out.articles);
    let stored_by: HashMap<&str, &Article> = stored.articles.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut conflicts = 0;
    for inc in &incoming.articles {
        let key = &inc.id;
        let fi = fingerprint(inc);
        let base = bases.get(key).copied();
        if let Some(st) = stored_by.get(key.as_str()) {
            let fs = fingerprint(st);
            if fi == fs {
                continue;
            }
            if base == Some(fs) {
                let mut a = inc.clone();
                a.updated = inc.updated.max(st.updated);
                by_id.set(a);
            } else if base == Some(fi) {
                by_id.set((*st).clone());
            } else {
                let winner = newer_article(st, inc).clone();
                let loser = if winner.id == st.id && fingerprint(&winner) == fs { inc.clone() } else { (*st).clone() };
                by_id.set(winner.clone());
                let copy_id = conflict_id(&loser);
                if by_id.get(&copy_id).is_none() {
                    by_id.set(Article {
                        id: copy_id,
                        title: format!("{} (conflict copy)", loser.title),
                        body: loser.body.clone(),
                        created: winner.updated,
                        updated: loser.updated,
                        youtube: loser.youtube.clone(),
                        posted: None,
                    });
                    conflicts += 1;
                }
            }
        } else if let Some(t) = out.tombstones.get(key).copied() {
            if base.is_none() || Some(fi) != base {
                let mut a = inc.clone();
                a.updated = inc.updated.max(t + 1.0);
                by_id.set(a);
                if !out.covers.contains_key(key) {
                    let restored = match (stored.covers.get(key), incoming.covers.get(key)) {
                        (Some(s), Some(i)) => Some(merge_cover(s, i)),
                        (Some(s), None) | (None, Some(s)) => Some(s.clone()),
                        _ => None,
                    };
                    if let Some(r) = restored.filter(|r| !r.is_empty()) {
                        out.covers.insert(key.clone(), r);
                    }
                }
            }
        }
    }
    out.articles = by_id.into_vec();
    normalize(&mut out);
    (out, conflicts)
}

/// Applies the server's response locally. The server's version wins, except for edits made on this
/// Mac while the request was in flight: those are kept and pushed next time.
pub fn reconcile(local: &AppState, sent: &AppState, response: &AppState, old_base: &BTreeMap<String, u64>) -> (AppState, BTreeMap<String, u64>) {
    let mut out = merge(response, local);
    let sent_by: HashMap<&str, &Article> = sent.articles.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut by_id = ById::from(&response.articles);
    for l in &local.articles {
        if let Some(s) = sent_by.get(l.id.as_str()) {
            if fingerprint(s) == fingerprint(l) {
                continue;
            }
        }
        let mut keep = l.clone();
        if let Some(r) = by_id.get(&l.id) {
            keep.updated = l.updated.max(r.updated);
        }
        if let Some(deleted) = out.tombstones.get(&l.id).copied() {
            if keep.updated <= deleted {
                keep.updated = deleted + 1.0;
            }
        }
        by_id.set(keep);
    }
    let base_src: Vec<(String, Option<u64>)> = response
        .articles
        .iter()
        .map(|r| {
            let fr = fingerprint(r);
            let b = match by_id.get(&r.id) {
                Some(fin) if fingerprint(fin) == fr => Some(fr),
                _ => match sent_by.get(r.id.as_str()) {
                    Some(s) => Some(fingerprint(s)),
                    None => old_base.get(&r.id).copied(),
                },
            };
            (r.id.clone(), b)
        })
        .collect();
    let tomb = out.tombstones.clone();
    out.articles = by_id.into_vec().into_iter().filter(|a| tomb.get(&a.id).map_or(true, |t| a.updated > *t)).collect();
    let live_ids: std::collections::HashSet<String> = out.articles.iter().map(|a| a.id.clone()).collect();

    for (id, lcov) in &local.covers {
        let scov = sent.covers.get(id);
        let rcov = response.covers.get(id);
        let mut cur = out.covers.get(id).cloned().unwrap_or_default();
        reconcile_slot(&lcov.slot, scov.map(|c| &c.slot), rcov.map(|c| &c.slot), &mut cur.slot);
        if let Some(lyt) = &lcov.youtube {
            let syt = scov.and_then(|c| c.youtube.as_ref());
            let ryt = rcov.and_then(|c| c.youtube.as_ref());
            let mut cur_yt = cur.youtube.clone().unwrap_or_default();
            reconcile_slot(lyt, syt, ryt, &mut cur_yt);
            if !cur_yt.is_empty() {
                cur.youtube = Some(cur_yt);
            }
        }
        if !cur.is_empty() {
            out.covers.insert(id.clone(), cur);
        }
    }
    out.covers.retain(|id, c| !(c.is_empty() || (!live_ids.contains(id) && out.tombstones.contains_key(id))));

    let mut base = BTreeMap::new();
    for (id, b) in base_src {
        if let Some(b) = b {
            base.insert(id, b);
        }
    }
    normalize(&mut out);
    (out, base)
}

fn reconcile_slot(l: &CoverSlot, s: Option<&CoverSlot>, r: Option<&CoverSlot>, cur: &mut CoverSlot) {
    let s_sel_at = s.and_then(|s| s.selected_at);
    if l.selected_at != s_sel_at && l.selected_at.is_some() {
        let lat = l.selected_at.unwrap();
        cur.selected = l.selected.clone();
        cur.selected_at = Some(match r.and_then(|r| r.selected_at) {
            Some(rat) if rat >= lat => rat + 0.001,
            _ => lat,
        });
    }
    let s_sug_at = s.and_then(|s| s.suggestions.as_ref()).map(|x| x.at);
    if let Some(lsug) = &l.suggestions {
        if Some(lsug.at) != s_sug_at {
            let mut ls = lsug.clone();
            let rs = r.and_then(|r| r.suggestions.as_ref());
            if let Some(rs) = rs {
                if rs.at >= ls.at {
                    ls.at = rs.at + 0.001;
                }
                ls.auto_runs = ls.auto_runs.max(rs.auto_runs);
            }
            cur.suggestions = Some(ls);
        }
    }
}
