// cdscreenrec: native macOS 60 fps Retina screen & window recorder + agentic UI performer + Vision OCR redactor.
//
// Modes:
//   cdscreenrec --list
//   cdscreenrec --inspect [--app "App Name" | --window ID]
//   cdscreenrec --scan-blur recording.mp4 [--blur-terms "foo,bar"] [--sample-fps 2]
//   cdscreenrec --out recording.mov [--app "App Name" | --window ID | --display 0]
//               [--actions actions.json] [--seconds 10] [--fps 60] [--cursor cursor.json] [--show-cursor]
//
// Stop early with SIGINT/SIGTERM; writes a valid finalized HEVC 10-bit .mov and prints a JSON summary line.
import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import AVFoundation
import ScreenCaptureKit
import VideoToolbox
import Vision

struct CliOptions {
    var list = false
    var inspect = false
    var scanBlurPath: String?
    var blurTerms: [String] = []
    var sampleFps: Double = 2.0
    var outPath: String?
    var actionsPath: String?
    var appName: String?
    var windowID: UInt32?
    var displayIdx: Int?
    var seconds: Double = 0 // 0 = run until actions finish (if --actions) or SIGINT/SIGTERM
    var fps: Int = 60
    var cursorPath: String?
    var showCursor = false
    var maxWidth: Int = 3840
}

func parseArgs() -> CliOptions {
    var o = CliOptions()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        let a = args[i]
        func nextVal() -> String? {
            guard i + 1 < args.count else { return nil }
            i += 1
            return args[i]
        }
        switch a {
        case "--list": o.list = true
        case "--inspect": o.inspect = true
        case "--scan-blur": o.scanBlurPath = nextVal()
        case "--blur-terms":
            if let s = nextVal() {
                o.blurTerms = s.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            }
        case "--sample-fps": if let s = nextVal(), let v = Double(s) { o.sampleFps = max(0.5, min(10.0, v)) }
        case "--out": o.outPath = nextVal()
        case "--actions": o.actionsPath = nextVal()
        case "--app": o.appName = nextVal()
        case "--window": if let s = nextVal(), let v = UInt32(s) { o.windowID = v }
        case "--display": if let s = nextVal(), let v = Int(s) { o.displayIdx = v }
        case "--seconds": if let s = nextVal(), let v = Double(s) { o.seconds = max(0, v) }
        case "--fps": if let s = nextVal(), let v = Int(s) { o.fps = max(15, min(120, v)) }
        case "--cursor": o.cursorPath = nextVal()
        case "--show-cursor": o.showCursor = true
        case "--max-width": if let s = nextVal(), let v = Int(s) { o.maxWidth = max(640, v) }
        default: break
        }
        i += 1
    }
    return o
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(Data((msg + "\n").utf8))
    exit(1)
}

func printJSON(_ obj: Any, pretty: Bool = false) {
    let opts: JSONSerialization.WritingOptions = pretty ? [.prettyPrinted] : []
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: opts),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    }
}

func displayScale(for rect: CGRect) -> CGFloat {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    for screen in NSScreen.screens {
        // NSScreen.frame uses bottom-left origin; CGWindow/SCWindow uses top-left origin of primary screen.
        let primaryH = NSScreen.screens.first?.frame.height ?? screen.frame.height
        let topLeft = CGRect(
            x: screen.frame.origin.x,
            y: primaryH - screen.frame.origin.y - screen.frame.height,
            width: screen.frame.width,
            height: screen.frame.height
        )
        if topLeft.contains(center) { return max(1.0, screen.backingScaleFactor) }
    }
    return max(1.0, NSScreen.main?.backingScaleFactor ?? 2.0)
}

// MARK: - macOS Accessibility Tree Inspector (Off-Camera Rehearsal)

private func axAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
    var val: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    return err == .success ? val : nil
}

private func axString(_ el: AXUIElement, _ attr: String) -> String? {
    guard let s = axAttr(el, attr) as? String else { return nil }
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private func axRect(_ el: AXUIElement) -> CGRect? {
    guard let posObj = axAttr(el, kAXPositionAttribute),
          let sizeObj = axAttr(el, kAXSizeAttribute) else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard CFGetTypeID(posObj) == AXValueGetTypeID(),
          CFGetTypeID(sizeObj) == AXValueGetTypeID(),
          AXValueGetValue(posObj as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sizeObj as! AXValue, .cgSize, &sz),
          sz.width >= 4, sz.height >= 4 else { return nil }
    return CGRect(origin: pt, size: sz)
}

struct UIElementInfo {
    let role: String
    let title: String
    let description: String
    let value: String
    let rect: CGRect
}

private let interactiveRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
    "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem",
    "AXLink", "AXTabButton", "AXDisclosureTriangle", "AXSlider", "AXSegmentedControl",
    "AXOutlineRow", "AXRow", "AXCell", "AXStaticText", "AXHeading", "AXGroup",
]

