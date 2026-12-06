//! The release build must unwind on panic. With `panic = "abort"`, an Objective-C exception that WebKit throws
//! (e.g. answering a custom-protocol request the page already cancelled) can't be caught by wry and aborts the
//! whole app: that was the "Content Desk quit unexpectedly" crash, three times on 2026-12-06.

#[test]
fn release_profile_unwinds() {
    let toml = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../Cargo.toml")).unwrap();
    let release = toml.split("[profile.release]").nth(1).expect("app/Cargo.toml has a [profile.release]");
    let release = release.split("\n[").next().unwrap();
    let panic = release.lines().map(str::trim).find(|l| l.starts_with("panic"));
    assert!(
        panic.map_or(true, |l| l.contains("\"unwind\"")),
        "app/Cargo.toml [profile.release] has `{}`. Keep panic = \"unwind\": under \"abort\", Objective-C exceptions \
         from WebKit (cancelled cdmedia/cdcam requests) can't be caught and the app quits, losing a recording.",
        panic.unwrap_or("")
    );
}
