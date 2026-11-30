//! Deterministic topic seed for drawn covers (port of `ui/shared/cover-seed.mjs`, which the window uses).

use crate::jsstr;
use crate::model::CoverSeed;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use unicode_segmentation::UnicodeSegmentation;

pub const STYLES: [&str; 6] = ["Bloom", "Horizon", "Orbit", "Rhythm", "Mosaic", "Waves"];

const STOP_WORDS: &str = "the a an and or but if then of to in on at for with by from as is are was were be been being it its this that these those
i you he she we they me my your our their not no so do does did have has had will would can could should just than too very
about into over also more most some such what which who whom when where why how all any each there here out up down only own
same other again further once while because until both few nor off under above below between through during before after
i'm it's don't can't won't didn't isn't that's there's you're we're they're i've i'd i'll get got like really thing things";

fn stop() -> &'static HashSet<&'static str> {
    static S: OnceLock<HashSet<&'static str>> = OnceLock::new();
    S.get_or_init(|| STOP_WORDS.split_whitespace().collect())
}

fn words(text: &str) -> Vec<&str> {
    text.unicode_words().collect()
}

/// FNV-1a over UTF-16 code units (JavaScript `charCodeAt`).
pub fn fnv32(s: &str) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for u in s.encode_utf16() {
        h ^= u as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

pub fn seed_from(title: &str, body: &str) -> CoverSeed {
    static SPLIT: OnceLock<Regex> = OnceLock::new();
    let text = format!("{title}\n{body}");
    let lower = text.to_lowercase();
    let mut freq: HashMap<&str, i64> = HashMap::new();
    for w in words(&lower) {
        if jsstr::len(w) <= 2 || stop().contains(w) || w.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        *freq.entry(w).or_insert(0) += 1;
    }
    let mut entries: Vec<(&str, i64)> = freq.into_iter().collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| jsstr::cmp(a.0, b.0)));
    let keywords: Vec<String> = entries.into_iter().take(6).map(|e| e.0.to_string()).collect();
    let split = SPLIT.get_or_init(|| Regex::new(r"[.!?\n]+").unwrap());
    let sentences: Vec<i64> = split.split(body).map(|s| words(s).len() as i64).filter(|n| *n > 0).collect();
    let sentence_lengths = if sentences.is_empty() { vec![3, 5, 2] } else { sentences.into_iter().take(64).collect() };
    let hash = fnv32(&format!("{}|{}", keywords.join(" "), text));
    CoverSeed { keywords, sentence_lengths, hash, word_count: words(body).len() as i64 }
}