func collectAXElements(pid: pid_t, windowRect: CGRect, maxCount: Int = 240) -> (trusted: Bool, elements: [UIElementInfo]) {
    let trusted = AXIsProcessTrusted()
    guard trusted else { return (false, []) }
    let appEl = AXUIElementCreateApplication(pid)
    var root: AXUIElement = appEl
    if let wins = axAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], !wins.isEmpty {
        // Pick the AX window whose frame best matches target windowRect.
        var bestWin: AXUIElement?
        var bestDist = Double.greatestFiniteMagnitude
        for w in wins {
            if let r = axRect(w) {
                let d = abs(r.origin.x - windowRect.origin.x) + abs(r.origin.y - windowRect.origin.y)
                    + abs(r.width - windowRect.width) + abs(r.height - windowRect.height)
                if d < bestDist { bestDist = d; bestWin = w }
            }
        }
        root = bestWin ?? wins[0]
    }

    var out: [UIElementInfo] = []
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var idx = 0
    while idx < queue.count && out.count < maxCount {
        let (el, depth) = queue[idx]
        idx += 1
        if depth > 12 { continue }
        let role = axString(el, kAXRoleAttribute) ?? ""
        let subrole = axString(el, kAXSubroleAttribute) ?? ""
        let title = axString(el, kAXTitleAttribute) ?? ""
        let desc = axString(el, kAXDescriptionAttribute) ?? ""
        let isSecure = subrole == "AXSecureTextField" || role == "AXSecureTextField"
        let rawVal = isSecure ? "••••" : (axString(el, kAXValueAttribute) ?? "")
        let val = rawVal.count > 80 ? String(rawVal.prefix(80)) + "…" : rawVal

        if depth > 0, let r = axRect(el), r.intersects(windowRect) {
            let hasLabel = !title.isEmpty || !desc.isEmpty || (!val.isEmpty && role != "AXGroup")
            let isActionable = role != "AXGroup" && role != "AXStaticText" && interactiveRoles.contains(role)
            if (isActionable || (hasLabel && interactiveRoles.contains(role)))
                && r.width < windowRect.width * 0.98 && r.height < windowRect.height * 0.95 {
                out.append(UIElementInfo(role: role, title: title, description: desc, value: val, rect: r))
            }
        }
        if let children = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
            for c in children.prefix(80) {
                queue.append((c, depth + 1))
            }
        }
    }
    return (true, out)
}

func findTargetPoint(query: String, pid: pid_t, windowRect: CGRect) -> CGPoint? {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty else { return nil }
    let (trusted, els) = collectAXElements(pid: pid, windowRect: windowRect, maxCount: 320)
    guard trusted else { return nil }
    // Prefer exact match on actionable elements, then substring match.
    var best: (score: Int, pt: CGPoint)?
    for e in els {
        let fields = [e.title.lowercased(), e.description.lowercased(), e.value.lowercased()].filter { !$0.isEmpty }
        var score = 0
        for f in fields {
            if f == q { score = max(score, 100) }
            else if f.hasPrefix(q) { score = max(score, 70) }
            else if f.contains(q) { score = max(score, 40) }
        }
        if score == 0 { continue }
        if ["AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXMenuItem", "AXLink", "AXTabButton", "AXPopUpButton"].contains(e.role) {
            score += 20
        }
        let pt = CGPoint(x: e.rect.midX, y: e.rect.midY)
        if best == nil || score > best!.score {
            best = (score, pt)
        }
    }
    return best?.pt
}

// MARK: - 120 Hz Cursor & Click Telemetry

