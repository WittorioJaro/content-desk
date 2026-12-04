import Foundation
import AVFoundation
import Accelerate

struct AudioTakeInfo: Codable {
    var url: URL
    /// Mac host-clock time of the first sample in the file.
    var startHost: Double
    var frames: Int64
    var sampleRate: Double
    var channels: Int
    var gapCount: Int
    var gapSeconds: Double
    var deviceName: String
}

/// Records the USB audio interface (DJI Mic 2 receiver) on the Mac to a 32-bit float WAV.
/// Runs continuously for metering; `start`/`stop` only gate file writing.
/// If buffers go missing (device hiccup / unplug), silence is inserted so the file's timeline stays continuous.
final class AudioRecorder: NSObject, ObservableObject {
    struct Device: Identifiable, Hashable {
        let id: String
        let name: String
        var isDJI = false
    }

    @Published private(set) var devices: [Device] = []
    @Published var selectedID: String? {
        didSet {
            guard oldValue != selectedID else { return }
            // Only remember inputs the user picked; automatic choices must not override the DJI later.
            if !autoSelecting { Prefs.d.set(selectedID, forKey: "audioDevice") }
            configure()
        }
    }
    private var autoSelecting = false
    @Published private(set) var levels: [Float] = []    // dBFS peak per channel
    @Published private(set) var formatText = ""
    @Published private(set) var isRunning = false
    @Published private(set) var isRecording = false
    @Published private(set) var permissionDenied = false
    /// The capture session (and the Mac's microphone-in-use indicator) only runs while the Record step is open
    /// or a take is recording.
    var wanted = false { didSet { if oldValue != wanted { applyRunning() } } }
    @Published var monitor = false {
        didSet { queue.async { self.previewOutput.volume = self.monitor ? 1 : 0 } }
    }

    private let session = AVCaptureSession()
    private let output = AVCaptureAudioDataOutput()
    private let previewOutput = AVCaptureAudioPreviewOutput()
    private let queue = DispatchQueue(label: "tether.audio", qos: .userInteractive)
    private var input: AVCaptureDeviceInput?
    private var observers: [NSObjectProtocol] = []

    /// Receives every recorded chunk as a mono mix, positioned on the WAV timeline (frame index, sample rate).
    /// Silence inserted for dropouts is delivered too, so analysis timestamps always match the file. Audio queue.
    typealias Tap = (_ mono: [Float], _ startFrame: Int64, _ sampleRate: Double) -> Void
    func setTap(_ tap: Tap?) { queue.async { self.tap = tap } }
    private var tap: Tap?

    // queue state
    private var pendingURL: URL?
    private var file: AVAudioFile?
    private var info: AudioTakeInfo?
    private var peaks: [Float] = []
    private var lastLevelPublish: CFTimeInterval = 0
    private var lastFormatKey = ""

    override init() {
        super.init()
        output.audioSettings = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsNonInterleaved: true,
            AVLinearPCMIsBigEndianKey: false,
        ]
        output.setSampleBufferDelegate(self, queue: queue)
        previewOutput.volume = 0
        session.beginConfiguration()
        if session.canAddOutput(output) { session.addOutput(output) }
        if session.canAddOutput(previewOutput) { session.addOutput(previewOutput) }
        session.commitConfiguration()

