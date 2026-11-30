//! Agent-facing tools and resources (port of the original JavaScript `tools.js`). Used by the running app's
//! loopback bridge, the stdio MCP server and the `writing-desk` CLI.

use crate::covers::{self, LocalChoice, LocalSuggestions};
use crate::desk::{lock, CoverNotify, Desk, Shared};
use crate::doc;
use crate::model::{self, *};
use crate::seed::{seed_from, STYLES};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub const SERVER_INSTRUCTIONS: &str = "Writing Desk is a local macOS writing app for drafting X Articles (long-form posts with 5:2 covers) and YouTube videos (scripts/descriptions with 16:9 thumbnails), plus a separate Prompts/Ideas panel and daily word-count Momentum tracking.

Key concepts:
- **Pieces** are drafted posts. Each piece can hold an X article (title + body + 5:2 cover) and/or a YouTube video draft (youtube_title + youtube_body + 16:9 thumbnail). A piece is \"open\" until its active formats are marked posted, at which point it \"settles\".
- **Body format**: Plain text, one block per line:
  - `# Heading` for a heading
  - `## Subheading` for a subheading
  - `---` for a horizontal divider
  - `![alt](wd-image:<sha256>.<ext>)` for an embedded image (import images first with `attach_image`)
  - Blank lines separate paragraphs. Never wrap plain prose in bold/italic markdown if unnecessary; keep it clean and readable.
