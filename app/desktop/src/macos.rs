//! The few AppKit calls the window needs that the web view can't make itself: the clipboard (rich text and
//! PNG), open/save panels, and dragging a file out of the window.
//!
//! The drag-out code is adapted from the `drag` crate by CrabNebula (MIT/Apache-2.0), trimmed to files.

use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApp, NSDragOperation, NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent, NSEventModifierFlags,
    NSEventType, NSImage, NSModalResponseOK, NSOpenPanel, NSPasteboard, NSPasteboardNameDrag, NSPasteboardTypeFileURL, NSPasteboardTypeHTML, NSPasteboardTypePNG, NSPasteboardTypeString,
    NSSavePanel, NSView, NSWindow,
};
use objc2_foundation::{NSArray, NSData, NSMutableArray, NSPoint, NSRect, NSSize, NSString, NSURL};
use std::path::{Path, PathBuf};

// ---- Clipboard -------------------------------------------------------------------------------------

/// Plain text, plus HTML when given (rich editors take the HTML; everything else the text).
pub fn copy_text(text: &str, html: Option<&str>) -> bool {
    unsafe {
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        let mut ok = true;
        if let Some(h) = html {
            // Same prefix Chromium writes, so non-ASCII text survives every paste target.
            let h = format!("<meta charset='utf-8'>{h}");
            ok &= pb.setString_forType(&NSString::from_str(&h), NSPasteboardTypeHTML);
        }
        ok &= pb.setString_forType(&NSString::from_str(text), NSPasteboardTypeString);
        ok
    }
}

pub fn copy_png(bytes: &[u8]) -> bool {
    unsafe {
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        pb.setData_forType(Some(&NSData::with_bytes(bytes)), NSPasteboardTypePNG)
    }
}

/// Files copied (or being dropped) in Finder. Empty when the pasteboard holds something else.
pub fn pasteboard_files(drag: bool) -> Vec<PathBuf> {
    // UI tests bring their own pasteboard and leave the person's alone.
    let pb = match std::env::var("WD_TEST_PASTEBOARD") {
        Ok(name) => NSPasteboard::pasteboardWithName(&NSString::from_str(&name)),
        Err(_) if drag => NSPasteboard::pasteboardWithName(unsafe { NSPasteboardNameDrag }),
        Err(_) => NSPasteboard::generalPasteboard(),
    };
    let Some(items) = pb.pasteboardItems() else { return vec![] };
    items
        .iter()
        .filter_map(|i| i.stringForType(unsafe { NSPasteboardTypeFileURL }))
        // Finder writes file ids (file:///.file/id=…), which only NSURL can turn into a path.
        .filter_map(|s| NSURL::URLWithString(&s)?.filePathURL()?.path().map(|p| PathBuf::from(p.to_string())))
        .collect()
}

/// A file name in the form people type ("ż" as one character). Paths from AppKit come decomposed.
pub fn composed(name: &str) -> String {
    NSString::from_str(name).precomposedStringWithCanonicalMapping().to_string()
}

pub fn pick_files(mtm: MainThreadMarker) -> Vec<PathBuf> {
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(false);
    panel.setAllowsMultipleSelection(true);
    panel.setMessage(Some(&NSString::from_str("Add files to the project")));
    if panel.runModal() != NSModalResponseOK {
        return vec![];
    }
    panel.URLs().iter().filter_map(|u| u.path().map(|p| PathBuf::from(p.to_string()))).collect()
}

// ---- Panels (main thread) ---------------------------------------------------------------------------

#[allow(deprecated)]
fn set_types(panel: &NSSavePanel, exts: &[&str]) {
    let list: Vec<Retained<NSString>> = exts.iter().map(|e| NSString::from_str(e)).collect();
    let arr = NSArray::from_retained_slice(&list);
    panel.setAllowedFileTypes(Some(&arr));
}

pub fn pick_images(mtm: MainThreadMarker) -> Vec<PathBuf> {
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(false);
    panel.setAllowsMultipleSelection(true);
    panel.setMessage(Some(&NSString::from_str("Add images")));
    set_types(&panel, &["png", "jpg", "jpeg", "gif", "webp"]);
    if panel.runModal() != NSModalResponseOK {
        return vec![];
    }
    let urls = panel.URLs();
    urls.iter().filter_map(|u| u.path().map(|p| PathBuf::from(p.to_string()))).collect()
}

pub fn save_png(mtm: MainThreadMarker, dir: &Path, name: &str) -> Option<PathBuf> {
    let panel = NSSavePanel::savePanel(mtm);
    panel.setTitle(Some(&NSString::from_str("Export cover")));
    panel.setNameFieldStringValue(&NSString::from_str(name));
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&dir.display().to_string()), true);
    panel.setDirectoryURL(Some(&url));
    set_types(&panel, &["png"]);
    if panel.runModal() != NSModalResponseOK {
        return None;
    }
    panel.URL().and_then(|u| u.path()).map(|p| PathBuf::from(p.to_string()))
}

