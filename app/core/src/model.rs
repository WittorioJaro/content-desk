//! Data model shared with the Swift sync server (same JSON on disk and on the wire).
//!
//! Dates are raw numbers: seconds since 2001-01-01 (Apple's reference date), exactly as the Swift side
//! writes them. UUIDs are upper-case strings.

use crate::spark::{self, Spark, Status as SparkStatus};
use crate::{doc, jsnum};
use anyhow::{anyhow, bail, Result};
use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const REF_EPOCH: f64 = 978_307_200.0;
pub const DEFAULT_GOAL: i64 = 500;
pub const LEGACY_DEVICE: &str = "legacy";

/// Seconds since the reference date, now.
pub fn now() -> f64 {
    unix_ms() / 1000.0 - REF_EPOCH
}
pub fn unix_ms() -> f64 {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    (d.as_millis() as f64).max(0.0)
}
pub fn to_unix_ms(r: f64) -> f64 {
    (r + REF_EPOCH) * 1000.0
}
pub fn from_unix_ms(ms: f64) -> f64 {
    ms / 1000.0 - REF_EPOCH
}
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string().to_uppercase()
}
/// ISO-8601 with milliseconds, like JavaScript's `toISOString()`.
pub fn iso(r: Option<f64>) -> Value {
    match r {
        Some(r) if r.is_finite() => {
            let ms = to_unix_ms(r).round() as i64;
            match chrono::Utc.timestamp_millis_opt(ms).single() {
                Some(d) => Value::String(d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
                None => Value::Null,
            }
        }
        _ => Value::Null,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Mode {
    X,
    Youtube,
}
impl Mode {
    pub fn parse(s: Option<&str>) -> Mode {
        if s == Some("youtube") { Mode::Youtube } else { Mode::X }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::X => "x",
            Mode::Youtube => "youtube",
        }
    }
    pub fn is_yt(self) -> bool {
        self == Mode::Youtube
    }
}

// ---- Types ------------------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct YouTubeDraft {
    pub body: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize)]