- **Covers**: Every piece can have a cover (X: 5:2, YouTube: 16:9). The fastest way to give a new draft a great-looking cover immediately is an offline drawn cover via `cover: { style: \"Horizon\" }` (styles: Bloom, Horizon, Orbit, Rhythm, Mosaic, Waves, optional integer `variant`). You can also set a custom PNG/image via `image_path`, or ask Codex to paint 3 covers with `generate_covers`.
- **Ideas / Prompts**: Short 1-line prompts kept in the Prompts panel (\"From the inbox\"), separate from drafted pieces. Use `add_ideas` when the user wants to capture raw ideas for later, or `create_piece` (in parallel for multiple posts!) when the user wants actual drafts created.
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

fn format_idea(i: &Idea) -> Value {
    json!({ "id": i.id, "text": i.text, "source": i.source, "done": i.done, "added": iso(Some(i.added)), "updated": iso(i.updated) })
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
        d.smart.import_cover_file(id, s(spec, "image_path").unwrap(), s(spec, "name"), mode)?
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
            let target = crate::jsstr::trim(s(spec, "suggestion_name").unwrap()).to_lowercase();
            match list.iter().find(|c| c.name.as_deref().unwrap_or("").to_lowercase() == target) {
                Some(c) => c.clone(),
                None => {
                    let names: Vec<&str> = list.iter().filter_map(|c| c.name.as_deref()).filter(|n| !n.is_empty()).collect();
                    bail!("No suggestion named \"{}\". Available: {}.", s(spec, "suggestion_name").unwrap(), if names.is_empty() { "none".into() } else { names.join(", ") });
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
            description: "Get an overview of Writing Desk: open/settled piece counts, prompt counts, today’s writing progress and streak, daily goal, sync state, Codex cover-generation availability, and whether the desktop app is currently running live.".into(),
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
                "open": { "type": "boolean", "description": "If true and the Writing Desk desktop app is open, switches the editor to this new piece." },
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
            description: "Switch the open Writing Desk desktop window to display a specific piece (and optionally switch between X Article and YouTube mode). Only affects the UI when Writing Desk is currently running.".into(),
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
            description: "Ask Writing Desk’s Codex CLI integration to paint 3 cover images (X: 5:2 Bold/Atmosphere/Object; YouTube: 16:9 Hook/Story/Graphic) from the piece’s title and opening (~180 words). Requires the `codex` CLI to be installed on this Mac. Can run in the background when the desktop app is open, or wait until images are ready.".into(),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the piece." },
                "mode": mode_prop("\"x\" for 5:2 covers (default) or \"youtube\" for 16:9 thumbnails."),
                "wait": { "type": "boolean", "description": "Wait for Codex to finish generating (usually 30–60 s) and return the generated covers. Defaults to false when desktop app is running (runs in background), and always true when the desktop app is closed." },
                "auto_select": { "type": "boolean", "description": "When waiting and at least one cover is generated, automatically select the first generated cover on the piece." },
            }), &["id"]) },
        ToolDef { name: "attach_image", mutates: true, annotations: ann(false, false, false, false),
            description: "Import a local image file (PNG, JPEG, GIF, or WebP, up to 20 MB) into Writing Desk’s synced image store and return its `![alt](wd-image:<hash>.<ext>)` markdown line. Optionally appends it directly to a piece’s body.".into(),
            input_schema: obj(json!({
                "file_path": { "type": "string", "description": "Absolute path to a local PNG, JPEG, GIF, or WebP file." },
                "alt": { "type": "string", "description": "Optional alt text for the image." },
                "piece_id": { "type": "string", "description": "Optional piece UUID to append the image block to." },
                "mode": mode_prop("Draft body to append to when piece_id is given (default \"x\")."),
            }), &["file_path"]) },
        ToolDef { name: "list_ideas", mutates: false, annotations: ann(true, false, true, false),
            description: "List prompt ideas in the Prompts panel (\"From the inbox\"), separate from drafted pieces.".into(),
            input_schema: obj(json!({
                "status": { "type": "string", "enum": ["open", "done", "all"], "description": "Filter by completion: \"open\" (default), \"done\", or \"all\"." },
                "query": { "type": "string", "description": "Optional case-insensitive substring filter on idea text." },
            }), &[]) },
        ToolDef { name: "add_ideas", mutates: true, annotations: ann(false, false, true, false),
            description: "Add one or more short prompt ideas to the Prompts panel (separate from drafted pieces). Useful for capturing raw post ideas or prompts for later; use create_piece to actually draft posts.".into(),
            input_schema: obj(json!({
                "ideas": { "type": "array", "minItems": 1, "items": { "type": "string" }, "description": "List of idea/prompt strings to add." },
                "source": { "type": "string", "description": "Optional source label shown under each idea (defaults to \"added by agent\")." },
                "dedupe": { "type": "boolean", "description": "If true (default), skip ideas that already exist (case-insensitive)." },
            }), &["ideas"]) },
        ToolDef { name: "update_idea", mutates: true, annotations: ann(false, false, true, false),
            description: "Mark a prompt idea in the Prompts panel as done (true) or open/not done (false). Useful after turning an idea into a draft piece.".into(),
            input_schema: obj(json!({
                "id": { "type": "string", "description": "UUID of the idea (from list_ideas or add_ideas)." },
                "done": { "type": "boolean", "description": "true to mark done, false to reopen." },
            }), &["id", "done"]) },
        ToolDef { name: "import_inbox", mutates: true, annotations: ann(false, false, true, false),
            description: "Import any pending .txt or .md files from the Writing Desk inbox/ folder into the Prompts panel and archive processed files to inbox/imported/.".into(),
            input_schema: obj(json!({}), &[]) },
        ToolDef { name: "set_daily_goal", mutates: true, annotations: ann(false, false, true, false),
            description: "Set the daily writing word-count goal (minimum 50 words).".into(),
            input_schema: obj(json!({ "goal": { "type": "integer", "minimum": 50, "description": "Daily word-count target (minimum 50)." } }), &["goal"]) },
        ToolDef { name: "sync_now", mutates: true, annotations: ann(false, false, true, true),
            description: "Run an immediate sync with the configured Writing Desk Tailscale sync server (uploads local drafts/covers/images and pulls remote changes).".into(),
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
        { "uri": "writing-desk://status", "name": "Workspace Status", "description": "Overview of Writing Desk counts, daily writing streak/momentum, sync status, and cover settings.", "mimeType": "application/json" },
        { "uri": "writing-desk://pieces", "name": "All Pieces", "description": "Summary list of all drafted pieces (X articles and YouTube videos), newest updated first.", "mimeType": "application/json" },
        { "uri": "writing-desk://ideas", "name": "Open Prompts / Ideas", "description": "All open prompt ideas currently in the Prompts panel.", "mimeType": "application/json" },
    ])
}