final class CursorTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var samples: [[String: Any]] = []
    private var clicks: [[String: Any]] = []
    private var wasDown = false
    private var timer: DispatchSourceTimer?
    private let queue = DispatchQueue(label: "cdscreenrec.cursor", qos: .userInteractive)
    private var captureRect: CGRect
    private var startHostTime: Double = 0
    private let windowID: CGWindowID?

    init(rect: CGRect, windowID: CGWindowID?) {
        self.captureRect = rect
        self.windowID = windowID
    }

    func start(at hostTime: Double) {
        lock.withLock { startHostTime = hostTime }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now(), repeating: .microseconds(8333)) // ~120 Hz
        t.setEventHandler { [weak self] in self?.poll() }
        timer = t
        t.resume()
    }

    func recordSyntheticClick(screenPoint: CGPoint) {
        let now = CACurrentMediaTime()
        lock.withLock {
            let elapsed = max(0, now - startHostTime)
            let r = captureRect
            let nx = r.width > 0 ? Double((screenPoint.x - r.origin.x) / r.width) : 0.5
            let ny = r.height > 0 ? Double((screenPoint.y - r.origin.y) / r.height) : 0.5
            let rx = (nx * 10000).rounded() / 10000
            let ry = (ny * 10000).rounded() / 10000
            let rt = (elapsed * 10000).rounded() / 10000
            if rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1 {
                clicks.append(["t": rt, "x": rx, "y": ry])
            }
        }
    }

    private func currentWindowRect() -> CGRect {
        guard let wid = windowID,
              let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]],
              let first = list.first,
              let bounds = first[kCGWindowBounds as String] as? [String: CGFloat],
              let x = bounds["X"], let y = bounds["Y"], let w = bounds["Width"], let h = bounds["Height"],
              w > 10, h > 10
        else { return captureRect }
        return CGRect(x: x, y: y, width: w, height: h)
    }

    private func poll() {
        let now = CACurrentMediaTime()
        let pos = CGEvent(source: nil)?.location ?? .zero
        let down = (NSEvent.pressedMouseButtons & 1) != 0
        lock.withLock {
            let elapsed = max(0, now - startHostTime)
            if samples.count % 15 == 0 { captureRect = currentWindowRect() }
            let r = captureRect
            let nx = r.width > 0 ? Double((pos.x - r.origin.x) / r.width) : 0.5
            let ny = r.height > 0 ? Double((pos.y - r.origin.y) / r.height) : 0.5
            let rx = (nx * 10000).rounded() / 10000
            let ry = (ny * 10000).rounded() / 10000
            let rt = (elapsed * 10000).rounded() / 10000
            samples.append(["t": rt, "x": rx, "y": ry, "down": down])
            if down && !wasDown && rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1 {
                // Deduplicate against synthetic clicks recorded within 50ms.
                let lastT = (clicks.last?["t"] as? Double) ?? -1
                if rt - lastT > 0.05 {
                    clicks.append(["t": rt, "x": rx, "y": ry])
                }
            }
            wasDown = down
        }
    }

    func stopAndWrite(to path: String, fps: Int, width: Int, height: Int, scale: Double) {
        timer?.cancel()
        timer = nil
        let payload: [String: Any] = lock.withLock {
            [
                "version": 1,
                "fps": fps,
                "width": width,
                "height": height,
                "scale": scale,
                "samples": samples,
                "clicks": clicks,
            ]
        }
        if let data = try? JSONSerialization.data(withJSONObject: payload) {
            try? data.write(to: URL(fileURLWithPath: path))
        }
    }
}

// MARK: - 120 Hz Choreographed Native CGEvent Performer (Zero LLM Pauses)

private func easeInOutQuint(_ t: Double) -> Double {
    let x = max(0.0, min(1.0, t))
    return x < 0.5 ? 16 * x * x * x * x * x : 1 - pow(-2 * x + 2, 5) / 2
}

private let keyCodeMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
    "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "delete": 51,
    "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
]

final class NativePerformer: @unchecked Sendable {
    private let actions: [[String: Any]]
    private let targetRect: CGRect
    private let pid: pid_t?
    private let tracker: CursorTracker?
    private var cursor: CGPoint
    private let source = CGEventSource(stateID: .hidSystemState)

    init(actions: [[String: Any]], targetRect: CGRect, pid: pid_t?, tracker: CursorTracker?) {
        self.actions = actions
        self.targetRect = targetRect
        self.pid = pid
        self.tracker = tracker
        let cur = CGEvent(source: nil)?.location ?? CGPoint(x: targetRect.midX, y: targetRect.midY)
        self.cursor = targetRect.contains(cur) ? cur : CGPoint(x: targetRect.minX + targetRect.width * 0.55, y: targetRect.minY + targetRect.height * 0.52)
    }

    private func resolvePoint(_ a: [String: Any]) -> CGPoint? {
        if let target = a["target"] as? String, let pid = pid {
            if let pt = findTargetPoint(query: target, pid: pid, windowRect: targetRect) {
                return pt
            }
        }
        if let nx = (a["x"] as? NSNumber)?.doubleValue, let ny = (a["y"] as? NSNumber)?.doubleValue {
            // Support normalized 0..1 coordinates OR absolute window-local pixel coordinates (> 1).
            let x = nx <= 1.0 && ny <= 1.0 ? targetRect.minX + targetRect.width * nx : targetRect.minX + nx
            let y = nx <= 1.0 && ny <= 1.0 ? targetRect.minY + targetRect.height * ny : targetRect.minY + ny
            return CGPoint(x: x, y: y)
        }
        return nil
    }

