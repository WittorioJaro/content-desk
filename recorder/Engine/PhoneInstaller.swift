import Foundation

/// Keeps TetherCam installed, freshly signed and running on the iPhone, so Xcode is never needed.
///
/// A free Apple developer account signs apps for 7 days only. When the iPhone is plugged in (or Tether opens
/// with it attached) this checks the TetherCam build and, if needed, re-signs it with `xcodebuild`
/// (`-allowProvisioningUpdates` renews the profile), installs it with `devicectl` and opens it.
///
/// It never hammers the phone: every install / launch is attempted once per trigger (plug-in, unlock,
/// or a button press). While waiting for the phone to be unlocked it only polls the lock state, which is
/// invisible on the phone.
final class PhoneInstaller: ObservableObject {
    enum Phase: Equatable {
        case idle
        case checking
        case building                 // re-signing / compiling TetherCam
        case waitingForUnlock(String) // what happens once the phone is unlocked
        case waitingForIdle           // an update is pending until the current take is safe
        case installing
        case launching
        case needsTrust
        case ready
        case failed(String)
    }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var signedUntil: Date?

    private static let signing: [String: String] = {
        let path = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/ContentDesk/tethercam.json")
        guard let data = try? Data(contentsOf: path) else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }()
    static let bundleID = signing["bundleID"] ?? "local.contentdesk.tethercam"
    /// Re-sign when the profile has less than this left, so it never expires between sessions.
    static let renewMargin: TimeInterval = 48 * 3600

