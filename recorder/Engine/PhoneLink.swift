import Foundation
import VideoToolbox
import CoreImage

enum LinkStatus: Equatable {
    case noDevice        // no iPhone on USB
    case waitingForApp   // iPhone on USB, TetherCam not reachable
    case connected
}

/// Connection to TetherCam on the iPhone over USB: control, state, preview, clock sync and file download.
final class PhoneLink: ObservableObject {
    @Published private(set) var status: LinkStatus = .noDevice
    @Published private(set) var phoneName = ""
    /// UDID of the iPhone on USB (from usbmuxd), nil when none is attached.
    @Published private(set) var usbSerial: String?
    @Published private(set) var state: PhoneState?
    @Published private(set) var files: [RemoteFile] = []
    @Published private(set) var download: DownloadProgress?
    /// phone host clock − Mac host clock, seconds (best estimate from the lowest-latency pings).
    @Published private(set) var clockOffset: Double?
    @Published private(set) var clockRTT: Double?
    @Published var lastMessage: String?
    /// How the phone is held (for the level); nil until TetherCam sends it (older builds never do).
    @Published private(set) var motion: Motion?

    let preview = PreviewSink()
    private let monitor = MonitorDecoder()
    private var previewTransport: String?
    /// Recording events and errors, delivered on the main thread.
    var onEvent: ((ToMac) -> Void)?
    /// Cinematic's detected subjects, on the link queue (~15 Hz while Cinematic is on).
    var onSubjects: (([Subject]) -> Void)?

    struct DownloadProgress: Equatable {
        var name: String
        var received: Int64
        var total: Int64
        var fraction: Double { total > 0 ? Double(received) / Double(total) : 0 }
    }

    private struct DownloadJob {
        let name: String
        let dest: URL
        let expectedSize: Int64?
        let completion: (Result<URL, Error>) -> Void
    }

    private final class ActiveDownload {
        let job: DownloadJob
        let partURL: URL
        var handle: FileHandle?
        var expected: Int64 = -1
        var received: Int64 = 0
        var lastPublish = Date.distantPast
        init(job: DownloadJob) {
            self.job = job
            self.partURL = job.dest.appendingPathExtension("part")
        }
    }

    private let queue = DispatchQueue(label: "tether.link", qos: .userInitiated)
    private let listener = USBMuxListener()
    private var usbDevices: [Int: String] = [:]
    private var conn: FramedConnection?
    private var connecting = false
    private var visible = false
    func setVisible(_ on: Bool) {
        queue.async {
            self.visible = on
            self.conn?.sendMessage(ToPhone.setPreview(enabled: on, maxWidth: 960, fps: 15))
        }
    }
    private var timer: DispatchSourceTimer?
    private var pingSamples: [(rtt: Double, offset: Double)] = []
    private var pending: [DownloadJob] = []
    private var active: ActiveDownload?

