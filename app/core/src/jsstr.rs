//! String helpers that match JavaScript semantics where the merge rules depend on them.

use std::cmp::Ordering;

/// JavaScript's `<` / `>=` on strings: compares UTF-16 code units, not bytes or scalar values.
pub fn cmp(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.as_bytes().cmp(b.as_bytes());
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `a >= b` in JavaScript.
pub fn ge(a: &str, b: &str) -> bool {
    cmp(a, b) != Ordering::Less
}

/// JavaScript `String.prototype.length` (UTF-16 code units).
pub fn len(s: &str) -> usize {
    if s.is_ascii() { s.len() } else { s.encode_utf16().count() }
}

/// `s.slice(0, n)` in JavaScript (by UTF-16 code units; never splits a scalar value).
pub fn slice(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut end = 0;
    for (i, c) in s.char_indices() {
        let w = c.len_utf16();
        if units + w > n {
            return s[..i].to_string();
        }
        units += w;
        end = i + c.len_utf8();
    }
    s[..end].to_string()
}

/// JavaScript's `toLowerCase()` (close enough: Unicode lowercase mapping).
pub fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// JavaScript's `trim()` (Unicode whitespace + line terminators).
pub fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
