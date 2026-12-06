//! Agent-facing tools and resources (port of the original JavaScript `tools.js`). Used by the running app's
//! loopback bridge, the stdio MCP server and the `content-desk` CLI.

use crate::covers::{self, LocalChoice, LocalSuggestions};
use crate::desk::{lock, CoverNotify, Desk, Shared};
use crate::doc;
use crate::model::{self, *};
use crate::seed::{seed_from, STYLES};
use crate::spark::{self, Rating, Spark, Status as SparkStatus};
use chrono::TimeZone;
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub const SERVER_INSTRUCTIONS: &str = "Content Desk is a local macOS writing app for drafting X Articles (long-form posts with 5:2 covers) and YouTube videos (scripts/descriptions with 16:9 thumbnails), plus a separate Sparks panel (things to react to, never text) and daily word-count Momentum tracking.

Key concepts:
- **Pieces** are drafted posts. Each piece can hold an X article (title + body + 5:2 cover) and/or a YouTube video draft (youtube_title + youtube_body + 16:9 thumbnail). A piece is \"open\" until its active formats are marked posted, at which point it \"settles\".
- **Body format**: Plain text, one block per line:
  - `# Heading` for a heading
  - `## Subheading` for a subheading
  - `---` for a horizontal divider
  - `![alt](wd-image:<sha256>.<ext>)` for an embedded image (import images first with `attach_image`)
  - Blank lines separate paragraphs. Never wrap plain prose in bold/italic markdown if unnecessary; keep it clean and readable.
- **Covers**: Every piece can have a cover (X: 5:2, YouTube: 16:9). The fastest way to give a new draft a great-looking cover immediately is an offline drawn cover via `cover: { style: \"Horizon\" }` (styles: Bloom, Horizon, Orbit, Rhythm, Mosaic, Waves, optional integer `variant`). You can also set a custom PNG/image via `image_path`, or ask Codex to paint 3 covers with `generate_covers`.
- **Sparks**: The Sparks panel holds short provocations for the writer to react to, never drafts. A spark is a *tension* (one plain line: a contradiction, a belief that might be wrong, a \"wait, why?\"), *context* (1-2 sentences, enough to have an opinion without research), a direct *question* to the writer, and a *source* (link or reference). The writer rates each one fire / meh / no with a one-line reason; fire goes to the backlog, which writing sessions start from. Deliver with `add_sparks`, read ratings and reasons with `list_sparks` (the reasons are the taste signal), record outcomes with `update_spark`, and keep the distilled taste rules with `get_taste_rules` / `set_taste_rules` (the writer's edits are final). Never put post wording, hooks, titles or drafts in a spark. The writer writes everything.
- **Word count & streak**: Agent-written edits default to `count_toward_goal: false` so AI drafts don't inflate the user's personal daily writing streak unless explicitly requested.";

/// What the tools can ask of whoever runs them (the live app, or nothing when offline).
pub trait Host: Send + Sync {
    fn is_live(&self) -> bool {
        false
    }
    fn state_changed(&self) {}
    fn covers_changed(&self, _id: &str, _status: Option<&str>, _mode: Mode) {}
    /// Live sync through the app's loop; returns the app's sync snapshot. None = not live.
    fn sync_now(&self) -> Option<Value> {
        None
    }
    fn focus_piece(&self, _id: &str, _mode: Option<Mode>) {}
    fn cover_notify(&self) -> CoverNotify {
        Arc::new(|_, _, _| {})
    }
}

pub struct Offline;
impl Host for Offline {}

// ---- Helpers ---------------------------------------------------------------------------------------

fn norm_id(v: Option<&Value>) -> Result<String> {
    match v.and_then(|v| v.as_str()).map(crate::jsstr::trim) {
        Some(s) if !s.is_empty() => Ok(s.to_uppercase()),
        _ => bail!("Missing required \"id\" (piece or idea UUID)."),
    }
}

fn norm_mode(v: Option<&Value>) -> Result<Mode> {
    match v {
        None | Some(Value::Null) => Ok(Mode::X),
        Some(Value::String(s)) if s.is_empty() || s == "x" => Ok(Mode::X),
        Some(Value::String(s)) if s == "youtube" => Ok(Mode::Youtube),
        Some(other) => bail!("Invalid mode \"{}\". Expected \"x\" or \"youtube\".", other.as_str().map(str::to_string).unwrap_or_else(|| other.to_string())),
    }
}

fn s<'a>(args: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    args.get(k).and_then(|v| v.as_str())
}
fn b(args: &Map<String, Value>, k: &str) -> Option<bool> {
    args.get(k).and_then(|v| v.as_bool())
}
fn one_line(t: &str) -> String {
    t.replace("\r\n", " ").replace('\n', " ")
}

struct SlotView {
    selected: Option<LocalChoice>,
    suggestions: Option<LocalSuggestions>,
}

fn cover_slot_for(d: &Desk, id: &str, mode: Mode) -> SlotView {
    let smart = d.smart.slot(id, mode);
    let state = d.ws.state.covers.get(id).and_then(|c| c.slot(mode));
    let selected = smart.and_then(|s| s.selected.clone()).or_else(|| state.and_then(|s| s.selected.as_ref()).map(LocalChoice::from_synced));
    let suggestions = smart.and_then(|s| s.suggestions.clone()).or_else(|| {
        state.and_then(|s| s.suggestions.as_ref()).map(|sg| LocalSuggestions {
            status: "ready".into(),
            at: to_unix_ms(sg.at).round(),
            pending: 0,
            covers: sg.covers.iter().map(LocalChoice::from_synced).collect(),
            basis: covers::LocalBasis { title: sg.basis.title.clone(), words: sg.basis.words },
            auto_runs: sg.auto_runs,
            error: None,
            extra: Map::new(),
        })
    });
    SlotView { selected, suggestions }
}

fn has_yt(d: &Desk, a: &Article) -> bool {
    a.youtube.as_ref().map_or(false, |y| !crate::jsstr::trim(&y.title).is_empty() || !crate::jsstr::trim(&doc::plain_text(&y.body)).is_empty())
        || cover_slot_for(d, &a.id, Mode::Youtube).selected.is_some()
}
fn has_x(d: &Desk, a: &Article) -> bool {
    !crate::jsstr::trim(&a.title).is_empty() || !crate::jsstr::trim(&doc::plain_text(&a.body)).is_empty() || cover_slot_for(d, &a.id, Mode::X).selected.is_some() || !has_yt(d, a)
}
fn formats_of(d: &Desk, a: &Article) -> Vec<Mode> {
    let mut v = vec![];
    if has_x(d, a) {
        v.push(Mode::X);
    }
    if has_yt(d, a) {
        v.push(Mode::Youtube);
    }
    v
}
fn shown_formats(d: &Desk, a: &Article, kind: &str) -> Vec<Mode> {
    match kind {
        "x" => if has_x(d, a) { vec![Mode::X] } else { vec![] },
        "youtube" => if has_yt(d, a) { vec![Mode::Youtube] } else { vec![] },
        _ => formats_of(d, a),
    }
}
fn is_settled(d: &Desk, a: &Article, kind: &str) -> bool {
    let fm = shown_formats(d, a, kind);
    !fm.is_empty() && fm.iter().all(|m| a.is_posted(*m))
}

fn format_choice(c: Option<&LocalChoice>, covers_dir: &std::path::Path) -> Value {
    let Some(c) = c else { return Value::Null };
    if c.kind == "gen" {
        let style = c.style.and_then(|i| STYLES.get(i as usize).map(|s| s.to_string())).or_else(|| c.name.clone()).unwrap_or_else(|| c.style.map(|s| s.to_string()).unwrap_or_else(|| "undefined".into()));
        return json!({
            "kind": "drawn",
            "style": style,
            "style_index": c.style,
            "variant": c.variant.unwrap_or(0),
            "keywords": c.seed.as_ref().map(|s| s.keywords.clone()).unwrap_or_default(),
        });
    }
    let mut out = json!({ "kind": "image", "name": c.name, "file": c.file, "hash": c.hash });
    if let Some(i) = &c.idea {
        out["idea"] = json!(i);
    }
    if let Some(f) = &c.file {
        out["path"] = json!(covers_dir.join(f).display().to_string());
    }
    out
}

