import Foundation
import AppKit

struct Take: Identifiable, Equatable {
    enum Status: Equatable {
        case starting, recording, finishing, downloading, syncing, done, failed(String)
        var isActive: Bool { self == .starting || self == .recording || self == .finishing }
    }

    let id: String
    var folder: URL
    var started = Date()
    var status: Status = .starting
    var detail = ""
    var phoneFile: String?
    var phoneStartPhoneHost: Double?   // first frame, phone host clock
    var audio: AudioTakeInfo?
    var output: URL?

    static func == (l: Take, r: Take) -> Bool {
        l.id == r.id && l.status == r.status && l.detail == r.detail && l.output == r.output && l.phoneFile == r.phoneFile
    }
}

/// Orchestrates a take: start DJI audio on the Mac → start iPhone recording → stop → download the
/// iPhone file over USB → align & mux. Every step keeps the originals, so nothing is ever lost.
final class TakeManager: ObservableObject {
    @Published private(set) var takes: [Take] = []
    /// The open project's folder. Takes go into `<project>/Recordings/TAKE_…/` (set by the app, see Bridge).
    @Published private(set) var projectRoot: URL?
    var outputRoot: URL { (projectRoot ?? Self.unsorted).appendingPathComponent("Recordings") }
    /// Where a take goes if it starts before any project is open (e.g. from the iPhone's own button).
    static let unsorted = FileManager.default.urls(for: .moviesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Content Desk/Unsorted")
    @Published var keepScratch: Bool { didSet { Prefs.d.set(keepScratch, forKey: "keepScratch") } }
    @Published var deleteFromPhone: Bool { didSet { Prefs.d.set(deleteFromPhone, forKey: "deleteFromPhone") } }

    let link: PhoneLink
    let audio: AudioRecorder
    let transcripts: TranscriptCenter
    /// Live analysis of each take, finishing after the Mac audio stops.
    private var analysis: [String: Task<TakeAnalysisData?, Never>] = [:]
    private var clockOffsetAtStart: [String: Double] = [:]
    private var finishing: Set<String> = []   // takes whose wrap-up has begun (finish can be triggered twice)
    private var activity: NSObjectProtocol?

    init(link: PhoneLink, audio: AudioRecorder, transcripts: TranscriptCenter) {
        self.link = link
        self.audio = audio
        self.transcripts = transcripts
        let d = Prefs.d
        keepScratch = d.object(forKey: "keepScratch") as? Bool ?? true
        deleteFromPhone = d.object(forKey: "deleteFromPhone") as? Bool ?? false
        link.onEvent = { [weak self] in self?.handle($0) }
    }

    // MARK: - Projects

    /// Switches to another project's folder: lists the takes already in it and shows the latest transcript.
    /// Takes still recording, copying or syncing for the previous project carry on.
    func setProject(_ root: URL?) {
        guard root?.standardizedFileURL != projectRoot?.standardizedFileURL else { return }
        projectRoot = root
        loadDiskTakes()
        if !transcripts.isLive { showLatestTranscript() }
    }

    /// True if the take belongs to the open project.
    func isInProject(_ t: Take) -> Bool {
        t.folder.standardizedFileURL.path.hasPrefix(outputRoot.standardizedFileURL.path + "/")
    }

    /// Show the most recent take's transcript in the sidebar.
    private func showLatestTranscript() {
        for t in takes.filter({ isInProject($0) }).prefix(5) {
            if let data = Self.loadAnalysis(folder: t.folder, id: t.id) { transcripts.show(t.id, data); return }
        }
        transcripts.clear()
    }

    func showTranscript(_ id: String) {
        guard !transcripts.isLive, let t = takes.first(where: { $0.id == id }),
              let data = Self.loadAnalysis(folder: t.folder, id: id) else { return }
        transcripts.show(id, data)
    }

    /// Rebuilds the take list from the project folder (keeping takes that are still in flight).
    private func loadDiskTakes() {
        takes.removeAll { !$0.status.isBusy }
        let fm = FileManager.default
        var found: [Take] = []
        if let dirs = try? fm.contentsOfDirectory(at: outputRoot, includingPropertiesForKeys: [.creationDateKey]) {
            for dir in dirs where dir.lastPathComponent.hasPrefix("TAKE_") {
                let id = dir.lastPathComponent
                guard !takes.contains(where: { $0.id == id }) else { continue }
                var t = Take(id: id, folder: dir)
                t.started = Self.date(fromStamp: id) ?? Self.created(dir)
                let out = dir.appendingPathComponent("\(id).mov")
                if fm.fileExists(atPath: out.path) {
                    t.status = .done
                    t.output = out
                    if let d = try? Data(contentsOf: dir.appendingPathComponent("\(id)_sync.json")),
                       let r = try? JSONDecoder().decode(SyncEngine.Report.self, from: d) { t.detail = r.summary }
                } else if fm.fileExists(atPath: dir.appendingPathComponent("\(id)_iphone.mov").path) {
                    t.status = .failed("Not synced yet. Press Re-sync.")
                } else {
                    t.status = .failed("The video wasn't copied from the iPhone. If it's still there, import it below.")
                }
                found.append(t)
            }
        }
        let imported = outputRoot.appendingPathComponent("Imported")
        if let files = try? fm.contentsOfDirectory(at: imported, includingPropertiesForKeys: [.creationDateKey]) {
            for f in files where f.pathExtension.lowercased() == "mov" {
                let id = f.deletingPathExtension().lastPathComponent
                guard !takes.contains(where: { $0.id == id }) else { continue }
                var t = Take(id: id, folder: imported)
                t.started = Self.created(f)
                t.status = .done
                t.output = f
                t.phoneFile = f.lastPathComponent
                t.detail = "Imported (iPhone audio only)"
                found.append(t)
            }
        }
        takes.append(contentsOf: found)
        takes.sort { $0.started > $1.started }
    }

    static func date(fromStamp id: String) -> Date? {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd_HHmmss"
        return f.date(from: String(id.dropFirst("TAKE_".count)))
    }

    static func created(_ url: URL) -> Date {
        (try? url.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date.distantPast
    }

    var activeTake: Take? { takes.first { $0.status.isActive } }
    var isRecording: Bool { activeTake != nil || (link.state?.isRecording ?? false) }

    // MARK: - Controls

    func toggleRecord() {
        if isRecording { stop() } else { start() }
    }

    func start() {
        guard link.status == .connected, activeTake == nil, !(link.state?.isRecording ?? false) else { return }
        let id = "TAKE_" + Self.stamp()
        var take = Take(id: id, folder: outputRoot.appendingPathComponent(id))
        do {
            try FileManager.default.createDirectory(at: take.folder, withIntermediateDirectories: true)
        } catch {
            link.lastMessage = "Can't create \(take.folder.path): \(error.localizedDescription)"
            return
        }
        if audio.isRunning {
            audio.setTap(transcripts.begin(takeID: id))
            audio.start(url: take.folder.appendingPathComponent("\(id)_audio.wav"))
        } else {
            take.detail = "No Mac audio input — recording video + iPhone mic only"
        }
        takes.insert(take, at: 0)
        updateActivity()
        link.send(.startRecording(takeId: id))

        // If the phone never confirms, don't leave the Mac recording forever.
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
            guard let self, let t = self.takes.first(where: { $0.id == id }), t.status == .starting else { return }
            self.audio.stop { _ in self.audio.applyRunning() }
            self.audio.setTap(nil)
            Task { _ = await self.transcripts.end() }
            self.update(id) { $0.status = .failed("iPhone didn't start recording") }
            self.updateActivity()
        }
    }

    func stop() {
        link.send(.stopRecording)
        if let t = activeTake, t.status == .recording {
            update(t.id) { $0.status = .finishing }
        }
    }

    func resync(_ take: Take) {
        guard take.status == .done || take.status.isFailed else { return }
        runSync(take.id)
    }

    func reveal(_ take: Take) {
        if let out = take.output, FileManager.default.fileExists(atPath: out.path) {
            NSWorkspace.shared.activateFileViewerSelecting([out])
        } else {
            NSWorkspace.shared.open(take.folder)
        }
    }

    /// Import a file that was recorded on the phone without the Mac (no external audio).
    func importPhoneFile(_ file: RemoteFile) {
        let id = (file.name as NSString).deletingPathExtension
        let folder = outputRoot.appendingPathComponent("Imported")
        var take = Take(id: id, folder: folder)
        take.status = .downloading
        take.phoneFile = file.name
        take.detail = "Importing from iPhone…"
        takes.insert(take, at: 0)
        let dest = folder.appendingPathComponent(file.name)
        link.download(file.name, to: dest) { [weak self] result in
            switch result {
            case .success(let url):
                self?.update(id) { $0.status = .done; $0.output = url; $0.detail = "Imported (iPhone audio only)" }
            case .failure(let e):
                self?.update(id) { $0.status = .failed(e.localizedDescription) }
            }
        }
    }

    // MARK: - Events from the phone

    private func handle(_ msg: ToMac) {
        switch msg {
        case let .recordingStarted(takeId, file, startHost):
            if takes.first(where: { $0.id == takeId }) == nil {
                // Recording was started from the iPhone's own button: follow along.
                var take = Take(id: takeId, folder: outputRoot.appendingPathComponent(takeId))
                try? FileManager.default.createDirectory(at: take.folder, withIntermediateDirectories: true)
                if audio.isRunning {
                    audio.setTap(transcripts.begin(takeID: takeId))
                    audio.start(url: take.folder.appendingPathComponent("\(takeId)_audio.wav"))
                }
                take.detail = "Started from iPhone"
                takes.insert(take, at: 0)
            }
            clockOffsetAtStart[takeId] = link.clockOffset
            update(takeId) {
                $0.status = .recording
                $0.phoneFile = file
                $0.phoneStartPhoneHost = startHost
            }
            updateActivity()
        case let .recordingFinished(takeId, file, size, error):
            finish(takeId: takeId, file: file, size: size, error: error)
        case .error(let e):
            link.lastMessage = e
        default:
            break
        }
    }

    /// Called when the phone reports state; recovers if a "finished" event was lost during a disconnect.
    func phoneStateChanged(_ state: PhoneState?) {
        guard let state, !state.isRecording, let t = activeTake,
              t.status == .recording || t.status == .finishing,
              state.lastFinishedTakeId == t.id else { return }
        finish(takeId: t.id, file: t.phoneFile ?? "\(t.id).mov", size: 0, error: nil)
    }

    private func finish(takeId: String, file: String, size: Int64, error: String?) {
        guard let t = takes.first(where: { $0.id == takeId }), t.status.isActive,
              finishing.insert(takeId).inserted else { return }
        update(takeId) { $0.status = .finishing }
        if !file.isEmpty { update(takeId) { $0.phoneFile = file } }
        // Keep the Mac audio rolling a moment longer than the video so the tail is covered.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self else { return }
            self.audio.stop { info in
                if let info { self.update(takeId) { $0.audio = info } }
                self.audio.setTap(nil)
                let folder = t.folder
                self.audio.applyRunning()
                if info != nil && self.transcripts.takeID == takeId {
                    let center = self.transcripts
                    self.analysis[takeId] = Task { @MainActor in
                        let data = await center.end()
                        Self.saveAnalysis(data, folder: folder, id: takeId)
                        return data
                    }
                }
                if file.isEmpty {
                    self.update(takeId) { $0.status = .failed(error ?? "Recording failed on iPhone") }
                    self.updateActivity()
                    return
                }
                if let error { self.update(takeId) { $0.detail = error } }
                self.downloadAndSync(takeId)
            }
        }
    }

