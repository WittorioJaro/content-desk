// Real take manager, transcript lifecycle and sync. No physical input or user preferences.
import Foundation

func rlog(_ message: String) { print(message) }

enum Prefs {
    static let d: UserDefaults = {
        let d = UserDefaults(suiteName: "desk-test-\(UUID())")!
        d.set(false, forKey: "transcribe")
        d.set(true, forKey: "deleteFromPhone")
        return d
    }()
}
struct AudioTakeInfo {
    let url: URL
    var startHost = 0.0, gapSeconds = 0.0
    var gapCount = 0, writeErrors = 0
}
final class AudioRecorder {
    typealias Tap = ([Float], Int64, Double) -> Void
    var onWarning: ((String) -> Void)?
    let isRunning = false, isRecording = false
    func setTap(_ tap: Tap?) {}
    func start(url: URL) {}
    func stop(completion: @escaping (AudioTakeInfo?) -> Void) { completion(nil) }
    func applyRunning() {}
}
final class PhoneLink {
    enum Status { case connected }
    let status = Status.connected
    var state: PhoneState?
    var onEvent: ((ToMac) -> Void)?
    var lastMessage: String?
    var clockOffset: Double?
    var source: URL!
    var deleted = false, count = 0
    func send(_ msg: ToPhone) { if case .deleteFile = msg { deleted = true } }
    func download(_ name: String, to dest: URL, expectedSize: Int64?, completion: @escaping (Result<URL, Error>) -> Void) {
        count += 1
        completion(Result {
            let bytes = try Data(contentsOf: source)
            guard Int64(bytes.count) == expectedSize else { throw POSIXError(.EINVAL) }
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            try bytes.write(to: dest, options: .withoutOverwriting)
            return dest
        })
    }
}
@main struct RecoveryCheck {
    @MainActor static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let fm = FileManager.default
        defer { try? fm.removeItem(at: root) }
        let link = PhoneLink(), center = TranscriptCenter()
        let manager = TakeManager(link: link, audio: AudioRecorder(), transcripts: center)
        let id = "TAKE_20261215_123456"
        let folder = root.appendingPathComponent("Recordings/\(id)")
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let abandoned = folder.appendingPathComponent(".desk-sync-2147483647-\(UUID().uuidString)")
        try fm.createDirectory(at: abandoned, withIntermediateDirectories: false)
        try Data([1]).write(to: abandoned.appendingPathComponent("blur.mov"))
        let live = try SyncScratch(in: folder)
        SyncScratch.reap(in: folder)
        precondition(!fm.fileExists(atPath: abandoned.path) && fm.fileExists(atPath: live.url.path))
        live.remove()
        print("PASS: recovered abandoned sync scratch and retained live job")
        if CommandLine.arguments.dropFirst().first == "--scratch-test" { return }
        link.source = URL(fileURLWithPath: CommandLine.arguments[1])
        let size = Int64(try Data(contentsOf: link.source).count)
        manager.setProject(root)
        let remote = RemoteFile(name: id + ".mov", size: size, created: Date())
        manager.importPhoneFile(remote)
        manager.importPhoneFile(remote)
        for _ in 0..<300 where manager.takes.contains(where: { $0.status.isBusy }) {
            try await Task.sleep(for: .milliseconds(50))
        }
        let output = folder.appendingPathComponent(id + ".mov")
        guard manager.takes.count == 1, link.count == 1, !link.deleted,
              manager.takes.first?.output?.resolvingSymlinksInPath().path == output.resolvingSymlinksInPath().path, fm.fileExists(atPath: output.path) else {
            print("FAIL: repeat import did not recover exactly one editor-visible take"); exit(1)
        }
        manager.setProject(nil)
        manager.setProject(root)
        guard manager.takes.first?.status == .done, manager.takes.first?.detail == "Using iPhone audio" else {
            print("FAIL: lost imported audio status on reopen"); exit(1)
        }
        print("PASS: missing video recovered, duplicate import ignored, iPhone audio preserved on reopen")
        let old = center.begin(takeID: "one")
        old(Array(repeating: 0, count: 48000), 0, 48000)
        center.toggleMark(at: 0.5)
        let finishing = center.finishTake()
        let new = center.begin(takeID: "two")
        center.toggleMark(at: 0.2)
        old(Array(repeating: 0, count: 48000), 48000, 48000)
        new(Array(repeating: 0, count: 24000), 0, 48000)
        let first = await finishing.value
        guard center.isLive, center.takeID == "two", first.manualSnaps == [0.5],
              center.data.manualSnaps == [0.2] else { print("FAIL: previous transcript overwrote new take"); exit(1) }
        let second = await center.finishTake().value
        guard abs(first.duration - 1) < 0.02, abs(second.duration - 0.5) < 0.02 else { exit(1) }
        print("PASS: overlapping transcript completion preserves both takes")
    }
}