    private func postMove(_ pt: CGPoint) {
        cursor = pt
        if let ev = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
            ev.post(tap: .cghidEventTap)
        }
    }

    private func smoothGlide(to dst: CGPoint, duration: Double) {
        let src = cursor
        let dist = hypot(dst.x - src.x, dst.y - src.y)
        if dist < 2 { postMove(dst); return }
        let dur = max(0.12, duration)
        let steps = max(8, Int((dur * 120.0).rounded()))
        // Gentle curved Bezier arc perpendicular to movement direction so cursor feels natural.
        let arc = min(36.0, dist * 0.08)
        let mid = CGPoint(x: (src.x + dst.x) * 0.5, y: (src.y + dst.y) * 0.5 - arc)
        let t0 = CACurrentMediaTime()
        for i in 1...steps {
            if stopSignalTriggered { return }
            let u = easeInOutQuint(Double(i) / Double(steps))
            let omt = 1.0 - u
            let px = omt * omt * src.x + 2 * omt * u * mid.x + u * u * dst.x
            let py = omt * omt * src.y + 2 * omt * u * mid.y + u * u * dst.y
            postMove(CGPoint(x: px, y: py))
            let want = t0 + dur * (Double(i) / Double(steps))
            let rem = want - CACurrentMediaTime()
            if rem > 0.0005 { usleep(UInt32(rem * 1_000_000)) }
        }
    }

    private func performClick(at pt: CGPoint, right: Bool, doubleClick: Bool) {
        let btn: CGMouseButton = right ? .right : .left
        let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
        let count = doubleClick ? 2 : 1
        for c in 1...count {
            if let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn) {
                down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                down.post(tap: .cghidEventTap)
            }
            if c == 1 && !right { tracker?.recordSyntheticClick(screenPoint: pt) }
            usleep(42_000)
            if let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn) {
                up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                up.post(tap: .cghidEventTap)
            }
            if c < count { usleep(60_000) }
        }
    }

    private func typeUnicode(_ text: String, cps: Double) {
        let baseDelay = 1.0 / max(6.0, min(60.0, cps))
        for (idx, ch) in text.enumerated() {
            if stopSignalTriggered { return }
            var utf16 = Array(String(ch).utf16)
            if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
               let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
                down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
                up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
                down.post(tap: .cghidEventTap)
                usleep(12_000)
                up.post(tap: .cghidEventTap)
            }
            // Subtle deterministic cadence variation so typing feels fluent instead of robotic.
            let jitter = (idx % 3 == 0) ? 1.18 : (idx % 2 == 0 ? 0.88 : 1.0)
            usleep(UInt32(max(8_000, baseDelay * jitter * 1_000_000)))
        }
    }

    private func pressKey(_ name: String, flags: CGEventFlags) {
        let lower = name.lowercased()
        guard let code = keyCodeMap[lower] else { return }
        if let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
           let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
            down.flags = flags
            up.flags = flags
            down.post(tap: .cghidEventTap)
            usleep(28_000)
            up.post(tap: .cghidEventTap)
        }
    }

    private func smoothScroll(dx: Double, dy: Double, duration: Double) {
        let dur = max(0.15, duration)
        let steps = max(10, Int((dur * 60.0).rounded()))
        var prevX = 0.0, prevY = 0.0
        let t0 = CACurrentMediaTime()
        for i in 1...steps {
            if stopSignalTriggered { return }
            let u = easeInOutQuint(Double(i) / Double(steps))
            let curX = dx * u, curY = dy * u
            let stepX = Int32((curX - prevX).rounded())
            let stepY = Int32((curY - prevY).rounded())
            prevX += Double(stepX); prevY += Double(stepY)
            if stepX != 0 || stepY != 0 {
                if let ev = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: stepY, wheel2: stepX, wheel3: 0) {
                    ev.post(tap: .cghidEventTap)
                }
            }
            let want = t0 + dur * (Double(i) / Double(steps))
            let rem = want - CACurrentMediaTime()
            if rem > 0.0005 { usleep(UInt32(rem * 1_000_000)) }
        }
    }

    func run(onComplete: @escaping @Sendable () -> Void) {
        DispatchQueue.global(qos: .userInteractive).async {
            // Brief settle onto initial pointer inside the window so frame 0 starts clean.
            self.postMove(self.cursor)
            usleep(120_000)
            for a in self.actions {
                if stopSignalTriggered { break }
                let kind = (a["do"] as? String ?? "").lowercased()
                let s = (a["s"] as? NSNumber)?.doubleValue
                switch kind {
                case "wait":
                    usleep(UInt32(max(0.05, s ?? 0.5) * 1_000_000))
                case "move", "hover":
                    if let pt = self.resolvePoint(a) {
                        self.smoothGlide(to: pt, duration: s ?? 0.45)
                    }
                    if kind == "hover" { usleep(UInt32(max(0.1, (a["after"] as? NSNumber)?.doubleValue ?? 0.25) * 1_000_000)) }
                case "click":
                    if let pt = self.resolvePoint(a) {
                        self.smoothGlide(to: pt, duration: s ?? 0.42)
                    }
                    let right = (a["right"] as? Bool) ?? false
                    let dbl = (a["double"] as? Bool) ?? false
                    self.performClick(at: self.cursor, right: right, doubleClick: dbl)
                    let after = (a["after"] as? NSNumber)?.doubleValue ?? 0.35
                    if after > 0 { usleep(UInt32(after * 1_000_000)) }
                case "type":
                    if let pt = self.resolvePoint(a) {
                        self.smoothGlide(to: pt, duration: (a["moveS"] as? NSNumber)?.doubleValue ?? 0.38)
                        self.performClick(at: pt, right: false, doubleClick: false)
                        usleep(120_000)
                    }
                    let text = (a["text"] as? String) ?? ""
                    let cps = (a["cps"] as? NSNumber)?.doubleValue ?? (s != nil && s! > 0 ? Double(max(1, text.count)) / s! : 24.0)
                    self.typeUnicode(text, cps: cps)
                    if (a["enter"] as? Bool) == true {
                        usleep(80_000)
                        self.pressKey("return", flags: [])
                    }
                    let after = (a["after"] as? NSNumber)?.doubleValue ?? 0.3
                    if after > 0 { usleep(UInt32(after * 1_000_000)) }
                case "key", "hotkey":
                    let key = (a["key"] as? String) ?? ""
                    var flags: CGEventFlags = []
                    if (a["cmd"] as? Bool) == true || (a["meta"] as? Bool) == true { flags.insert(.maskCommand) }
                    if (a["shift"] as? Bool) == true { flags.insert(.maskShift) }
                    if (a["alt"] as? Bool) == true || (a["option"] as? Bool) == true { flags.insert(.maskAlternate) }
                    if (a["ctrl"] as? Bool) == true { flags.insert(.maskControl) }
                    self.pressKey(key, flags: flags)
                    let after = (a["after"] as? NSNumber)?.doubleValue ?? s ?? 0.35
                    if after > 0 { usleep(UInt32(after * 1_000_000)) }
                case "scroll":
                    if let pt = self.resolvePoint(a) {
                        self.smoothGlide(to: pt, duration: 0.3)
                    }
                    let dy = (a["dy"] as? NSNumber)?.doubleValue ?? -320.0
                    let dx = (a["dx"] as? NSNumber)?.doubleValue ?? 0.0
                    self.smoothScroll(dx: dx, dy: dy, duration: s ?? 0.75)
                    let after = (a["after"] as? NSNumber)?.doubleValue ?? 0.25
                    if after > 0 { usleep(UInt32(after * 1_000_000)) }
                default:
                    break
                }
            }
            // Brief tail hold so the final UI state settles cleanly.
            usleep(350_000)
            onComplete()
        }
    }
}

