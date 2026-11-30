//! The Rust build's window (rust/ui) is the Electron app's renderer (app/src/renderer + app/src/shared)
//! plus a few deliberate WebKit changes. This test fails when the two drift apart in any other file, so a
//! change to the Electron UI can't silently miss the Rust build (copy it over: rust/scripts/sync-ui.sh).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Files that intentionally differ, and why.
const PATCHED: &[(&str, &str)] = &[
    ("renderer/index.html", "CSP allows Tauri IPC and the wdfont: scheme; loads desk.js"),
    ("renderer/styles.css", "New York via wdfont: instead of a file: URL"),
    ("renderer/covers.js", "software blur for Bloom (WebKit's canvas has no ctx.filter)"),
    ("renderer/desk.js", "window.desk on Tauri (new file)"),
];

fn files(root: &Path) -> BTreeSet<PathBuf> {
    let mut out = BTreeSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.file_name().map_or(false, |n| n != ".DS_Store") {
                out.insert(p.strip_prefix(root).unwrap().to_path_buf());
            }
        }
    }
    out
}

#[test]
fn rust_ui_matches_electron_renderer_except_known_patches() {
    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let ui = here.join("../ui");
    let src = here.join("../../app/src");
    let mut differing = BTreeSet::new();
    for sub in ["renderer", "shared"] {
        let a = files(&src.join(sub));
        let b = files(&ui.join(sub));
        for f in a.union(&b) {
            let rel = Path::new(sub).join(f);
            let (x, y) = (fs::read(src.join(&rel)).ok(), fs::read(ui.join(&rel)).ok());
            if x != y {
                differing.insert(rel.to_string_lossy().into_owned());
            }
        }
    }
    let expected: BTreeSet<String> = PATCHED.iter().map(|(f, _)| f.to_string()).collect();
    let unexpected: Vec<_> = differing.difference(&expected).collect();
    assert!(
        unexpected.is_empty(),
        "rust/ui differs from app/src in files that aren't known WebKit patches: {unexpected:?}.\n\
         If the Electron UI changed, run rust/scripts/sync-ui.sh to copy it over (it keeps the patched files).\n\
         If a new WebKit patch is needed, add the file to PATCHED in this test with the reason."
    );
}
