//! Sparks: short tensions to react to, kept in the Sparks panel and never in your writing.
//!
//! A spark is an [`Idea`](crate::model::Idea) with a `spark` record: `Idea.text` is the one-line tension,
//! `Idea.source` says who added it (an agent's name, "added in app", or an inbox file), and the record
//! holds the rest (context, question, where it came from, your rating and reason, and what became of it).
//! Ideas without a record (older data) read as your own notes in the backlog.
//!
//! Lifecycle: `new` (delivered, waiting for a rating) -> rated fire -> `backlog`, rated meh/no -> `dropped`.
//! From the backlog: `written` (a piece was started from it) -> `published` (that piece was marked posted).
//!
//! The rules for what an agent may deliver live here too ([`validate_new`]), so the MCP server, the CLI and
//! the bridge all enforce the same contract.

use crate::jsnum;
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    New,
    Backlog,
    Written,
    Published,
    Dropped,
}
impl Status {
    pub const ALL: [Status; 5] = [Status::New, Status::Backlog, Status::Written, Status::Published, Status::Dropped];
    pub fn parse(s: &str) -> Option<Status> {
        Status::ALL.into_iter().find(|x| x.as_str() == s.trim().to_lowercase())
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Status::New => "new",
            Status::Backlog => "backlog",
            Status::Written => "written",
            Status::Published => "published",
            Status::Dropped => "dropped",
        }
    }
    /// Out of the way: no longer waiting for a rating or a writing session. Mirrors `Idea.done`, which older
    /// builds (and the sync server's tie-break) still read.
    pub fn is_done(self) -> bool {
        matches!(self, Status::Written | Status::Published | Status::Dropped)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Rating {
    Fire,
    Meh,
    No,
}
impl Rating {
    pub fn parse(s: &str) -> Option<Rating> {
        match s.trim().to_lowercase().as_str() {
            "fire" | "🔥" => Some(Rating::Fire),
            "meh" => Some(Rating::Meh),
            "no" => Some(Rating::No),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Rating::Fire => "fire",
            Rating::Meh => "meh",
            Rating::No => "no",
        }
    }
}

/// The kinds of tension a spark can be built on. `my-own-note` is a line you wrote yourself.
pub const SPARK_TYPES: &[&str] = &["contrarian", "data-vs-story", "disagreement", "quietly-changed", "niche-take", "my-own-note", "other"];
pub const OWN_NOTE: &str = "my-own-note";

pub const MAX_TENSION: usize = 200;
pub const MAX_CONTEXT: usize = 420;
pub const MAX_QUESTION: usize = 240;
pub const MAX_LINE: usize = 300;
pub const MAX_RESULT: usize = 1000;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spark {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub make_it_fire: Option<String>,
    /// Id of the piece started from this spark.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub piece: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<Rating>,
    #[serde(skip_serializing_if = "Option::is_none", serialize_with = "jsnum::opt")]
    pub rated_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<String>,
    /// Where it came from: a link or a reference.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spark_type: Option<String>,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub wildcard: bool,
}

impl Spark {
    pub fn with_status(status: Status) -> Spark {
        Spark {
            context: None,
            make_it_fire: None,
            piece: None,
            published_link: None,
            question: None,
            rating: None,
            rated_at: None,
            reason: None,
            result: None,
            series: None,
            source: None,
            spark_type: None,
            status,
            theme: None,
            wildcard: false,
        }
    }
    /// A line you wrote yourself (in the app or through the inbox): straight to the backlog.
    pub fn own_note() -> Spark {
        Spark { spark_type: Some(OWN_NOTE.into()), ..Spark::with_status(Status::Backlog) }
    }
}

/// Trimmed, single-line, non-empty text (newlines folded to spaces).
pub fn clean(s: &str) -> Option<String> {
    let t = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() { None } else { Some(t) }
}

/// Lenient decoding, like the rest of the model: unknown values fall back instead of failing the load.
pub fn decode(v: &Value) -> Option<Spark> {
    let o = v.as_object()?;
    let s = |k: &str| o.get(k).and_then(|v| v.as_str()).and_then(clean);
    let status = o.get("status").and_then(|v| v.as_str()).and_then(Status::parse).unwrap_or(Status::New);
    Some(Spark {
        context: s("context"),
        make_it_fire: s("makeItFire"),
        piece: s("piece").map(|p| p.to_uppercase()),
        published_link: s("publishedLink"),
        question: s("question"),
        rating: o.get("rating").and_then(|v| v.as_str()).and_then(Rating::parse),
        rated_at: o.get("ratedAt").and_then(|v| v.as_f64()).filter(|f| f.is_finite()),
        reason: s("reason"),
        result: o.get("result").and_then(|v| v.as_str()).map(|r| r.trim().to_string()).filter(|r| !r.is_empty()),
        series: s("series"),
        source: s("source"),
        spark_type: s("sparkType"),
        status,
        theme: s("theme"),
        wildcard: o.get("wildcard").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}

/// A spark an agent wants to deliver, before it is checked.
#[derive(Clone, Debug, Default)]
pub struct NewSpark {
    pub tension: String,
    pub context: Option<String>,
    pub question: Option<String>,
    pub source: Option<String>,
    pub spark_type: String,
    pub theme: Option<String>,
    pub series: Option<String>,
    pub wildcard: bool,
}

fn too_long(field: &str, v: &str, max: usize) -> Option<String> {
    let n = v.chars().count();
    (n > max).then(|| format!("\"{field}\" is {n} characters; keep it under {max}."))
}

/// Reads one `add_sparks` item. Errors name the field and the rule, so an agent can fix and resend.
pub fn parse_new(v: &Value) -> Result<NewSpark, String> {
    let o: &Map<String, Value> = v.as_object().ok_or("Each spark must be an object.")?;
    for k in o.keys() {
        if !["tension", "context", "question", "source", "spark_type", "theme", "series", "wildcard"].contains(&k.as_str()) {
            return Err(format!("Unknown field \"{k}\"."));
        }
    }
    let s = |k: &str| -> Result<Option<String>, String> {
        match o.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(x)) => Ok(clean(x)),
            Some(_) => Err(format!("\"{k}\" must be a string.")),
        }
    };
    let wildcard = match o.get("wildcard") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("\"wildcard\" must be true or false.".into()),
    };
    Ok(NewSpark {
        tension: s("tension")?.unwrap_or_default(),
        context: s("context")?,
        question: s("question")?,
        source: s("source")?,
        spark_type: s("spark_type")?.map(|t| t.to_lowercase()).unwrap_or_default(),
        theme: s("theme")?,
        series: s("series")?,
        wildcard,
    })
}