pub fn read_resource(shared: &Shared, host: &dyn Host, uri: &str) -> Result<Value> {
    match uri {
        "writing-desk://status" => call_tool(shared, host, "get_status", &json!({})),
        "writing-desk://pieces" => call_tool(shared, host, "list_pieces", &json!({ "limit": 500 })),
        "writing-desk://ideas" => call_tool(shared, host, "list_ideas", &json!({ "status": "open" })),
        _ => {
            if let Some(id) = uri.strip_prefix("writing-desk://pieces/") {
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
            bail!("Writing Desk is read-only: {}", d.ws.load_error.clone().unwrap_or_default());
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
            let open_ideas = st.ideas.iter().filter(|i| !i.done).count();
            let recent: Vec<Value> = recent(acc, 14, today).into_iter().map(|(day, words)| json!({ "day": day, "words": words })).collect();
            let st_paths = &d.ws.store;
            Ok(json!({
                "live_app_connected": live,
                "writable": d.ws.writable(),
                "load_error": d.ws.load_error,
                "counts": { "pieces_total": st.articles.len(), "pieces_open": open, "pieces_settled": st.articles.len() - open, "ideas_open": open_ideas, "ideas_done": st.ideas.len() - open_ideas },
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
                    let a = d.ws.article(&id).unwrap().clone();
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
                let out = format_detail(&d, d.ws.article(&id).unwrap());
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
                format_detail(&d, d.ws.article(&id).unwrap())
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
                return Ok(json!({ "opened": false, "id": id, "mode": mode_v, "reason": "Writing Desk desktop app is not currently running." }));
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
        "list_ideas" => {
            let d = lock(shared);
            let status = s(args, "status").filter(|k| ["open", "done", "all"].contains(k)).unwrap_or("open");
            let q = s(args, "query").map(|q| crate::jsstr::trim(q).to_lowercase()).unwrap_or_default();
            let mut ideas: Vec<&Idea> = d.ws.state.ideas.iter().filter(|i| {
                !(status == "open" && i.done || status == "done" && !i.done || !q.is_empty() && !i.text.to_lowercase().contains(&q))
            }).collect();
            ideas.sort_by(|a, b| b.last_change().partial_cmp(&a.last_change()).unwrap_or(std::cmp::Ordering::Equal));
            Ok(json!({ "total": ideas.len(), "ideas": ideas.into_iter().map(format_idea).collect::<Vec<_>>() }))
        }
        "add_ideas" => {
            let list = args.get("ideas").and_then(|v| v.as_array()).filter(|l| !l.is_empty()).ok_or_else(|| anyhow!("\"ideas\" must be a non-empty array of strings."))?;
            let source = s(args, "source").map(crate::jsstr::trim).filter(|s| !s.is_empty()).unwrap_or("added by agent").to_string();
            let dedupe = args.get("dedupe") != Some(&Value::Bool(false));
            let (added, skipped) = {
                let mut d = lock(shared);
                let mut seen: std::collections::HashSet<String> = d.ws.state.ideas.iter().map(|i| i.text.to_lowercase()).collect();
                let (mut added, mut skipped) = (vec![], vec![]);
                for raw in list {
                    let text = match raw {
                        Value::String(s) => crate::jsstr::trim(s).to_string(),
                        Value::Null => String::new(),
                        other => other.to_string(),
                    };
                    if text.is_empty() {
                        continue;
                    }
                    if dedupe && seen.contains(&text.to_lowercase()) {
                        skipped.push(json!(text));
                        continue;
                    }
                    seen.insert(text.to_lowercase());
                    if let Some(id) = d.ws.add_idea(&text, &source)? {
                        if let Some(i) = d.ws.state.ideas.iter().find(|x| x.id == id) {
                            added.push(format_idea(i));
                        }
                    }
                }
                (added, skipped)
            };
            if !added.is_empty() {
                host.state_changed();
            }
            Ok(json!({ "added": added, "skipped": skipped, "live_app_updated": live }))
        }
        "update_idea" => {
            let id = norm_id(args.get("id"))?;
            let out = {
                let mut d = lock(shared);
                if !d.ws.state.ideas.iter().any(|i| i.id == id) {
                    bail!("Idea not found: {id}");
                }
                let done = b(args, "done").ok_or_else(|| anyhow!("\"done\" must be a boolean."))?;
                d.ws.set_idea_done(&id, done)?;
                format_idea(d.ws.state.ideas.iter().find(|i| i.id == id).unwrap())
            };
            host.state_changed();
            Ok(json!({ "idea": out, "live_app_updated": live }))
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