pub struct Posted {
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "jsnum::opt")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "jsnum::opt")]
    pub youtube: Option<f64>,
}
impl Posted {
    pub fn get(&self, m: Mode) -> Option<f64> {
        if m.is_yt() { self.youtube } else { self.x }
    }
    pub fn is_empty(&self) -> bool {
        self.x.is_none() && self.youtube.is_none()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Article {
    pub body: String,
    #[serde(serialize_with = "jsnum::num")]
    pub created: f64,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub posted: Option<Posted>,
    pub title: String,
    #[serde(serialize_with = "jsnum::num")]
    pub updated: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube: Option<YouTubeDraft>,
}
impl Article {
    pub fn is_posted(&self, m: Mode) -> bool {
        self.posted.as_ref().and_then(|p| p.get(m)).is_some()
    }
    /// Title and body for a mode (YouTube falls back to the article when there's no draft yet).
    pub fn draft(&self, m: Mode) -> (&str, &str) {
        match (&self.youtube, m) {
            (Some(y), Mode::Youtube) => (&y.title, &y.body),
            _ => (&self.title, &self.body),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Idea {
    #[serde(serialize_with = "jsnum::num")]
    pub added: f64,
    pub done: bool,
    pub id: String,
    /// Who added it: an agent's name, "added in app", or the inbox file it came from.
    pub source: String,
    /// The spark record (see [`crate::spark`]). Older ideas have none and read as your own notes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spark: Option<Spark>,
    /// For a spark, its one-line tension.
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "jsnum::opt")]
    pub updated: Option<f64>,
}
impl Idea {
    pub fn last_change(&self) -> f64 {
        self.updated.unwrap_or(self.added)
    }
    pub fn status(&self) -> SparkStatus {
        match &self.spark {
            Some(s) => s.status,
            None if self.done => SparkStatus::Written,
            None => SparkStatus::Backlog,
        }
    }
    /// The spark record, creating the "own note" reading of an older idea on first change.
    pub fn spark_mut(&mut self) -> &mut Spark {
        let status = self.status();
        self.spark.get_or_insert_with(|| Spark { status, ..Spark::own_note() })
    }
}

/// Taste rules: what makes the writer want to write, distilled from ratings. An agent proposes them; the
/// writer's edits are final (agents must pass the version they read, see `set_taste_rules`).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TasteRules {
    /// "you" when edited in the app, otherwise the agent's name.
    pub by: String,
    pub text: String,
    #[serde(serialize_with = "jsnum::num")]
    pub updated: f64,
}
pub const BY_YOU: &str = "you";

pub type Days = BTreeMap<String, i64>;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Accountability {
    pub by_device: BTreeMap<String, Days>,
    pub daily_goal: i64,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "jsnum::opt")]
    pub goal_updated: Option<f64>,
}
impl Default for Accountability {
    fn default() -> Self {
        Accountability { by_device: BTreeMap::new(), daily_goal: DEFAULT_GOAL, goal_updated: None }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverSeed {
    #[serde(default)]
    pub hash: u32,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub sentence_lengths: Vec<i64>,
    #[serde(default)]
    pub word_count: i64,
}

/// A cover choice as synced in state.json: a drawn cover (`gen`) or an image (`image`).
#[derive(Clone, Debug, PartialEq, Serialize, Default)]
pub struct CoverChoice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idea: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<CoverSeed>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Default)]
pub struct Basis {
    pub title: String,
    pub words: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverSuggestions {
    #[serde(serialize_with = "jsnum::num")]
    pub at: f64,
    pub auto_runs: i64,
    pub basis: Basis,
    pub covers: Vec<CoverChoice>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoverSlot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<CoverChoice>,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "jsnum::opt")]
    pub selected_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestions: Option<CoverSuggestions>,
}
impl CoverSlot {
    pub fn is_empty(&self) -> bool {
        self.selected.is_none() && self.selected_at.is_none() && self.suggestions.is_none()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ArticleCover {
    #[serde(flatten)]
    pub slot: CoverSlot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube: Option<CoverSlot>,
}
impl ArticleCover {
    pub fn is_empty(&self) -> bool {
        self.slot.is_empty() && self.youtube.as_ref().map_or(true, |y| y.is_empty())
    }
    pub fn slot(&self, m: Mode) -> Option<&CoverSlot> {
        if m.is_yt() { self.youtube.as_ref() } else { Some(&self.slot) }
    }
    pub fn slot_mut(&mut self, m: Mode) -> &mut CoverSlot {
        if m.is_yt() { self.youtube.get_or_insert_with(CoverSlot::default) } else { &mut self.slot }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Default)]
pub struct AppState {
    pub accountability: Accountability,
    pub articles: Vec<Article>,
    pub covers: BTreeMap<String, ArticleCover>,
    pub ideas: Vec<Idea>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taste: Option<TasteRules>,
    #[serde(serialize_with = "jsnum::map")]
    pub tombstones: BTreeMap<String, f64>,
}
impl AppState {
    pub fn article(&self, id: &str) -> Option<&Article> {
        self.articles.iter().find(|a| a.id == id)
    }
    pub fn article_mut(&mut self, id: &str) -> Option<&mut Article> {
        self.articles.iter_mut().find(|a| a.id == id)
    }
}

// ---- Decoding (lenient, exactly as model.js) ---------------------------------------------------------

fn decode_date(v: &Value, what: &str) -> Result<f64> {
    match v {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).ok_or_else(|| anyhow!("Unrecognised date for {what}: {v}")),
        Value::String(s) => {
            if let Ok(d) = chrono::DateTime::parse_from_rfc3339(s) {
                return Ok(from_unix_ms(d.timestamp_millis() as f64));
            }
            if let Ok(d) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f") {
                if let Some(l) = Local.from_local_datetime(&d).single() {
                    return Ok(from_unix_ms(l.timestamp_millis() as f64));
                }
            }
            bail!("Unrecognised date for {what}: {v}")
        }
        _ => bail!("Unrecognised date for {what}: {v}"),
    }
}

fn present(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null())
}

fn req_str(o: &Map<String, Value>, k: &str, what: &str) -> Result<String> {
    o.get(k).and_then(|v| v.as_str()).map(str::to_string).ok_or_else(|| anyhow!("{what}: missing or invalid \"{k}\""))
}

/// Number.isInteger on a JSON value.
pub fn json_int(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_number()?;
    if let Some(i) = n.as_i64() {
        return Some(i);
    }
    let f = n.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f.abs() < 9.2e18 { Some(f as i64) } else { None }
}

/// `Number(x) | 0`
fn to_i32(v: Option<&Value>) -> i64 {
    let f = match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        Some(Value::Bool(b)) => *b as i64 as f64,
        _ => 0.0,
    };
    if !f.is_finite() { 0 } else { (f.trunc() as i128 as u32) as i32 as i64 }
}