/// The spark contract: a tension, enough context to have an opinion, a direct question, and a source.
/// A spark built from one of your own notes (`my-own-note`) only needs the tension and a question.
pub fn validate_new(n: &NewSpark) -> Result<(), String> {
    if n.tension.is_empty() {
        return Err("\"tension\" is required: one plain line with the contradiction or the \"wait, why?\".".into());
    }
    if let Some(e) = too_long("tension", &n.tension, MAX_TENSION) {
        return Err(e);
    }
    if !SPARK_TYPES.contains(&n.spark_type.as_str()) {
        return Err(format!("\"spark_type\" must be one of: {}.", SPARK_TYPES.join(", ")));
    }
    let own = n.spark_type == OWN_NOTE;
    match &n.question {
        None => return Err("\"question\" is required: ask the writer directly for a reaction.".into()),
        Some(q) if !q.ends_with('?') => return Err("\"question\" must be a question (end it with \"?\").".into()),
        Some(q) => {
            if let Some(e) = too_long("question", q, MAX_QUESTION) {
                return Err(e);
            }
        }
    }
    match &n.context {
        None if !own => return Err("\"context\" is required: one or two sentences, enough to form an opinion without research.".into()),
        Some(c) => {
            if let Some(e) = too_long("context", c, MAX_CONTEXT) {
                return Err(e);
            }
            let sentences = c.matches(|ch| ch == '.' || ch == '!' || ch == '?').count();
            if sentences > 3 {
                return Err("\"context\" should be one or two sentences.".into());
            }
        }
        None => {}
    }
    if n.source.is_none() && !own {
        return Err("\"source\" is required: a link or a reference the writer can check.".into());
    }
    for (k, v) in [("source", &n.source), ("theme", &n.theme), ("series", &n.series)] {
        if let Some(v) = v {
            if let Some(e) = too_long(k, v, MAX_LINE) {
                return Err(e);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn good() -> Value {
        json!({
            "tension": "Amazon cut 14,000 jobs and the stock went up.",
            "context": "Investors increasingly reward layoffs as a sign of efficiency, even at profitable companies.",
            "question": "Have layoffs become something companies announce to please investors?",
            "source": "https://example.com/amazon-layoffs",
            "spark_type": "data-vs-story",
        })
    }

    #[test]
    fn accepts_the_spec_example() {
        let n = parse_new(&good()).unwrap();
        assert_eq!(validate_new(&n), Ok(()));
    }

    #[test]
    fn rejects_raw_data_without_a_question() {
        let mut v = good();
        v.as_object_mut().unwrap().remove("question");
        assert!(validate_new(&parse_new(&v).unwrap()).unwrap_err().contains("question"));
        v["question"] = json!("Amazon stock rose 3.1%.");
        assert!(validate_new(&parse_new(&v).unwrap()).unwrap_err().contains("end it with"));
    }

    #[test]
    fn requires_source_and_context_except_for_own_notes() {
        let mut v = good();
        v.as_object_mut().unwrap().remove("source");
        assert!(validate_new(&parse_new(&v).unwrap()).unwrap_err().contains("source"));
        let own = json!({ "tension": "Last week you wrote \"agencies are dead\".", "question": "Want to argue that?", "spark_type": "my-own-note" });
        assert_eq!(validate_new(&parse_new(&own).unwrap()), Ok(()));
    }

    #[test]
    fn rejects_unknown_fields_and_types() {
        let mut v = good();
        v["hook"] = json!("Here's a draft opening line");
        assert!(parse_new(&v).unwrap_err().contains("hook"));
        let mut v = good();
        v["spark_type"] = json!("trending");
        assert!(validate_new(&parse_new(&v).unwrap()).unwrap_err().contains("spark_type"));
    }

    #[test]
    fn decode_round_trips() {
        let s = Spark { rating: Some(Rating::Meh), reason: Some("good topic, boring angle".into()), wildcard: true, rated_at: Some(1.5), ..Spark::own_note() };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["rating"], json!("meh"));
        assert_eq!(v["sparkType"], json!("my-own-note"));
        assert_eq!(decode(&v), Some(s));
        assert_eq!(decode(&json!({ "status": "someday" })).unwrap().status, Status::New);
    }
}
