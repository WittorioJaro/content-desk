import Foundation
import Darwin
import UIKit

/// Listens on the iPhone's loopback interface. The Mac reaches it through usbmuxd over the USB cable,
/// so it never touches Wi-Fi (binding to 127.0.0.1 makes it unreachable from the network).
final class PhoneServer: ObservableObject {
    @Published var macConnected = false

    private let camera: CameraController
    private let motion = MotionSource()
    private let queue = DispatchQueue(label: "tether.server", qos: .userInitiated)
    private let transferQueue = DispatchQueue(label: "tether.transfer", qos: .utility)
    private var listenSource: DispatchSourceRead?
    private var stateTimer: DispatchSourceTimer?

    private let connLock = NSLock()
    private var _conn: FramedConnection?
    private var conn: FramedConnection? {
        get { connLock.withLock { _conn } }
        set { connLock.withLock { _conn = newValue } }
    }

    init(camera: CameraController) {
        self.camera = camera
        camera.usbSink = { [weak self] data in self?.conn?.send(.nv12Preview, data) }
        camera.hardwareSink = { [weak self] data in self?.conn?.send(.h264Preview, data) }
        camera.previewSink = { [weak self] jpeg in self?.conn?.send(.preview, jpeg) }
        camera.canSendPreview = { [weak self] in
            guard let c = self?.conn, !c.isClosed else { return false }
            return c.pendingBytes < 1_000_000   // drop preview frames rather than build latency
        }
        camera.onSubjects = { [weak self] list in
            guard let c = self?.conn, !c.isClosed, c.pendingBytes < 1_000_000 else { return }
            c.sendMessage(ToMac.subjects(list))
        }
        motion.geometry = { [weak camera] in camera?.captureGeometry ?? (90, false) }
        motion.onMotion = { [weak self] m in
            guard let c = self?.conn, !c.isClosed, c.pendingBytes < 1_000_000 else { return }
            c.sendMessage(ToMac.motion(m))
        }
        camera.onRecordingStarted = { [weak self] id, file, host in
            self?.conn?.sendMessage(ToMac.recordingStarted(takeId: id, file: file, startHostTime: host))
        }
        camera.onRecordingFinished = { [weak self] id, file, size, error in
            self?.conn?.sendMessage(ToMac.recordingFinished(takeId: id, file: file, size: size, error: error))
            self?.conn?.sendMessage(ToMac.files(CameraController.listRecordings()))
        }
    }

    // MARK: - Listening

    func startListening() {
        queue.async { self.openListener() }
        startStateTimer()
    }

