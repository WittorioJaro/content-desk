import Foundation
import Darwin

/// Minimal client for Apple's usbmuxd (the daemon Xcode/Finder use to talk to iPhones over the cable).
/// `connect` returns a socket that is a raw byte tunnel to a TCP port on the phone's loopback interface.
enum USBMux {
    enum Failure: LocalizedError {
        case socket(String)
        case protocolError(String)
        case refused(Int)
        var errorDescription: String? {
            switch self {
            case .socket(let s): return "usbmuxd socket: \(s)"
            case .protocolError(let s): return "usbmuxd protocol: \(s)"
            case .refused(let n): return "usbmuxd refused connection (\(n)) — is TetherCam open on the iPhone?"
            }
        }
    }

    static let socketPath = "/var/run/usbmuxd"

    static func openSocket() throws -> Int32 {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure.socket(String(cString: strerror(errno))) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8CString)
        withUnsafeMutableBytes(of: &addr.sun_path) { dst in
            pathBytes.withUnsafeBytes { src in dst.copyMemory(from: UnsafeRawBufferPointer(rebasing: src.prefix(dst.count))) }
        }
        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let r = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, len) }
        }
        guard r == 0 else {
            let e = String(cString: strerror(errno))
            close(fd)
            throw Failure.socket(e)
        }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        return fd
    }

    static func message(_ type: String) -> [String: Any] {
        ["MessageType": type, "ClientVersionString": "Tether-1.0", "ProgName": "Tether", "kLibUSBMuxVersion": 3]
    }

    static func sendPlist(_ fd: Int32, _ dict: [String: Any], tag: UInt32) throws {
        let body = try PropertyListSerialization.data(fromPropertyList: dict, format: .xml, options: 0)
        var packet = Data()
        func le(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { packet.append(contentsOf: $0) } }
        le(UInt32(16 + body.count))
        le(1)       // version: plist protocol
        le(8)       // message: plist
        le(tag)
        packet.append(body)
        try writeAll(fd, packet)
    }

    static func readPlist(_ fd: Int32) throws -> [String: Any] {
        let header = try readExact(fd, 16)
        let len = Int(header.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) })
        guard len >= 16, len < 16 << 20 else { throw Failure.protocolError("bad length \(len)") }
        let body = try readExact(fd, len - 16)
        guard let dict = try PropertyListSerialization.propertyList(from: body, format: nil) as? [String: Any] else {
            throw Failure.protocolError("not a dictionary")
        }
        return dict
    }

    /// Opens a tunnel to `port` on the device. Blocking; call off the main thread.
    static func connect(deviceID: Int, port: UInt16) throws -> Int32 {
        let fd = try openSocket()
        do {
            var msg = message("Connect")
            msg["DeviceID"] = deviceID
            msg["PortNumber"] = Int(port.bigEndian)   // usbmuxd expects network byte order
            try sendPlist(fd, msg, tag: 1)
            let reply = try readPlist(fd)
            let number = (reply["Number"] as? Int) ?? -1
            guard number == 0 else { throw Failure.refused(number) }
            return fd
        } catch {
            close(fd)
            throw error
        }
    }

    static func writeAll(_ fd: Int32, _ data: Data) throws {
        try data.withUnsafeBytes { raw in
            guard var p = raw.baseAddress else { return }
            var remaining = raw.count
            while remaining > 0 {
                let n = write(fd, p, remaining)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw Failure.socket(String(cString: strerror(errno))) }
                p += n
                remaining -= n
            }
        }
    }

    static func readExact(_ fd: Int32, _ count: Int) throws -> Data {
        var data = Data(count: count)
        var got = 0
        try data.withUnsafeMutableBytes { raw in
            while got < count {
                let n = read(fd, raw.baseAddress! + got, count - got)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw Failure.socket(n == 0 ? "closed" : String(cString: strerror(errno))) }
                got += n
            }
        }
        return data
    }
}

/// Watches usbmuxd for iPhones attaching/detaching (USB only — Wi-Fi-paired devices are ignored).
final class USBMuxListener {
    var onAttach: ((_ deviceID: Int, _ properties: [String: Any]) -> Void)?
    var onDetach: ((_ deviceID: Int) -> Void)?
    var onReset: (() -> Void)?

    func start() {
        let t = Thread { [weak self] in self?.run() }
        t.name = "usbmux.listener"
        t.start()
    }

    private func run() {
        while true {
            do {
                let fd = try USBMux.openSocket()
                defer { close(fd) }
                try USBMux.sendPlist(fd, USBMux.message("Listen"), tag: 1)
                let result = try USBMux.readPlist(fd)
                guard (result["Number"] as? Int) == 0 else { throw USBMux.Failure.protocolError("Listen rejected") }
                while true {
                    let msg = try USBMux.readPlist(fd)
                    switch msg["MessageType"] as? String {
                    case "Attached":
                        if let id = msg["DeviceID"] as? Int {
                            onAttach?(id, msg["Properties"] as? [String: Any] ?? [:])
                        }
                    case "Detached":
                        if let id = msg["DeviceID"] as? Int { onDetach?(id) }
                    default:
                        break
                    }
                }
            } catch {
                onReset?()
                Thread.sleep(forTimeInterval: 2)
            }
        }
    }
}
