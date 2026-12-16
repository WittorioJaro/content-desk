//! The Sparks contract, driven through the same entry point as the CLI and MCP server (`dispatch_tool`,
//! offline against a temporary workspace): delivery rules, rating flow, the piece/publish links, taste rules
//! (the writer's edits are final) and sync merging of spark records.

use serde_json::{json, Value};
use std::path::PathBuf;
use wd_core::{bridge::dispatch_tool, merge, model};

fn home() -> PathBuf {
    let p = std::env::temp_dir().join(format!("wd-sparks-{}", uuid_like()));
    std::fs::create_dir_all(&p).unwrap();
    p
}
// Tests run in parallel in one process, and two can read the same clock tick: the counter keeps their homes apart.
fn uuid_like() -> String {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{}-{}-{n}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos())
}
fn call(root: &PathBuf, name: &str, args: Value) -> Value {
    dispatch_tool(root, name, &args).unwrap_or_else(|e| panic!("{name} failed: {e}"))
}
fn call_err(root: &PathBuf, name: &str, args: Value) -> String {
    dispatch_tool(root, name, &args).expect_err("expected an error").to_string()
}

fn amazon() -> Value {
    json!({
        "tension": "Amazon cut 14,000 jobs and the stock went up.",
        "context": "Investors increasingly reward layoffs as a sign of efficiency, even at profitable companies.",
        "question": "Have layoffs become something companies announce to please investors? Do you buy that?",
        "source": "https://example.com/amazon",
        "spark_type": "data-vs-story",
        "theme": "work",
    })
}

#[test]
fn delivery_enforces_the_spark_contract() {
    let root = home();
    let raw_data = json!({ "tension": "Amazon stock rose 3.1% following Q3 guidance revisions.", "spark_type": "data-vs-story", "source": "x", "context": "Guidance." });
    let draft = json!({ "tension": "AI agents", "question": "Thoughts?", "spark_type": "other", "source": "x", "context": "c", "hook": "Here is your opening line" });
    let r = call(&root, "add_sparks", json!({ "sparks": [amazon(), raw_data, draft, amazon()], "added_by": "Elon" }));
    assert_eq!(r["added"].as_array().unwrap().len(), 1, "{r:#}");
    let rejected = r["rejected"].as_array().unwrap();
    assert_eq!(rejected.len(), 2);
    assert!(rejected[0]["error"].as_str().unwrap().contains("question"));
    assert!(rejected[1]["error"].as_str().unwrap().contains("hook"));
    assert_eq!(r["skipped"].as_array().unwrap().len(), 1, "same tension twice in one batch");
    let s = &r["added"][0];
    assert_eq!(s["status"], "new");
    assert_eq!(s["added_by"], "Elon");
    assert_eq!(s["tension"], "Amazon cut 14,000 jobs and the stock went up.");

    // A later batch can't repeat a tension already in the library (any case).
    let mut again = amazon();
    again["tension"] = json!("AMAZON cut 14,000 jobs and the stock went up.");
    let r = call(&root, "add_sparks", json!({ "sparks": [again] }));
    assert_eq!(r["skipped"].as_array().unwrap().len(), 1);
}

#[test]
fn rating_moves_sparks_and_feeds_the_summary() {
    let root = home();
    let mut b = amazon();
    b["tension"] = json!("Two founders say remote work killed their culture; their numbers say otherwise.");
    b["spark_type"] = json!("disagreement");
    let mut c = amazon();
    c["tension"] = json!("Zapier's own docs quietly dropped the word no-code.");
    c["spark_type"] = json!("quietly-changed");
    c["wildcard"] = json!(true);
    let r = call(&root, "add_sparks", json!({ "sparks": [amazon(), b, c], "added_by": "Elon" }));
    let ids: Vec<String> = r["added"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap().to_string()).collect();
    assert_eq!(ids.len(), 3);

    let fire = call(&root, "update_spark", json!({ "id": ids[0], "rating": "fire", "reason": "personal stakes, I lived this" }));
    assert_eq!(fire["spark"]["status"], "backlog");
    assert_eq!(fire["spark"]["reason"], "personal stakes, I lived this");
    let meh = call(&root, "update_spark", json!({ "id": ids[1], "rating": "meh", "reason": "good topic, boring angle", "make_it_fire": "name the founders" }));
    assert_eq!(meh["spark"]["status"], "dropped");
    assert_eq!(meh["spark"]["make_it_fire"], "name the founders");
    assert!(call_err(&root, "update_spark", json!({ "id": ids[2], "rating": "love" })).contains("fire, meh or no"));

    let list = call(&root, "list_sparks", json!({ "status": "unrated" }));
    assert_eq!(list["total"], 1);
    assert_eq!(list["sparks"][0]["wildcard"], true);
    let sum = &list["summary"];
    assert_eq!(sum["by_status"]["new"], 1);
    assert_eq!(sum["by_status"]["backlog"], 1);
    assert_eq!(sum["by_status"]["dropped"], 1);
    assert_eq!(sum["by_rating"]["meh"], 1);
    assert_eq!(sum["rated_since_taste_rules_update"], 2);
    assert_eq!(call(&root, "list_sparks", json!({ "rating": "fire" }))["total"], 1);
    assert_eq!(call(&root, "list_sparks", json!({ "query": "BORING angle" }))["total"], 1, "search covers reasons");
    assert_eq!(call(&root, "get_status", json!({}))["counts"]["sparks_to_rate"], 1);
}