    let sourceRoot: URL?
    private var derivedData: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/ContentDesk/TetherCam")
    }
    private var appURL: URL? { derivedData.appendingPathComponent("Build/Products/Release-iphoneos/TetherCam.app") }
    private let logURL: URL

    private let queue = DispatchQueue(label: "tether.installer", qos: .utility)
    private let lock = NSLock()
    private var _connected = false, _busy = false, _udid: String?, _generation = 0
    private var _lastBusyAt = Date.distantPast
    private var _graceUntil = Date.distantPast
    private var working = false

    /// Grace window after a disconnect while a take was active: a brief USB blip clears link.state
    /// before TetherCam reconnects, so auto-reinstall must never kill a take in progress.
    static let disconnectGrace: TimeInterval = 30

    init() {
        // The recorder/ folder of the Content Desk checkout (the app passes it in; see Recorder.swift).
        let root = ProcessInfo.processInfo.environment["CONTENT_DESK_RECORDER_SOURCE"]
        sourceRoot = root.flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
        let logs = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Logs/Content Desk")
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        logURL = logs.appendingPathComponent("installer.log")
        queue.async { self.refreshSignedUntil() }
        // Renew ahead of time even without a phone attached, so plugging in is instant.
        queue.asyncAfter(deadline: .now() + 5) { [weak self] in self?.prebuildIfExpiring() }
    }

    // MARK: - Inputs (main thread)

    func deviceChanged(_ udid: String?) {
        let gen: Int = lock.withLock {
            _udid = udid
            _generation += 1
            return _generation
        }
        if udid == nil { setPhase(.idle); return }
        queue.async { self.run(gen, forceBuild: false, launch: true) }
    }

    func linkChanged(connected: Bool) {
        lock.withLock {
            if !connected && _connected && (_busy || Date().timeIntervalSince(_lastBusyAt) < 5) {
                _graceUntil = max(_graceUntil, Date().addingTimeInterval(Self.disconnectGrace))
            }
            _connected = connected
        }
        if connected { setPhase(.ready) }
    }

    /// True while recording or copying a take: never replace the app then.
    func setBusy(_ busy: Bool) {
        lock.withLock {
            if busy {
                _lastBusyAt = Date()
            } else if _busy {
                _lastBusyAt = Date()
                if !_connected {
                    _graceUntil = max(_graceUntil, Date().addingTimeInterval(Self.disconnectGrace))
                }
            }
            _busy = busy
        }
    }

    /// "Open TetherCam" button: one launch attempt (installs/renews first if needed).
    func openOnPhone() {
        let gen = lock.withLock { _generation }
        queue.async { self.run(gen, forceBuild: false, launch: true, userInitiated: true) }
    }

    /// "Reinstall" button: re-sign and reinstall regardless of state.
    func reinstall() {
        let gen = lock.withLock { _generation }
        queue.async { self.run(gen, forceBuild: true, launch: true, userInitiated: true) }
    }

    // MARK: - Work (installer queue)

    private var connected: Bool { lock.withLock { _connected } }
    private var busy: Bool { lock.withLock { _busy } }
    private var inGracePeriod: Bool { lock.withLock { Date() < _graceUntil } }
    private func current(_ gen: Int) -> Bool { lock.withLock { gen == _generation && _udid != nil } }
    private var udid: String? { lock.withLock { _udid } }

    private enum InstalledLookup {
        case installed(String)
        case notInstalled
        case failed(String)
    }

    private func run(_ gen: Int, forceBuild: Bool, launch: Bool, userInitiated: Bool = false) {
        guard !working, current(gen), let udid else { return }
        // Automatic runs must never disturb a connected TetherCam, an active take, or a post-disconnect grace window.
        if !userInitiated {
            if connected { setPhase(.ready); return }
            if busy || inGracePeriod { setPhase(.waitingForIdle); return }
        }
        working = true
        defer { working = false }
        guard let appURL, let sourceRoot, FileManager.default.fileExists(atPath: sourceRoot.appendingPathComponent("TetherCam.xcodeproj").path) else {
            setPhase(.failed("TetherCam's source project (recorder/ in the Content Desk checkout) wasn't found, so it can't be re-signed automatically."))
            return
        }
        if !connected { setPhase(.checking) }

        // 1. Make sure there is a local build that stays valid for a while.
        var built = false
        if forceBuild || needsBuild(appURL) {
            setPhase(.building)
            guard build(sourceRoot) else { return }
            built = true
        }

        // 2. Install if the phone doesn't have exactly this build (never on a lookup error).
        guard current(gen) else { return }
        if !userInitiated {
            if connected { setPhase(.ready); return }
            if busy || inGracePeriod { setPhase(.waitingForIdle); return }
        }
        let local = bundleVersion(appURL)
        let needInstall: Bool
        switch installedVersion(udid) {
        case .notInstalled:
            needInstall = true
        case .installed(let v):
            needInstall = built || v != local
        case .failed(let why):
            rlog("installer: installedVersion lookup failed (\(why)); skipping install")
            needInstall = forceBuild
        }
        if needInstall {
            // Automatic runs never replace an already-connected or recently-busy TetherCam.
            if !userInitiated {
                if connected { setPhase(.ready); return }
                if busy || inGracePeriod { setPhase(.waitingForIdle); return }
            }
            // Never replace the app in the middle of a take or a file copy (even when user-initiated).
            if busy || inGracePeriod {
                setPhase(.waitingForIdle)
                while busy || inGracePeriod { Thread.sleep(forTimeInterval: 3); guard current(gen) else { return } }
            }
            guard !(!userInitiated && connected) else { setPhase(.ready); return }
            guard installApp(appURL, udid: udid, gen: gen) else { return }
            lock.withLock { _connected = false }   // the old app instance was replaced
        }

        // 3. Open it, once, if it isn't already talking to us.
        guard launch, current(gen) else { return }
        if !userInitiated {
            for _ in 0..<6 where !connected { Thread.sleep(forTimeInterval: 0.5) }  // it may already be running
        }
        if connected { setPhase(.ready); return }
        launchApp(udid: udid, gen: gen, allowRebuild: !built, userInitiated: userInitiated)
    }

    private func installApp(_ app: URL, udid: String, gen: Int) -> Bool {
        for attempt in 0..<2 {
            setPhase(.installing)
            let r = devicectl(["device", "install", "app", "--device", udid, app.path], timeout: 300)
            if r.ok { return true }
            if attempt == 0, r.out.contains("locked") || r.out.contains("Locked") {
                guard waitForUnlock(udid: udid, gen: gen, reason: "update TetherCam") else { return false }
                continue
            }
            setPhase(.failed("Couldn't install TetherCam: \(Self.reason(r.out))"))
            return false
        }
        return false
    }

    private func launchApp(udid: String, gen: Int, allowRebuild: Bool, userInitiated: Bool) {
        for attempt in 0..<2 {
            guard current(gen) else { return }
            if connected { setPhase(.ready); return }
            setPhase(.launching)
            let r = devicectl(["device", "process", "launch", "--device", udid, Self.bundleID], timeout: 60)
            if r.ok {
                for _ in 0..<20 where !connected { Thread.sleep(forTimeInterval: 0.5) }
                if connected { setPhase(.ready); return }
                // A locked phone accepts the launch but can't bring the app on screen: wait for unlock, then once more.
                if attempt == 0, !isUnlocked(udid) {
                    guard waitForUnlock(udid: udid, gen: gen, reason: "open TetherCam") else { return }
                    continue
                }
                setPhase(.failed("TetherCam opened but isn't answering. Check it's on screen."))
                return
            }
            let out = r.out
            if out.contains("explicitly trusted") {
                setPhase(.needsTrust)
                return
            }
            if out.contains("invalid code signature") || out.contains("inadequate entitlements") || out.contains("expired") {
                // Expired / revoked signature: renew once, then try again once (never while connected/busy/grace).
                guard allowRebuild, !busy, !inGracePeriod, (userInitiated || !connected),
                      let sourceRoot, let appURL else { setPhase(.failed(Self.reason(out))); return }
                setPhase(.building)
                guard build(sourceRoot), !busy, !inGracePeriod, (userInitiated || !connected),
                      installApp(appURL, udid: udid, gen: gen) else { return }
                return launchApp(udid: udid, gen: gen, allowRebuild: false, userInitiated: userInitiated)
            }
            if attempt == 0, out.contains("locked") || out.contains("Locked") {
                guard waitForUnlock(udid: udid, gen: gen, reason: "open TetherCam") else { return }
                continue
            }
            setPhase(.failed("Couldn't open TetherCam: \(Self.reason(out))"))
            return
        }
    }

    /// Polls only the lock state (no effect on the phone) until it's unlocked or unplugged. Gives up after 15 min.
    private func waitForUnlock(udid: String, gen: Int, reason: String) -> Bool {
        setPhase(.waitingForUnlock(reason))
        let deadline = Date().addingTimeInterval(15 * 60)
        while Date() < deadline {
            guard current(gen) else { return false }
            if isUnlocked(udid) { return true }
            Thread.sleep(forTimeInterval: 2)
        }
        setPhase(.failed("Timed out waiting for the iPhone to be unlocked. Unplug and replug to try again."))
        return false
    }

    private func prebuildIfExpiring() {
        guard !working, let appURL, let sourceRoot, lock.withLock({ _udid == nil }), needsBuild(appURL) else { return }
        working = true
        defer { working = false }
        _ = build(sourceRoot, quiet: true)
    }

    // MARK: - Build / inspect

    private func needsBuild(_ app: URL) -> Bool {
        guard FileManager.default.fileExists(atPath: app.path), let exp = Self.profileExpiry(app) else { return true }
        return exp.timeIntervalSinceNow < Self.renewMargin
    }

    private func refreshSignedUntil() {
        let exp = appURL.flatMap(Self.profileExpiry)
        DispatchQueue.main.async { self.signedUntil = exp }
    }

    @discardableResult
    private func build(_ root: URL, quiet: Bool = false) -> Bool {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMddHHmm"
        let version = f.string(from: Date())
        let team = Self.signing["team"].map { ["DEVELOPMENT_TEAM=\($0)"] } ?? []
        let r = Self.exec("/usr/bin/xcrun", ["xcodebuild",
            "-project", root.appendingPathComponent("TetherCam.xcodeproj").path,
            "-scheme", "TetherCam", "-configuration", "Release",
            "-destination", "generic/platform=iOS",
            "-derivedDataPath", derivedData.path,
            "-allowProvisioningUpdates",
            "CURRENT_PROJECT_VERSION=\(version)", "PRODUCT_BUNDLE_IDENTIFIER=\(Self.bundleID)"] + team + ["build"], timeout: 900, log: logURL)
        refreshSignedUntil()
        if !r.ok, !quiet {
            setPhase(.failed("Re-signing TetherCam failed: \(Self.reason(r.out)). Make sure your Apple ID is signed in under Xcode › Settings › Accounts."))
        }
        return r.ok
    }

    private func bundleVersion(_ app: URL) -> String? {
        (NSDictionary(contentsOf: app.appendingPathComponent("Info.plist")) as? [String: Any])?["CFBundleVersion"] as? String
    }

    private func installedVersion(_ udid: String) -> InstalledLookup {
        let json = FileManager.default.temporaryDirectory.appendingPathComponent("tether-apps-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: json) }
        let r = devicectl(["device", "info", "apps", "--device", udid, "--bundle-id", Self.bundleID,
                           "--json-output", json.path, "-q"], timeout: 60)
        guard r.ok else { return .failed(Self.reason(r.out)) }
        guard let data = try? Data(contentsOf: json),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let result = obj["result"] as? [String: Any],
              let apps = result["apps"] as? [[String: Any]] else {
            return .failed("malformed devicectl output")
        }
        guard let app = apps.first(where: { ($0["bundleIdentifier"] as? String) == Self.bundleID }) else {
            return .notInstalled
        }
        return .installed(app["bundleVersion"] as? String ?? "?")
    }

    private func isUnlocked(_ udid: String) -> Bool {
        let json = FileManager.default.temporaryDirectory.appendingPathComponent("tether-lock-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: json) }
        _ = devicectl(["device", "info", "lockState", "--device", udid, "--json-output", json.path, "-q"], timeout: 20)
        guard let data = try? Data(contentsOf: json),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let result = obj["result"] as? [String: Any] else { return false }
        return (result["passcodeRequired"] as? Bool) == false
    }

    static func profileExpiry(_ app: URL) -> Date? {
        let profile = app.appendingPathComponent("embedded.mobileprovision")
        guard FileManager.default.fileExists(atPath: profile.path) else { return nil }
        let r = exec("/usr/bin/security", ["cms", "-D", "-i", profile.path], timeout: 20)
        guard r.ok, let data = r.out.data(using: .utf8),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return plist["ExpirationDate"] as? Date
    }

    // MARK: - Process helpers

    private func devicectl(_ args: [String], timeout: TimeInterval) -> (ok: Bool, out: String) {
        Self.exec("/usr/bin/xcrun", ["devicectl"] + args, timeout: timeout, log: logURL)
    }

    @discardableResult
    static func exec(_ tool: String, _ args: [String], timeout: TimeInterval, log: URL? = nil) -> (ok: Bool, out: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: tool)
        p.arguments = args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        var collected = Data()
        let collectLock = NSLock()
        pipe.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            collectLock.withLock { collected.append(d) }
        }
        do { try p.run() } catch { return (false, error.localizedDescription) }
        let deadline = Date().addingTimeInterval(timeout)
        while p.isRunning {
            if Date() > deadline { p.terminate(); break }
            Thread.sleep(forTimeInterval: 0.2)
        }
        p.waitUntilExit()
        pipe.fileHandleForReading.readabilityHandler = nil
        collectLock.withLock { collected.append(pipe.fileHandleForReading.readDataToEndOfFile()) }
        let out = String(decoding: collected, as: UTF8.self)
        if let log {
            let entry = "\n=== \(Date()) \(URL(fileURLWithPath: tool).lastPathComponent) \(args.prefix(4).joined(separator: " ")) → \(p.terminationStatus)\n\(out.suffix(4000))\n"
            if let h = try? FileHandle(forWritingTo: log) { _ = try? h.seekToEnd(); try? h.write(contentsOf: Data(entry.utf8)); try? h.close() }
            else { try? entry.write(to: log, atomically: true, encoding: .utf8) }
        }
        return (p.terminationStatus == 0, out)
    }

    /// The most useful single line from a tool's output.
    static func reason(_ out: String) -> String {
        let lines = out.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        let hit = lines.first { $0.localizedCaseInsensitiveContains("error:") && !$0.hasPrefix("Error mounting") }
            ?? lines.first { $0.contains("The operation couldn") }
            ?? lines.last { !$0.isEmpty }
        return String((hit ?? "unknown error").prefix(220))
    }

    private func setPhase(_ p: Phase) {
        DispatchQueue.main.async { if self.phase != p { self.phase = p } }
    }
}

extension PhoneInstaller.Phase {
    var message: String? {
        switch self {
        case .idle, .ready: return nil
        case .checking: return "Checking TetherCam on your iPhone…"
        case .building: return "Re-signing TetherCam…"
        case .waitingForUnlock(let what): return "Unlock your iPhone to \(what)"
        case .waitingForIdle: return "TetherCam update waiting for the current take to finish"
        case .installing: return "Installing TetherCam…"
        case .launching: return "Opening TetherCam…"
        case .needsTrust: return "Trust the developer on your iPhone"
        case .failed(let why): return why
        }
    }
    var isWorking: Bool {
        switch self {
        case .checking, .building, .installing, .launching: return true
        default: return false
        }
    }
}
