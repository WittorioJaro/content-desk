import AppKit
import AVFoundation

// A monotonic counter, moving bar and binary time ruler for the camera on a second screen.
final class Target: NSView {
    let epoch = ProcessInfo.processInfo.systemUptime
    override func draw(_ dirtyRect: NSRect) {
        let t = ProcessInfo.processInfo.systemUptime - epoch
        let tick = Int(t * 60)
        let w = bounds.width, h = bounds.height
        NSColor(white: 0.18, alpha: 1).setFill()
        bounds.fill()
        for i in 0..<20 {
            let on = tick & (1 << i) != 0
            (on ? NSColor.white : NSColor.black).setFill()
            NSRect(x: w * (0.1 + Double(i) * 0.04), y: h * 0.65, width: w * 0.037, height: h * 0.12).fill()
        }
        let label = String(format: "%02d:%02d.%02d", Int(t) / 60, Int(t) % 60, tick % 60) as NSString
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedDigitSystemFont(ofSize: w * 0.14, weight: .medium),
                                                  .foregroundColor: NSColor.white]
        label.draw(at: NSPoint(x: (w - label.size(withAttributes: attrs).width)/2, y: h * 0.33), withAttributes: attrs)
        NSColor.systemOrange.setFill()
        NSRect(x: w * (0.48 + 0.4 * sin(t * 3)), y: h * 0.2, width: w * 0.04, height: h * 0.1).fill()
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
guard let name = CommandLine.arguments.dropFirst().first, let screen = NSScreen.screens.first(where: { $0.localizedName == name }) else { fatalError("Specify a connected display name") }
let args = CommandLine.arguments
let check = args.last == "--check"
let other = NSScreen.screens.first { $0 !== screen }
let window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
window.level = .floating
window.ignoresMouseEvents = true
window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
let target = Target(frame: window.contentView!.bounds)
window.contentView = target
var looper: AVPlayerLooper?
var player: AVQueuePlayer?
if args.count >= 3 {
    guard let other else { fputs("Connect a second screen.\n", stderr); exit(1) }
    let queue = AVQueuePlayer()
    queue.isMuted = check
    let layer = AVPlayerLayer(player: queue)
    target.wantsLayer = true
    layer.frame = target.bounds
    layer.backgroundColor = NSColor.black.cgColor
    target.layer?.addSublayer(layer)
    player = queue
    looper = AVPlayerLooper(player: queue, templateItem: AVPlayerItem(url: URL(fileURLWithPath: args[2])))
    queue.play()
    var last = -1.0, unchanged = 0, ready = false
    Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
        let now = queue.currentTime().seconds
        if layer.isReadyForDisplay && now.isFinite && now != last && now > 0 {
            unchanged = 0
            if !ready {
                ready = true
                print("READY \(Int(other.frame.minX + 80))")
                fflush(stdout)
                if check { exit(0) }
            }
        } else { unchanged += 1 }
        last = now
        if unchanged > 12 || looper?.status == .failed {
            fputs("Rehearsal movie failed or stalled.\n", stderr)
            exit(1)
        }
    }
} else {
    Timer.scheduledTimer(withTimeInterval: 1/60.0, repeats: true) { _ in target.needsDisplay = true }
}
if !check { window.orderFrontRegardless() }
print("Display target on \(screen.localizedName) \(screen.frame)")
fflush(stdout)
app.run()
