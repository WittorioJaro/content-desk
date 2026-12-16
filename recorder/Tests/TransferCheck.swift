import Foundation
import Darwin
import CoreVideo

// Substitute only USB discovery and the phone end. The Mac runs its real reconnect timer,
// framing, download queue, partial file writes, resume and completion callbacks.
final class USBMuxListener {
    var onAttach: ((Int, [String: Any]) -> Void)?
    var onDetach: ((Int) -> Void)?
    var onReset: (() -> Void)?
    func start() { onAttach?(1, ["ConnectionType": "USB"]) }
}

enum USBMux {
    static let payload = Data((0..<1_100_000).map { UInt8(truncatingIfNeeded: $0 &* 17) })
    static let split = 357_013
    static var peer: FramedConnection?
    static var attempts = 0

    static func connect(deviceID: Int, port: UInt16) throws -> Int32 {
        var sockets: [Int32] = [-1, -1]
        precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
        let phone = FramedConnection(fd: sockets[1], callbackQueue: .main)
        peer = phone
        phone.onFrame = { [weak phone] type, bytes in
            guard let phone, type == .json,
                  case let .getFile(name, offset)? = try? JSONDecoder().decode(ToPhone.self, from: bytes) else { return }
            let size = Int64(payload.count)
            attempts += 1
            print("request \(attempts): \(name) offset=\(offset)")
            precondition(offset == (attempts == 2 ? Int64(split) : 0))
            let replyOffset = name == "skip.mov" ? 128 : offset
            phone.sendMessage(ToMac.fileBegin(name: name, offset: replyOffset, size: size))
            if attempts == 1 {
                phone.send(.fileChunk, payload.prefix(split))
                // The receiver closes the socket on this marker, after writing the chunk.
                phone.send(.preview, Data([1]))
                return
            }
            if name != "short.mov" { phone.send(.fileChunk, Data(payload.dropFirst(Int(replyOffset)))) }
            phone.sendMessage(ToMac.fileEnd(name: name, size: size))
        }
        phone.start()
        return sockets[0]
    }
}

@main
struct TransferCheck {
    static func main() throws {
        // A 6-pixel-wide frame exercises both padded plane strides.
        let frame = Data([0,6,0,4,0x34,0x32,0x30,0x76] + Array(UInt8(0)..<36))
        for end in 0..<frame.count { precondition(USBMonitor.buffer(frame.prefix(end)) == nil) }
        precondition(USBMonitor.buffer(frame + Data([0])) == nil)
        for i in [1,3,7] {
            var bad = frame
            bad[i] ^= 1
            precondition(USBMonitor.buffer(bad) == nil)
        }
        guard let pb = USBMonitor.buffer(frame),
              CVPixelBufferLockBaseAddress(pb, .readOnly) == kCVReturnSuccess else { fatalError("Missing USB image") }
        for i in 0...1 {
            let start = CVPixelBufferGetBaseAddressOfPlane(pb, i)!.assumingMemoryBound(to: UInt8.self)
            for y in 0..<(4 >> i) {
                for x in 0..<6 {
                    precondition(start[y * CVPixelBufferGetBytesPerRowOfPlane(pb, i) + x] == UInt8(24 * i + y * 6 + x))
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(pb, .readOnly)
        print("PASS: NV12 plane strides, invalid formats, odd dimensions and truncated frames")
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: dir) }
        let link = PhoneLink()
        link.preview.onFrame = { _ in DispatchQueue.main.async { USBMux.peer?.close() } }
        var completed = [String]()
        let jobs = ["take.mov", "short.mov", "stale.mov", "skip.mov", "size.mov", "next.mov"]
        for name in jobs {
            let url = dir.appendingPathComponent(name)
            let shouldFail = ["short.mov", "skip.mov", "size.mov"].contains(name)
            if shouldFail { try Data([42]).write(to: url) }
            if name == "stale.mov" { try Data(repeating: 42, count: 600).write(to: url.appendingPathExtension("part")) }
            link.download(name, to: url, expectedSize: name == "size.mov" ? 7 : nil) { result in
                let received = try? Data(contentsOf: url)
                if shouldFail {
                    guard case .failure = result else { fatalError("accepted a truncated transfer") }
                    precondition(received == Data([42]), "damaged an existing file")
                } else {
                    precondition((try? result.get()) == url && received == USBMux.payload)
                }
                completed.append(name)
            }
        }
        let deadline = Date().addingTimeInterval(12)
        while completed.count < jobs.count && Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        withExtendedLifetime(link) { precondition(completed == jobs && USBMux.attempts == jobs.count + 1) }
        USBMux.peer?.close()
        print("PASS: disconnect, byte-exact resume, stale partial ignored, skipped bytes and premature EOF rejected, old file preserved, queued job completed")
    }
}