fn as_obj<'a>(v: &'a Value, what: &str) -> Result<&'a Map<String, Value>> {
    v.as_object().ok_or_else(|| anyhow!("{what} is not an object"))
}

fn decode_article(v: &Value) -> Result<Article> {
    let a = as_obj(v, "article")?;
    let mut out = Article {
        id: req_str(a, "id", "article")?.to_uppercase(),
        title: req_str(a, "title", "article")?,
        body: req_str(a, "body", "article")?,
        created: decode_date(a.get("created").unwrap_or(&Value::Null), "article.created")?,
        updated: decode_date(a.get("updated").unwrap_or(&Value::Null), "article.updated")?,
        youtube: None,
        posted: None,
    };
    if let Some(y) = present(a.get("youtube")) {
        let y = as_obj(y, "article.youtube")?;
        out.youtube = Some(YouTubeDraft { title: req_str(y, "title", "article.youtube")?, body: req_str(y, "body", "article.youtube")? });
    }
    if let Some(p) = present(a.get("posted")) {
        let p = as_obj(p, "article.posted")?;
        let mut posted = Posted::default();
        if let Some(x) = present(p.get("x")) {
            posted.x = Some(decode_date(x, "article.posted.x")?);
        }
        if let Some(x) = present(p.get("youtube")) {
            posted.youtube = Some(decode_date(x, "article.posted.youtube")?);
        }
        if !posted.is_empty() {
            out.posted = Some(posted);
        }
    }
    Ok(out)
}

fn decode_idea(v: &Value) -> Result<Idea> {
    let i = as_obj(v, "idea")?;
    Ok(Idea {
        id: req_str(i, "id", "idea")?.to_uppercase(),
        text: req_str(i, "text", "idea")?,
        source: req_str(i, "source", "idea")?,
        added: decode_date(i.get("added").unwrap_or(&Value::Null), "idea.added")?,
        done: i.get("done").and_then(|d| d.as_bool()).ok_or_else(|| anyhow!("idea: missing or invalid \"done\""))?,
        updated: match present(i.get("updated")) {
            Some(u) => Some(decode_date(u, "idea.updated")?),
            None => None,
        },
        spark: present(i.get("spark")).and_then(spark::decode),
    })
}

fn decode_taste(v: &Value) -> Option<TasteRules> {
    let t = v.as_object()?;
    Some(TasteRules {
        by: t.get("by").and_then(|b| b.as_str()).unwrap_or(BY_YOU).to_string(),
        text: t.get("text")?.as_str()?.to_string(),
        updated: decode_date(t.get("updated")?, "taste.updated").ok()?,
    })
}

fn decode_accountability(v: Option<&Value>) -> Result<Accountability> {
    let mut acc = Accountability::default();
    let Some(a) = v.and_then(|v| v.as_object()) else { return Ok(acc) };
    if let Some(g) = json_int(a.get("dailyGoal")) {
        acc.daily_goal = g;
    }
    if let Some(g) = present(a.get("goalUpdated")) {
        acc.goal_updated = Some(decode_date(g, "goalUpdated")?);
    }
    if let Some(bd) = a.get("byDevice").and_then(|b| b.as_object()) {
        for (dev, days) in bd {
            let t = acc.by_device.entry(dev.clone()).or_default();
            if let Some(days) = days.as_object() {
                for (day, n) in days {
                    if let Some(n) = json_int(Some(n)) {
                        t.insert(day.clone(), n);
                    }
                }
            }
        }
    }
    if let Some(h) = a.get("history").and_then(|h| h.as_object()) {
        if !h.is_empty() {
            let legacy = acc.by_device.entry(LEGACY_DEVICE.to_string()).or_default();
            for (day, n) in h {
                if let Some(n) = json_int(Some(n)) {
                    let cur = legacy.get(day).copied().unwrap_or(n);
                    legacy.insert(day.clone(), cur.max(n));
                }
            }
        }
    }
    Ok(acc)
}

