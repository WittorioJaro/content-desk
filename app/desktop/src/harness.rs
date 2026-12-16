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

/// `WD_SHOTS_SET=record`: the steps header and the Record step (with an iPhone plugged in, the live camera).
const RECORD_STEPS: &[(&str, u64, Option<&str>)] = &[
    ("", 1500, Some("r0-write-header")),
    ("window.__desk.setStep('record')", 9000, Some("r1-record")),
    ("document.querySelector('.rv-param[data-k=\"iso\"]').click()", 900, Some("r2-exposure")),
    ("document.querySelector('.rv-param[data-k=\"wb\"]').click()", 900, Some("r3-white-balance")),
    ("document.querySelector('.rv-param[data-k=\"zoom\"]').click()", 900, Some("r4-zoom")),
    ("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); document.querySelector('#rv-tabs [data-tab=\"takes\"]').click()", 900, Some("r5-takes")),
    ("document.querySelector('#rv-tabs [data-tab=\"setup\"]').click()", 900, Some("r6-setup")),
    ("document.querySelector('#rv-pane-setup').scrollTop = 600", 600, Some("r7-setup-more")),
    ("document.querySelector('#rv-tabs [data-tab=\"transcript\"]').click(); document.querySelector('#btn-articles').click()", 900, Some("r8-projects-drawer")),
    ("window.__desk.closeAll(); window.__desk.setStep('edit')", 900, Some("r9-edit")),
    ("window.__desk.setStep('write')", 1200, Some("r10-back-to-write")),
    ("", 2500, Some("r11-write-settled")),
    ("(() => { const d = document.createElement('pre'); d.style.cssText = 'position:fixed;left:0;top:300px;z-index:99999;margin:0;padding:6px;background:#06c;color:#fff;font:11px ui-monospace;white-space:pre-wrap;max-width:100%'; d.textContent = [[300,25],[150,30],[60,60]].map(([x,y]) => { const e = document.elementFromPoint(x,y); return x+','+y+': '+(e ? e.outerHTML.slice(0,160) : 'none'); }).join('\\n') + '\\nbody: ' + document.body.className; document.body.append(d); })()", 600, Some("r12-probe")),
];

fn window_number(app: &AppHandle, label: String) -> Option<isize> {
    let (tx, rx) = std::sync::mpsc::channel();
    let a = app.clone();
    app.run_on_main_thread(move || {
        let n = a.get_webview_window(&label).and_then(|w| w.ns_window().ok()).map(|p| unsafe { (*(p as *const objc2_app_kit::NSWindow)).windowNumber() });
        let _ = tx.send(n);
    })
    .ok()?;
    rx.recv().ok().flatten()
}

fn shot(app: &AppHandle, dir: &PathBuf, name: &str) {
    window_shot(app,dir,name,"main");
}
fn window_shot(app: &AppHandle, dir: &PathBuf, name: &str, label: &str) {
    let Some(n) = window_number(app, label.to_string()) else { return };
    // WD_SHOTS_EXTERNAL=1: something outside the app takes the picture (when the app itself may not record
    // the screen). It finds `<name>.request` holding the window number, and writes `<name>.png`.
    if std::env::var_os("WD_SHOTS_EXTERNAL").is_some() {
        let png = dir.join(format!("{name}.png"));
        let _ = std::fs::write(dir.join(format!("{name}.request")), n.to_string());
        for _ in 0..60 {
            if png.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        return;
    }
    let png = dir.join(format!("{name}.png"));
    let _ = std::process::Command::new("/usr/sbin/screencapture").args(["-x", "-o", &format!("-l{n}")]).arg(&png).status();
    // The screen can't be recorded (locked, asleep, no permission): the web view draws its own picture.
    if !png.exists() && !webview_snapshot(app, label, &png) {
        eprintln!("no screenshot for {name}");
    }
}

/// A picture of the page from WKWebView itself (works with the screen locked). Video layers may come out
/// black in it; canvases (the live graphics, the speaker's circle) and the interface are all there.
#[cfg(target_os = "macos")]
fn webview_snapshot(app: &AppHandle, label: &str, path: &std::path::Path) -> bool {
    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    let Some(w) = app.get_webview_window(label) else { return false };
    let (tx, rx) = std::sync::mpsc::channel::<Option<Vec<u8>>>();
    let r = w.with_webview(move |pv| unsafe {
        let wk = pv.inner() as *mut AnyObject;
        let block = RcBlock::new(move |img: *mut AnyObject, _err: *mut AnyObject| {
            let _ = tx.send(if img.is_null() { None } else { png_of(img) });
        });
        // Don't wait for a screen update: with the screen locked there may never be one.
        let cfg: *mut AnyObject = msg_send![objc2::class!(WKSnapshotConfiguration), new];
        let _: () = msg_send![cfg, setAfterScreenUpdates: objc2::runtime::Bool::NO];
        let _: () = msg_send![wk, takeSnapshotWithConfiguration: cfg, completionHandler: &*block];
    });
    if r.is_err() {
        return false;
    }
    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(Some(b)) => std::fs::write(path, b).is_ok(),
        _ => false,
    }
}

