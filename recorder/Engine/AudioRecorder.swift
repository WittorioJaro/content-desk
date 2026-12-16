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
    var writeErrors: Int = 0
}

/// Records the USB audio interface (DJI Mic 2 receiver) on the Mac to a 32-bit float CAF (64-bit, crash-safe).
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
    @Published private(set) var noSignal = false
    private var silentSeconds = 0.0
    @Published private(set) var formatText = ""
    @Published private(set) var isRunning = false
    @Published private(set) var isRecording = false
    @Published private(set) var permissionDenied = false
    /// The capture session (and the Mac's microphone-in-use indicator) only runs while the Record step is open
    /// or a take is recording.
    var wanted = false { didSet { if oldValue != wanted { applyRunning() } } }
    @Published var monitor = false {
        didSet {
            let enabled = monitor
            queue.async {
                if enabled && !self.session.outputs.contains(self.previewOutput) && self.session.canAddOutput(self.previewOutput) {
                    self.session.addOutput(self.previewOutput)
                }
                self.previewOutput.volume = enabled ? 1 : 0
                if !enabled && self.session.outputs.contains(self.previewOutput) { self.session.removeOutput(self.previewOutput) }
            }
        }
    }

    private let session = AVCaptureSession()
    private let output = AVCaptureAudioDataOutput()
    private let previewOutput = AVCaptureAudioPreviewOutput()
    private let queue = DispatchQueue(label: "tether.audio", qos: .userInteractive)
    private var input: AVCaptureDeviceInput?
    private var observers: [NSObjectProtocol] = []

    /// Receives every recorded chunk as a mono mix, positioned on the audio timeline (frame index, sample rate).
    /// Silence inserted for dropouts is delivered too, so analysis timestamps always match the file. Audio queue.
    typealias Tap = (_ mono: [Float], _ startFrame: Int64, _ sampleRate: Double) -> Void
    func setTap(_ tap: Tap?) { queue.async { self.tap = tap } }
    private var tap: Tap?
    /// Surfaced on the main thread when audio writing hits an error, format change, or clock jump.
    var onWarning: ((String) -> Void)?

    // queue state
    private var pendingURL: URL?
    private var file: AVAudioFile?
    private var info: AudioTakeInfo?
    private var converter: AVAudioConverter?
    private var converterInputFormat: AVAudioFormat?
    private var reportedFormatChange = false
    private var writeErrorCount = 0
    private var peaks: [Float] = []
    private var lastLevelPublish: CFTimeInterval = 0
    private var lastFormatKey = ""
    // AVFoundation can remain "running" after CoreAudio loses the physical device.
    // Probe delivery on the same queue that receives buffers. Never substitute another mic.
    private var watchdog: DispatchSourceTimer?
    private var lastBuffer: CFTimeInterval = 0
    private var lastRetry: CFTimeInterval = 0
    private var checkingInput = false

    private func watchInput(_ run: Bool) {
        checkingInput = run
        if !run {
            watchdog?.cancel()
            watchdog = nil
            return
        }
        guard watchdog == nil else { return }
        lastBuffer = CACurrentMediaTime()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 1, repeating: 0.5)
        timer.setEventHandler { [weak self] in
            guard let self, self.checkingInput else { return }
            let now = CACurrentMediaTime()
            guard now - self.lastBuffer > 1.5, now - self.lastRetry > 3 else { return }
            self.lastRetry = now
            self.warn("Mac mic stopped delivering audio. Reconnecting the selected input.")
            DispatchQueue.main.async {
                self.levels = []
                self.noSignal = true
                self.isRunning = false
                if self.wanted || self.isRecording { self.configure(restart: true) }
            }
        }
        watchdog = timer
        timer.resume()
    }

    #if MIC_CHECK
    func simulateLostInput() {
        queue.async { self.session.stopRunning() }
    }
    #endif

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
        } else if let t = target, present(t), queue.sync(execute: { input?.device.uniqueID }) != t {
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
                self.silentSeconds = 0
                self.lastFormatKey = ""
            }
            self.watchInput(run && self.input != nil || self.info != nil)
            let running = self.session.isRunning && self.input != nil
            DispatchQueue.main.async {
                self.isRunning = running
                if !running { self.levels = []; self.formatText = ""; self.noSignal = false }
            }
        }
    }

    private func configure(restart: Bool = false) {
        let id = selectedID
        let run = wanted || isRecording
        queue.async {
            if restart && self.session.isRunning { self.session.stopRunning() }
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
            self.watchInput(run && self.input != nil || self.info != nil)
            let running = self.session.isRunning && self.input != nil
            DispatchQueue.main.async {
                self.isRunning = running
                if !running { self.levels = []; self.formatText = ""; self.noSignal = false }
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
            self.converter = nil
            self.converterInputFormat = nil
            self.reportedFormatChange = false
            self.writeErrorCount = 0
        }
        // At once when called on main (it is): set a turn later, a "Record step hidden" arriving in between saw no
        // recording and stopped the microphone for the take.
        if Thread.isMainThread { isRecording = true } else { DispatchQueue.main.async { self.isRecording = true } }
    }

    /// Stops writing and returns what was recorded (nil if no samples arrived).
    func stop(completion: @escaping (AudioTakeInfo?) -> Void) {
        queue.async {
            let result = (self.info?.frames ?? 0) > 0 ? self.info : nil
            self.file?.close()
            self.file = nil
            self.pendingURL = nil
            self.info = nil
            self.converter = nil
            self.converterInputFormat = nil
            self.reportedFormatChange = false
            self.writeErrorCount = 0
            DispatchQueue.main.async {
                self.isRecording = false
                completion(result)
            }
        }
    }

    private func warn(_ msg: String) {
        rlog(msg)
        DispatchQueue.main.async { self.onWarning?(msg) }
    }

    private func hostSeconds(_ pts: CMTime) -> Double {
        if let clock = session.synchronizationClock {
            let t = CMSyncConvertTime(pts, from: clock, to: CMClockGetHostTimeClock())
            if t.isNumeric { return t.seconds }
        }
        return pts.isNumeric ? pts.seconds : .nan
    }

    private func writeSilence(frames: Int64, format: AVAudioFormat, to file: AVAudioFile) throws {
        var remaining = frames
        let chunkCap = AVAudioFrameCount(max(1, min(Int((format.sampleRate.isFinite ? format.sampleRate : 48_000).rounded()), 96_000)))
        guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunkCap) else { return }
        while remaining > 0 {
            let n = AVAudioFrameCount(min(remaining, Int64(chunkCap)))
            buf.frameLength = n
            if let ch = buf.floatChannelData {
                if format.isInterleaved {
                    vDSP_vclr(ch[0], 1, vDSP_Length(n) * vDSP_Length(format.channelCount))
                } else {
                    for c in 0..<Int(format.channelCount) { vDSP_vclr(ch[c], 1, vDSP_Length(n)) }
                }
            }
            try file.write(from: buf)
            remaining -= Int64(n)
        }
    }

    private func convert(_ buf: AVAudioPCMBuffer, from src: AVAudioFormat, to dst: AVAudioFormat) throws -> AVAudioPCMBuffer {
        let sameInput = converterInputFormat.map {
            abs($0.sampleRate - src.sampleRate) < 1e-6 && $0.channelCount == src.channelCount && $0.isInterleaved == src.isInterleaved
        } ?? false
        if converter == nil || !sameInput {
            converter = AVAudioConverter(from: src, to: dst)
            converterInputFormat = src
        }
        guard let converter, src.sampleRate.isFinite, src.sampleRate > 0, dst.sampleRate.isFinite, dst.sampleRate > 0 else {
            throw NSError(domain: "Tether", code: 10, userInfo: [NSLocalizedDescriptionKey: "Couldn't create audio format converter"])
        }
        let ratio = dst.sampleRate / src.sampleRate
        let capD = ceil(Double(buf.frameLength) * ratio) + 64
        guard capD.isFinite, capD >= 1, capD <= Double(AVAudioFrameCount.max),
              let out = AVAudioPCMBuffer(pcmFormat: dst, frameCapacity: AVAudioFrameCount(capD)) else {
            throw NSError(domain: "Tether", code: 11, userInfo: [NSLocalizedDescriptionKey: "Couldn't allocate conversion buffer"])
        }
        var given = false
        var err: NSError?
        converter.convert(to: out, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return buf
        }
        if let err { throw err }
        return out
    }
}

