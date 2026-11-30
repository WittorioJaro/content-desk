//! The body format (port of `ui/shared/doc.mjs`, which the window uses). One block per line:
//!
//! ```text
//! # Heading            -> heading
//! ## Subheading        -> subheading
//! ---                  -> divider
//! ![alt](wd-image:<sha256>.<ext>)   -> an image stored in the app (images/<sha256>.<ext>)
//! anything else        -> a paragraph line
//! ```

use regex::Regex;
use std::sync::OnceLock;

pub const IMAGE_EXTS: [&str; 4] = ["png", "jpg", "gif", "webp"];

fn image_line() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^!\[([^\]\n]*)\]\(wd-image:([0-9a-f]{64})\.(png|jpg|gif|webp)\)$").unwrap())
}
fn image_any() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"!\[[^\]\n]*\]\(wd-image:([0-9a-f]{64})\.(png|jpg|gif|webp)\)").unwrap())
}

pub fn image_ref(hash: &str, ext: &str) -> String {
    format!("wd-image:{hash}.{ext}")
}
pub fn image_file(hash: &str, ext: &str) -> String {
    format!("{hash}.{ext}")
}

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    H1(String),
    H2(String),
    Hr,
    Img { alt: String, hash: String, ext: String },
    P(String),
}

pub fn parse_line(line: &str) -> Block {
    if let Some(t) = line.strip_prefix("## ") {
        return Block::H2(t.to_string());
    }
    if let Some(t) = line.strip_prefix("# ") {
        return Block::H1(t.to_string());
    }
    let trimmed = crate::jsstr::trim(line);
    if trimmed == "---" {
        return Block::Hr;
    }
    if let Some(m) = image_line().captures(trimmed) {
        return Block::Img { alt: m[1].to_string(), hash: m[2].to_string(), ext: m[3].to_string() };
    }
    Block::P(line.to_string())
}

pub fn parse_body(text: &str) -> Vec<Block> {
    normalize_newlines(text).split('\n').map(parse_line).collect()
}

fn normalize_newlines(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains('\r') {
        std::borrow::Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

/// The words only: markup removed, dividers and images dropped.
pub fn plain_text(text: &str) -> String {
    let text = normalize_newlines(text);
    // Fast path: no block markup at all.
    if !text.contains("# ") && !text.contains("---") && !text.contains("](wd-image:") {
        return text.into_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut first = true;
    for line in text.split('\n') {
        let t = match parse_line(line) {
            Block::H1(t) | Block::H2(t) | Block::P(t) => t,
            Block::Hr | Block::Img { .. } => continue,
        };
        if !first {
            out.push('\n');
        }
        first = false;
        out.push_str(&t);
    }
    out
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ImageRef {
    pub hash: String,
    pub ext: String,
}

/// Images a body refers to, once each (in first-seen order, last extension wins like a JS Map).
pub fn body_images(text: &str) -> Vec<ImageRef> {
    let mut out: Vec<ImageRef> = Vec::new();
    for m in image_any().captures_iter(text) {
        let (h, e) = (m[1].to_string(), m[2].to_string());
        if let Some(x) = out.iter_mut().find(|x| x.hash == h) {
            x.ext = e;
        } else {
            out.push(ImageRef { hash: h, ext: e });
        }
    }
    out
}

pub struct ImageKind {
    pub ext: &'static str,
    pub mime: &'static str,
}

/// Image type from the first bytes, or None if it isn't one we keep.
pub fn sniff_image(b: &[u8]) -> Option<ImageKind> {
    if b.len() < 12 {
        return None;
    }
    if b[..4] == [0x89, 0x50, 0x4e, 0x47] {
        return Some(ImageKind { ext: "png", mime: "image/png" });
    }
    if b[..3] == [0xff, 0xd8, 0xff] {
        return Some(ImageKind { ext: "jpg", mime: "image/jpeg" });
    }
    if b[..4] == [0x47, 0x49, 0x46, 0x38] {
        return Some(ImageKind { ext: "gif", mime: "image/gif" });
    }
    if b[..4] == [0x52, 0x49, 0x46, 0x46] && b[8..12] == [0x57, 0x45, 0x42, 0x50] {
        return Some(ImageKind { ext: "webp", mime: "image/webp" });
    }
    None
}

pub const PNG_MAGIC: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
pub fn is_png(b: &[u8]) -> bool {
    b.len() >= 8 && b[..8] == PNG_MAGIC
}

pub fn sha256_hex(b: &[u8]) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(b))
}

pub fn is_valid_hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn plain_text_drops_markup() {
        let h = "a".repeat(64);
        let body = format!("# Title\nSome words\n---\n![x](wd-image:{h}.png)\n## Sub");
        assert_eq!(plain_text(&body), "Title\nSome words\nSub");
        assert_eq!(body_images(&body), vec![ImageRef { hash: h, ext: "png".into() }]);
    }
}