#[cfg(target_os = "macos")]
unsafe fn png_of(img: *mut objc2::runtime::AnyObject) -> Option<Vec<u8>> {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    let tiff: *mut AnyObject = msg_send![img, TIFFRepresentation];
    if tiff.is_null() {
        return None;
    }
    let rep: *mut AnyObject = msg_send![objc2::class!(NSBitmapImageRep), imageRepWithData: tiff];
    if rep.is_null() {
        return None;
    }
    let props: *mut AnyObject = msg_send![objc2::class!(NSDictionary), dictionary];
    // NSBitmapImageFileTypePNG
    let png: *mut AnyObject = msg_send![rep, representationUsingType: 4usize, properties: props];
    if png.is_null() {
        return None;
    }
    let len: usize = msg_send![png, length];
    let ptr: *const u8 = msg_send![png, bytes];
    Some(std::slice::from_raw_parts(ptr, len).to_vec())
}

#[cfg(not(target_os = "macos"))]
fn webview_snapshot(_app: &AppHandle, _label: &str, _path: &std::path::Path) -> bool {
    false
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
                // Page errors show up in the screenshots.
                let _ = w.eval("(() => { const show = (m) => { const d = document.createElement('pre'); d.style.cssText = 'position:fixed;left:0;bottom:0;z-index:99999;margin:0;padding:6px;background:#c00;color:#fff;font:11px ui-monospace;white-space:pre-wrap;max-width:100%'; d.textContent = m; document.body.append(d); }; addEventListener('error', (e) => show(`${e.message} ${e.filename}:${e.lineno}`)); addEventListener('unhandledrejection', (e) => show(`unhandled: ${e.reason && (e.reason.stack || e.reason)}`)); import('./app.js').catch((e) => show(`app.js: ${e && (e.stack || e)}`)); })()");
            }
            // WD_SHOTS_SCRIPT=<file>: steps from a file instead, one per line: `<wait ms>|<shot name or ->|<js>`.
            let scripted: Vec<(String, u64, Option<String>)> = std::env::var("WD_SHOTS_SCRIPT").ok().and_then(|f| std::fs::read_to_string(f).ok()).map(|t| {
                t.lines().filter_map(|l| {
                    let mut p = l.splitn(3, '|');
                    let wait = p.next()?.trim().parse().ok()?;
                    let name = p.next()?.trim();
                    Some((p.next().unwrap_or("").to_string(), wait, (name != "-").then(|| name.to_string())))
                }).collect()
            }).unwrap_or_default();
            let builtin = if std::env::var("WD_SHOTS_SET").as_deref() == Ok("record") { RECORD_STEPS } else { STEPS };
            let steps: Vec<(String, u64, Option<String>)> = if scripted.is_empty() {
                builtin.iter().map(|(j, w, n)| (j.to_string(), *w, n.map(str::to_string))).collect()
            } else {
                scripted
            };
            for (js, wait, name) in &steps {
                let (js, wait, name) = (js.as_str(), wait, name.as_deref());
                if !js.is_empty() {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval(js);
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
                let size = std::env::var("WD_BENCH_SIZE").ok().and_then(|s| {
                    let (width, height) = s.split_once('x')?;
                    Some((width.parse::<u32>().ok()?, height.parse::<u32>().ok()?))
                }).unwrap_or((1280, 820));
                let _ = w.set_size(tauri::LogicalSize::new(size.0, size.1));
                let x = std::env::var("WD_BENCH_X").ok().and_then(|s| s.parse().ok()).unwrap_or(120.0);
                let _ = w.set_position(tauri::LogicalPosition::new(x, 120.0));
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
    if std::env::var("WD_PLAYBACK").is_ok() {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_size(tauri::LogicalSize::new(1280.0, 820.0));
                let _ = w.set_position(tauri::LogicalPosition::new(120.0, 120.0));
                let _ = w.set_focus();
                // Keep the page active even if macOS denies foreground focus to a CLI-launched process.
                let _ = w.eval("addEventListener('blur', (e) => e.stopImmediatePropagation(), true); document.body.classList.remove('blurred')");
            }
            std::thread::sleep(Duration::from_millis(1200));
            if let Some(w) = app.get_webview_window("main") {
                let js = std::env::var("WD_PLAYBACK_JS")
                    .ok()
                    .and_then(|f| std::fs::read_to_string(f).ok())
                    .unwrap_or_else(|| include_str!("../../bench/playback.js").to_string());
                let _ = w.eval(&js);
            }
        });
    }
}

/// The bench/playback page reports here; written to $WD_PLAYBACK or $WD_BENCH, then the app quits.
#[tauri::command]
pub fn harness_report(app: AppHandle, window: tauri::WebviewWindow, json: String, progress: Option<bool>, snapshot: Option<u32>) {
    if progress == Some(true) {
        if let Ok(file) = std::env::var("WD_BENCH") {
            use std::io::Write;
            let path = PathBuf::from(file);
            if let Ok(mut log) = std::fs::OpenOptions::new().create(true).append(true).open(path.with_extension("jsonl")) {
                let _ = writeln!(log, "{json}");
            }
            if let Some(n) = snapshot {
                std::thread::spawn(move || {
                    if let Some(dir) = path.parent() { window_shot(&app, &dir.to_path_buf(), &format!("stage-{n}"),window.label()); }
                });
            }
        }
        return;
    }
    if let Ok(file) = std::env::var("WD_PLAYBACK").or_else(|_| std::env::var("WD_BENCH")) {
        let _ = std::fs::write(file, json);
        app.exit(0);
    }
}