    private func downloadAndSync(_ id: String) {
        guard let t = takes.first(where: { $0.id == id }), let file = t.phoneFile else { return }
        update(id) { $0.status = .downloading }
        let dest = t.folder.appendingPathComponent("\(id)_iphone.mov")
        link.download(file, to: dest) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                if self.deleteFromPhone { self.link.send(.deleteFile(name: file)) }
                self.runSync(id)
            case .failure(let e):
                self.update(id) {
                    $0.status = .failed("Download failed: \(e.localizedDescription). The file is still on the iPhone.")
                }
                self.updateActivity()
            }
        }
    }

    private func runSync(_ id: String) {
        guard let t = takes.first(where: { $0.id == id }) else { return }
        let video = t.folder.appendingPathComponent("\(id)_iphone.mov")
        let output = t.folder.appendingPathComponent("\(id).mov")
        let aligned = t.folder.appendingPathComponent("\(id)_audio_synced.wav")
        // Where in the WAV the first video frame falls, according to the USB clock sync.
        var hint: Double?
        if let ph = t.phoneStartPhoneHost, let off = clockOffsetAtStart[id] ?? link.clockOffset, let a = t.audio {
            hint = (ph - off) - a.startHost
        }
        // Fall back to the WAV on disk if the take info was lost (e.g. "Resync" on an older take).
        let wav = t.folder.appendingPathComponent("\(id)_audio.wav")
        let audioURL = t.audio?.url ?? (FileManager.default.fileExists(atPath: wav.path) ? wav : nil)
        let keep = keepScratch
        update(id) { $0.status = .syncing; $0.detail = "Syncing…" }
        updateActivity()
        Task.detached(priority: .userInitiated) {
            do {
                let report = try await SyncEngine.process(
                    videoURL: video, audioURL: audioURL, timestampOffset: hint, keepScratch: keep,
                    outputURL: output, alignedAudioURL: aligned,
                    progress: { msg in DispatchQueue.main.async { self.update(id) { $0.detail = msg } } })
                var detail = report.summary
                if let gaps = t.audio?.gapCount, gaps > 0 {
                    detail += String(format: " · ⚠︎ %d audio dropout(s) on Mac, %.2f s filled with silence",
                                     gaps, t.audio?.gapSeconds ?? 0)
                }
                if !report.warnings.isEmpty { detail += " · " + report.warnings.joined(separator: " ") }
                if let data = try? JSONEncoder().encode(report) {
                    try? data.write(to: t.folder.appendingPathComponent("\(id)_sync.json"))
                }
                // Transcript + markers, mapped from the Mac-audio timeline onto the final video.
                let pending = await MainActor.run { self.analysis[id] }
                var analysisData = await pending?.value
                if analysisData == nil { analysisData = Self.loadAnalysis(folder: t.folder, id: id) }
                if let a = analysisData, report.method != "none" {
                    let mapping = TranscriptMapping(offset: report.offsetSeconds, drift: report.driftPPM / 1e6,
                                                    videoDuration: report.videoDuration)
                    let minPause = await MainActor.run { self.transcripts.minPause }
                    do {
                        try TranscriptExport.write(data: a, takeID: id, videoName: output.lastPathComponent, folder: t.folder,
                                                   mapping: mapping, minPause: minPause)
                        let words = a.chunks.reduce(0) { $0 + $1.words.count }
                        detail += " · transcript: \(words) words, \(a.snaps.count) snap\(a.snaps.count == 1 ? "" : "s")"
                    } catch {
                        detail += " · transcript not written: \(error.localizedDescription)"
                    }
                }
                await MainActor.run {
                    self.update(id) { $0.status = .done; $0.output = output; $0.detail = detail }
                    self.updateActivity()
                }
            } catch {
                await MainActor.run {
                    self.update(id) { $0.status = .failed("Sync failed: \(error.localizedDescription). Originals are in the take folder.") }
                    self.updateActivity()
                }
            }
        }
    }

    // MARK: - Helpers

    static func saveAnalysis(_ data: TakeAnalysisData, folder: URL, id: String) {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        try? enc.encode(data).write(to: folder.appendingPathComponent("\(id)_analysis.json"))
    }

    static func loadAnalysis(folder: URL, id: String) -> TakeAnalysisData? {
        guard let d = try? Data(contentsOf: folder.appendingPathComponent("\(id)_analysis.json")) else { return nil }
        return try? JSONDecoder().decode(TakeAnalysisData.self, from: d)
    }

    private func update(_ id: String, _ body: (inout Take) -> Void) {
        guard let i = takes.firstIndex(where: { $0.id == id }) else { return }
        body(&takes[i])
    }

    /// Keep the Mac awake while anything is in flight.
    private func updateActivity() {
        let busy = takes.contains { $0.status.isActive || $0.status == .downloading || $0.status == .syncing }
        if busy, activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled],
                                                            reason: "Recording / transferring a take")
        } else if !busy, let a = activity {
            ProcessInfo.processInfo.endActivity(a)
            activity = nil
        }
    }

    static func stamp() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd_HHmmss"
        return f.string(from: Date())
    }
}

extension Take.Status {
    var isFailed: Bool { if case .failed = self { return true } else { return false } }
    /// Recording, copying or syncing: the take still needs the app.
    var isBusy: Bool { isActive || self == .downloading || self == .syncing }
    var label: String {
        switch self {
        case .starting: return "Starting…"
        case .recording: return "Recording"
        case .finishing: return "Stopping…"
        case .downloading: return "Copying from iPhone"
        case .syncing: return "Syncing"
        case .done: return "Done"
        case .failed: return "Failed"
        }
    }
}