#[test]
fn a_spark_follows_its_piece_to_published() {
    let root = home();
    let id = call(&root, "add_sparks", json!({ "sparks": [amazon()] }))["added"][0]["id"].as_str().unwrap().to_string();
    call(&root, "update_spark", json!({ "id": id, "rating": "fire" }));
    let piece = call(&root, "create_piece", json!({ "title": "Layoffs as a stock tactic" }))["piece"]["id"].as_str().unwrap().to_string();
    let s = call(&root, "update_spark", json!({ "id": id, "piece_id": piece }));
    assert_eq!(s["spark"]["status"], "written");
    assert_eq!(s["spark"]["piece"]["title"], "Layoffs as a stock tactic");

    // Marking the piece posted publishes the spark.
    call(&root, "update_piece", json!({ "id": piece, "posted_x": true }));
    let s = &call(&root, "list_sparks", json!({ "status": "published" }))["sparks"][0];
    assert_eq!(s["id"], id.as_str());

    let s = call(&root, "update_spark", json!({ "id": id, "published_link": "https://x.com/example/status/1", "result": "12k views, 40 replies. Felt good to write." }));
    assert_eq!(s["spark"]["published_link"], "https://x.com/example/status/1");
    assert_eq!(s["spark"]["status"], "published");
    let s = call(&root, "update_spark", json!({ "id": id, "result": null }));
    assert_eq!(s["spark"]["result"], Value::Null, "null clears");
}

#[test]
fn deleting_an_unposted_piece_returns_its_spark_to_the_backlog() {
    let root = home();
    let id = call(&root, "add_sparks", json!({ "sparks": [amazon()] }))["added"][0]["id"].as_str().unwrap().to_string();
    let piece = call(&root, "create_piece", json!({}))["piece"]["id"].as_str().unwrap().to_string();
    call(&root, "update_spark", json!({ "id": id, "piece_id": piece }));
    call(&root, "delete_piece", json!({ "id": piece }));
    let s = &call(&root, "list_sparks", json!({}))["sparks"][0];
    assert_eq!(s["status"], "backlog");
    assert_eq!(s["piece"], Value::Null);
}

#[test]
fn the_writers_taste_edits_are_final() {
    let root = home();
    let t = call(&root, "get_taste_rules", json!({}));
    assert_eq!(t["updated"], Value::Null);
    assert!(call_err(&root, "set_taste_rules", json!({ "text": "x" })).contains("expected_updated"));
    let set = call(&root, "set_taste_rules", json!({ "text": "- Prefers personal stakes over industry news.", "expected_updated": null, "by": "Elon" }));
    let v1 = set["taste_rules"]["updated"].as_str().unwrap().to_string();
    assert_eq!(set["taste_rules"]["updated_by"], "Elon");

    // The writer edits in the app (simulated through the workspace, as the window does).
    {
        let mut ws = wd_core::workspace::Workspace::open(wd_core::store::Store::new(root.clone()));
        std::thread::sleep(std::time::Duration::from_millis(5));
        ws.set_taste("- Prefers personal stakes over industry news.\n- No charts.", model::BY_YOU).unwrap();
        ws.flush().unwrap();
    }
    // The agent's stale write is refused and names the writer.
    let err = call_err(&root, "set_taste_rules", json!({ "text": "- Loves charts.", "expected_updated": v1, "by": "Elon" }));
    assert!(err.contains("the writer"), "{err}");
    let now = call(&root, "get_taste_rules", json!({}));
    assert_eq!(now["edited_by_writer"], true);
    assert!(now["text"].as_str().unwrap().contains("No charts"));
    assert!(call_err(&root, "set_taste_rules", json!({ "text": "x", "expected_updated": now["updated"], "by": "you" })).contains("your own name"));
}

#[test]
fn spark_records_survive_sync_with_a_build_that_drops_them() {
    let root = home();
    call(&root, "add_sparks", json!({ "sparks": [amazon()] }));
    let local = wd_core::store::Store::new(root).load().unwrap();
    let mut stripped = local.clone();
    for i in stripped.ideas.iter_mut() {
        i.spark = None; // an older build (or server) saw the same idea without its record
    }
    for (x, y) in [(&local, &stripped), (&stripped, &local)] {
        let m = merge::merge(x, y);
        assert!(m.ideas[0].spark.is_some(), "merge must keep the spark record either way round");
    }
    // Round trip through JSON keeps every field.
    let json = model::to_json(&local, false);
    let back = model::decode_state(&serde_json::from_str(&json).unwrap()).unwrap();
    assert_eq!(back.ideas, local.ideas);
}