    init() {
        listener.onAttach = { [weak self] id, props in
            guard (props["ConnectionType"] as? String) == "USB" else { return }
            self?.queue.async {
                self?.usbDevices[id] = props["SerialNumber"] as? String ?? ""
                self?.publishStatus()
            }
        }
        listener.onDetach = { [weak self] id in
            self?.queue.async {
                self?.usbDevices[id] = nil
                self?.publishStatus()
            }
        }
        listener.onReset = { [weak self] in
            self?.queue.async { self?.usbDevices = [:]; self?.publishStatus() }
        }
        listener.start()

        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 0.5, repeating: 1.0)
        t.setEventHandler { [weak self] in self?.tick() }
        timer = t
        t.resume()
    }

    // MARK: - Public API

    func send(_ msg: ToPhone) {
        queue.async { self.conn?.sendMessage(msg) }
    }

    /// Mac host time of a phone host time.
    func macTime(fromPhone t: Double) -> Double? {
        guard let off = clockOffset else { return nil }
        return t - off
    }

    func download(_ name: String, to dest: URL, expectedSize: Int64? = nil, completion: @escaping (Result<URL, Error>) -> Void) {
        queue.async {
            self.pending.append(DownloadJob(name: name, dest: dest, expectedSize: expectedSize, completion: { r in
                DispatchQueue.main.async { completion(r) }
            }))
            self.startNextDownload()
        }
    }

    // MARK: - Connection management

    private func tick() {
        if let c = conn {
            if !c.isClosed { c.sendMessage(ToPhone.ping(macTime: TetherProtocol.hostTime)) }
            return
        }
        guard !connecting, let id = usbDevices.keys.sorted().first else { return }
        connecting = true
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result { try USBMux.connect(deviceID: id, port: TetherProtocol.port) }
            self.queue.async {
                self.connecting = false
                if case .success(let fd) = result { self.attach(fd) }
                self.publishStatus()
            }
        }
    }

    private func attach(_ fd: Int32) {
        let c = FramedConnection(fd: fd, callbackQueue: queue)
        c.onFrame = { [weak self, weak c] type, data in
            guard let self, let c, c === self.conn else { return }
            self.handle(type, data)
        }
        c.onClose = { [weak self, weak c] in
            guard let self, let c, c === self.conn else { return }
            self.connectionClosed()
        }
        conn = c
        c.start()
        pingSamples = []
        c.sendMessage(ToPhone.hello(version: TetherProtocol.version))
        c.sendMessage(ToPhone.useHardwarePreview)
        c.sendMessage(ToPhone.useUSBPreview)
        c.sendMessage(ToPhone.setPreview(enabled: visible, maxWidth: 960, fps: 15))
        for _ in 0..<5 { c.sendMessage(ToPhone.ping(macTime: TetherProtocol.hostTime)) }

        if let a = active {
            requestActive(a, on: c)  // resume an interrupted download
        } else {
            startNextDownload()
        }
        publishStatus()
    }

    private func connectionClosed() {
        previewTransport = nil
        conn = nil
        try? active?.handle?.close()
        active?.handle = nil
        onSubjects?([])
        DispatchQueue.main.async {
            self.state = nil
            self.motion = nil
            self.preview.clear()
        }
        publishStatus()
    }

    private func publishStatus() {
        let s: LinkStatus = conn != nil ? .connected : (usbDevices.isEmpty ? .noDevice : .waitingForApp)
        let serial = usbDevices.keys.sorted().first.flatMap { usbDevices[$0] }.flatMap { $0.isEmpty ? nil : $0 }
        DispatchQueue.main.async {
            if self.status != s { self.status = s }
            if self.usbSerial != serial { self.usbSerial = serial }
        }
    }

    // MARK: - Incoming

    private func handle(_ type: FrameType, _ data: Data) {
        switch type {
        case .nv12Preview:
            previewTransport = "NV12"
            monitor.decode(data, raw: true) { [weak self] jpeg in self?.preview.enqueue(jpeg) }
        case .h264Preview:
            previewTransport = "H264"
            monitor.decode(data) { [weak self] jpeg in self?.preview.enqueue(jpeg) }
        case .preview:
            previewTransport = "JPEG"
            preview.enqueue(data)
        case .fileChunk:
            receiveChunk(data)
        case .json:
            guard let msg = try? JSONDecoder().decode(ToMac.self, from: data) else { return }
            handle(msg)
        }
    }

    private func handle(_ msg: ToMac) {
        switch msg {
        case let .pong(macTime, phoneTime):
            let now = TetherProtocol.hostTime
            let rtt = now - macTime
            guard rtt >= 0, rtt < 1 else { return }
            pingSamples.append((rtt, phoneTime - (macTime + rtt / 2)))
            if pingSamples.count > 30 { pingSamples.removeFirst(pingSamples.count - 30) }
            if let best = pingSamples.min(by: { $0.rtt < $1.rtt }) {
                DispatchQueue.main.async {
                    self.clockOffset = best.offset
                    self.clockRTT = best.rtt
                }
            }
        case let .hello(_, device):
            DispatchQueue.main.async { self.phoneName = device }
        case .motion(let m):
            DispatchQueue.main.async { self.motion = m }
        case .subjects(let list):
            onSubjects?(list)
        case .state(var s):
            s.previewTransport = previewTransport
            DispatchQueue.main.async { [s] in if self.state != s { self.state = s } }
        case .files(let f):
            DispatchQueue.main.async { self.files = f }
        case let .fileBegin(name, offset, size):
            beginFile(name: name, offset: offset, size: size)
        case let .fileEnd(name, size):
            endFile(name: name, size: size)
        case let .fileError(name, message):
            guard let a = active, a.job.name == name else { return }
            try? a.handle?.close()
            active = nil
            publishDownload(nil)
            a.job.completion(.failure(NSError(domain: "Tether", code: 1, userInfo: [NSLocalizedDescriptionKey: message])))
            startNextDownload()
        default:
            DispatchQueue.main.async { self.onEvent?(msg) }
        }
    }

    // MARK: - Downloads

    private func startNextDownload() {
        guard active == nil, !pending.isEmpty, let c = conn else { return }
        let job = pending.removeFirst()
        let a = ActiveDownload(job: job)
        active = a
        requestActive(a, on: c)
    }

    private func requestActive(_ a: ActiveDownload, on c: FramedConnection) {
        let fm = FileManager.default
        try? fm.createDirectory(at: a.partURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !fm.fileExists(atPath: a.partURL.path) { fm.createFile(atPath: a.partURL.path, contents: nil) }
        let existing = (try? fm.attributesOfItem(atPath: a.partURL.path)[.size] as? NSNumber)?.int64Value ?? 0
        // Only a prefix written by this live job can be resumed. A file left
        // by a different take or previous process has no proven identity.
        if existing != a.received { a.received = 0 }
        c.sendMessage(ToPhone.getFile(name: a.job.name, offset: a.received))
    }

    private func beginFile(name: String, offset: Int64, size: Int64) {
        guard let a = active, a.job.name == name else { return }
        do {
            guard a.handle == nil, offset == a.received, size > 0, offset <= size,
                  a.expected < 0 || a.expected == size,
                  a.job.expectedSize == nil || a.job.expectedSize == size else {
                throw NSError(domain: "Tether", code: 3, userInfo: [NSLocalizedDescriptionKey:
                    "Invalid transfer range (offset \(offset), size \(size))"])
            }
            try? a.handle?.close()
            let h = try FileHandle(forWritingTo: a.partURL)
            try h.truncate(atOffset: UInt64(offset))
            try h.seek(toOffset: UInt64(offset))
            a.handle = h
            a.expected = size
            a.received = offset
            publishDownload(DownloadProgress(name: name, received: offset, total: size))
        } catch {
            failActive(error)
        }
    }

    private func receiveChunk(_ data: Data) {
        guard let a = active, let h = a.handle else { return }
        do {
            guard Int64(data.count) <= a.expected - a.received else { throw POSIXError(.EFBIG) }
            try h.write(contentsOf: data)
            a.received += Int64(data.count)
            if Date().timeIntervalSince(a.lastPublish) > 0.2 {
                a.lastPublish = Date()
                publishDownload(DownloadProgress(name: a.job.name, received: a.received, total: a.expected))
            }
        } catch {
            failActive(error)
        }
    }

    private func endFile(name: String, size: Int64) {
        guard let a = active, a.job.name == name else { return }
        do {
            guard let handle = a.handle, try handle.seekToEnd() == UInt64(a.received) else {
                throw POSIXError(.EIO)
            }
            try handle.synchronize()
            try a.handle?.close()
            a.handle = nil
            guard a.received == size, size == a.expected else {
                throw NSError(domain: "Tether", code: 2, userInfo: [NSLocalizedDescriptionKey:
                    "Transfer size mismatch (\(a.received) of \(a.expected) bytes)"])
            }
            // The partial file is a sibling. One rename publishes it atomically.
            guard rename(a.partURL.path, a.job.dest.path) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            active = nil
            publishDownload(nil)
            a.job.completion(.success(a.job.dest))
            startNextDownload()
        } catch {
            failActive(error)
        }
    }

    private func failActive(_ error: Error) {
        guard let a = active else { return }
        try? a.handle?.close()
        try? FileManager.default.removeItem(at: a.partURL)
        active = nil
        publishDownload(nil)
        a.job.completion(.failure(error))
        startNextDownload()
    }

    private func publishDownload(_ p: DownloadProgress?) {
        DispatchQueue.main.async { self.download = p }
    }
}