// MARK: - Apple Vision OCR Sensitive-Data Scanner (Auto-Blur)

struct BlurHit {
    var start: Double
    var end: Double
    var x: Double
    var y: Double
    var w: Double
    var h: Double
    var kind: String
}

private let sensitivePatterns: [(String, NSRegularExpression)] = {
    let raw: [(String, String)] = [
        ("secret", #"\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{14,}|pk_(?:live|test)_[A-Za-z0-9]{14,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b"#),
        ("secret", #"(?i)\b(?:api[_-]?key|secret|token|password|passwd|bearer)\s*[:=]\s*[^\s,;]{6,}"#),
        ("email", #"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#),
        ("ip", #"\b(?:100\.\d{1,3}|192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1]))\.\d{1,3}\.\d{1,3}(?::\d{2,5})?\b"#),
        ("card", #"\b(?:\d{4}[- ]?){3}\d{4}\b"#),
    ]
    return raw.compactMap { (kind, pat) in
        (try? NSRegularExpression(pattern: pat)).map { (kind, $0) }
    }
}()

func matchSensitiveKind(_ text: String, customTerms: [String]) -> String? {
    let lower = text.lowercased()
    for term in customTerms {
        if lower.contains(term.lowercased()) { return "custom" }
    }
    let range = NSRange(text.startIndex..<text.endIndex, in: text)
    for (kind, re) in sensitivePatterns {
        if re.firstMatch(in: text, range: range) != nil { return kind }
    }
    return nil
}

func scanVideoForBlur(path: String, customTerms: [String], sampleFps: Double) async -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    let asset = AVURLAsset(url: url)
    let durTime = (try? await asset.load(.duration)) ?? .zero
    let duration = max(0, CMTimeGetSeconds(durTime))
    let tracks = (try? await asset.loadTracks(withMediaType: .video)) ?? []
    let natSize: CGSize
    if let t0 = tracks.first, let sz = try? await t0.load(.naturalSize) {
        natSize = sz
    } else {
        natSize = CGSize(width: 1920, height: 1080)
    }
    guard duration > 0.05 else {
        return ["duration": duration, "width": Int(natSize.width), "height": Int(natSize.height), "regions": []]
    }

    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.requestedTimeToleranceBefore = CMTime(seconds: 0.08, preferredTimescale: 600)
    gen.requestedTimeToleranceAfter = CMTime(seconds: 0.08, preferredTimescale: 600)

    let step = 1.0 / sampleFps
    var times: [Double] = []
    var t = 0.0
    while t < duration - 0.05 {
        times.append(t)
        t += step
    }
    if times.isEmpty || duration - times.last! > step * 0.4 {
        times.append(max(0, duration - 0.05))
    }

    var active: [BlurHit] = []
    var finished: [BlurHit] = []
    let padX = 0.008, padY = 0.007

    for ts in times {
        let cm = CMTime(seconds: ts, preferredTimescale: 600)
        guard let imgRes = try? await gen.image(at: cm) else { continue }
        let cg = imgRes.image
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = false
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        try? handler.perform([req])
        let obs = req.results ?? []

        var frameBoxes: [(CGRect, String)] = []
        for item in obs {
            guard let top = item.topCandidates(1).first else { continue }
            guard let kind = matchSensitiveKind(top.string, customTerms: customTerms) else { continue }
            // Vision uses bottom-left normalized coords -> convert to top-left normalized coords.
            let bb = item.boundingBox
            let x = max(0, bb.origin.x - padX)
            let y = max(0, (1.0 - bb.origin.y - bb.height) - padY)
            let w = min(1.0 - x, bb.width + padX * 2)
            let h = min(1.0 - y, bb.height + padY * 2)
            if w > 0.005 && h > 0.005 {
                frameBoxes.append((CGRect(x: x, y: y, width: w, height: h), kind))
            }
        }

        var matchedActive = Set<Int>()
        for (rect, kind) in frameBoxes {
            if let idx = active.firstIndex(where: { a in
                !matchedActive.contains(active.firstIndex(where: { $0.x == a.x && $0.y == a.y && $0.start == a.start }) ?? -1)
                    && abs(a.x - rect.origin.x) < 0.05
                    && abs(a.y - rect.origin.y) < 0.05
                    && abs(a.w - rect.width) < 0.08
                    && abs(a.h - rect.height) < 0.06
            }) {
                // Expand union box slightly to cover minor motion/scroll drift cleanly.
                let minX = min(active[idx].x, rect.origin.x)
                let minY = min(active[idx].y, rect.origin.y)
                let maxX = max(active[idx].x + active[idx].w, rect.maxX)
                let maxY = max(active[idx].y + active[idx].h, rect.maxY)
                active[idx].x = minX
                active[idx].y = minY
                active[idx].w = maxX - minX
                active[idx].h = maxY - minY
                active[idx].end = min(duration, ts + step)
                matchedActive.insert(idx)
            } else {
                active.append(BlurHit(
                    start: max(0, ts - step * 0.5),
                    end: min(duration, ts + step),
                    x: rect.origin.x, y: rect.origin.y, w: rect.width, h: rect.height, kind: kind
                ))
            }
        }
        // Flush stale spans that haven't been seen for > 1.5 steps.
        var nextActive: [BlurHit] = []
        for a in active {
            if ts - a.end > step * 0.6 { finished.append(a) }
            else { nextActive.append(a) }
        }
        active = nextActive
    }
    finished.append(contentsOf: active)

    let r4 = { (v: Double) in (v * 10000).rounded() / 10000 }
    let r3 = { (v: Double) in (v * 1000).rounded() / 1000 }
    let regions: [[String: Any]] = finished.map { b in
        ["start": r3(b.start), "end": r3(b.end), "x": r4(b.x), "y": r4(b.y), "w": r4(b.w), "h": r4(b.h), "kind": b.kind]
    }
    return [
        "duration": r3(duration),
        "width": Int(natSize.width),
        "height": Int(natSize.height),
        "regions": regions,
    ]
}

// MARK: - ScreenCaptureKit 60fps HEVC 10-bit Stream Recorder

final class StreamRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let writer: AVAssetWriter
    private let videoInput: AVAssetWriterInput
    private let queue = DispatchQueue(label: "cdscreenrec.video", qos: .userInteractive)
    private let lock = NSLock()
    private var started = false
    private var finished = false
    private var firstPTS: CMTime = .invalid
    private var lastPTS: CMTime = .invalid
    private var frameCount = 0
    private var onFirstFrame: ((Double) -> Void)?
    var streamError: Error?

    init(outURL: URL, width: Int, height: Int, fps: Int, onFirstFrame: @escaping (Double) -> Void) throws {
        try? FileManager.default.removeItem(at: outURL)
        self.writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)
        let bitRate = width >= 2560 ? 50_000_000 : 25_000_000
        let compression: [String: Any] = [
            AVVideoAverageBitRateKey: bitRate,
            AVVideoExpectedSourceFrameRateKey: fps,
            AVVideoMaxKeyFrameIntervalKey: fps * 2,
            AVVideoAllowFrameReorderingKey: false,
            AVVideoProfileLevelKey: kVTProfileLevel_HEVC_Main10_AutoLevel as String,
        ]
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.hevc,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
            AVVideoCompressionPropertiesKey: compression,
        ]
        self.videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        self.videoInput.expectsMediaDataInRealTime = true
        guard writer.canAdd(videoInput) else {
            throw NSError(domain: "cdscreenrec", code: 2, userInfo: [NSLocalizedDescriptionKey: "Cannot add HEVC video input to AVAssetWriter"])
        }
        writer.add(videoInput)
        self.onFirstFrame = onFirstFrame
        super.init()
    }

    var sampleQueue: DispatchQueue { queue }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw),
              status == .complete else { return }

        lock.lock()
        if finished { lock.unlock(); return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if !started {
            guard writer.startWriting() else {
                streamError = writer.error
                finished = true
                lock.unlock()
                return
            }
            writer.startSession(atSourceTime: pts)
            firstPTS = pts
            started = true
            let cb = onFirstFrame
            onFirstFrame = nil
            lock.unlock()
            cb?(CACurrentMediaTime())
            lock.lock()
        }
        if videoInput.isReadyForMoreMediaData && writer.status == .writing {
            if videoInput.append(sampleBuffer) {
                frameCount += 1
                lastPTS = pts
            }
        }
        lock.unlock()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { streamError = error }
    }

    func finish() async -> (frames: Int, duration: Double, error: Error?) {
        let state: (wasStarted: Bool, count: Int, dur: Double, err: Error?) = lock.withLock {
            finished = true
            let dur = (firstPTS.isValid && lastPTS.isValid) ? max(0, CMTimeGetSeconds(CMTimeSubtract(lastPTS, firstPTS))) : 0
            return (started, frameCount, dur, streamError)
        }
        guard state.wasStarted else { return (0, 0, state.err) }
        videoInput.markAsFinished()
        await withCheckedContinuation { cont in
            writer.finishWriting { cont.resume() }
        }
        return (state.count, state.dur, state.err ?? writer.error)
    }
}

