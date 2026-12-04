//! Visual review harness: `WD_SHOTS=<outdir>` drives the real window through every view and saves a
//! screenshot of each, for reviewing UI changes. `WD_BENCH=<file>` instead runs bench/bench.js in the page and writes its numbers to <file>.
//! Inactive unless one of those variables is set.

use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const STEPS: &[(&str, u64, Option<&str>)] = &[
    ("", 1800, Some("1-editor")),
    ("document.body.classList.add('writing')", 900, Some("2-writing")),
    ("document.body.classList.remove('writing'); document.querySelector('#btn-articles').click()", 900, Some("3-articles")),
    ("window.__desk.closeAll(); localStorage.setItem('sparkTab', '\"rate\"'); document.querySelector('#btn-sparks').click(); document.querySelector('#sp-tabs [data-v=\"rate\"]').click()", 900, Some("4-sparks-rate")),
    ("document.querySelector('#spark-list li.sp-card .rate.r-meh').click()", 700, Some("4b-sparks-rating")),
    ("document.activeElement.blur(); document.querySelector('#sp-tabs [data-v=\"backlog\"]').click()", 700, Some("4c-sparks-backlog")),
    ("document.querySelector('#sp-tabs [data-v=\"log\"]').click()", 700, Some("4d-sparks-log")),
    ("document.querySelector('#sp-tabs [data-v=\"taste\"]').click()", 700, Some("4e-sparks-taste")),
    ("document.querySelector('#sp-tabs [data-v=\"rate\"]').click(); window.__desk.closeAll()", 400, None),
    ("window.__desk.openOverlay('momentum')", 2200, Some("5-momentum")),
    ("window.__desk.openOverlay('covers')", 1500, Some("6-covers")),
    ("window.__desk.openOverlay('sync')", 900, Some("7-sync")),
    ("window.__desk.closeAll(); window.__desk.celebrate(7)", 900, Some("8-celebrate-a")),
    ("", 900, Some("8-celebrate-b")),
    ("", 1200, Some("8-celebrate-c")),
    ("", 5000, None),
    ("window.__desk.showCoverNotice('A0000000-0000-4000-8000-000000000001')", 1200, Some("9-cover-notice")),
    ("document.querySelector('#cover-notice').click()", 1500, Some("10-covers-panel")),
    ("document.querySelector('#smart-grid .cover .use').click()", 1800, Some("11-page-cover")),
    ("document.querySelector('#btn-articles').click()", 1200, Some("12-library")),
    ("document.querySelector('#lib-kind [data-v=\"youtube\"]').click()", 700, Some("13-library-videos")),
    ("document.querySelector('#lib-kind [data-v=\"all\"]').click()", 500, None),
    ("document.querySelector('#article-list .settled-head').click()", 700, Some("14-library-settled-open")),
    ("document.querySelector('#article-list .settled-head').click(); window.__desk.closeAll()", 600, None),
    ("(() => { const e = window.__desk.editor; e.root.focus(); e.setCaret(4, 3); document.querySelector('#scroller').scrollTop = 380; })()", 400, None),
    ("document.querySelector('#blk-plus').click()", 500, Some("15-block-menu")),
    ("document.querySelector('#blk-menu').classList.remove('open'); document.querySelector('#scroller').scrollTop = 700", 400, Some("16-image-divider")),
    ("document.querySelector('#scroller').scrollTop = 0; document.querySelector('#btn-copy').click()", 900, Some("17-copy-tray")),
    // A full spark round: rate the first one fire with a reason, then start writing it from the backlog.
    ("window.__desk.closeAll(); document.querySelector('#btn-sparks').click(); document.querySelector('#sp-tabs [data-v=\"rate\"]').click()", 900, None),
    ("document.querySelector('#spark-list li.sp-card .rate.r-fire').click(); document.activeElement.value = 'I lived this at my last job'; document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))", 1200, Some("18-rated-fire")),
    ("document.querySelector('#sp-tabs [data-v=\"backlog\"]').click()", 700, Some("19-backlog-after-rating")),
    ("document.querySelector('#spark-list li.sp-card .primary').click()", 1400, Some("20-writing-from-spark")),
];

fn window_number(app: &AppHandle) -> Option<isize> {
    let (tx, rx) = std::sync::mpsc::channel();
    let a = app.clone();
    app.run_on_main_thread(move || {
        let n = a.get_webview_window("main").and_then(|w| w.ns_window().ok()).map(|p| unsafe { (*(p as *const objc2_app_kit::NSWindow)).windowNumber() });
        let _ = tx.send(n);
    })
    .ok()?;
    rx.recv().ok().flatten()
}

fn shot(app: &AppHandle, dir: &PathBuf, name: &str) {
    let Some(n) = window_number(app) else { return };
    let _ = std::process::Command::new("/usr/sbin/screencapture").args(["-x", "-o", &format!("-l{n}")]).arg(dir.join(format!("{name}.png"))).status();
}

pub fn maybe_start(app: &AppHandle) {
    if let Ok(dir) = std::env::var("WD_SHOTS") {
        let dir = PathBuf::from(dir);
        let _ = std::fs::create_dir_all(&dir);
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_size(tauri::LogicalSize::new(1280.0, 820.0));
                let _ = w.set_position(tauri::LogicalPosition::new(120.0, 120.0));
                // The page pauses its animations while the window is unfocused (body.blurred). macOS won't let
                // this process take focus from the app in front, so keep the page in its focused state instead.
                let _ = w.set_focus();
                let _ = w.eval("addEventListener('blur', (e) => e.stopImmediatePropagation(), true); document.body.classList.remove('blurred')");
            }
            for (js, wait, name) in STEPS {
                if !js.is_empty() {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval(*js);
                    }
                }
                std::thread::sleep(Duration::from_millis(*wait));
                if let Some(n) = name {
                    shot(&app, &dir, n);
                }
            }
            eprintln!("shots in {}", dir.display());
            app.exit(0);
        });
    }
    if std::env::var("WD_BENCH").is_ok() {
        let app = app.clone();
        std::thread::spawn(move || {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_size(tauri::LogicalSize::new(1280.0, 820.0));
                let _ = w.set_position(tauri::LogicalPosition::new(120.0, 120.0));
            }
            std::thread::sleep(Duration::from_millis(2500));
            if let Some(w) = app.get_webview_window("main") {
                // WD_BENCH_JS=<file> runs another script instead (it reports the same way).
                let js = std::env::var("WD_BENCH_JS").ok().and_then(|f| std::fs::read_to_string(f).ok()).unwrap_or_else(|| include_str!("../../bench/bench.js").to_string());
                let js = js.replace("__WD_T0__", &std::env::var("WD_T0").unwrap_or_default());
                let _ = w.eval(&js);
            }
        });
    }
}

/// The bench page reports here (see bench/bench.js); written to $WD_BENCH, then the app quits.
#[tauri::command]
pub fn harness_report(app: AppHandle, json: String) {
    if let Ok(file) = std::env::var("WD_BENCH") {
        let _ = std::fs::write(file, json);
        app.exit(0);
    }
}
