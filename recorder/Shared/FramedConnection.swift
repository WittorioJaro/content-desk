import Foundation
import Darwin

/// Length-prefixed framing over a connected stream socket (TCP on iPhone, usbmuxd tunnel on Mac).
/// Reads happen on a private queue; complete frames are delivered in order on `callbackQueue`.
/// Writes are queued and performed on a private serial queue; `pendingBytes` lets producers apply backpressure.
final class FramedConnection {
    static let maxFrameSize = 64 * 1024 * 1024

    let fd: Int32
    var onFrame: ((FrameType, Data) -> Void)?
    var onClose: (() -> Void)?

    private let callbackQueue: DispatchQueue
    private let readQueue = DispatchQueue(label: "tether.framed.read", qos: .userInitiated)
    private let writeQueue = DispatchQueue(label: "tether.framed.write", qos: .userInitiated)
    private var readSource: DispatchSourceRead?
    private var inbox = Data()
    private var readBuffer = [UInt8](repeating: 0, count: 1 << 18)

    private let lock = NSLock()
    private var _pending = 0
    private var _closed = false

    init(fd: Int32, callbackQueue: DispatchQueue) {
        self.fd = fd
        self.callbackQueue = callbackQueue
    }

    var pendingBytes: Int { lock.withLock { _pending } }
    var isClosed: Bool { lock.withLock { _closed } }

    func start() {
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        var size: Int32 = 4 * 1024 * 1024
        setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &size, socklen_t(MemoryLayout<Int32>.size))
        let flags = fcntl(fd, F_GETFL)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)

        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: readQueue)
        src.setEventHandler { [weak self] in self?.readAvailable() }
        let fd = self.fd
        let writeQueue = self.writeQueue
        src.setCancelHandler {
            // Close only after queued writes have bailed out, so the fd number can't be reused under them.
            writeQueue.async { Darwin.close(fd) }
        }
        readSource = src
        src.resume()
    }

    func close() {
        let first: Bool = lock.withLock {
            if _closed { return false }
            _closed = true
            return true
        }
        guard first else { return }
        Darwin.shutdown(fd, SHUT_RDWR)
        readSource?.cancel()
        callbackQueue.async { [weak self] in self?.onClose?() }
    }

    func send(_ type: FrameType, _ payload: Data) {
        guard !isClosed else { return }
        var header = Data(count: 5)
        let length = UInt32(payload.count + 1).bigEndian
        withUnsafeBytes(of: length) { header.replaceSubrange(0..<4, with: $0) }
        header[4] = type.rawValue
        let total = header.count + payload.count
        lock.withLock { _pending += total }
        writeQueue.async { [weak self] in
            guard let self else { return }
            let ok = self.writeAll(header) && self.writeAll(payload)
            self.lock.withLock { self._pending -= total }
            if !ok { self.close() }
        }
    }

    // MARK: - Private

    private func writeAll(_ data: Data) -> Bool {
        if isClosed { return false }
        return data.withUnsafeBytes { raw -> Bool in
            guard var p = raw.baseAddress else { return true }
            var remaining = raw.count
            var stalledSince: Date?
            while remaining > 0 {
                let n = Darwin.write(fd, p, remaining)
                if n > 0 {
                    p += n
                    remaining -= n
                    stalledSince = nil
                    continue
                }
                if n < 0 && errno == EINTR { continue }
                if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
                    if isClosed { return false }
                    let since = stalledSince ?? Date()
                    stalledSince = since
                    if Date().timeIntervalSince(since) > 15 { return false } // peer stopped reading
                    var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                    _ = poll(&pfd, 1, 500)
                    continue
                }
                return false
            }
            return true
        }
    }

    private func readAvailable() {
        while true {
            let n = readBuffer.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
            if n > 0 {
                inbox.append(readBuffer, count: n)
                if n < readBuffer.count { break }
                continue
            }
            if n == 0 { close(); return }
            if errno == EINTR { continue }
            if errno == EAGAIN || errno == EWOULDBLOCK { break }
            close()
            return
        }
        parseFrames()
    }

    private func parseFrames() {
        var offset = 0
        let total = inbox.count
        var frames: [(FrameType, Data)] = []
        var bad = false
        inbox.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            while total - offset >= 5 {
                let len = Int(UInt32(bigEndian: raw.loadUnaligned(fromByteOffset: offset, as: UInt32.self)))
                if len < 1 || len > FramedConnection.maxFrameSize { bad = true; return }
                if total - offset - 4 < len { break }
                let typeByte = raw[offset + 4]
                let payload = Data(raw[(offset + 5)..<(offset + 4 + len)])
                offset += 4 + len
                if let t = FrameType(rawValue: typeByte) { frames.append((t, payload)) }
            }
        }
        if bad { close(); return }
        if offset > 0 { inbox.removeSubrange(inbox.startIndex..<(inbox.startIndex + offset)) }
        guard !frames.isEmpty else { return }
        callbackQueue.async { [weak self] in
            guard let self else { return }
            for (t, p) in frames { self.onFrame?(t, p) }
        }
    }
}
