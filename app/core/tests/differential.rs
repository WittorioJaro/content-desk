//! Differential tests: the Rust port must compute exactly what the JavaScript app computes (merge,
//! server merge, reconcile, fingerprints, conflict ids, word counts, plain text, cover seeds, streaks).
//! Cases come from tests/oracle.cjs, run with Node against the original JavaScript implementation
//! (tests/reference: the model and merge rules the Electron app used, kept as the reference) and the body
//! format and cover seeds the window itself uses (ui/shared). Skipped if Node isn't installed.

use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use wd_core::{doc, merge, model, seed};

fn oracle() -> Option<Value> {
    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script = here.join("tests/oracle.cjs");
    let out = Command::new("node").arg(&script).arg(here.join("tests/reference")).arg(here.join("../ui/shared")).arg("400").arg("7").output().ok()?;
    if !out.status.success() {
        panic!("oracle failed: {}", String::from_utf8_lossy(&out.stderr));
    }
    Some(serde_json::from_slice(&out.stdout).expect("oracle json"))
}

fn st(v: &Value) -> model::AppState {
    let raw: Value = serde_json::from_str(v.as_str().unwrap()).unwrap();
    model::decode_state(&raw).unwrap()
}
fn bases(v: &Value) -> BTreeMap<String, u64> {
    v.as_object().map(|m| m.iter().map(|(k, x)| (k.clone(), x.as_str().unwrap().parse().unwrap())).collect()).unwrap_or_default()
}
fn canon(s: &model::AppState) -> String {
    model::to_json(s, false)
}

#[test]
fn matches_javascript() {
    let Some(o) = oracle() else {
        eprintln!("node not found; skipping differential test");
        return;
    };
    let cases = o["cases"].as_array().unwrap();
    assert!(cases.len() >= 100);
    for (n, c) in cases.iter().enumerate() {
        let (x, y, z) = (st(&c["x"]), st(&c["y"]), st(&c["z"]));
        // decode -> encode round trip is byte-identical to the JS canonical form
        assert_eq!(canon(&x), c["x"].as_str().unwrap(), "case {n}: canonical encoding");
        assert_eq!(canon(&merge::merge(&x, &y)), c["merge"].as_str().unwrap(), "case {n}: merge");
        let (sm, conflicts) = merge::server_merge(&x, &y, &bases(&c["bx"]));
        assert_eq!(canon(&sm), c["serverMerge"].as_str().unwrap(), "case {n}: serverMerge");
        assert_eq!(conflicts, c["conflicts"].as_i64().unwrap(), "case {n}: conflicts");
        let (rec, base) = merge::reconcile(&z, &x, &y, &bases(&c["bz"]));
        assert_eq!(canon(&rec), c["reconcile"].as_str().unwrap(), "case {n}: reconcile");
        assert_eq!(base, bases(&c["reconcileBase"]), "case {n}: reconcile base");
        let fps: Vec<String> = x.articles.iter().map(|a| merge::fingerprint(a).to_string()).collect();
        let want: Vec<String> = c["fingerprints"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
        assert_eq!(fps, want, "case {n}: fingerprints");
        let ids: Vec<String> = x.articles.iter().map(merge::conflict_id).collect();
        let want: Vec<String> = c["conflictIds"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
        assert_eq!(ids, want, "case {n}: conflict ids");
        assert_eq!(x == y, c["equalXY"].as_bool().unwrap(), "case {n}: equality");
    }
    for w in o["words"].as_array().unwrap() {
        let t = w["text"].as_str().unwrap();
        assert_eq!(doc::plain_text(t), w["plain"].as_str().unwrap(), "plain text of {t:?}");
        assert_eq!(model::word_count(t), w["count"].as_i64().unwrap(), "word count of {t:?}");
        let imgs: Vec<(String, String)> = doc::body_images(t).into_iter().map(|i| (i.hash, i.ext)).collect();
        let want: Vec<(String, String)> = w["images"].as_array().unwrap().iter().map(|i| (i["hash"].as_str().unwrap().into(), i["ext"].as_str().unwrap().into())).collect();
        assert_eq!(imgs, want);
    }
    for s in o["seeds"].as_array().unwrap() {
        let got = seed::seed_from(s["title"].as_str().unwrap(), s["body"].as_str().unwrap());
        assert_eq!(serde_json::to_value(&got).unwrap(), s["seed"], "seed for {:?}", s["title"]);
    }
    let m = &o["momentum"];
    let acc = model::decode_state(&serde_json::json!({ "accountability": { "dailyGoal": 100, "byDevice": { "A": { "2026-11-25": 50, "2026-11-26": 120, "2026-11-27": 100, "2026-11-29": 300, "2026-11-30": 40 }, "B": { "2026-11-30": 70, "2026-10-01": 500 } } } })).unwrap().accountability;
    let as_of = chrono::NaiveDate::from_ymd_opt(2026, 11, 30).unwrap();
    assert_eq!(model::streak(&acc, as_of), m["streak"].as_i64().unwrap());
    assert_eq!(model::best_streak(&acc), m["best"].as_i64().unwrap());
    assert_eq!(model::words_on(&acc, as_of), m["today"].as_i64().unwrap());
    let recent: Vec<Value> = model::recent(&acc, 7, as_of).into_iter().map(|(d, w)| serde_json::json!({ "day": d, "words": w })).collect();
    assert_eq!(Value::Array(recent), m["recent"]);
}