/// Hands each JPEG preview frame to the app (which draws it); frames that arrive while the app isn't
/// showing the Record step are dropped.
final class PreviewSink {
    /// Called on the link queue with the raw JPEG.
    var onFrame: ((Data) -> Void)?
    var onClear: (() -> Void)?

    func enqueue(_ jpeg: Data) { onFrame?(jpeg) }
    func clear() { onClear?() }
}

// Keep decoding and conversion for the existing WebView off the USB control queue.
private final class MonitorDecoder {
    private let queue = DispatchQueue(label: "tether.monitor", qos: .userInitiated)
    private let slot = DispatchSemaphore(value: 1)
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var decoder: VTDecompressionSession?
    private var format: CMVideoFormatDescription?

    func decode(_ data: Data, raw: Bool = false, deliver: @escaping (Data) -> Void) {
        guard slot.wait(timeout: .now()) == .success else { return }
        queue.async {
            defer { self.slot.signal() }
            autoreleasepool {
                if let jpeg = raw ? self.usbImage(data) : self.image(data) { deliver(jpeg) }
            }
        }
    }

    private func usbImage(_ data: Data) -> Data? {
        guard let buffer = USBMonitor.buffer(data), let rgb = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        return context.jpegRepresentation(of: CIImage(cvPixelBuffer: buffer), colorSpace: rgb)
    }