pub fn decode_cover_seed(v: &Value) -> Result<CoverSeed> {
    let s = as_obj(v, "cover seed")?;
    let (Some(kw), Some(sl)) = (s.get("keywords").and_then(|k| k.as_array()), s.get("sentenceLengths").and_then(|k| k.as_array())) else {
        bail!("cover seed arrays invalid")
    };
    let hash = match s.get("hash") {
        Some(Value::Number(n)) => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.is_finite() { (f.trunc() as i128 as u64 & 0xffff_ffff) as u32 } else { 0 }
        }
        _ => 0,
    };
    Ok(CoverSeed {
        keywords: kw.iter().map(|k| match k { Value::String(s) => s.clone(), other => other.to_string() }).collect(),
        sentence_lengths: sl.iter().map(|n| to_i32(Some(n))).collect(),
        hash,
        word_count: to_i32(s.get("wordCount")),
    })
}

pub fn decode_cover_choice(v: &Value) -> Result<CoverChoice> {
    let c = as_obj(v, "cover choice")?;
    let kind = req_str(c, "kind", "cover choice")?;
    let mut out = CoverChoice { kind: kind.clone(), ..Default::default() };
    if let Some(Value::String(n)) = c.get("name") {
        out.name = Some(n.clone());
    }
    if kind == "gen" {
        out.style = json_int(c.get("style"));
        out.variant = json_int(c.get("variant"));
        if let Some(s) = present(c.get("seed")) {
            out.seed = Some(decode_cover_seed(s)?);
        }
    } else {
        let s = |k: &str| c.get(k).and_then(|v| v.as_str()).map(str::to_string);
        out.file = s("file");
        out.hash = s("hash");
        out.idea = s("idea");
    }
    Ok(out)
}

fn decode_cover_suggestions(v: &Value) -> Result<CoverSuggestions> {
    let s = as_obj(v, "cover suggestions")?;
    let basis = match s.get("basis").and_then(|b| b.as_object()) {
        Some(b) => Basis {
            title: match b.get("title") {
                Some(Value::String(t)) => t.clone(),
                None | Some(Value::Null) | Some(Value::Bool(false)) => String::new(),
                Some(Value::Number(n)) if n.as_f64() == Some(0.0) => String::new(),
                Some(other) => other.to_string(),
            },
            words: to_i32(b.get("words")),
        },
        None => Basis::default(),
    };
    Ok(CoverSuggestions {
        at: decode_date(s.get("at").unwrap_or(&Value::Null), "cover.suggestions.at")?,
        basis,
        covers: match s.get("covers").and_then(|c| c.as_array()) {
            Some(a) => a.iter().map(decode_cover_choice).collect::<Result<_>>()?,
            None => vec![],
        },
        auto_runs: json_int(s.get("autoRuns")).unwrap_or(0),
    })
}

fn decode_cover_slot(v: &Value) -> Result<CoverSlot> {
    let c = as_obj(v, "cover slot")?;
    let mut out = CoverSlot::default();
    if let Some(s) = present(c.get("selected")) {
        out.selected = Some(decode_cover_choice(s)?);
    }
    if let Some(s) = present(c.get("selectedAt")) {
        out.selected_at = Some(decode_date(s, "cover.selectedAt")?);
    }
    if let Some(s) = present(c.get("suggestions")) {
        out.suggestions = Some(decode_cover_suggestions(s)?);
    }
    Ok(out)
}

fn decode_article_cover(v: &Value) -> Result<ArticleCover> {
    as_obj(v, "article cover")?;
    let mut out = ArticleCover { slot: decode_cover_slot(v)?, youtube: None };
    if let Some(y) = present(v.get("youtube")) {
        let yt = decode_cover_slot(y)?;
        if !yt.is_empty() {
            out.youtube = Some(yt);
        }
    }
    Ok(out)
}

/// Decodes a state.json / server state object. Every top-level field is optional.
pub fn decode_state(raw: &Value) -> Result<AppState> {
    let r = raw.as_object().ok_or_else(|| anyhow!("state is not a JSON object"))?;
    let mut st = AppState::default();
    if let Some(t) = r.get("tombstones").and_then(|t| t.as_object()) {
        for (id, v) in t {
            st.tombstones.insert(id.to_uppercase(), decode_date(v, "tombstone")?);
        }
    }
    if let Some(c) = r.get("covers").and_then(|t| t.as_object()) {
        for (id, v) in c {
            let cov = decode_article_cover(v)?;
            if !cov.is_empty() {
                st.covers.insert(id.to_uppercase(), cov);
            }
        }
    }
    if let Some(a) = present(r.get("articles")) {
        st.articles = a.as_array().ok_or_else(|| anyhow!("articles is not an array"))?.iter().map(decode_article).collect::<Result<_>>()?;
    }
    if let Some(a) = present(r.get("ideas")) {
        st.ideas = a.as_array().ok_or_else(|| anyhow!("ideas is not an array"))?.iter().map(decode_idea).collect::<Result<_>>()?;
    }
    st.taste = present(r.get("taste")).and_then(decode_taste);
    st.accountability = decode_accountability(r.get("accountability"))?;
    Ok(st)
}