    private func openListener() {
        listenSource?.cancel()
        listenSource = nil

        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = TetherProtocol.port.bigEndian
        addr.sin_addr.s_addr = UInt32(0x7f00_0001).bigEndian // 127.0.0.1 only
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard bound == 0, listen(fd, 4) == 0 else {
            close(fd)
            queue.asyncAfter(deadline: .now() + 1) { self.openListener() }
            return
        }
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)

        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        src.setEventHandler { [weak self] in
            while true {
                let cfd = accept(fd, nil, nil)
                if cfd < 0 { break }
                self?.accepted(cfd)
            }
        }
        src.setCancelHandler { close(fd) }
        listenSource = src
        src.resume()
    }

    private func accepted(_ fd: Int32) {
        conn?.close()
        let c = FramedConnection(fd: fd, callbackQueue: queue)
        c.onFrame = { [weak self, weak c] type, data in
            guard let self, let c, type == .json,
                  let msg = try? JSONDecoder().decode(ToPhone.self, from: data) else { return }
            self.handle(msg, on: c)
        }
        c.onClose = { [weak self, weak c] in
            guard let self, let c, c === self.conn else { return }
            self.conn = nil
            self.motion.stop()
            DispatchQueue.main.async { self.macConnected = false }
        }
        camera.useHardware(false)
        conn = c
        c.start()
        motion.start()
        DispatchQueue.main.async { self.macConnected = true }
    }

    private func startStateTimer() {
        queue.async {
            guard self.stateTimer == nil else { return }
            let t = DispatchSource.makeTimerSource(queue: self.queue)
            t.schedule(deadline: .now() + 0.25, repeating: 0.25)
            t.setEventHandler { [weak self] in self?.sendState() }
            self.stateTimer = t
            t.resume()
        }
    }

    private func sendState() {
        camera.snapshot { [weak self] st in self?.conn?.sendMessage(ToMac.state(st)) }
    }

    // MARK: - Messages

    private func handle(_ msg: ToPhone, on c: FramedConnection) {
        switch msg {
        case .hello:
            let name = DeviceName.value
            c.sendMessage(ToMac.hello(version: TetherProtocol.version, device: name))
            c.sendMessage(ToMac.files(CameraController.listRecordings()))
        case .ping(let macTime):
            c.sendMessage(ToMac.pong(macTime: macTime, phoneTime: TetherProtocol.hostTime))
        case .applySettings(let s):
            camera.apply(s) { err in
                if let err { c.sendMessage(ToMac.error(err)) }
            }
        case let .setExposure(mode, iso, shutter, bias):
            camera.setExposure(mode: mode, iso: iso, shutter: shutter, bias: bias)
        case let .setFocus(mode, lensPosition):
            camera.setFocus(mode: mode, lensPosition: lensPosition)
        case let .setWhiteBalance(mode, temperature, tint):
            camera.setWhiteBalance(mode: mode, temperature: temperature, tint: tint)
        case .setZoom(let f):
            camera.setZoom(f)
        case let .pointOfInterest(x, y):
            camera.focusAndExpose(at: CGPoint(x: x, y: y))
        case .startRecording(let id):
            camera.startRecording(takeId: id)
        case .stopRecording:
            camera.stopRecording()
        case .listFiles:
            c.sendMessage(ToMac.files(CameraController.listRecordings()))
        case let .getFile(name, offset):
            sendFile(name: name, offset: offset, on: c)
        case .deleteFile(let name):
            let safe = (name as NSString).lastPathComponent
            if !camera.isRecordingFile(named: safe) {
                try? FileManager.default.removeItem(at: CameraController.recordingsDirectory.appendingPathComponent(safe))
            }
            c.sendMessage(ToMac.files(CameraController.listRecordings()))
        case .useUSBPreview: camera.useUSBPreview()
        case .useHardwarePreview: camera.useHardware(true)
        case let .setPreview(enabled, maxWidth, fps):
            camera.setRemoteIdle(!enabled)
            camera.setPreview(enabled: enabled, maxWidth: maxWidth, fps: fps)
        }
    }

    private func sendFile(name: String, offset: Int64, on c: FramedConnection) {
        let safe = (name as NSString).lastPathComponent
        let url = CameraController.recordingsDirectory.appendingPathComponent(safe)
        transferQueue.async { [camera] in
            if camera.isRecordingFile(named: safe) {
                c.sendMessage(ToMac.fileError(name: safe, message: "File is still being recorded"))
                return
            }
            guard let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value else {
                c.sendMessage(ToMac.fileError(name: safe, message: "File not found on iPhone"))
                return
            }
            let fd = Darwin.open(url.path, O_RDONLY)
            guard fd >= 0 else {
                c.sendMessage(ToMac.fileError(name: safe, message: "File not found on iPhone"))
                return
            }
            defer { Darwin.close(fd) }
            // Bypass the unified buffer cache & ObjC FileHandle autoreleased NSData so multi-GB transfers stay tiny in RAM.
            _ = fcntl(fd, F_NOCACHE, 1)
            let start = min(max(offset, 0), size)
            c.sendMessage(ToMac.fileBegin(name: safe, offset: start, size: size))
            var sent = start
            let chunkSize = 1 << 20
            while sent < size {
                if c.isClosed { return }
                // Never compete with an active recording for storage bandwidth.
                while camera.isRecording && !c.isClosed { Thread.sleep(forTimeInterval: 0.25) }
                while c.pendingBytes > 8_000_000 && !c.isClosed { usleep(2000) }
                if c.isClosed { return }
                let want = Int(min(Int64(chunkSize), size - sent))
                var chunk = Data(count: want)
                let n: Int = chunk.withUnsafeMutableBytes { buf in
                    guard let base = buf.baseAddress else { return 0 }
                    return Darwin.pread(fd, base, buf.count, off_t(sent))
                }
                if n < 0 {
                    if errno == EINTR { continue }
                    c.sendMessage(ToMac.fileError(name: safe, message: String(cString: strerror(errno))))
                    return
                }
                if n == 0 { break }
                if n < want { chunk.count = n }
                c.send(.fileChunk, chunk)
                sent += Int64(n)
            }
            c.sendMessage(ToMac.fileEnd(name: safe, size: sent))
        }
    }
}

enum DeviceName {
    static var value: String {
        if Thread.isMainThread { return UIDevice.current.name }
        return DispatchQueue.main.sync { UIDevice.current.name }
    }
}