    private func image(_ data: Data) -> Data? {
        var offset = 0
        var desc: CMVideoFormatDescription?
        let valid = data.withUnsafeBytes { raw -> Bool in
            var pointers = [UnsafePointer<UInt8>]()
            var lengths = [Int]()
            for _ in 0...1 {
                guard offset + 2 <= raw.count else { return false }
                let length = Int(UInt16(bigEndian: raw.loadUnaligned(fromByteOffset: offset, as: UInt16.self)))
                offset += 2
                guard length > 0, offset + length < raw.count, let base = raw.baseAddress else { return false }
                pointers.append(base.advanced(by: offset).assumingMemoryBound(to: UInt8.self))
                lengths.append(length)
                offset += length
            }
            return CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: nil, parameterSetCount: 2,
                parameterSetPointers: &pointers, parameterSetSizes: &lengths, nalUnitHeaderLength: 4,
                formatDescriptionOut: &desc) == noErr
        }
        guard valid, let desc else { return nil }
        if format != desc || decoder == nil {
            if let decoder { VTDecompressionSessionInvalidate(decoder) }
            decoder = nil
            guard VTDecompressionSessionCreate(allocator: nil, formatDescription: desc, decoderSpecification: nil,
                imageBufferAttributes: nil, outputCallback: nil, decompressionSessionOut: &decoder) == noErr else { return nil }
            format = desc
        }
        guard let decoder else { return nil }
        let length = data.count - offset
        var block: CMBlockBuffer?
        var sample: CMSampleBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: length,
            blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: length, flags: 0,
            blockBufferOut: &block) == noErr, let block,
            data.withUnsafeBytes({ CMBlockBufferReplaceDataBytes(with: $0.baseAddress!.advanced(by: offset),
                blockBuffer: block, offsetIntoDestination: 0, dataLength: length) }) == noErr,
            CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: desc,
                sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1,
                sampleSizeArray: [length], sampleBufferOut: &sample) == noErr, let sample else { return nil }
        var result: Data?
        // Empty flags request synchronous delivery.
        let status = VTDecompressionSessionDecodeFrame(decoder, sampleBuffer: sample, flags: [], infoFlagsOut: nil) {
            [context] status, _, buffer, _, _ in
            guard status == noErr, let buffer, let rgb = CGColorSpace(name: CGColorSpace.sRGB) else { return }
            result = context.jpegRepresentation(of: CIImage(cvPixelBuffer: buffer), colorSpace: rgb)
        }
        return status == noErr ? result : nil
    }
}

// Wire rows have no padding. Core Video surfaces on the Mac can have a different stride.
enum USBMonitor {
    static func buffer(_ packet: Data) -> CVPixelBuffer? {
        packet.withUnsafeBytes { bytes in
            guard bytes.count >= 8, let base = bytes.baseAddress else { return nil }
            let w = Int(UInt16(bigEndian: bytes.loadUnaligned(as: UInt16.self)))
            let h = Int(UInt16(bigEndian: bytes.loadUnaligned(fromByteOffset: 2, as: UInt16.self)))
            let format = UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: 4, as: UInt32.self))
            guard (2...1920).contains(w), (2...1920).contains(h), w % 2 == 0, h % 2 == 0,
                  bytes.count == 8 + w * h * 3 / 2,
                  format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
                  format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange else { return nil }
            var pb: CVPixelBuffer?
            guard CVPixelBufferCreate(nil, w, h, format, nil, &pb) == kCVReturnSuccess, let pb,
                  CVPixelBufferLockBaseAddress(pb, []) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(pb, []) }
            for i in 0...1 {
                guard let dest = CVPixelBufferGetBaseAddressOfPlane(pb, i) else { return nil }
                let stride = CVPixelBufferGetBytesPerRowOfPlane(pb, i)
                let src = base.advanced(by: 8 + i * w * h)
                for row in 0..<(h >> i) {
                    memcpy(dest.advanced(by: row * stride), src.advanced(by: row * w), w)
                }
            }
            return pb
        }
    }
}
