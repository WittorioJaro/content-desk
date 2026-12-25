//! The only place the app shows something outside its own window: a file in Finder, a folder, a link.
//! Checks and benchmarks drive the real app, and must never leave windows behind on the Mac they run on. They
//! set `WD_E2E=1`, and then this only notes what it would have opened. bench/no-open.test.mjs keeps every other
//! `/usr/bin/open` out of the code.

use std::ffi::OsStr;
use std::path::Path;
use std::process::Command;

/// Harness runs (harness.rs) count as automated even if whoever started them forgot `WD_E2E`.
const HARNESS: &[&str] = &["WD_BENCH", "WD_PLAYBACK", "WD_SHOTS"];

fn is_automated(var: impl Fn(&str) -> Option<String>) -> bool {
    var("WD_E2E").as_deref() == Some("1") || HARNESS.iter().any(|k| var(k).is_some())
}

/// Nobody is at the window: no Finder, no browser, no file panels.
pub fn automated() -> bool {
    is_automated(|k| std::env::var_os(k).map(|v| v.to_string_lossy().into_owned()))
}

/// Call first in main, before there are threads. The recorder and the editing toolkit inherit `WD_E2E`, so
/// they have one variable to look at.
pub fn init() {
    if automated() {
        std::env::set_var("WD_E2E", "1");
    }
}

/// Opens a folder, or a link in the default browser.
pub fn open(target: impl AsRef<OsStr>) -> bool {
    launch(&[target.as_ref()])
}

/// Shows a file in Finder, selected in its folder.
pub fn reveal(path: impl AsRef<Path>) -> bool {
    launch(&["-R".as_ref(), path.as_ref().as_os_str()])
}

fn launch(args: &[&OsStr]) -> bool {
    if automated() {
        note(args);
        return true;
    }
    Command::new("/usr/bin/open").args(args).spawn().is_ok()
}

/// `WD_OPEN_LOG=<file>` lets a check see that the app did ask for the Finder.
fn note(args: &[&OsStr]) {
    use std::io::Write;
    let line = args.iter().map(|a| a.to_string_lossy()).collect::<Vec<_>>().join(" ");
    eprintln!("automated run, not opening: {line}");
    let Some(file) = std::env::var_os("WD_OPEN_LOG") else { return };
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(f, "{line}");
    }
}

#[cfg(test)]
mod tests {
    use super::is_automated;

    fn with(vars: &[(&str, &str)]) -> bool {
        is_automated(|k| vars.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string()))
    }

    #[test]
    fn only_automated_runs_are_kept_from_opening_things() {
        assert!(!with(&[]));
        assert!(!with(&[("WD_E2E", "0"), ("WD_TIMING", "1")]));
        assert!(with(&[("WD_E2E", "1")]));
        for k in ["WD_BENCH", "WD_PLAYBACK", "WD_SHOTS"] {
            assert!(with(&[(k, "/tmp/out")]), "{k}");
        }
    }
}