fn format_cover_slot(d: &Desk, id: &str, mode: Mode) -> Value {
    let v = cover_slot_for(d, id, mode);
    let running = d.smart.is_running(id, Some(mode));
    let dir = &d.smart.covers_dir;
    let mut out = json!({ "selected": format_choice(v.selected.as_ref(), dir) });
    if v.suggestions.is_some() || running {
        let sg = v.suggestions.as_ref();
        let covers: Vec<Value> = sg
            .map(|s| s.covers.iter().enumerate().map(|(i, c)| {
                let mut f = format_choice(Some(c), dir);
                f["index"] = json!(i);
                f
            }).collect())
            .unwrap_or_default();
        out["suggestions"] = json!({
            "status": if running { "running".to_string() } else { sg.map(|s| if s.status.is_empty() { "ready".into() } else { s.status.clone() }).unwrap_or_else(|| "ready".into()) },
            "pending": sg.map_or(0, |s| s.pending),
            "error": sg.and_then(|s| s.error.clone()),
            "covers": covers,
        });
    }
    out
}

fn snippet(body: &str) -> String {
    crate::jsstr::slice(crate::jsstr::trim(&doc::plain_text(body)), 220)
}

fn posted_json(a: &Article) -> Value {
    json!({ "x": iso(a.posted.as_ref().and_then(|p| p.x)), "youtube": iso(a.posted.as_ref().and_then(|p| p.youtube)) })
}

fn format_summary(d: &Desk, a: &Article) -> Value {
    let formats: Vec<&str> = formats_of(d, a).iter().map(|m| m.as_str()).collect();
    let x_cover = cover_slot_for(d, &a.id, Mode::X).selected;
    let yt_cover = cover_slot_for(d, &a.id, Mode::Youtube).selected;
    let dir = &d.smart.covers_dir;
    let mut out = json!({
        "id": a.id, "title": a.title, "snippet": snippet(&a.body), "word_count": word_count(&a.body),
        "formats": formats, "posted": posted_json(a), "settled": is_settled(d, a, "all"),
        "cover": format_choice(x_cover.as_ref(), dir), "created": iso(Some(a.created)), "updated": iso(Some(a.updated)),
    });
    if a.youtube.is_some() || yt_cover.is_some() {
        let yb = a.youtube.as_ref().map(|y| y.body.as_str()).unwrap_or("");
        out["youtube"] = json!({
            "title": a.youtube.as_ref().map(|y| y.title.as_str()).unwrap_or(""),
            "snippet": snippet(yb), "word_count": word_count(yb), "cover": format_choice(yt_cover.as_ref(), dir),
        });
    }
    out
}

fn images_json(d: &Desk, body: &str) -> Value {
    Value::Array(
        doc::body_images(body)
            .into_iter()
            .map(|img| json!({
                "hash": img.hash, "ext": img.ext,
                "markdown": format!("![]({})", doc::image_ref(&img.hash, &img.ext)),
                "path": d.ws.image_path(&img.hash, &img.ext).map(|p| p.display().to_string()).unwrap_or_default(),
            }))
            .collect(),
    )
}

fn format_detail(d: &Desk, a: &Article) -> Value {
    let formats: Vec<&str> = formats_of(d, a).iter().map(|m| m.as_str()).collect();
    let mut out = json!({
        "id": a.id, "title": a.title, "body": a.body, "word_count": word_count(&a.body), "formats": formats,
        "posted": posted_json(a), "settled": is_settled(d, a, "all"), "cover": format_cover_slot(d, &a.id, Mode::X),
        "images": images_json(d, &a.body), "created": iso(Some(a.created)), "updated": iso(Some(a.updated)),
    });
    let yt_slot = format_cover_slot(d, &a.id, Mode::Youtube);
    if a.youtube.is_some() || !yt_slot["selected"].is_null() || yt_slot.get("suggestions").is_some() {
        let yb = a.youtube.as_ref().map(|y| y.body.as_str()).unwrap_or("");
        out["youtube"] = json!({
            "title": a.youtube.as_ref().map(|y| y.title.as_str()).unwrap_or(""),
            "body": yb, "word_count": word_count(yb), "cover": yt_slot, "images": images_json(d, yb),
        });
    }
    out
}

fn format_spark(st: &AppState, i: &Idea) -> Value {
    let sp = i.spark.clone().unwrap_or_else(|| Spark { status: i.status(), ..Spark::own_note() });
    let piece = sp.piece.as_deref().map(|pid| match st.article(pid) {
        Some(a) => json!({ "id": pid, "title": a.title, "posted_x": a.is_posted(Mode::X), "posted_youtube": a.is_posted(Mode::Youtube) }),
        None => json!({ "id": pid, "deleted": true }),
    });
    json!({
        "id": i.id, "tension": i.text, "context": sp.context, "question": sp.question, "source": sp.source,
        "spark_type": sp.spark_type, "theme": sp.theme, "series": sp.series, "wildcard": sp.wildcard,
        "status": sp.status.as_str(), "rating": sp.rating.map(|r| r.as_str()), "reason": sp.reason, "make_it_fire": sp.make_it_fire,
        "rated_at": iso(sp.rated_at), "piece": piece, "published_link": sp.published_link, "result": sp.result,
        "added_by": i.source, "delivered": iso(Some(i.added)), "updated": iso(i.updated),
    })
}

fn rated_since(st: &AppState, since: Option<f64>) -> usize {
    st.ideas.iter().filter_map(|i| i.spark.as_ref()?.rated_at).filter(|t| since.map_or(true, |s| *t > s)).count()
}

fn spark_summary(st: &AppState) -> Value {
    let mut by_status = Map::new();
    for status in SparkStatus::ALL {
        by_status.insert(status.as_str().into(), json!(st.ideas.iter().filter(|i| i.status() == status).count()));
    }
    let mut by_rating = Map::new();
    for r in [Rating::Fire, Rating::Meh, Rating::No] {
        by_rating.insert(r.as_str().into(), json!(st.ideas.iter().filter(|i| i.spark.as_ref().and_then(|s| s.rating) == Some(r)).count()));
    }
    let rules_at = st.taste.as_ref().map(|t| t.updated);
    json!({
        "by_status": by_status, "by_rating": by_rating, "rated_total": rated_since(st, None),
        "taste_rules_updated": iso(rules_at), "rated_since_taste_rules_update": rated_since(st, rules_at),
    })
}

fn format_taste(st: &AppState) -> Value {
    let rules_at = st.taste.as_ref().map(|t| t.updated);
    match &st.taste {
        Some(t) => json!({ "text": t.text, "updated_by": t.by, "edited_by_writer": t.by == BY_YOU, "updated": iso(Some(t.updated)), "rated_total": rated_since(st, None), "rated_since_update": rated_since(st, rules_at) }),
        None => json!({ "text": Value::Null, "updated_by": Value::Null, "edited_by_writer": false, "updated": Value::Null, "rated_total": rated_since(st, None), "rated_since_update": rated_since(st, None) }),
    }
}

/// `since` as a local day ("2026-12-01") or an ISO time.
fn parse_since(v: &str) -> Result<f64> {
    let v = v.trim();
    if let Ok(d) = chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d") {
        let midnight = d.and_hms_opt(0, 0, 0).ok_or_else(|| anyhow!("Invalid day \"{v}\""))?;
        let t = chrono::Local.from_local_datetime(&midnight).earliest().ok_or_else(|| anyhow!("Invalid day \"{v}\""))?;
        return Ok(from_unix_ms(t.timestamp_millis() as f64));
    }
    match chrono::DateTime::parse_from_rfc3339(v) {
        Ok(t) => Ok(from_unix_ms(t.timestamp_millis() as f64)),
        Err(_) => bail!("\"since\" must be a day (2026-12-01) or an ISO time."),
    }
}

fn opt_text(args: &Map<String, Value>, k: &str, max: usize) -> Result<Option<String>> {
    match args.get(k) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(String::new())),
        Some(Value::String(x)) => {
            let t = if k == "result" { x.trim().to_string() } else { spark::clean(x).unwrap_or_default() };
            if t.chars().count() > max {
                bail!("\"{k}\" is too long (max {max} characters).");
            }
            Ok(Some(t))
        }
        Some(_) => bail!("\"{k}\" must be a string."),
    }
}