/// Canonical JSON (keys sorted, JS number formatting). `pretty` = two-space indent, like the JS app.
pub fn to_json<T: Serialize>(v: &T, pretty: bool) -> String {
    let val = serde_json::to_value(v).expect("serializable");
    if pretty { serde_json::to_string_pretty(&val).unwrap() } else { serde_json::to_string(&val).unwrap() }
}

// ---- Words & accountability ---------------------------------------------------------------------------

/// Words in a body; headings count, markup and image references don't.
pub fn word_count(text: &str) -> i64 {
    if text.is_empty() {
        return 0;
    }
    count_words(&doc::plain_text(text))
}

pub fn count_words(text: &str) -> i64 {
    use unicode_segmentation::UnicodeSegmentation;
    text.unicode_words().count() as i64
}

pub fn day_key(d: NaiveDate) -> String {
    format!("{:04}-{:02}-{:02}", d.year(), d.month(), d.day())
}
pub fn today() -> NaiveDate {
    Local::now().date_naive()
}
pub fn add_days(d: NaiveDate, n: i64) -> NaiveDate {
    d + Duration::days(n)
}

/// Only net *new* words count: deleting text never lowers a day's total.
pub fn record_edit(acc: &mut Accountability, old: i64, new: i64, device: &str, date: NaiveDate) {
    let delta = new - old;
    if delta <= 0 {
        return;
    }
    let days = acc.by_device.entry(device.to_string()).or_default();
    *days.entry(day_key(date)).or_insert(0) += delta;
}

pub fn words_on(acc: &Accountability, date: NaiveDate) -> i64 {
    let k = day_key(date);
    acc.by_device.values().map(|d| d.get(&k).copied().unwrap_or(0)).sum()
}

pub fn goal_met(acc: &Accountability, date: NaiveDate) -> bool {
    acc.daily_goal > 0 && words_on(acc, date) >= acc.daily_goal
}

/// Consecutive days meeting the goal, ending today (or yesterday if today isn't met yet).
pub fn streak(acc: &Accountability, as_of: NaiveDate) -> i64 {
    let mut day = as_of;
    if !goal_met(acc, day) {
        day = add_days(day, -1);
    }
    let mut n = 0;
    while goal_met(acc, day) && n < 100_000 {
        n += 1;
        day = add_days(day, -1);
    }
    n
}

pub fn totals(acc: &Accountability) -> BTreeMap<String, i64> {
    let mut t = BTreeMap::new();
    for days in acc.by_device.values() {
        for (k, v) in days {
            *t.entry(k.clone()).or_insert(0) += v;
        }
    }
    t
}

/// Longest run of goal-met days ever.
pub fn best_streak(acc: &Accountability) -> i64 {
    let t = totals(acc);
    let mut best = 0;
    let mut run = 0;
    let mut prev: Option<NaiveDate> = None;
    for (k, v) in &t {
        if !(acc.daily_goal > 0 && *v >= acc.daily_goal) {
            continue;
        }
        let Ok(date) = NaiveDate::parse_from_str(k, "%Y-%m-%d") else { continue };
        run = match prev {
            Some(p) if day_key(add_days(p, 1)) == *k => run + 1,
            _ => 1,
        };
        best = best.max(run);
        prev = Some(date);
    }
    best
}

/// Last `days` days, oldest first.
pub fn recent(acc: &Accountability, days: i64, as_of: NaiveDate) -> Vec<(String, i64)> {
    (0..days).rev().map(|i| {
        let d = add_days(as_of, -i);
        (day_key(d), words_on(acc, d))
    }).collect()
}

pub fn rename_device(acc: &mut Accountability, from: &str, to: &str) {
    if from == to {
        return;
    }
    let Some(days) = acc.by_device.remove(from) else { return };
    let target = acc.by_device.entry(to.to_string()).or_default();
    for (k, v) in days {
        *target.entry(k).or_insert(0) += v;
    }
}
