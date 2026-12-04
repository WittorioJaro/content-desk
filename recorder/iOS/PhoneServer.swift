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
        camera.previewSink = { [weak self] jpeg in self?.conn?.send(.preview, jpeg) }
        camera.canSendPreview = { [weak self] in
            guard let c = self?.conn, !c.isClosed else { return false }
            return c.pendingBytes < 1_000_000   // drop preview frames rather than build latency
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
        guard let c = conn, !c.isClosed else { return }
        camera.snapshot { st in c.sendMessage(ToMac.state(st)) }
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
        case let .setPreview(enabled, maxWidth, fps):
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
            guard let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value,
                  let fh = try? FileHandle(forReadingFrom: url) else {
                c.sendMessage(ToMac.fileError(name: safe, message: "File not found on iPhone"))
                return
            }
            defer { try? fh.close() }
            let start = min(max(offset, 0), size)
            c.sendMessage(ToMac.fileBegin(name: safe, offset: start, size: size))
            do {
                try fh.seek(toOffset: UInt64(start))
                var sent = start
                while sent < size {
                    if c.isClosed { return }
                    // Never compete with an active recording for storage bandwidth.
                    while camera.isRecording && !c.isClosed { Thread.sleep(forTimeInterval: 0.25) }
                    while c.pendingBytes > 8_000_000 && !c.isClosed { usleep(2000) }
                    guard let chunk = try fh.read(upToCount: 1 << 20), !chunk.isEmpty else { break }
                    c.send(.fileChunk, chunk)
                    sent += Int64(chunk.count)
                }
                c.sendMessage(ToMac.fileEnd(name: safe, size: sent))
            } catch {
                c.sendMessage(ToMac.fileError(name: safe, message: error.localizedDescription))
            }
        }
    }
}

enum DeviceName {
    static var value: String {
        if Thread.isMainThread { return UIDevice.current.name }
        return DispatchQueue.main.sync { UIDevice.current.name }
    }
}