extension AudioRecorder: AVCaptureAudioDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let desc = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
        let format = AVAudioFormat(cmAudioFormatDescription: desc)
        let rawFrames = CMSampleBufferGetNumSamples(sampleBuffer)
        guard rawFrames > 0, rawFrames <= Int(AVAudioFrameCount.max),
              format.commonFormat == .pcmFormatFloat32, format.sampleRate.isFinite, format.sampleRate > 0 else { return }
        let frames = AVAudioFrameCount(rawFrames)
        guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return }
        buf.frameLength = frames
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(frames),
                                                                  into: buf.mutableAudioBufferList)
        guard status == noErr else { return }
        var pts = hostSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))

        lastBuffer = CACurrentMediaTime()
        meter(buf, format: format)

        // Open the file on the first buffer after start(), using the device's native format.
        if let url = pendingURL {
            pendingURL = nil
            if !pts.isFinite { pts = TetherProtocol.hostTime }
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
                file = nil
                warn("Could not create Mac audio file: \(error.localizedDescription)")
            }
        }

        guard let file, var info else { return }
        let fileFmt = file.processingFormat
        if !pts.isFinite {
            pts = info.startHost + Double(info.frames) / max(info.sampleRate, 1)
        }
        do {
            if info.sampleRate.isFinite && info.sampleRate > 0 {
                let deltaSec = pts - info.startHost
                if deltaSec.isFinite && deltaSec >= 0 {
                    let expectedD = (deltaSec * info.sampleRate).rounded()
                    if expectedD.isFinite && expectedD >= 0 && expectedD < Double(Int64.max / 2) {
                        let rawGap = Int64(expectedD) - info.frames
                        let minGap = Int64((info.sampleRate * 0.02).rounded())
                        if rawGap > minGap {   // > 20 ms of missing audio: keep the timeline intact
                            let maxGap = Int64((info.sampleRate * 60.0).rounded())
                            let gap = min(rawGap, maxGap)
                            if rawGap > maxGap {
                                // Clock jump / absurd gap: cap fill and rebase so later buffers don't repeat it.
                                info.startHost = pts - Double(info.frames + gap) / info.sampleRate
                                warn("Mac audio clock jumped (\(String(format: "%.1f", Double(rawGap) / info.sampleRate)) s); capped silence fill at 60 s.")
                            }
                            try writeSilence(frames: gap, format: fileFmt, to: file)
                            if let tap {
                                // Deliver silence in <= 1 s chunks so the audio queue never allocates a huge array.
                                let chunk = max(1, Int(min(info.sampleRate.rounded(), 96_000)))
                                var rem = gap
                                var framePos = info.frames
                                while rem > 0 {
                                    let n = Int(min(rem, Int64(chunk)))
                                    tap([Float](repeating: 0, count: n), framePos, info.sampleRate)
                                    framePos += Int64(n)
                                    rem -= Int64(n)
                                }
                            }
                            info.frames += gap
                            info.gapCount += 1
                            info.gapSeconds += Double(gap) / info.sampleRate
                        }
                    }
                }
            }
            let sameFormat = abs(format.sampleRate - fileFmt.sampleRate) < 1e-6
                && format.channelCount == fileFmt.channelCount
                && format.isInterleaved == fileFmt.isInterleaved
            if sameFormat {
                try file.write(from: buf)
                if let tap { tap(Self.monoMix(buf, format: format), info.frames, info.sampleRate) }
                info.frames += Int64(frames)
            } else {
                if !reportedFormatChange {
                    reportedFormatChange = true
                    warn("Mac mic format changed mid-take (\(Int(format.sampleRate)) Hz \(format.channelCount) ch → \(Int(fileFmt.sampleRate)) Hz \(fileFmt.channelCount) ch); converting to keep recording.")
                }
                let converted = try convert(buf, from: format, to: fileFmt)
                if converted.frameLength > 0 {
                    try file.write(from: converted)
                    if let tap { tap(Self.monoMix(converted, format: fileFmt), info.frames, info.sampleRate) }
                    info.frames += Int64(converted.frameLength)
                }
            }
            self.info = info
        } catch {
            writeErrorCount += 1
            info.writeErrors = writeErrorCount
            self.info = info
            rlog("audio write failed (#\(writeErrorCount)): \(error.localizedDescription)")
            if writeErrorCount == 1 || writeErrorCount % 50 == 0 {
                warn("Mac audio write error: \(error.localizedDescription)")
            }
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
                guard let base = o.baseAddress else { return }
                vDSP_vsma(ptr, stride, &scale, base, 1, base, 1, vDSP_Length(n))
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
        var signal = false
        for c in 0..<n {
            var m: Float = 0
            let ptr = format.isInterleaved ? ch[0] + c : ch[c]
            vDSP_maxmgv(ptr, stride, &m, count)
            if m > 0 && m.isFinite { signal = true }
            peaks[c] = max(peaks[c], m)
        }
        // A connected wireless receiver can send valid buffers of zeros while its
        // transmitter is off. Quiet room noise is still a signal.
        if signal { silentSeconds = 0 }
        else if format.sampleRate > 0 { silentSeconds += Double(count) / format.sampleRate }
        let silent = silentSeconds >= 3
        let now = CACurrentMediaTime()
        let sr = format.sampleRate.isFinite ? Int(min(max(format.sampleRate, 0), 1e9)) : 0
        let key = "\(sr) Hz · \(n) ch"
        if now - lastLevelPublish > 0.05 || key != lastFormatKey {
            lastLevelPublish = now
            let db = peaks.map { 20 * log10(max($0, 1e-6)) }
            peaks = [Float](repeating: 0, count: n)
            let changed = key != lastFormatKey
            lastFormatKey = key
            DispatchQueue.main.async {
                self.levels = db
                if self.noSignal != silent { self.noSignal = silent }
                if changed { self.formatText = key }
            }
        }
    }
}