fn resolve_style(v: &Value) -> Result<i64> {
    if let Some(n) = json_int(Some(v)) {
        if n >= 0 && (n as usize) < STYLES.len() {
            return Ok(n);
        }
    }
    if let Some(s) = v.as_str() {
        let t = crate::jsstr::trim(s).to_lowercase();
        if let Some(i) = STYLES.iter().position(|x| x.to_lowercase() == t) {
            return Ok(i as i64);
        }
    }
    let shown = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
    bail!("Unknown drawn cover style \"{shown}\". Valid styles are: {}.", STYLES.join(", "))
}

pub fn append_text(existing: &str, addition: &str) -> String {
    if addition.is_empty() {
        return existing.to_string();
    }
    if existing.is_empty() {
        return addition.to_string();
    }
    if existing.ends_with("\n\n") || addition.starts_with('\n') {
        return format!("{existing}{addition}");
    }
    if existing.ends_with('\n') {
        return format!("{existing}\n{addition}");
    }
    format!("{existing}\n\n{addition}")
}

fn present(v: Option<&Value>) -> bool {
    !matches!(v, None | Some(Value::Null))
}

/// Applies a cover spec under the lock. Returns the formatted slot.
fn apply_cover_spec(d: &mut Desk, id: &str, spec: &Value, mode: Mode) -> Result<Value> {
    let spec = spec.as_object().ok_or_else(|| anyhow!("Cover specification must be an object."))?;
    if spec.get("clear") == Some(&Value::Bool(true)) {
        d.smart.select(id, None, mode);
        d.ws.set_cover_selected(id, None, now(), mode)?;
        return Ok(format_cover_slot(d, id, mode));
    }
    let has_style = present(spec.get("style"));
    let has_image = s(spec, "image_path").map_or(false, |p| !crate::jsstr::trim(p).is_empty());
    let has_idx = present(spec.get("suggestion_index"));
    let has_name = s(spec, "suggestion_name").map_or(false, |p| !crate::jsstr::trim(p).is_empty());
    let ways = [has_style, has_image, has_idx || has_name].iter().filter(|x| **x).count();
    if ways == 0 {
        bail!("Provide one of: \"style\" ({}), \"image_path\", \"suggestion_index\", \"suggestion_name\", or \"clear\": true.", STYLES.join(", "));
    }
    if ways > 1 {
        bail!("Provide only one cover source at a time (\"style\", \"image_path\", or a Codex suggestion).");
    }
    let choice = if has_style {
        let idx = resolve_style(&spec["style"])?;
        let variant = match spec.get("variant") {
            None => 0,
            Some(v) => {
                let f = v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).unwrap_or(f64::NAN);
                if !f.is_finite() {
                    bail!("\"variant\" must be a non-negative integer.");
                }
                f.floor().max(0.0) as i64
            }
        };
        let a = d.ws.article(id).ok_or_else(|| anyhow!("Piece not found: {id}"))?;
        let (t, bd) = a.draft(mode);
        LocalChoice { kind: "gen".into(), style: Some(idx), variant: Some(variant), seed: Some(seed_from(t, bd)), name: Some(STYLES[idx as usize].into()), ..Default::default() }
    } else if has_image {
        let path = s(spec, "image_path").ok_or_else(|| anyhow!("Missing image_path."))?;
        d.smart.import_cover_file(id, path, s(spec, "name"), mode)?
    } else {
        let v = cover_slot_for(d, id, mode);
        let list = v.suggestions.map(|s| s.covers).unwrap_or_default();
        if list.is_empty() {
            bail!("No Codex cover suggestions exist yet for this piece ({}). Call generate_covers first, or choose a drawn \"style\".", mode.as_str());
        }
        if has_idx {
            let raw = &spec["suggestion_index"];
            let idx = raw.as_f64().map(|f| f.floor()).unwrap_or(f64::NAN);
            if !idx.is_finite() || idx < 0.0 || idx as usize >= list.len() {
                bail!("suggestion_index {raw} out of range (0..{}).", list.len() as i64 - 1);
            }
            list[idx as usize].clone()
        } else {
            let wanted = s(spec, "suggestion_name").ok_or_else(|| anyhow!("Missing suggestion_name."))?;
            let target = crate::jsstr::trim(wanted).to_lowercase();
            match list.iter().find(|c| c.name.as_deref().unwrap_or("").to_lowercase() == target) {
                Some(c) => c.clone(),
                None => {
                    let names: Vec<&str> = list.iter().filter_map(|c| c.name.as_deref()).filter(|n| !n.is_empty()).collect();
                    bail!("No suggestion named \"{wanted}\". Available: {}.", if names.is_empty() { "none".into() } else { names.join(", ") });
                }
            }
        }
    };
    let mut keep = choice;
    keep.idea = None;
    keep.at = None;
    d.select_cover(id, Some(keep), mode);
    Ok(format_cover_slot(d, id, mode))
}

fn cover_spec_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": format!("Cover/thumbnail to apply. Provide either an offline drawn style ({{ style, variant? }}) or a local image file ({{ image_path, name? }}). Drawn styles: {}.", STYLES.join(", ")),
        "properties": {
            "style": { "type": "string", "enum": STYLES, "description": format!("Offline deterministic cover art style drawn from the piece's words ({}).", STYLES.join(", ")) },
            "variant": { "type": "integer", "minimum": 0, "description": "Optional composition/palette shuffle variant (0, 1, 2, ...). Defaults to 0." },
            "image_path": { "type": "string", "description": "Absolute path to a local image file (PNG preferred; JPEG/GIF/WebP converted to PNG on macOS) to import and set as the cover." },
            "name": { "type": "string", "description": "Optional display label when using image_path." },
        }
    })
}

// ---- Tool table ------------------------------------------------------------------------------------

pub struct ToolDef {
    pub name: &'static str,
    pub mutates: bool,
    pub description: String,
    pub annotations: Value,
    pub input_schema: Value,
}

fn ann(read_only: bool, destructive: bool, idempotent: bool, open_world: bool) -> Value {
    json!({ "readOnlyHint": read_only, "destructiveHint": destructive, "idempotentHint": idempotent, "openWorldHint": open_world })
}

fn obj(props: Value, required: &[&str]) -> Value {
    let mut o = json!({ "type": "object", "additionalProperties": false, "properties": props });
    if !required.is_empty() {
        o["required"] = json!(required);
    }
    o
}