// MARK: - Window Resolution & Main

func resolveWindow(content: SCShareableContent, opts: CliOptions) -> SCWindow? {
    if let wid = opts.windowID {
        return content.windows.first(where: { $0.windowID == wid })
    }
    if let appQuery = opts.appName {
        let q = appQuery.lowercased()
        return content.windows.filter { w in
            guard w.isOnScreen && w.windowLayer == 0 && w.frame.width >= 100 && w.frame.height >= 100 else { return false }
            let app = (w.owningApplication?.applicationName ?? "").lowercased()
            let title = (w.title ?? "").lowercased()
            return app == q || app.contains(q) || title.contains(q)
        }.sorted { ($0.frame.width * $0.frame.height) > ($1.frame.width * $1.frame.height) }.first
    }
    return nil
}

nonisolated(unsafe) var stopSignalTriggered = false

@main
struct Main {
    static func main() async {
        let opts = parseArgs()

        // Fast Vision OCR scan mode (does not require ScreenCaptureKit).
        if let scanPath = opts.scanBlurPath {
            let result = await scanVideoForBlur(path: scanPath, customTerms: opts.blurTerms, sampleFps: opts.sampleFps)
            printJSON(result)
            return
        }

        // Needed so NSScreen.screens returns accurate Retina backingScaleFactor.
        await MainActor.run { _ = NSApplication.shared }

        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            fail("ScreenCaptureKit unavailable (grant Screen Recording permission in System Settings > Privacy & Security): \(error.localizedDescription)")
        }

