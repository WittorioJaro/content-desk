import Foundation
import Combine
import AppKit

/// Talks to Content Desk, which started this process.
///
/// - stdin: one JSON command per line, e.g. `{"c":"record"}` or `{"c":"phone","msg":{"setZoom":{"factor":2}}}`.
/// - stdout: frames of `[UInt32 big-endian length of (type + payload)] [UInt8 type] [payload]`;
///   type 1 is a JSON event (`state`, `transcript`, `snap`, `previewClear`), type 2 a JPEG preview frame.
/// - stderr: log lines.
/// When stdin closes (the app quit or crashed) the engine exits.
final class Bridge {
    let model: RecorderModel
    private var bag: Set<AnyCancellable> = []
    private let out = DispatchQueue(label: "content-desk.recorder.out", qos: .userInteractive)
    private let lock = NSLock()
    private var previewOn = false
    private var framePending = false
    private var stateScheduled = false
    private var transcriptScheduled = false
    private var lastSnapAt: Date?
    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .millisecondsSince1970
        e.nonConformingFloatEncodingStrategy = .convertToString(positiveInfinity: "inf", negativeInfinity: "-inf", nan: "nan")
        return e
    }()

    init(model: RecorderModel) {
        self.model = model
    }

    func start() {
        let m = model
        m.link.preview.onFrame = { [weak self] jpeg in self?.sendFrame(jpeg) }
        m.link.preview.onClear = { [weak self] in self?.send(["t": "previewClear"]) }

        let state: [AnyPublisher<Void, Never>] = [
            m.link.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            m.audio.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            m.takes.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            m.installer.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
            m.transcripts.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
        ]
        Publishers.MergeMany(state).receive(on: RunLoop.main).sink { [weak self] in self?.scheduleState() }.store(in: &bag)
        m.transcripts.objectWillChange.receive(on: RunLoop.main).sink { [weak self] _ in self?.scheduleTranscript() }.store(in: &bag)
        m.transcripts.$lastSnapAt.receive(on: RunLoop.main).sink { [weak self] at in
            guard let self, let at, at != self.lastSnapAt else { return }
            self.lastSnapAt = at
            self.send(["t": "snap"])
        }.store(in: &bag)

        let t = Thread { [weak self] in self?.readCommands() }
        t.name = "content-desk.recorder.stdin"
        t.start()
        emitState()
        emitTranscript()
    }

    // MARK: - Commands

    private func readCommands() {
        while let line = readLine(strippingNewline: true) {
            guard let data = line.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let c = obj["c"] as? String else { continue }
            DispatchQueue.main.async { self.handle(c, obj) }
        }
        // The app is gone.
        DispatchQueue.main.async { exit(0) }
    }

    private func handle(_ c: String, _ o: [String: Any]) {
        let m = model
        let str = { (k: String) in o[k] as? String }
        switch c {
        case "project":
            m.takes.setProject(str("path").flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) })
        case "visible":
            let on = o["on"] as? Bool ?? false
            lock.withLock { previewOn = on }
            m.audio.wanted = on
            if on { m.audio.refreshDevices() }
        case "record": m.takes.toggleRecord()
        case "start": if !m.takes.isRecording { m.takes.start() }
        case "stop": if m.takes.isRecording { m.takes.stop() }
        case "phone":
            guard let msg = o["msg"], let data = try? JSONSerialization.data(withJSONObject: msg),
                  let decoded = try? JSONDecoder().decode(ToPhone.self, from: data) else {
                rlog("bad phone message: \(o["msg"] ?? "nil")")
                return
            }
            m.link.send(decoded)
        case "audioDevice": m.audio.selectedID = str("id")
        case "monitor": m.audio.monitor = o["on"] as? Bool ?? false
        case "setting":
            let v = o["value"]
            switch str("key") ?? "" {
            case "keepScratch": m.takes.keepScratch = v as? Bool ?? m.takes.keepScratch
            case "deleteFromPhone": m.takes.deleteFromPhone = v as? Bool ?? m.takes.deleteFromPhone
            case "transcribe": m.transcripts.enabled = v as? Bool ?? m.transcripts.enabled
            case "language": if let l = v as? String, !l.isEmpty { m.transcripts.languageID = l }
            case "minPause": if let p = v as? Double { m.transcripts.minPause = (min(max(p, 0.4), 3) * 10).rounded() / 10 }
            case "snapSensitivity": if let p = v as? Double { m.transcripts.snapSensitivity = min(max(p, 0), 1) }
            default: break
            }
        case "resync": if let t = take(str("id")) { m.takes.resync(t) }
        case "reveal": if let t = take(str("id")) { m.takes.reveal(t) }
        case "showTranscript": if let id = str("id") { m.takes.showTranscript(id) }
        case "import": if let f = m.link.files.first(where: { $0.name == str("name") }) { m.takes.importPhoneFile(f) }
        case "deleteRemote": if let n = str("name") { m.link.send(.deleteFile(name: n)) }
        case "listFiles": m.link.send(.listFiles)
        case "dismissMessage": m.link.lastMessage = nil
        case "openOnPhone": m.installer.openOnPhone()
        case "reinstall": m.installer.reinstall()
        case "ping": send(["t": "pong"])
        default: rlog("unknown command \(c)")
        }
    }

    private func take(_ id: String?) -> Take? { model.takes.takes.first { $0.id == id } }

    // MARK: - Snapshots

    private func scheduleState() {
        guard !stateScheduled else { return }
        stateScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            self?.stateScheduled = false
            self?.emitState()
        }
    }

    private func scheduleTranscript() {
        guard !transcriptScheduled else { return }
        transcriptScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            self?.transcriptScheduled = false
            self?.emitTranscript()
        }
    }

    private struct DeviceSnap: Encodable { var id: String; var name: String; var isDJI: Bool }
    private struct DownloadSnap: Encodable { var name: String; var received: Int64; var total: Int64 }
    private struct LinkSnap: Encodable {
        var status: String
        var phoneName: String
        var attached: Bool
        var clockRTT: Double?
        var message: String?
        var download: DownloadSnap?
        var files: [RemoteFile]
    }
    private struct AudioSnap: Encodable {
        var devices: [DeviceSnap]
        var selectedID: String?
        var levels: [Float]
        var format: String
        var running: Bool
        var recording: Bool
        var permissionDenied: Bool
        var monitor: Bool
    }
    private struct InstallerSnap: Encodable {
        var phase: String
        var message: String?
        var working: Bool
        var signedUntil: Date?
        var sourceFound: Bool
    }
    private struct TakeSnap: Encodable {
        var id: String
        var folder: String
        var status: String
        var label: String
        var failure: String?
        var detail: String
        var output: String?
        var started: Date
        var inProject: Bool
    }
    private struct Lang: Encodable { var id: String; var name: String }
    private struct SettingsSnap: Encodable {
        var keepScratch: Bool
        var deleteFromPhone: Bool
        var transcribe: Bool
        var language: String
        var languages: [Lang]
        var modelStatus: String
        var minPause: Double
        var snapSensitivity: Double
    }
    private struct StateSnap: Encodable {
        let t = "state"
        var link: LinkSnap
        var phone: PhoneState?
        var motion: Motion?
        var audio: AudioSnap
        var installer: InstallerSnap
        var takes: [TakeSnap]
        var settings: SettingsSnap
        var recordings: String
        var recording: Bool
        var busy: Bool
    }

    private func emitState() {
        let m = model
        let status: String
        switch m.link.status {
        case .noDevice: status = "noDevice"
        case .waitingForApp: status = "waitingForApp"
        case .connected: status = "connected"
        }
        let phase: String
        switch m.installer.phase {
        case .idle: phase = "idle"
        case .checking: phase = "checking"
        case .building: phase = "building"
        case .waitingForUnlock: phase = "waitingForUnlock"
        case .waitingForIdle: phase = "waitingForIdle"
        case .installing: phase = "installing"
        case .launching: phase = "launching"
        case .needsTrust: phase = "needsTrust"
        case .ready: phase = "ready"
        case .failed: phase = "failed"
        }
        let snap = StateSnap(
            link: LinkSnap(status: status, phoneName: m.link.phoneName, attached: m.link.usbSerial != nil,
                           clockRTT: m.link.clockRTT, message: m.link.state?.lastError ?? m.link.lastMessage,
                           download: m.link.download.map { DownloadSnap(name: $0.name, received: $0.received, total: $0.total) },
                           files: m.link.files),
            phone: m.link.state,
            motion: m.link.motion,
            audio: AudioSnap(devices: m.audio.devices.map { DeviceSnap(id: $0.id, name: $0.name, isDJI: $0.isDJI) },
                             selectedID: m.audio.selectedID, levels: m.audio.levels, format: m.audio.formatText,
                             running: m.audio.isRunning, recording: m.audio.isRecording,
                             permissionDenied: m.audio.permissionDenied, monitor: m.audio.monitor),
            installer: InstallerSnap(phase: phase, message: m.installer.phase.message, working: m.installer.phase.isWorking,
                                     signedUntil: m.installer.signedUntil, sourceFound: m.installer.sourceRoot != nil),
            takes: m.takes.takes.map { t in
                var failure: String?
                if case .failed(let why) = t.status { failure = why }
                return TakeSnap(id: t.id, folder: t.folder.path, status: Self.statusKey(t.status), label: t.status.label,
                                failure: failure, detail: t.detail, output: t.output?.path, started: t.started,
                                inProject: m.takes.isInProject(t))
            },
            settings: SettingsSnap(keepScratch: m.takes.keepScratch, deleteFromPhone: m.takes.deleteFromPhone,
                                   transcribe: m.transcripts.enabled, language: m.transcripts.languageID,
                                   languages: m.transcripts.languages.map {
                                       Lang(id: $0.identifier(.bcp47), name: Locale.current.localizedString(forIdentifier: $0.identifier) ?? $0.identifier)
                                   },
                                   modelStatus: m.transcripts.modelStatus, minPause: m.transcripts.minPause,
                                   snapSensitivity: m.transcripts.snapSensitivity),
            recordings: m.takes.outputRoot.path,
            recording: m.takes.isRecording,
            busy: m.busy)
        if let data = try? encoder.encode(snap) { write(1, data) }
    }

    static func statusKey(_ s: Take.Status) -> String {
        switch s {
        case .starting: return "starting"
        case .recording: return "recording"
        case .finishing: return "finishing"
        case .downloading: return "downloading"
        case .syncing: return "syncing"
        case .done: return "done"
        case .failed: return "failed"
        }
    }

    private struct SegSnap: Encodable {
        var id: Int
        var start: Double
        var end: Double
        var text: String
        var pauseBefore: Double
        var retakeOf: Int?
        var snap: Double?
    }
    private struct TranscriptSnap: Encodable {
        let t = "transcript"
        var takeID: String?
        var live: Bool
        var enabled: Bool
        var segments: [SegSnap]
        var volatile: String
        var silence: Double
        var minPause: Double
        var snaps: Int
        var error: String?
    }

    private func emitTranscript() {
        let tc = model.transcripts
        let segs = tc.segments.map {
            SegSnap(id: $0.id, start: $0.start, end: $0.end, text: $0.text, pauseBefore: $0.pauseBefore,
                    retakeOf: $0.retakeOf, snap: $0.snapAfter?.time)
        }
        let snap = TranscriptSnap(takeID: tc.takeID, live: tc.isLive, enabled: tc.enabled, segments: segs,
                                  volatile: tc.volatileText, silence: tc.silence, minPause: tc.minPause,
                                  snaps: tc.data.snaps.count, error: tc.data.transcriptionError)
        if let data = try? encoder.encode(snap) { write(1, data) }
    }

    // MARK: - Output

    private func send(_ obj: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: obj) { write(1, data) }
    }

    /// Preview frames are dropped while the Record step is hidden, and while the previous one is still being written.
    private func sendFrame(_ jpeg: Data) {
        let ok: Bool = lock.withLock {
            guard previewOn, !framePending else { return false }
            framePending = true
            return true
        }
        guard ok else { return }
        write(2, jpeg) { [weak self] in self?.lock.withLock { self?.framePending = false } }
    }

    private func write(_ type: UInt8, _ payload: Data, done: (() -> Void)? = nil) {
        out.async {
            var header = Data(count: 5)
            let length = UInt32(payload.count + 1).bigEndian
            withUnsafeBytes(of: length) { header.replaceSubrange(0..<4, with: $0) }
            header[4] = type
            let ok = Self.writeAll(header) && Self.writeAll(payload)
            done?()
            if !ok { exit(0) }   // the app closed the pipe
        }
    }

    private static func writeAll(_ data: Data) -> Bool {
        data.withUnsafeBytes { raw -> Bool in
            guard var p = raw.baseAddress else { return true }
            var remaining = raw.count
            while remaining > 0 {
                let n = Darwin.write(STDOUT_FILENO, p, remaining)
                if n > 0 { p += n; remaining -= n; continue }
                if n < 0 && errno == EINTR { continue }
                return false
            }
            return true
        }
    }
}

func rlog(_ s: String) {
    FileHandle.standardError.write(Data("[recorder] \(s)\n".utf8))
}