pub fn tool_defs() -> Vec<ToolDef> {
    let styles = STYLES.join(", ");
    let mode_prop = |d: &str| json!({ "type": "string", "enum": ["x", "youtube"], "description": d });
    vec![
        ToolDef { name: "get_status", mutates: false, annotations: ann(true, false, true, false),
            description: "Get an overview of Content Desk: open/settled piece counts, prompt counts, today’s writing progress and streak, daily goal, sync state, Codex cover-generation availability, and whether the desktop app is currently running live.".into(),
            input_schema: obj(json!({}), &[]) },
        ToolDef { name: "list_pieces", mutates: false, annotations: ann(true, false, true, false),
            description: "List and search drafted pieces (X articles and YouTube videos), newest updated first. Returns summaries (id, title, snippet, word count, formats, posted/settled status, cover) without full bodies. Use get_piece to read the full text of a piece.".into(),
            input_schema: obj(json!({
                "query": { "type": "string", "description": "Optional case-insensitive search substring matched across X and YouTube titles and bodies." },
                "kind": { "type": "string", "enum": ["all", "x", "youtube"], "description": "Filter by format: \"all\" (default), \"x\" (X articles), or \"youtube\" (YouTube videos)." },
                "status": { "type": "string", "enum": ["all", "open", "settled"], "description": "Filter by status: \"all\" (default), \"open\" (unposted drafts), or \"settled\" (posted pieces)." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Maximum number of pieces to return (default 50)." },
            }), &[]) },
        ToolDef { name: "get_piece", mutates: false, annotations: ann(true, false, true, false),
            description: "Read a single piece in full by ID, including its X article title/body, YouTube title/body (if any), word counts, posted status, selected cover and Codex cover suggestions, and embedded images.".into(),
            input_schema: obj(json!({ "id": { "type": "string", "description": "UUID of the piece (from list_pieces or create_piece)." } }), &["id"]) },
        ToolDef { name: "create_piece", mutates: true, annotations: ann(false, false, false, false),
            description: "Create a new drafted piece (X article and/or YouTube video) in a single call, optionally setting its title, body, cover/thumbnail, and opening it in the desktop app. Call this once per post (in parallel for multiple ideas). Body uses one block per line: \"# Heading\", \"## Subheading\", \"---\" divider, blank lines between paragraphs, and \"![alt](wd-image:<hash>.<ext>)\" for images.".into(),
            input_schema: obj(json!({
                "title": { "type": "string", "description": "X article title (single line)." },
                "body": { "type": "string", "description": "X article body text. Supports \"# Heading\", \"## Subheading\", \"---\" dividers, and blank-line-separated paragraphs." },
                "youtube_title": { "type": "string", "description": "Optional YouTube video title." },
                "youtube_body": { "type": "string", "description": "Optional YouTube script, outline, or description." },
                "cover": cover_spec_schema(),
                "youtube_cover": cover_spec_schema(),
                "count_toward_goal": { "type": "boolean", "description": "If true, counts the added words toward today’s personal writing goal/streak. Defaults to false so AI-drafted text does not inflate the user’s writing streak." },
                "open": { "type": "boolean", "description": "If true and the Content Desk desktop app is open, switches the editor to this new piece." },
            }), &[]) },
        ToolDef { name: "update_piece", mutates: true, annotations: ann(false, false, false, false),
            description: "Update an existing piece’s title, body (replace or append), YouTube title/body (replace or append), or posted status. Only the fields you pass are modified.".into(),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the piece to update." },
                "title": { "type": "string", "description": "New X article title." },
                "body": { "type": "string", "description": "Replace the entire X article body." },
                "append_body": { "type": "string", "description": "Append text to the end of the X article body (mutually exclusive with \"body\")." },
                "youtube_title": { "type": "string", "description": "New YouTube video title." },
                "youtube_body": { "type": "string", "description": "Replace the entire YouTube body." },
                "append_youtube_body": { "type": "string", "description": "Append text to the end of the YouTube body (mutually exclusive with \"youtube_body\")." },
                "posted_x": { "type": "boolean", "description": "Mark (true) or unmark (false) the X article as posted." },
                "posted_youtube": { "type": "boolean", "description": "Mark (true) or unmark (false) the YouTube video as posted." },
                "count_toward_goal": { "type": "boolean", "description": "If true, net new words count toward today’s personal writing streak. Defaults to false." },
            }), &["id"]) },
        ToolDef { name: "delete_piece", mutates: true, annotations: ann(false, true, false, false),
            description: "Permanently delete a piece and its covers (records a tombstone so deletion also syncs to other Macs).".into(),
            input_schema: obj(json!({ "id": { "type": "string", "description": "UUID of the piece to delete." } }), &["id"]) },
        ToolDef { name: "open_piece", mutates: false, annotations: ann(false, false, true, false),
            description: "Switch the open Content Desk desktop window to display a specific piece (and optionally switch between X Article and YouTube mode). Only affects the UI when Content Desk is currently running.".into(),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the piece to show in the editor." },
                "mode": mode_prop("Optional editor mode to switch to (\"x\" or \"youtube\")."),
            }), &["id"]) },
        ToolDef { name: "set_cover", mutates: true, annotations: ann(false, false, true, false),
            description: format!("Set or remove the cover (X: 5:2) or thumbnail (YouTube: 16:9) of a piece. Choose one of four ways: (1) offline drawn art via \"style\" ({styles}) + optional \"variant\" (0, 1, 2…); (2) custom image file via \"image_path\"; (3) pick an existing Codex suggestion via \"suggestion_index\" or \"suggestion_name\"; or (4) remove the cover with \"clear\": true."),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the piece." },
                "mode": mode_prop("Target slot: \"x\" for 5:2 article cover (default) or \"youtube\" for 16:9 thumbnail."),
                "style": { "type": "string", "enum": STYLES, "description": format!("Offline drawn art style ({styles}).") },
                "variant": { "type": "integer", "minimum": 0, "description": "Shuffle variant for drawn art (0, 1, 2…). Defaults to 0." },
                "image_path": { "type": "string", "description": "Absolute path to a local image file (PNG, or JPEG/GIF/WebP converted to PNG on macOS)." },
                "name": { "type": "string", "description": "Optional display label when setting a cover from image_path." },
                "suggestion_index": { "type": "integer", "minimum": 0, "description": "0-based index into existing Codex cover suggestions for this piece/mode." },
                "suggestion_name": { "type": "string", "description": "Name of an existing Codex suggestion (e.g. \"Bold\", \"Atmosphere\", \"Object\" for X; \"Hook\", \"Story\", \"Graphic\" for YouTube)." },
                "clear": { "type": "boolean", "description": "If true, removes the currently selected cover/thumbnail." },
            }), &["id"]) },
        ToolDef { name: "generate_covers", mutates: true, annotations: ann(false, false, false, true),
            description: "Ask Content Desk’s Codex CLI integration to paint 3 cover images (X: 5:2 Bold/Atmosphere/Object; YouTube: 16:9 Hook/Story/Graphic) from the piece’s title and opening (~180 words). Requires the `codex` CLI to be installed on this Mac. Can run in the background when the desktop app is open, or wait until images are ready.".into(),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the piece." },
                "mode": mode_prop("\"x\" for 5:2 covers (default) or \"youtube\" for 16:9 thumbnails."),
                "wait": { "type": "boolean", "description": "Wait for Codex to finish generating (usually 30–60 s) and return the generated covers. Defaults to false when desktop app is running (runs in background), and always true when the desktop app is closed." },
                "auto_select": { "type": "boolean", "description": "When waiting and at least one cover is generated, automatically select the first generated cover on the piece." },
            }), &["id"]) },
        ToolDef { name: "attach_image", mutates: true, annotations: ann(false, false, false, false),
            description: "Import a local image file (PNG, JPEG, GIF, or WebP, up to 20 MB) into Content Desk’s synced image store and return its `![alt](wd-image:<hash>.<ext>)` markdown line. Optionally appends it directly to a piece’s body.".into(),
            input_schema: obj(json!({
                "file_path": { "type": "string", "description": "Absolute path to a local PNG, JPEG, GIF, or WebP file." },
                "alt": { "type": "string", "description": "Optional alt text for the image." },
                "piece_id": { "type": "string", "description": "Optional piece UUID to append the image block to." },
                "mode": mode_prop("Draft body to append to when piece_id is given (default \"x\")."),
            }), &["file_path"]) },
        ToolDef { name: "list_sparks", mutates: false, annotations: ann(true, false, true, false),
            description: "List sparks in the Sparks panel, newest first, with the writer's ratings (fire/meh/no), one-line reasons and \"make it fire\" notes, plus a summary (counts by status and rating, how many were rated since the taste rules last changed). Read this before delivering a batch so you don't repeat a tension, and when updating the taste rules. Reasons on meh are the most useful near-misses.".into(),
            input_schema: obj(json!({
                "status": { "type": "string", "enum": ["all", "new", "backlog", "written", "published", "dropped", "rated", "unrated"], "description": "Filter: \"new\" (delivered, not rated yet), \"backlog\" (rated fire or the writer's own notes), \"written\", \"published\", \"dropped\", \"rated\", \"unrated\", or \"all\" (default)." },
                "rating": { "type": "string", "enum": ["fire", "meh", "no"], "description": "Only sparks with this rating." },
                "since": { "type": "string", "description": "Only sparks delivered on or after this local day (\"2026-12-01\") or ISO time." },
                "query": { "type": "string", "description": "Case-insensitive search across tension, context, question, theme, series and reason." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum sparks to return (default 100)." },
            }), &[]) },
        ToolDef { name: "add_sparks", mutates: true, annotations: ann(false, false, false, false),
            description: "Deliver sparks (a daily batch is 10-15, about 20% wildcards) to the Sparks panel, where the writer rates them. Each spark must be a tension packaged as an invitation to argue, not a topic or a data point: \"tension\" (one plain line, specific: a name, a number or a moment, something a smart person could disagree with), \"context\" (1-2 sentences, no jargon), \"question\" (asks the writer directly for a reaction, ends with \"?\"), \"source\" (link or reference), \"spark_type\". Never include post wording, hooks, titles or drafts: the writer writes everything. Sparks that break the rules are rejected with the reason; tensions already in the library are skipped.".into(),
            input_schema: obj(json!({
                "sparks": { "type": "array", "minItems": 1, "maxItems": 30, "items": {
                    "type": "object", "additionalProperties": false,
                    "properties": {
                        "tension": { "type": "string", "maxLength": spark::MAX_TENSION, "description": "One line in plain language: the contradiction, the belief that might be wrong, the \"wait, why?\". E.g. \"Amazon cut 14,000 jobs and the stock went up.\"" },
                        "context": { "type": "string", "maxLength": spark::MAX_CONTEXT, "description": "1-2 sentences, enough to form an opinion without researching. Optional only for my-own-note." },
                        "question": { "type": "string", "maxLength": spark::MAX_QUESTION, "description": "A direct question inviting a reaction, ending with \"?\". E.g. \"Do you buy that?\", \"Have you seen this in your own work?\"" },
                        "source": { "type": "string", "description": "Link or reference (primary sources welcome as raw material). Optional only for my-own-note, where it can name the note." },
                        "spark_type": { "type": "string", "enum": spark::SPARK_TYPES, "description": "contrarian (everyone says X, evidence shows Y), data-vs-story (a real number that contradicts the common story), disagreement (two smart people completely disagree), quietly-changed (used to be true, quietly stopped), niche-take (a practitioner take that would anger the mainstream), my-own-note (something the writer said earlier and never followed up), other." },
                        "theme": { "type": "string", "description": "Topic area, e.g. \"AI agents at work\"." },
                        "series": { "type": "string", "description": "Recurring series this spark is meant for, if any." },
                        "wildcard": { "type": "boolean", "description": "True for the ~20% outside the writer's usual pattern (keeps the feed out of a bubble)." },
                    },
                    "required": ["tension", "question", "spark_type"],
                }, "description": "The sparks to deliver." },
                "added_by": { "type": "string", "description": "Your name as shown on each spark (e.g. \"Elon\"). Defaults to \"agent\"." },
            }), &["sparks"]) },
        ToolDef { name: "update_spark", mutates: true, annotations: ann(false, false, true, false),
            description: "Update one spark: record a rating and reason the writer gave you in chat (fire moves a new spark to the backlog, meh/no drop it), change its status, link the piece it became, or log the published link and how it performed (views, likes, replies, the writer's own feeling). Only the fields you pass change; pass null to clear a text field.".into(),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the spark (from list_sparks or add_sparks)." },
                "rating": { "type": "string", "enum": ["fire", "meh", "no"], "description": "The writer's rating. Only record what the writer actually said." },
                "reason": { "type": ["string", "null"], "description": "The writer's one-line reason, in the writer's words." },
                "make_it_fire": { "type": ["string", "null"], "description": "What would turn it into a fire, in the writer's words." },
                "status": { "type": "string", "enum": ["new", "backlog", "written", "published", "dropped"], "description": "Move the spark." },
                "piece_id": { "type": ["string", "null"], "description": "UUID of the piece written from this spark." },
                "published_link": { "type": ["string", "null"], "description": "Link to the published post. Setting it marks the spark published unless you pass a status." },
                "result": { "type": ["string", "null"], "description": "How it performed: numbers you verified plus the writer's own take." },
                "theme": { "type": ["string", "null"], "description": "Retag the topic area." },
                "series": { "type": ["string", "null"], "description": "Retag the series." },
            }), &["id"]) },
        ToolDef { name: "get_taste_rules", mutates: false, annotations: ann(true, false, true, false),
            description: "Read the taste rules: the short, plain-language rules distilled from the writer's ratings, reasons and make-it-fire notes, used to filter future batches. Says who changed them last and how many sparks were rated since. Pass the returned \"updated\" to set_taste_rules.".into(),
            input_schema: obj(json!({}), &[]) },
        ToolDef { name: "set_taste_rules", mutates: true, annotations: ann(false, false, false, false),
            description: "Replace the taste rules (every 1-2 weeks or ~100 rated sparks). Read them first with get_taste_rules and keep every rule the writer wrote or edited: the writer's edits are final. Rules are concrete and plain (\"Prefers personal stakes over industry news.\"). Fails if the rules changed since you read them.".into(),
            input_schema: obj(json!({
                "text": { "type": "string", "minLength": 1, "maxLength": 8000, "description": "The full rules, one per line (Markdown bullets are fine)." },
                "expected_updated": { "type": ["string", "null"], "description": "The \"updated\" value get_taste_rules returned (null if there were no rules yet)." },
                "by": { "type": "string", "description": "Your name (e.g. \"Elon\"). Defaults to \"agent\"." },
            }), &["text", "expected_updated"]) },
        ToolDef { name: "import_inbox", mutates: true, annotations: ann(false, false, true, false),
            description: "Import any pending .txt or .md files from the Content Desk inbox/ folder (the writer's quick notes and memo lines, one per line) into the Sparks backlog as the writer's own notes, and archive processed files to inbox/imported/.".into(),
            input_schema: obj(json!({}), &[]) },
        ToolDef { name: "set_daily_goal", mutates: true, annotations: ann(false, false, true, false),
            description: "Set the daily writing word-count goal (minimum 50 words).".into(),
            input_schema: obj(json!({ "goal": { "type": "integer", "minimum": 50, "description": "Daily word-count target (minimum 50)." } }), &["goal"]) },
        ToolDef { name: "sync_now", mutates: true, annotations: ann(false, false, true, true),
            description: "Run an immediate sync with the configured Content Desk Tailscale sync server (uploads local drafts/covers/images and pulls remote changes).".into(),
            input_schema: obj(json!({}), &[]) },
    ]
}