        let nc = NotificationCenter.default
        for name in [AVCaptureDevice.wasConnectedNotification, AVCaptureDevice.wasDisconnectedNotification] {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.refreshDevices()
            })
        }

        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async {
                self.permissionDenied = !granted
                self.refreshDevices()
            }
        }
    }

    func refreshDevices() {
        let discovery = AVCaptureDevice.DiscoverySession(deviceTypes: [.microphone, .external],
                                                         mediaType: .audio, position: .unspecified)
        var seen = Set<String>()
        devices = discovery.devices.compactMap { d in
            guard seen.insert(d.uniqueID).inserted else { return nil }
            // The Mic 2 receiver shows up as "Wireless Microphone RX"; the manufacturer is "DJI Technology Co., Ltd."
            let dji = d.manufacturer.localizedCaseInsensitiveContains("DJI") || d.localizedName.localizedCaseInsensitiveContains("DJI")
            return Device(id: d.uniqueID, name: d.localizedName, isDJI: dji)
        }
        let present = { (id: String?) -> Bool in id.map { i in self.devices.contains { $0.id == i } } ?? false }
        let saved = Prefs.d.string(forKey: "audioDevice")
        let target: String?
        if isRecording { target = selectedID }                       // never switch mid-take; reattaches when replugged
        else if present(saved) { target = saved }                    // the user's explicit choice
        else if let dji = devices.first(where: { $0.isDJI }) { target = dji.id }
        else if present(selectedID) { target = selectedID }
        else {
            // Fallback: a wired mic. Never a Continuity mic (iPhone/iPad over Wi-Fi) or a virtual/loopback device.
            let wireless = ["iPhone", "iPad", "Teams", "Zoom", "Loopback", "BlackHole", "Virtual"]
            let usable = devices.filter { d in !wireless.contains { d.name.localizedCaseInsensitiveContains($0) } }
            target = usable.first(where: { $0.id == "BuiltInMicrophoneDevice" })?.id ?? usable.first?.id
        }

        if target != selectedID {
            autoSelecting = true
            selectedID = target
            autoSelecting = false
        } else if let t = target, present(t), input?.device.uniqueID != t {
            configure()   // device (re)appeared: reattach the session
        }
    }

    var selectedName: String { devices.first(where: { $0.id == selectedID })?.name ?? "No input" }

    func applyRunning() {
        let run = wanted || isRecording
        queue.async {
            if run, self.input != nil, !self.session.isRunning { self.session.startRunning() }
            if !run, self.session.isRunning {
                self.session.stopRunning()
                self.lastFormatKey = ""
            }
            let running = self.session.isRunning && self.input != nil
            DispatchQueue.main.async {
                self.isRunning = running
                if !running { self.levels = []; self.formatText = "" }
            }
        }
    }

    private func configure() {
        let id = selectedID
        let run = wanted || isRecording
        queue.async {
            self.session.beginConfiguration()
            if let old = self.input { self.session.removeInput(old); self.input = nil }
            if let id, let dev = AVCaptureDevice(uniqueID: id),
               let newInput = try? AVCaptureDeviceInput(device: dev),
               self.session.canAddInput(newInput) {
                self.session.addInput(newInput)
                self.input = newInput
            }
            self.session.commitConfiguration()
            if run, self.input != nil, !self.session.isRunning { self.session.startRunning() }
            if !run, self.session.isRunning { self.session.stopRunning(); self.lastFormatKey = "" }
            let running = self.session.isRunning && self.input != nil
            DispatchQueue.main.async {
                self.isRunning = running
                if !running { self.levels = []; self.formatText = "" }
            }
        }
    }

    // MARK: - Recording

    func start(url: URL) {
        let name = selectedName
        queue.async {
            self.pendingURL = url
            self.info = AudioTakeInfo(url: url, startHost: 0, frames: 0, sampleRate: 0, channels: 0,
                                      gapCount: 0, gapSeconds: 0, deviceName: name)
            self.file = nil
        }
        DispatchQueue.main.async { self.isRecording = true }
    }

    /// Stops writing and returns what was recorded (nil if no samples arrived).
    func stop(completion: @escaping (AudioTakeInfo?) -> Void) {
        queue.async {
            let result = (self.info?.frames ?? 0) > 0 ? self.info : nil
            self.file?.close()
            self.file = nil
            self.pendingURL = nil
            self.info = nil
            DispatchQueue.main.async {
                self.isRecording = false
                completion(result)
            }
        }
    }

    private func hostSeconds(_ pts: CMTime) -> Double {
        if let clock = session.synchronizationClock {
            let t = CMSyncConvertTime(pts, from: clock, to: CMClockGetHostTimeClock())
            if t.isNumeric { return t.seconds }
        }
        return pts.seconds
    }

    private func writeSilence(frames: Int64, format: AVAudioFormat, to file: AVAudioFile) throws {
        var remaining = frames
        guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48000) else { return }
        // Buffers are zero-initialised.
        while remaining > 0 {
            let n = AVAudioFrameCount(min(remaining, 48000))
            buf.frameLength = n
            if let ch = buf.floatChannelData {
                for c in 0..<Int(format.channelCount) { vDSP_vclr(ch[c], 1, vDSP_Length(n)) }
            }
            try file.write(from: buf)
            remaining -= Int64(n)
        }
    }
}

