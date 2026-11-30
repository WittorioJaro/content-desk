import CryptoKit
import Foundation
import Network
import WritingDeskCore

/// An IPv4 range like `100.64.0.0/10` (the Tailscale address space) or a single address.
public struct IPv4Range: Equatable {
    let network: UInt32, mask: UInt32

    public init?(_ text: String) {
        let parts = text.split(separator: "/", maxSplits: 1)
        guard let addr = IPv4Range.parse(String(parts[0])) else { return nil }
        let bits = parts.count == 2 ? Int(parts[1]) : 32
        guard let bits, (0...32).contains(bits) else { return nil }
        mask = bits == 0 ? 0 : UInt32.max << (32 - UInt32(bits))
        network = addr & mask
    }

    static func parse(_ s: String) -> UInt32? {
        let octets = s.split(separator: ".").compactMap { UInt32($0) }
        guard octets.count == 4, octets.allSatisfy({ $0 < 256 }) else { return nil }
        return octets.reduce(0) { $0 << 8 | $1 }
    }

    public func contains(_ address: String) -> Bool {
        let bare = address.split(separator: "%").first.map(String.init) ?? address
        guard let a = IPv4Range.parse(bare) else { return false }
        return a & mask == network
    }
}

/// Minimal HTTP/1.1 server for syncing Writing Desk between Macs.
///
///     GET  /v1/health         -> {"ok":true}
///     POST /v1/sync           body: the client's full state -> merged state (stored in SQLite)
///     POST /v1/blobs/missing  body: {"hashes":[...]} -> {"missing":[...]}
///     PUT  /v1/blobs/<sha256> body: raw PNG/JPEG/GIF/WebP bytes -> {"ok":true} (stored in blobs/<sha256>.png,
///          whatever the type: the name is only a key)
///     GET  /v1/blobs/<sha256> -> raw image bytes
///
/// Binds to one address (the Mac's Tailscale IP in production) and only answers clients whose
/// address is in `allow`. Tailscale authenticates source addresses with WireGuard keys, so this
/// limits access to your own tailnet. Requests are handled one at a time.
public final class SyncServer {
    let db: SyncDatabase
    let allow: [IPv4Range]
    let backupDir: URL?
    let blobsDir: URL
    let queue = DispatchQueue(label: "writing-desk.sync-server")
    var listener: NWListener?
    static let maxBody = 64 << 20
    static let maxBlob = 20 << 20
    static let pngHeader = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

    /// Cover PNGs and images placed in pieces. Returns the content type, or nil for anything else.
    static func imageType(_ d: Data) -> String? {
        let b = [UInt8](d.prefix(12))
        guard b.count >= 12 else { return nil }
        if d.prefix(8) == pngHeader { return "image/png" }
        if b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF { return "image/jpeg" }
        if b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x38 { return "image/gif" }
        if b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50 { return "image/webp" }
        return nil
    }
    public var log: (String) -> Void = { _ in }

    public init(db: SyncDatabase, allow: [IPv4Range], backupDir: URL?, blobsDir: URL? = nil) {
        self.db = db
        self.allow = allow
        self.backupDir = backupDir
        self.blobsDir = blobsDir ?? db.url.deletingLastPathComponent().appendingPathComponent("blobs", isDirectory: true)
    }