pub fn list_tools() -> Value {
    Value::Array(tool_defs().into_iter().map(|t| json!({ "name": t.name, "description": t.description, "inputSchema": t.input_schema, "annotations": t.annotations })).collect())
}

pub fn tool_mutates(name: &str) -> bool {
    tool_defs().iter().any(|t| t.name == name && t.mutates)
}

pub fn list_resources() -> Value {
    json!([
        { "uri": "content-desk://status", "name": "Workspace Status", "description": "Overview of Content Desk counts, daily writing streak/momentum, sync status, and cover settings.", "mimeType": "application/json" },
        { "uri": "content-desk://pieces", "name": "All Pieces", "description": "Summary list of all drafted pieces (X articles and YouTube videos), newest updated first.", "mimeType": "application/json" },
        { "uri": "content-desk://sparks", "name": "Sparks to rate and backlog", "description": "Sparks waiting for a rating and the backlog writing sessions start from.", "mimeType": "application/json" },
        { "uri": "content-desk://taste", "name": "Taste rules", "description": "The writer's current taste rules.", "mimeType": "application/json" },
    ])
}

pub fn read_resource(shared: &Shared, host: &dyn Host, uri: &str) -> Result<Value> {
    match uri {
        "content-desk://status" => call_tool(shared, host, "get_status", &json!({})),
        "content-desk://pieces" => call_tool(shared, host, "list_pieces", &json!({ "limit": 500 })),
        "content-desk://sparks" => {
            let mut v = call_tool(shared, host, "list_sparks", &json!({ "status": "new", "limit": 1000 }))?;
            v["backlog"] = call_tool(shared, host, "list_sparks", &json!({ "status": "backlog", "limit": 1000 }))?["sparks"].take();
            Ok(v)
        }
        "content-desk://taste" => call_tool(shared, host, "get_taste_rules", &json!({})),
        _ => {
            if let Some(id) = uri.strip_prefix("content-desk://pieces/") {
                if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    return call_tool(shared, host, "get_piece", &json!({ "id": id }));
                }
            }
            bail!("Unknown resource URI: {uri}")
        }
    }
}