        if opts.list {
            let wins = content.windows.filter { $0.isOnScreen && $0.windowLayer == 0 && $0.frame.width >= 100 && $0.frame.height >= 100 }.map { w -> [String: Any] in
                [
                    "id": w.windowID,
                    "app": w.owningApplication?.applicationName ?? "",
                    "bundleId": w.owningApplication?.bundleIdentifier ?? "",
                    "title": w.title ?? "",
                    "x": Int(w.frame.origin.x),
                    "y": Int(w.frame.origin.y),
                    "width": Int(w.frame.width),
                    "height": Int(w.frame.height),
                ]
            }
            let disps = content.displays.enumerated().map { (idx, d) -> [String: Any] in
                ["index": idx, "id": d.displayID, "width": d.width, "height": d.height]
            }
            printJSON(["windows": wins, "displays": disps], pretty: true)
            return
        }

        if opts.inspect {
            guard let win = resolveWindow(content: content, opts: opts) else {
                let avail = Set(content.windows.filter { $0.isOnScreen && $0.windowLayer == 0 }.compactMap { $0.owningApplication?.applicationName }).sorted()
                fail("Couldn't find an on-screen window to inspect (visible apps: \(avail.joined(separator: ", ")))")
            }
            let pid = win.owningApplication?.processID ?? 0
            let r = win.frame
            let (trusted, els) = collectAXElements(pid: pid, windowRect: r)
            let r4 = { (v: Double) in (v * 10000).rounded() / 10000 }
            let mapped: [[String: Any]] = els.map { e in
                let nx = r.width > 0 ? Double((e.rect.midX - r.origin.x) / r.width) : 0.5
                let ny = r.height > 0 ? Double((e.rect.midY - r.origin.y) / r.height) : 0.5
                let nw = r.width > 0 ? Double(e.rect.width / r.width) : 0
                let nh = r.height > 0 ? Double(e.rect.height / r.height) : 0
                var obj: [String: Any] = [
                    "role": e.role,
                    "x": r4(nx), "y": r4(ny), "w": r4(nw), "h": r4(nh),
                ]
                if !e.title.isEmpty { obj["title"] = e.title }
                if !e.description.isEmpty { obj["description"] = e.description }
                if !e.value.isEmpty { obj["value"] = e.value }
                return obj
            }
            let payload: [String: Any] = [
                "windowId": win.windowID,
                "app": win.owningApplication?.applicationName ?? "",
                "title": win.title ?? "",
                "width": Int(r.width),
                "height": Int(r.height),
                "accessibility": trusted,
                "elements": mapped,
            ]
            printJSON(payload, pretty: true)
            return
        }

        guard let outPath = opts.outPath else {
            fail("usage: cdscreenrec --out <file.mov> [--app <name> | --window <id> | --display <idx>] [--actions actions.json] [--seconds N] [--fps 60] [--cursor cursor.json]")
        }