// ---- Dragging a file out ----------------------------------------------------------------------------

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ContentDeskDragSource"]
    #[ivars = ()]
    struct DragSource;

    unsafe impl NSObjectProtocol for DragSource {}

    unsafe impl NSDraggingSource for DragSource {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        unsafe fn op_mask(&self, session: &NSDraggingSession, _context: NSDraggingContext) -> NSDragOperation {
            session.setAnimatesToStartingPositionsOnCancelOrFail(true);
            NSDragOperation::Copy
        }
    }
);

impl DragSource {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(());
        unsafe { msg_send![super(this), init] }
    }
}

/// Starts dragging `file` out of the window (must run on the main thread, during the mouse drag).
pub fn start_file_drag(ns_window: *mut std::ffi::c_void, file: &Path, icon: Option<&Path>, mtm: MainThreadMarker) -> bool {
    if ns_window.is_null() {
        return false;
    }
    unsafe {
        let window: &NSWindow = &*(ns_window as *const NSWindow);
        let Some(view): Option<Retained<NSView>> = window.contentView() else { return false };
        let at: NSPoint = window.mouseLocationOutsideOfEventStream();
        let img = NSImage::initByReferencingFile(NSImage::alloc(), &NSString::from_str(&file.display().to_string()))
            .filter(|i| i.isValid())
            .or_else(|| icon.and_then(|p| NSImage::initByReferencingFile(NSImage::alloc(), &NSString::from_str(&p.display().to_string()))));
        let Some(img) = img else { return false };
        // Keep the drag image a comfortable size (at most 220 px wide).
        let s: NSSize = img.size();
        let w = s.width.min(220.0).max(1.0);
        let h = if s.width > 0.0 { s.height * w / s.width } else { w };
        let size = NSSize::new(w, h);
        img.setSize(size);
        let rect = NSRect::new(NSPoint::new(at.x - w / 2.0, at.y - h / 2.0), size);

        let items = NSMutableArray::new();
        let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&file.display().to_string()), false);
        let item = NSDraggingItem::initWithPasteboardWriter(NSDraggingItem::alloc(), &ProtocolObject::from_retained(url));
        item.setDraggingFrame_contents(rect, Some(&*img));
        items.addObject(&*item);

        let ts = NSApp(mtm).currentEvent().map(|e| e.timestamp()).unwrap_or(0.0);
        let Some(event) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            NSEventType::LeftMouseDragged,
            at,
            NSEventModifierFlags::empty(),
            ts,
            window.windowNumber(),
            None,
            0,
            1,
            1.0,
        ) else {
            return false;
        };
        let source = DragSource::new(mtm);
        let _ = view.beginDraggingSessionWithItems_event_source(&items, &event, &ProtocolObject::<dyn NSDraggingSource>::from_retained(source));
        true
    }
}

// ---- Frame rate ------------------------------------------------------------------------------------------

/// WebKit runs requestAnimationFrame and CSS animations at 60 fps by default, even on 120 Hz displays
/// (Chromium doesn't). Turning off its "prefer page rendering updates near 60 fps" feature lets the embers,
/// rings and transitions run at the display's full rate. Uses WebKit's feature
/// switch (private API); if it isn't there, nothing changes.
pub unsafe fn unlock_frame_rate(wk_webview: *mut std::ffi::c_void) {
    set_webkit_features(wk_webview, &[("PreferPageRenderingUpdatesNear60FPSEnabled", false)]);
}

/// Turns WebKit feature switches on or off for this web view (WKPreferences' private feature API).
/// Unknown keys are ignored. Returns the keys that were found.
pub unsafe fn set_webkit_features(wk_webview: *mut std::ffi::c_void, wanted: &[(&str, bool)]) -> Vec<String> {
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::sel;
    let mut found = vec![];
    if wk_webview.is_null() {
        return found;
    }
    let wk = wk_webview as *mut AnyObject;
    let Some(cls) = AnyClass::get(c"WKPreferences") else { return found };
    let responds: Bool = msg_send![cls, respondsToSelector: sel!(_features)];
    if !responds.as_bool() {
        return found;
    }
    let config: *mut AnyObject = msg_send![wk, configuration];
    if config.is_null() {
        return found;
    }
    let prefs: *mut AnyObject = msg_send![config, preferences];
    let feats: *mut AnyObject = msg_send![cls, _features];
    if prefs.is_null() || feats.is_null() {
        return found;
    }
    let count: usize = msg_send![feats, count];
    for i in 0..count {
        let f: *mut AnyObject = msg_send![feats, objectAtIndex: i];
        let key: *mut NSString = msg_send![f, key];
        if key.is_null() {
            continue;
        }
        let k = (*key).to_string();
        if let Some((_, on)) = wanted.iter().find(|(w, _)| *w == k) {
            let _: () = msg_send![prefs, _setEnabled: Bool::new(*on), forFeature: f];
            found.push(k);
        }
    }
    found
}

#[allow(dead_code)]
fn _assert_types(_: &NSObject) {}