pub fn call_tool(shared: &Shared, host: &dyn Host, name: &str, args: &Value) -> Result<Value> {
    let defs = tool_defs();
    let Some(def) = defs.iter().find(|t| t.name == name) else {
        let names: Vec<&str> = defs.iter().map(|t| t.name).collect();
        bail!("Unknown tool \"{name}\". Available tools: {}", names.join(", "));
    };
    let empty = Map::new();
    let args = match args {
        Value::Null => &empty,
        Value::Object(m) => m,
        _ => bail!("Tool arguments must be a JSON object."),
    };
    if def.mutates {
        let d = lock(shared);
        if !d.ws.writable() {
            bail!("Content Desk is read-only: {}", d.ws.load_error.clone().unwrap_or_default());
        }
    }
    let live = host.is_live();
    match name {
        "get_status" => {
            let d = lock(shared);
            let st = &d.ws.state;
            let acc = &st.accountability;
            let today = model::today();
            let tw = words_on(acc, today);
            let open = st.articles.iter().filter(|a| !is_settled(&d, a, "all")).count();
            let recent: Vec<Value> = recent(acc, 14, today).into_iter().map(|(day, words)| json!({ "day": day, "words": words })).collect();
            let st_paths = &d.ws.store;
            Ok(json!({
                "live_app_connected": live,
                "writable": d.ws.writable(),
                "load_error": d.ws.load_error,
                "counts": { "pieces_total": st.articles.len(), "pieces_open": open, "pieces_settled": st.articles.len() - open, "sparks_to_rate": st.ideas.iter().filter(|i| i.status() == SparkStatus::New).count(), "sparks_backlog": st.ideas.iter().filter(|i| i.status() == SparkStatus::Backlog).count(), "sparks_total": st.ideas.len() },
                "momentum": {
                    "today_words": tw, "daily_goal": acc.daily_goal, "goal_met": goal_met(acc, today),
                    "words_remaining": (acc.daily_goal - tw).max(0), "streak_days": streak(acc, today),
                    "best_streak_days": best_streak(acc), "recent_14_days": recent,
                },
                "covers": {
                    "drawn_styles": STYLES,
                    "codex_directions_x": covers::DIRECTIONS.iter().map(|d| d.name).collect::<Vec<_>>(),
                    "codex_directions_youtube": covers::YOUTUBE_DIRECTIONS.iter().map(|d| d.name).collect::<Vec<_>>(),
                    "codex_available": d.smart.bin.is_some(),
                    "smart_enabled": d.smart.data.settings.smart,
                    "running": d.smart.running,
                },
                "sync": {
                    "enabled": d.ws.sync_enabled(),
                    "server_url": if d.ws.sync_config.server_url.is_empty() { Value::Null } else { json!(d.ws.sync_config.server_url) },
                    "last_sync": iso(d.ws.sync_state.last_sync),
                },
                "paths": {
                    "root": st_paths.root.display().to_string(), "state": st_paths.state_file.display().to_string(),
                    "inbox": st_paths.inbox_dir.display().to_string(), "covers": st_paths.covers_dir.display().to_string(),
                    "images": st_paths.images_dir.display().to_string(),
                },
            }))
        }
        "list_pieces" => {
            let d = lock(shared);
            let q = s(args, "query").map(|q| crate::jsstr::trim(q).to_lowercase()).unwrap_or_default();
            let kind = s(args, "kind").filter(|k| ["all", "x", "youtube"].contains(k)).unwrap_or("all");
            let status = s(args, "status").filter(|k| ["all", "open", "settled"].contains(k)).unwrap_or("all");
            let limit = json_int(args.get("limit")).map(|l| l.clamp(1, 500)).unwrap_or(50) as usize;
            let mut items: Vec<&Article> = d.ws.state.articles.iter().filter(|a| {
                if shown_formats(&d, a, kind).is_empty() {
                    return false;
                }
                if !q.is_empty() {
                    let yt = a.youtube.as_ref();
                    let hay = [a.title.clone(), doc::plain_text(&a.body), yt.map(|y| y.title.clone()).unwrap_or_default(), yt.map(|y| doc::plain_text(&y.body)).unwrap_or_default()];
                    if !hay.iter().any(|t| t.to_lowercase().contains(&q)) {
                        return false;
                    }
                }
                let settled = is_settled(&d, a, kind);
                !(status == "open" && settled || status == "settled" && !settled)
            }).collect();
            items.sort_by(|a, b| b.updated.partial_cmp(&a.updated).unwrap_or(std::cmp::Ordering::Equal));
            let total = items.len();
            items.truncate(limit);
            Ok(json!({ "total": total, "returned": items.len(), "pieces": items.iter().map(|a| format_summary(&d, a)).collect::<Vec<_>>() }))
        }
        "get_piece" => {
            let id = norm_id(args.get("id"))?;
            let d = lock(shared);
            let a = d.ws.article(&id).ok_or_else(|| anyhow!("Piece not found: {id}"))?;
            Ok(format_detail(&d, a))
        }
        "create_piece" => {
            let record = b(args, "count_toward_goal") == Some(true);
            let today = model::today();
            let (id, out) = {
                let mut d = lock(shared);
                let id = d.ws.new_article()?;
                if let Some(t) = s(args, "title") {
                    d.ws.set_title(&id, &one_line(t))?;
                }
                if let Some(bd) = s(args, "body") {
                    d.ws.set_body(&id, bd, today, record)?;
                }
                if s(args, "youtube_title").is_some() || s(args, "youtube_body").is_some() {
                    let has_x = s(args, "title").map_or(false, |t| !t.is_empty()) || s(args, "body").map_or(false, |t| !t.is_empty());
                    let a = d.ws.article(&id).ok_or_else(|| anyhow!("Piece not found: {id}"))?.clone();
                    let yt = s(args, "youtube_title").map(one_line).unwrap_or_else(|| if has_x { a.title.clone() } else { String::new() });
                    let yb = s(args, "youtube_body").map(str::to_string).unwrap_or_else(|| if has_x { a.body.clone() } else { String::new() });
                    d.ws.set_youtube_title(&id, &yt)?;
                    d.ws.set_youtube_body(&id, &yb, today, record)?;
                }
                if let Some(c) = args.get("cover").filter(|c| !c.is_null() && c != &&Value::Bool(false)) {
                    apply_cover_spec(&mut d, &id, c, Mode::X)?;
                }
                if let Some(c) = args.get("youtube_cover").filter(|c| !c.is_null() && c != &&Value::Bool(false)) {
                    apply_cover_spec(&mut d, &id, c, Mode::Youtube)?;
                }
                let out = format_detail(&d, d.ws.article(&id).ok_or_else(|| anyhow!("Piece not found: {id}"))?);
                (id, out)
            };
            if args.get("cover").is_some() {
                host.covers_changed(&id, None, Mode::X);
            }
            if args.get("youtube_cover").is_some() {
                host.covers_changed(&id, None, Mode::Youtube);
            }
            host.state_changed();
            if b(args, "open") == Some(true) {
                let falsy = |k: &str| s(args, k).map_or(true, |v| v.is_empty());
                let yt_only = falsy("title") && falsy("body") && (!falsy("youtube_title") || !falsy("youtube_body"));
                host.focus_piece(&id, Some(if yt_only { Mode::Youtube } else { Mode::X }));
            }
            Ok(json!({ "piece": out, "live_app_updated": live }))
        }
        "update_piece" => {
            let id = norm_id(args.get("id"))?;
            let today = model::today();
            let out = {
                let mut d = lock(shared);
                let a = d.ws.article(&id).cloned().ok_or_else(|| anyhow!("Piece not found: {id}"))?;
                if args.contains_key("body") && args.contains_key("append_body") {
                    bail!("Pass either \"body\" or \"append_body\", not both.");
                }
                if args.contains_key("youtube_body") && args.contains_key("append_youtube_body") {
                    bail!("Pass either \"youtube_body\" or \"append_youtube_body\", not both.");
                }
                let record = b(args, "count_toward_goal") == Some(true);
                if let Some(t) = s(args, "title") {
                    d.ws.set_title(&id, &one_line(t))?;
                }
                if let Some(bd) = s(args, "body") {
                    d.ws.set_body(&id, bd, today, record)?;
                } else if let Some(bd) = s(args, "append_body") {
                    d.ws.set_body(&id, &append_text(&a.body, bd), today, record)?;
                }
                if let Some(t) = s(args, "youtube_title") {
                    d.ws.set_youtube_title(&id, &one_line(t))?;
                }
                if let Some(bd) = s(args, "youtube_body") {
                    d.ws.set_youtube_body(&id, bd, today, record)?;
                } else if let Some(bd) = s(args, "append_youtube_body") {
                    let cur = a.youtube.as_ref().map(|y| y.body.clone()).unwrap_or_else(|| a.body.clone());
                    d.ws.set_youtube_body(&id, &append_text(&cur, bd), today, record)?;
                }
                if let Some(p) = b(args, "posted_x") {
                    d.ws.set_posted(&id, Mode::X, p)?;
                }
                if let Some(p) = b(args, "posted_youtube") {
                    d.ws.set_posted(&id, Mode::Youtube, p)?;
                }
                format_detail(&d, d.ws.article(&id).ok_or_else(|| anyhow!("Piece not found: {id}"))?)
            };
            host.state_changed();
            Ok(json!({ "piece": out, "live_app_updated": live }))
        }
        "delete_piece" => {
            let id = norm_id(args.get("id"))?;
            let title = {
                let mut d = lock(shared);
                let title = d.ws.article(&id).map(|a| a.title.clone()).ok_or_else(|| anyhow!("Piece not found: {id}"))?;
                d.ws.delete_article(&id)?;
                d.smart.forget(&id);
                title
            };
            host.state_changed();
            Ok(json!({ "deleted": true, "id": id, "title": title, "live_app_updated": live }))
        }
        "open_piece" => {
            let id = norm_id(args.get("id"))?;
            let title = lock(shared).ws.article(&id).map(|a| a.title.clone()).ok_or_else(|| anyhow!("Piece not found: {id}"))?;
            let mode = if present(args.get("mode")) && args.get("mode") != Some(&json!("")) { Some(norm_mode(args.get("mode"))?) } else { None };
            let mode_v = mode.map(|m| json!(m.as_str())).unwrap_or(Value::Null);
            if !live {
                return Ok(json!({ "opened": false, "id": id, "mode": mode_v, "reason": "Content Desk desktop app is not currently running." }));
            }
            host.focus_piece(&id, mode);
            Ok(json!({ "opened": true, "id": id, "title": title, "mode": mode_v }))
        }
        "set_cover" => {
            let id = norm_id(args.get("id"))?;
            let mode = norm_mode(args.get("mode"))?;
            let cover = {
                let mut d = lock(shared);
                if d.ws.article(&id).is_none() {
                    bail!("Piece not found: {id}");
                }
                apply_cover_spec(&mut d, &id, &Value::Object(args.clone()), mode)?
            };
            host.covers_changed(&id, None, mode);
            host.state_changed();
            Ok(json!({ "id": id, "mode": mode.as_str(), "cover": cover, "live_app_updated": live }))
        }
        "generate_covers" => {
            let id = norm_id(args.get("id"))?;
            let mode = norm_mode(args.get("mode"))?;
            {
                let d = lock(shared);
                let a = d.ws.article(&id).ok_or_else(|| anyhow!("Piece not found: {id}"))?;
                if crate::jsstr::trim(a.draft(mode).0).is_empty() {
                    bail!("Give this piece a {}title before generating Codex covers.", if mode.is_yt() { "YouTube " } else { "" });
                }
                if d.smart.bin.is_none() {
                    bail!("Codex CLI is not installed on this Mac (no \"codex\" command found). You can still use set_cover with a drawn style or image_path.");
                }
                if let Some(r) = &d.smart.running {
                    bail!("Codex is already generating {} for piece {}.", if r.mode == "youtube" { "thumbnails" } else { "covers" }, r.id);
                }
            }
            let wait = b(args, "wait") == Some(true) || b(args, "auto_select") == Some(true) || !live;
            let handle = crate::desk::start_generation(shared, &id, mode, false, host.cover_notify())?;
            if !wait {
                return Ok(json!({ "started": true, "running": true, "id": id, "mode": mode.as_str(), "live_app_updated": true }));
            }
            let _ = handle.join();
            let (cover, ready) = {
                let mut d = lock(shared);
                let sug = d.smart.export_synced_suggestions(&id, mode);
                let ready = sug.is_some();
                if let Some(sg) = sug {
                    let _ = d.ws.set_cover_suggestions(&id, sg, mode);
                    if b(args, "auto_select") == Some(true) {
                        if let Some(first) = d.smart.slot(&id, mode).and_then(|s| s.suggestions.as_ref()).and_then(|s| s.covers.first()).cloned() {
                            let mut keep = first;
                            keep.idea = None;
                            d.select_cover(&id, Some(keep), mode);
                        }
                    }
                }
                (format_cover_slot(&d, &id, mode), ready)
            };
            host.covers_changed(&id, Some(if ready { "ready" } else { "error" }), mode);
            host.state_changed();
            Ok(json!({ "started": true, "running": false, "id": id, "mode": mode.as_str(), "cover": cover, "live_app_updated": live }))
        }
        "attach_image" => {
            let fp = s(args, "file_path").filter(|p| !crate::jsstr::trim(p).is_empty()).ok_or_else(|| anyhow!("Missing required \"file_path\"."))?;
            let resolved = std::path::absolute(fp).unwrap_or_else(|_| fp.into());
            let bytes = std::fs::read(&resolved).map_err(|e| anyhow!("Could not read image \"{fp}\": {e}"))?;
            let today = model::today();
            let (out, changed) = {
                let mut d = lock(shared);
                let (hash, ext) = d.ws.save_image(&bytes)?;
                let alt: String = args.get("alt").map(|a| a.as_str().map(str::to_string).unwrap_or_else(|| if a.is_null() { String::new() } else { a.to_string() })).unwrap_or_default().chars().filter(|c| !matches!(c, ']' | '\r' | '\n')).collect();
                let markdown = format!("![{alt}]({})", doc::image_ref(&hash, &ext));
                let mut out = json!({ "hash": hash, "ext": ext, "markdown": markdown, "path": d.ws.image_path(&hash, &ext)?.display().to_string() });
                let mut changed = false;
                if present(args.get("piece_id")) && args.get("piece_id") != Some(&json!("")) {
                    let pid = norm_id(args.get("piece_id"))?;
                    let a = d.ws.article(&pid).cloned().ok_or_else(|| anyhow!("Piece not found: {pid}"))?;
                    let mode = norm_mode(args.get("mode"))?;
                    if mode.is_yt() {
                        let cur = a.youtube.as_ref().map(|y| y.body.clone()).unwrap_or_else(|| a.body.clone());
                        d.ws.set_youtube_body(&pid, &append_text(&cur, &markdown), today, false)?;
                    } else {
                        d.ws.set_body(&pid, &append_text(&a.body, &markdown), today, false)?;
                    }
                    out["piece_id"] = json!(pid);
                    out["mode"] = json!(mode.as_str());
                    changed = true;
                }
                out["live_app_updated"] = json!(live);
                (out, changed)
            };
            if changed {
                host.state_changed();
            }
            Ok(out)
        }
        "list_sparks" => {
            let d = lock(shared);
            let st = &d.ws.state;
            let status = s(args, "status").unwrap_or("all");
            if !["all", "rated", "unrated"].contains(&status) && SparkStatus::parse(status).is_none() {
                bail!("Unknown status \"{status}\".");
            }
            let rating = match s(args, "rating") {
                Some(r) => Some(Rating::parse(r).ok_or_else(|| anyhow!("\"rating\" must be fire, meh or no."))?),
                None => None,
            };
            let since = s(args, "since").map(parse_since).transpose()?;
            let q = s(args, "query").map(|q| crate::jsstr::trim(q).to_lowercase()).unwrap_or_default();
            let limit = json_int(args.get("limit")).unwrap_or(100).clamp(1, 1000) as usize;
            let mut list: Vec<&Idea> = st.ideas.iter().filter(|i| {
                let sp = i.spark.as_ref();
                let r = sp.and_then(|x| x.rating);
                let ok_status = match status {
                    "all" => true,
                    "rated" => r.is_some(),
                    "unrated" => r.is_none(),
                    other => SparkStatus::parse(other) == Some(i.status()),
                };
                let ok_q = q.is_empty() || {
                    let hay = [Some(i.text.as_str()), sp.and_then(|x| x.context.as_deref()), sp.and_then(|x| x.question.as_deref()), sp.and_then(|x| x.theme.as_deref()), sp.and_then(|x| x.series.as_deref()), sp.and_then(|x| x.reason.as_deref())];
                    hay.iter().flatten().any(|h| h.to_lowercase().contains(&q))
                };
                ok_status && ok_q && rating.map_or(true, |want| r == Some(want)) && since.map_or(true, |t| i.added >= t)
            }).collect();
            list.sort_by(|a, b| b.added.partial_cmp(&a.added).unwrap_or(std::cmp::Ordering::Equal));
            let total = list.len();
            list.truncate(limit);
            Ok(json!({ "total": total, "sparks": list.into_iter().map(|i| format_spark(st, i)).collect::<Vec<_>>(), "summary": spark_summary(st) }))
        }
        "add_sparks" => {
            let list = args.get("sparks").and_then(|v| v.as_array()).filter(|l| !l.is_empty()).ok_or_else(|| anyhow!("\"sparks\" must be a non-empty array of spark objects."))?;
            if list.len() > 30 {
                bail!("Send at most 30 sparks per call (got {}).", list.len());
            }
            let by = s(args, "added_by").and_then(spark::clean).unwrap_or_else(|| "agent".into());
            let (added, rejected, skipped) = {
                let mut d = lock(shared);
                let mut seen: std::collections::HashSet<String> = d.ws.state.ideas.iter().map(|i| i.text.to_lowercase()).collect();
                let (mut added, mut rejected, mut skipped) = (vec![], vec![], vec![]);
                for (index, raw) in list.iter().enumerate() {
                    let n = match spark::parse_new(raw).and_then(|n| spark::validate_new(&n).map(|_| n)) {
                        Ok(n) => n,
                        Err(error) => {
                            rejected.push(json!({ "index": index, "tension": raw.get("tension"), "error": error }));
                            continue;
                        }
                    };
                    if !seen.insert(n.tension.to_lowercase()) {
                        skipped.push(json!({ "index": index, "tension": n.tension, "reason": "already in the spark library" }));
                        continue;
                    }
                    let id = d.ws.add_spark(&n, &by)?;
                    let st = &d.ws.state;
                    let spark = st.ideas.iter().find(|x| x.id == id).ok_or_else(|| anyhow!("Spark not found: {id}"))?;
                    added.push(format_spark(st, spark));
                }
                (added, rejected, skipped)
            };
            if !added.is_empty() {
                host.state_changed();
            }
            Ok(json!({ "added": added, "rejected": rejected, "skipped": skipped, "live_app_updated": live }))
        }
        "update_spark" => {
            let id = norm_id(args.get("id"))?;
            let rating = match s(args, "rating") {
                Some(r) => Some(Rating::parse(r).ok_or_else(|| anyhow!("\"rating\" must be fire, meh or no."))?),
                None if args.get("rating").map_or(false, |v| !v.is_null()) => bail!("\"rating\" must be fire, meh or no."),
                None => None,
            };
            let status = match s(args, "status") {
                Some(x) => Some(SparkStatus::parse(x).ok_or_else(|| anyhow!("Unknown status \"{x}\"."))?),
                None => None,
            };
            let reason = opt_text(args, "reason", spark::MAX_LINE)?;
            let fire = opt_text(args, "make_it_fire", spark::MAX_LINE)?;
            let link = opt_text(args, "published_link", spark::MAX_LINE)?;
            let result = opt_text(args, "result", spark::MAX_RESULT)?;
            let theme = opt_text(args, "theme", spark::MAX_LINE)?;
            let series = opt_text(args, "series", spark::MAX_LINE)?;
            let piece = match args.get("piece_id") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) => Some(Some(norm_id(Some(v))?)),
            };
            let out = {
                let mut d = lock(shared);
                if !d.ws.state.ideas.iter().any(|i| i.id == id) {
                    bail!("Spark not found: {id}");
                }
                if let Some(Some(p)) = &piece {
                    if d.ws.state.article(p).is_none() {
                        bail!("Piece not found: {p}");
                    }
                }
                match rating {
                    Some(r) => d.ws.rate_spark(&id, r, reason.clone(), fire.clone())?,
                    None if reason.is_some() || fire.is_some() => d.ws.edit_spark(&id, |i| {
                        let sp = i.spark_mut();
                        if let Some(r) = reason.clone() { sp.reason = Some(r).filter(|r| !r.is_empty()); }
                        if let Some(f) = fire.clone() { sp.make_it_fire = Some(f).filter(|r| !r.is_empty()); }
                    })?,
                    None => {}
                }
                let link_set = matches!(&link, Some(l) if !l.is_empty());
                d.ws.edit_spark(&id, |i| {
                    let sp = i.spark_mut();
                    let nz = |v: String| Some(v).filter(|v| !v.is_empty());
                    if let Some(v) = link { sp.published_link = nz(v); }
                    if let Some(v) = result { sp.result = nz(v); }
                    if let Some(v) = theme { sp.theme = nz(v); }
                    if let Some(v) = series { sp.series = nz(v); }
                    if let Some(p) = piece {
                        if p.is_some() && matches!(sp.status, SparkStatus::New | SparkStatus::Backlog) { sp.status = SparkStatus::Written; }
                        sp.piece = p;
                    }
                    if link_set && status.is_none() { sp.status = SparkStatus::Published; }
                    if let Some(st) = status { sp.status = st; }
                })?;
                let st = &d.ws.state;
                let spark = st.ideas.iter().find(|i| i.id == id).ok_or_else(|| anyhow!("Spark not found: {id}"))?;
                format_spark(st, spark)
            };
            host.state_changed();
            Ok(json!({ "spark": out, "live_app_updated": live }))
        }
        "get_taste_rules" => Ok(format_taste(&lock(shared).ws.state)),
        "set_taste_rules" => {
            let text = s(args, "text").map(str::trim).filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("\"text\" is required."))?.to_string();
            if text.chars().count() > 8000 {
                bail!("\"text\" is too long (max 8000 characters). Keep the rules short.");
            }
            let expected = match args.get("expected_updated") {
                Some(Value::Null) => None,
                Some(Value::String(x)) => Some(x.trim().to_string()),
                _ => bail!("\"expected_updated\" is required: pass the \"updated\" value from get_taste_rules (null if there were none)."),
            };
            let by = s(args, "by").and_then(spark::clean).unwrap_or_else(|| "agent".into());
            if by.eq_ignore_ascii_case(BY_YOU) {
                bail!("\"by\" must be your own name.");
            }
            let out = {
                let mut d = lock(shared);
                let cur = d.ws.state.taste.as_ref().map(|t| (iso(Some(t.updated)), t.by.clone()));
                let cur_at = cur.as_ref().and_then(|(u, _)| u.as_str().map(str::to_string));
                if cur_at != expected {
                    let who = match cur.as_ref().map(|(_, b)| b.as_str()) { Some(BY_YOU) => "the writer".to_string(), Some(b) => b.to_string(), None => "someone".into() };
                    bail!("The taste rules changed since you read them (last edited by {who}). Call get_taste_rules again and keep the writer's edits.");
                }
                d.ws.set_taste(&text, &by)?;
                format_taste(&d.ws.state)
            };
            host.state_changed();
            Ok(json!({ "taste_rules": out, "live_app_updated": live }))
        }
        "import_inbox" => {
            let r = lock(shared).ws.import_inbox()?;
            if r.added > 0 {
                host.state_changed();
            }
            Ok(json!({ "added": r.added, "archived": r.archived, "errors": r.errors, "added_ids": r.added_ids, "live_app_updated": live }))
        }
        "set_daily_goal" => {
            let goal = match args.get("goal") {
                Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
                Some(Value::String(s)) => s.trim().parse().unwrap_or(f64::NAN),
                _ => f64::NAN,
            };
            if !goal.is_finite() || goal < 50.0 {
                bail!("\"goal\" must be a number >= 50.");
            }
            let out = {
                let mut d = lock(shared);
                d.ws.set_goal(goal)?;
                let acc = &d.ws.state.accountability;
                let today = model::today();
                json!({ "daily_goal": acc.daily_goal, "today_words": words_on(acc, today), "goal_met": goal_met(acc, today), "live_app_updated": live })
            };
            host.state_changed();
            Ok(out)
        }
        "sync_now" => {
            if !lock(shared).ws.sync_enabled() {
                return Ok(json!({ "synced": false, "reason": "Sync is turned off (no enabled sync server configured)." }));
            }
            if let Some(res) = host.sync_now() {
                let mut out = json!({ "synced": true, "live_app_updated": live });
                if let Value::Object(m) = res {
                    for (k, v) in m {
                        out[k] = v;
                    }
                }
                return Ok(out);
            }
            {
                let mut d = lock(shared);
                let _ = d.ws.flush();
            }
            let out = crate::syncnet::sync_once(shared, std::time::Duration::from_secs(20))?;
            let mut d = lock(shared);
            d.apply_synced_covers();
            Ok(json!({
                "synced": true, "conflicts": out.conflicts, "blobs_downloaded": out.blobs_downloaded,
                "needs_push": out.needs_push, "last_sync": iso(d.ws.sync_state.last_sync), "live_app_updated": false,
            }))
        }
        _ => unreachable!(),
    }
}