        let filter: SCContentFilter
        let targetRect: CGRect
        var targetWindowID: CGWindowID? = nil
        var targetPID: pid_t? = nil

        if let dispIdx = opts.displayIdx {
            guard dispIdx >= 0 && dispIdx < content.displays.count else {
                fail("Display index \(dispIdx) not found (available: \(content.displays.count))")
            }
            let disp = content.displays[dispIdx]
            filter = SCContentFilter(display: disp, excludingWindows: [])
            targetRect = disp.frame
        } else if opts.windowID != nil || opts.appName != nil {
            guard let win = resolveWindow(content: content, opts: opts) else {
                let avail = Set(content.windows.filter { $0.isOnScreen && $0.windowLayer == 0 }.compactMap { $0.owningApplication?.applicationName }).sorted()
                fail("Couldn't find target window (visible apps: \(avail.joined(separator: ", ")))")
            }
            filter = SCContentFilter(desktopIndependentWindow: win)
            targetRect = win.frame
            targetWindowID = win.windowID
            targetPID = win.owningApplication?.processID
        } else {
            guard let disp = content.displays.first else { fail("No displays found") }
            filter = SCContentFilter(display: disp, excludingWindows: [])
            targetRect = disp.frame
        }

        // Load optional choreographed native action script.
        var parsedActions: [[String: Any]]? = nil
        if let ap = opts.actionsPath {
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: ap)),
                  let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
                fail("Couldn't parse --actions JSON array at \(ap)")
            }
            parsedActions = arr
            if !AXIsProcessTrusted() {
                fail("Accessibility permission is required for --actions (grant permission to your terminal/app in System Settings > Privacy & Security > Accessibility)")
            }
            if let pid = targetPID {
                _ = await MainActor.run {
                    NSRunningApplication(processIdentifier: pid)?.activate()
                }
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
        }

        let scale = displayScale(for: targetRect)
        var pixW = Int((targetRect.width * scale).rounded())
        var pixH = Int((targetRect.height * scale).rounded())
        if pixW > opts.maxWidth {
            let ratio = Double(opts.maxWidth) / Double(pixW)
            pixW = opts.maxWidth
            pixH = Int((Double(pixH) * ratio).rounded())
        }
        pixW = max(2, pixW - (pixW % 2))
        pixH = max(2, pixH - (pixH % 2))

        let cfg = SCStreamConfiguration()
        cfg.width = pixW
        cfg.height = pixH
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(opts.fps))
        cfg.queueDepth = 8
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.colorSpaceName = CGColorSpace.sRGB
        cfg.scalesToFit = true
        cfg.showsCursor = opts.showCursor

        let tracker = opts.cursorPath != nil ? CursorTracker(rect: targetRect, windowID: targetWindowID) : nil
        let performer = parsedActions.map { NativePerformer(actions: $0, targetRect: targetRect, pid: targetPID, tracker: tracker) }
        let outURL = URL(fileURLWithPath: outPath)
        let recorder: StreamRecorder
        do {
            recorder = try StreamRecorder(outURL: outURL, width: pixW, height: pixH, fps: opts.fps) { hostStart in
                tracker?.start(at: hostStart)
                performer?.run {
                    stopSignalTriggered = true
                }
            }
        } catch {
            fail("Failed to initialize AVAssetWriter: \(error.localizedDescription)")
        }

        let stream = SCStream(filter: filter, configuration: cfg, delegate: recorder)
        do {
            try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: recorder.sampleQueue)
            try await stream.startCapture()
        } catch {
            fail("Failed to start ScreenCaptureKit capture: \(error.localizedDescription)")
        }

        signal(SIGINT) { _ in stopSignalTriggered = true }
        signal(SIGTERM) { _ in stopSignalTriggered = true }

        // If --actions is given without explicit --seconds, allow up to 120s safety cap while actions drive completion.
        let effectiveSeconds = opts.seconds > 0 ? opts.seconds : (performer != nil ? 120.0 : 0.0)
        let deadline = effectiveSeconds > 0 ? CACurrentMediaTime() + effectiveSeconds : Double.greatestFiniteMagnitude
        while !stopSignalTriggered && CACurrentMediaTime() < deadline {
            try? await Task.sleep(nanoseconds: 25_000_000)
        }

        try? await stream.stopCapture()
        let res = await recorder.finish()
        if let cp = opts.cursorPath {
            tracker?.stopAndWrite(to: cp, fps: opts.fps, width: pixW, height: pixH, scale: Double(scale))
        }
        if let err = res.error {
            fail("ScreenCaptureKit recording error: \(err.localizedDescription)")
        }
        if res.frames == 0 {
            fail("No frames captured (check Screen Recording permission)")
        }
        let summary: [String: Any] = [
            "file": outPath,
            "cursor": opts.cursorPath ?? NSNull(),
            "width": pixW,
            "height": pixH,
            "fps": opts.fps,
            "scale": Double(scale),
            "frames": res.frames,
            "duration": (res.duration * 1000).rounded() / 1000,
        ]
        printJSON(summary)
    }
}