    /// Starts listening and returns the bound port (pass 0 to pick a free port).
    @discardableResult
    public func start(host: String, port: UInt16) throws -> UInt16 {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port) ?? .any)
        let l = try NWListener(using: params)
        let ready = DispatchSemaphore(value: 0)
        var failure: Error?
        l.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready: ready.signal()
            case .failed(let e):
                failure = e
                self?.log("listener failed: \(e)")
                ready.signal()
            default: break
            }
        }
        l.newConnectionHandler = { [weak self] c in self?.accept(c) }
        l.start(queue: queue)
        if ready.wait(timeout: .now() + 10) == .timedOut { l.cancel(); throw DatabaseError(message: "Timed out binding \(host):\(port)") }
        if let failure { l.cancel(); throw failure }
        listener = l
        return l.port?.rawValue ?? port
    }

    public func stop() { listener?.cancel(); listener = nil }

    func remoteAddress(_ c: NWConnection) -> String? {
        if case let .hostPort(host, _) = c.endpoint, case let .ipv4(a) = host { return "\(a)" }
        return nil
    }

    func accept(_ c: NWConnection) {
        c.start(queue: queue)
        guard let ip = remoteAddress(c), allow.contains(where: { $0.contains(ip) }) else {
            log("rejected \(c.endpoint)")
            respond(c, 403, ["error": "not allowed"])
            return
        }
        receive(c, buffer: Data())
    }

    func receive(_ c: NWConnection, buffer: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, complete, error in
            guard let self else { return }
            var buf = buffer
            if let data { buf.append(data) }
            if let headerEnd = buf.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: buf[..<headerEnd.lowerBound], as: UTF8.self)
                let lines = head.components(separatedBy: "\r\n")
                let request = lines.first?.split(separator: " ").map(String.init) ?? []
                var length = 0
                for line in lines.dropFirst() {
                    let kv = line.split(separator: ":", maxSplits: 1)
                    if kv.count == 2, kv[0].lowercased() == "content-length" {
                        length = Int(kv[1].trimmingCharacters(in: .whitespaces)) ?? -1
                    }
                }
                guard request.count >= 2, length >= 0, length <= Self.maxBody else {
                    return self.respond(c, length > Self.maxBody ? 413 : 400, ["error": "bad request"])
                }
                let body = buf[headerEnd.upperBound...]
                if body.count >= length {
                    let (code, payload, contentType) = self.handle(method: request[0], path: request[1], body: Data(body.prefix(length)))
                    return self.send(c, code, payload, contentType: contentType)
                }
            }
            if complete || error != nil { c.cancel(); return }
            self.receive(c, buffer: buf)
        }
    }

    static func isValidHash(_ s: String) -> Bool {
        s.count == 64 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    func blobURL(_ hash: String) -> URL { blobsDir.appendingPathComponent("\(hash).png") }
    func hasBlob(_ hash: String) -> Bool { Self.isValidHash(hash) && FileManager.default.fileExists(atPath: blobURL(hash).path) }

    func handle(method: String, path: String, body: Data) -> (Int, Data, String) {
        let enc = JSONCoding.encoder(pretty: false)
        let jsonType = "application/json"
        switch (method, path) {
        case ("GET", "/v1/health"):
            return (200, Data(#"{"ok":true,"service":"writing-desk"}"#.utf8), jsonType)
        case ("POST", "/v1/sync"):
            let request: SyncRequest
            do { request = try JSONCoding.decoder().decode(SyncRequest.self, from: body) } catch {
                return (400, Data(#"{"error":"invalid sync request"}"#.utf8), jsonType)
            }
            do {
                let stored = try db.load()
                let (merged, conflicts) = Sync.serverMerge(stored: stored, incoming: request.state, bases: request.bases)
                if merged != stored {
                    if let backupDir { try? db.backupIfNeeded(into: backupDir) }   // snapshot before the day's first change
                    try db.save(merged)
                    // Only syncs that changed something are logged, so an idle server's log doesn't grow every 30 s.
                    log("sync: saved changes (\(merged.articles.count) articles, \(merged.ideas.count) ideas, \(merged.covers.count) covers, \(conflicts) conflicts)")
                }
                let missing = merged.referencedBlobHashes.filter { !hasBlob($0) }.sorted()
                return (200, try enc.encode(SyncResponse(state: merged, conflicts: conflicts, missingBlobs: missing, capabilities: Sync.capabilities)), jsonType)
            } catch {
                log("sync error: \(error)")
                return (500, (try? enc.encode(["error": error.localizedDescription])) ?? Data(), jsonType)
            }
        case ("POST", "/v1/blobs/missing"):
            struct Req: Decodable { let hashes: [String] }
            struct Res: Encodable { let missing: [String] }
            guard let req = try? JSONDecoder().decode(Req.self, from: body) else {
                return (400, Data(#"{"error":"invalid blob query"}"#.utf8), jsonType)
            }
            var seen: Set<String> = []
            var missing: [String] = []
            for h in req.hashes where Self.isValidHash(h) && seen.insert(h).inserted {
                if !hasBlob(h) { missing.append(h) }
            }
            return (200, (try? enc.encode(Res(missing: missing))) ?? Data(), jsonType)
        default:
            let prefix = "/v1/blobs/"
            if path.hasPrefix(prefix) {
                let hash = String(path.dropFirst(prefix.count))
                guard Self.isValidHash(hash) else {
                    return (400, Data(#"{"error":"invalid blob hash"}"#.utf8), jsonType)
                }
                if method == "GET" {
                    guard let data = try? Data(contentsOf: blobURL(hash)) else {
                        return (404, Data(#"{"error":"not found"}"#.utf8), jsonType)
                    }
                    return (200, data, Self.imageType(data) ?? "application/octet-stream")
                }
                if method == "PUT" {
                    guard body.count <= Self.maxBlob else {
                        return (413, Data(#"{"error":"blob too large"}"#.utf8), jsonType)
                    }
                    guard Self.imageType(body) != nil else {
                        return (400, Data(#"{"error":"expected a PNG, JPEG, GIF or WebP image"}"#.utf8), jsonType)
                    }
                    guard Self.sha256Hex(body) == hash else {
                        return (400, Data(#"{"error":"hash mismatch"}"#.utf8), jsonType)
                    }
                    do {
                        let target = blobURL(hash)
                        if !FileManager.default.fileExists(atPath: target.path) {
                            try FileManager.default.createDirectory(at: blobsDir, withIntermediateDirectories: true)
                            try body.write(to: target, options: .atomic)
                            log("blob: stored \(hash.prefix(12)) (\(body.count) bytes)")
                        }
                        return (200, Data(#"{"ok":true}"#.utf8), jsonType)
                    } catch {
                        log("blob error: \(error)")
                        return (500, (try? enc.encode(["error": error.localizedDescription])) ?? Data(), jsonType)
                    }
                }
            }
            return (404, Data(#"{"error":"not found"}"#.utf8), jsonType)
        }
    }

    func respond(_ c: NWConnection, _ code: Int, _ obj: [String: String]) {
        send(c, code, (try? JSONEncoder().encode(obj)) ?? Data())
    }

    func send(_ c: NWConnection, _ code: Int, _ body: Data, contentType: String = "application/json") {
        let reason = [200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 413: "Payload Too Large", 500: "Internal Server Error"][code] ?? "Error"
        var out = Data("HTTP/1.1 \(code) \(reason)\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8)
        out.append(body)
        c.send(content: out, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in c.cancel() })
    }
}