extension AudioRecorder: AVCaptureAudioDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let desc = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
        let format = AVAudioFormat(cmAudioFormatDescription: desc)
        let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
        guard frames > 0, format.commonFormat == .pcmFormatFloat32,
              let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return }
        buf.frameLength = frames
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(frames),
                                                                  into: buf.mutableAudioBufferList)
        guard status == noErr else { return }
        let pts = hostSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))

        meter(buf, format: format)

        // Open the file on the first buffer after start(), using the device's native format.
        if let url = pendingURL {
            pendingURL = nil
            do {
                try? FileManager.default.removeItem(at: url)
                let settings: [String: Any] = [
                    AVFormatIDKey: kAudioFormatLinearPCM,
                    AVSampleRateKey: format.sampleRate,
                    AVNumberOfChannelsKey: format.channelCount,
                    AVLinearPCMBitDepthKey: 32,
                    AVLinearPCMIsFloatKey: true,
                    AVLinearPCMIsBigEndianKey: false,
                ]
                file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32,
                                       interleaved: format.isInterleaved)
                info?.startHost = pts
                info?.sampleRate = format.sampleRate
                info?.channels = Int(format.channelCount)
            } catch {
                NSLog("Tether: could not create audio file: \(error)")
                file = nil
            }
        }

        guard let file, var info else { return }
        do {
            let expected = Int64(((pts - info.startHost) * info.sampleRate).rounded())
            let gap = expected - info.frames
            if gap > Int64(info.sampleRate * 0.02) {   // > 20 ms of missing audio: keep the timeline intact
                try writeSilence(frames: gap, format: format, to: file)
                if let tap { tap([Float](repeating: 0, count: Int(gap)), info.frames, info.sampleRate) }
                info.frames += gap
                info.gapCount += 1
                info.gapSeconds += Double(gap) / info.sampleRate
            }
            try file.write(from: buf)
            if let tap { tap(Self.monoMix(buf, format: format), info.frames, info.sampleRate) }
            info.frames += Int64(frames)
            self.info = info
        } catch {
            NSLog("Tether: audio write failed: \(error)")
        }
    }

    static func monoMix(_ buf: AVAudioPCMBuffer, format: AVAudioFormat) -> [Float] {
        let n = Int(buf.frameLength), chs = Int(format.channelCount)
        var out = [Float](repeating: 0, count: n)
        guard let ch = buf.floatChannelData, n > 0, chs > 0 else { return out }
        var scale = 1 / Float(chs)
        for c in 0..<chs {
            let ptr = format.isInterleaved ? ch[0] + c : ch[c]
            let stride = format.isInterleaved ? chs : 1
            out.withUnsafeMutableBufferPointer { o in
                vDSP_vsma(ptr, stride, &scale, o.baseAddress!, 1, o.baseAddress!, 1, vDSP_Length(n))
            }
        }
        return out
    }

    private func meter(_ buf: AVAudioPCMBuffer, format: AVAudioFormat) {
        guard let ch = buf.floatChannelData else { return }
        let n = Int(format.channelCount)
        if peaks.count != n { peaks = [Float](repeating: 0, count: n) }
        let stride = format.isInterleaved ? n : 1
        let count = vDSP_Length(buf.frameLength)
        for c in 0..<n {
            var m: Float = 0
            let ptr = format.isInterleaved ? ch[0] + c : ch[c]
            vDSP_maxmgv(ptr, stride, &m, count)
            peaks[c] = max(peaks[c], m)
        }
        let now = CACurrentMediaTime()
        let key = "\(Int(format.sampleRate)) Hz · \(n) ch"
        if now - lastLevelPublish > 0.05 || key != lastFormatKey {
            lastLevelPublish = now
            let db = peaks.map { 20 * log10(max($0, 1e-6)) }
            peaks = [Float](repeating: 0, count: n)
            let changed = key != lastFormatKey
            lastFormatKey = key
            DispatchQueue.main.async {
                self.levels = db
                if changed { self.formatText = key }
            }
        }
    }
}
