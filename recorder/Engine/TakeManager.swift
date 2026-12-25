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
    var expectedFPS: Int?
    var captureWarning: String?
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
    private var adoptedTakes: Set<String> = []
    private var activity: NSObjectProtocol?
    private var checkpointTimer: Timer?
    private static let analysisIO = DispatchQueue(label: "tether.analysis.io", qos: .utility)

    init(link: PhoneLink, audio: AudioRecorder, transcripts: TranscriptCenter) {
        self.link = link
        self.audio = audio
        self.transcripts = transcripts
        let d = Prefs.d
        keepScratch = d.object(forKey: "keepScratch") as? Bool ?? true
        deleteFromPhone = d.object(forKey: "deleteFromPhone") as? Bool ?? false
        link.onEvent = { [weak self] in self?.handle($0) }
        audio.onWarning = { [weak self] msg in
            guard let self else { return }
            self.link.lastMessage = msg
            if let t = self.activeTake {
                self.update(t.id) { take in
                    if !take.detail.contains(msg) {
                        take.detail = take.detail.isEmpty ? msg : "\(take.detail) · \(msg)"
                    }
                }
            }
        }
    }

    // MARK: - Projects

    /// Switches to another project's folder: lists the takes already in it and shows the latest transcript.
    /// Takes still recording, copying or syncing for the previous project carry on.
    func setProject(_ root: URL?) {
        guard root?.standardizedFileURL != projectRoot?.standardizedFileURL else { return }
        projectRoot = root
        // If an in-progress phone take was adopted before the project arrived, move its folder into this project.
        if let root {
            let targetRecordings = root.appendingPathComponent("Recordings")
            let unsortedPrefix = Self.unsorted.appendingPathComponent("Recordings").standardizedFileURL.path + "/"
            for i in takes.indices where adoptedTakes.contains(takes[i].id) && takes[i].status.isActive && !audio.isRecording {
                let old = takes[i].folder
                guard old.standardizedFileURL.path.hasPrefix(unsortedPrefix) else { continue }
                let dest = targetRecordings.appendingPathComponent(takes[i].id)
                try? FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
                takes[i].folder = dest
                if (try? FileManager.default.contentsOfDirectory(atPath: old.path))?.isEmpty == true {
                    try? FileManager.default.removeItem(at: old)
                }
            }
        }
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

    /// Mark mistake / not a mistake: live at the current moment (or `t`), or on the take whose transcript is shown,
    /// which is saved and its transcript files written again so the editing agent sees the change.
    func toggleMark(at t: Double?) {
        if transcripts.isLive {
            transcripts.toggleMark(at: t)
            if let id = transcripts.takeID, let take = takes.first(where: { $0.id == id }) {
                checkpointAnalysis(takeID: id, folder: take.folder)
            }
            return
        }
        guard let t, let id = transcripts.takeID, let take = takes.first(where: { $0.id == id }) else { return }
        transcripts.toggleMark(at: t)
        let data = transcripts.data
        Self.saveAnalysis(data, folder: take.folder, id: id)
        let folder = take.folder, output = folder.appendingPathComponent("\(id).mov"), minPause = transcripts.minPause
        guard let raw = try? Data(contentsOf: folder.appendingPathComponent("\(id)_sync.json")),
              let report = try? JSONDecoder().decode(SyncEngine.Report.self, from: raw), report.method != "none",
              FileManager.default.fileExists(atPath: output.path) else { return }   // still syncing: the export reads the saved file
        let mapping = TranscriptMapping(offset: report.offsetSeconds, drift: report.driftPPM / 1e6, videoDuration: report.videoDuration)
        do { try TranscriptExport.write(data: data, takeID: id, videoName: output.lastPathComponent, folder: folder, mapping: mapping, minPause: minPause) }
        catch { rlog("transcript for \(id) not rewritten: \(error.localizedDescription)") }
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
                SyncScratch.reap(in: dir)
                var t = Take(id: id, folder: dir)
                t.started = Self.date(fromStamp: id) ?? Self.created(dir)
                let out = dir.appendingPathComponent("\(id).mov")
                if fm.fileExists(atPath: out.path) {
                    t.status = .done
                    t.output = out
                    if let d = try? Data(contentsOf: dir.appendingPathComponent("\(id)_sync.json")),
                       let r = try? JSONDecoder().decode(SyncEngine.Report.self, from: d) {
                        t.captureWarning = r.captureWarning
                        t.detail = ([r.summary] + r.warnings).joined(separator: " · ")
                    }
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
            for f in files where f.pathExtension.lowercased() == "mov" && !f.lastPathComponent.hasSuffix("_iphone_blurred.mov") && !f.lastPathComponent.hasPrefix(".") {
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
        guard link.status == .connected, activeTake == nil, let phone = link.state,
              phone.sessionRunning, !phone.isRecording else { return }
        let id = "TAKE_" + Self.stamp()
        var take = Take(id: id, folder: outputRoot.appendingPathComponent(id))
        take.expectedFPS = phone.settings.fps
        guard !takes.contains(where: { $0.id == id }), !FileManager.default.fileExists(atPath: take.folder.path) else {
            link.lastMessage = "Take already exists. Try again in a second."
            return
        }
        do {
            try FileManager.default.createDirectory(at: take.folder, withIntermediateDirectories: true)
        } catch {
            link.lastMessage = "Can't create \(take.folder.path): \(error.localizedDescription)"
            return
        }
        if audio.isRunning {
            audio.setTap(transcripts.begin(takeID: id))
            audio.start(url: take.folder.appendingPathComponent("\(id)_audio.caf"))
            startCheckpointTimer()
        } else {
            take.detail = "No Mac audio input — recording video + iPhone mic only"
        }
        takes.insert(take, at: 0)
        updateActivity()
        link.send(.startRecording(takeId: id))

        // If the phone never confirms, don't leave the Mac recording forever.
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
            guard let self, let t = self.takes.first(where: { $0.id == id }), t.status == .starting else { return }
            self.stopCheckpointTimer()
            self.audio.stop { _ in self.audio.applyRunning() }
            self.audio.setTap(nil)
            if self.transcripts.takeID == id { _ = self.transcripts.finishTake() }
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

    /// Ends the active take on the Mac side without the iPhone's confirmation (it never came, e.g. the link is
    /// gone): closes the audio file and saves the transcript, so everything the Mac recorded is kept. The video
    /// stays on the iPhone (import it from there).
    func abandonActive(reason: String) {
        guard let t = activeTake, finishing.insert(t.id).inserted else { return }
        stopCheckpointTimer()
        let id = t.id, folder = t.folder
        update(id) { $0.status = .finishing }
        audio.stop { info in
            if let info { self.update(id) { $0.audio = info } }
            self.audio.setTap(nil)
            // Always end the live transcript (with no audio it stayed "live" for good, and no take's transcript
            // could be shown until a restart); only a take with audio has one to save.
            if self.transcripts.takeID == id && (info != nil || self.transcripts.isLive) {
                let finished = self.transcripts.finishTake()
                let hasAudio = info != nil
                self.analysis[id] = Task { @MainActor in
                    let data = await finished.value
                    guard hasAudio else { return data }
                    Self.saveAnalysis(data, folder: folder, id: id)
                    return await self.repairTranscript(data, folder: folder, id: id)
                }
            }
            self.update(id) { $0.status = .failed("\(reason). The video is still on the iPhone.") }
            self.updateActivity()
        }
    }

    /// Waits for transcripts still being saved (so exiting right after doesn't lose them).
    func flushAnalyses() async {
        for t in analysis.values { _ = await t.value }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            Self.analysisIO.async { c.resume() }
        }
    }

    func resync(_ take: Take) {
        guard take.status == .done || take.status.isFailed else { return }
        runSync(take.id)
    }

    func reveal(_ take: Take) {
        // The app sets this for automated runs (app/desktop/src/opener.rs): they open nothing.
        if ProcessInfo.processInfo.environment["WD_E2E"] == "1" { return rlog("automated run, not opening: \(take.folder.path)") }
        if let out = take.output, FileManager.default.fileExists(atPath: out.path) {
            NSWorkspace.shared.activateFileViewerSelecting([out])
        } else {
            NSWorkspace.shared.open(take.folder)
        }
    }

    /// Reuse a failed take's Mac audio and marks. New imports follow the same
    /// path as direct recordings so the editor can discover them after restart.
    func importPhoneFile(_ file: RemoteFile) {
        let id = (file.name as NSString).deletingPathExtension
        guard id.hasPrefix("TAKE_"), file.name == "\(id).mov", !id.contains("/"), file.size > 0 else {
            link.lastMessage = "Invalid or empty iPhone recording."
            return
        }
        let folder = outputRoot.appendingPathComponent(id)
        if let prior = takes.first(where: { $0.id == id }) {
            guard isInProject(prior), prior.status.isFailed,
                  prior.folder.standardizedFileURL.path == folder.standardizedFileURL.path else {
                link.lastMessage = "This take is already in the list. Check its status in Takes."
                return
            }
        } else {
            takes.insert(Take(id: id, folder: folder), at: 0)
        }
        if FileManager.default.fileExists(atPath: folder.appendingPathComponent("\(id)_iphone.mov").path) {
            runSync(id)
            return
        }
        update(id) { $0.phoneFile = file.name; $0.detail = "Importing from iPhone…" }
        downloadAndSync(id, expectedSize: file.size, allowRemoval: false)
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
                    audio.start(url: take.folder.appendingPathComponent("\(takeId)_audio.caf"))
                    startCheckpointTimer()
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

    /// Called when the phone reports state: adopts an in-progress phone take after an engine restart,
    /// and recovers if a "finished" event was lost during a disconnect.
    func phoneStateChanged(_ state: PhoneState?) {
        guard let state else { return }
        if state.isRecording, let id = state.recordingTakeId, !id.isEmpty {
            adoptIfNeeded(takeId: id)
            return
        }
        guard !state.isRecording, let t = activeTake,
              t.status == .recording || t.status == .finishing,
              state.lastFinishedTakeId == t.id else { return }
        finish(takeId: t.id, file: t.phoneFile ?? "\(t.id).mov", size: 0, error: nil)
    }

    /// Adopts a recording already rolling on the iPhone (e.g. after the Mac engine restarted mid-take)
    /// so stop → download → sync still run normally.
    private func adoptIfNeeded(takeId id: String) {
        let note = "Reconnected to recording in progress (Mac audio may be missing)"
        if let i = takes.firstIndex(where: { $0.id == id }) {
            guard !takes[i].status.isBusy && takes[i].status != .done else { return }
            adoptedTakes.insert(id)
            takes[i].status = .recording
            takes[i].phoneFile = takes[i].phoneFile ?? "\(id).mov"
            takes[i].detail = note
            updateActivity()
            return
        }
        adoptedTakes.insert(id)
        let folder = outputRoot.appendingPathComponent(id)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var take = Take(id: id, folder: folder)
        take.started = Self.date(fromStamp: id) ?? Date()
        take.status = .recording
        take.phoneFile = "\(id).mov"
        take.detail = note
        takes.insert(take, at: 0)
        updateActivity()
    }

    private func finish(takeId: String, file: String, size: Int64, error: String?) {
        guard let t = takes.first(where: { $0.id == takeId }), t.status.isActive,
              finishing.insert(takeId).inserted else { return }
        stopCheckpointTimer()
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
                // Always end the live transcript (with no audio it stayed "live" for good, and no take's transcript
                // could be shown until a restart); only a take with audio has one to save.
                if self.transcripts.takeID == takeId && (info != nil || self.transcripts.isLive) {
                    let finished = self.transcripts.finishTake()
                    let hasAudio = info != nil
                    self.analysis[takeId] = Task { @MainActor in
                        let data = await finished.value
                        guard hasAudio else { return data }
                        Self.saveAnalysis(data, folder: folder, id: takeId)
                        return await self.repairTranscript(data, folder: folder, id: takeId)
                    }
                }
                if file.isEmpty {
                    self.update(takeId) { $0.status = .failed(error ?? "Recording failed on iPhone") }
                    self.updateActivity()
                    return
                }
                if let error { self.update(takeId) { $0.detail = error; $0.captureWarning = error } }
                self.downloadAndSync(takeId, expectedSize: size > 0 ? size : nil, allowRemoval: size > 0 && error == nil)
            }
        }
    }

    private func downloadAndSync(_ id: String, expectedSize: Int64?, allowRemoval: Bool) {
        guard let t = takes.first(where: { $0.id == id }), let file = t.phoneFile else { return }
        update(id) { $0.status = .downloading }
        updateActivity()
        let dest = t.folder.appendingPathComponent("\(id)_iphone.mov")
        link.download(file, to: dest, expectedSize: expectedSize) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                self.runSync(id, removeAfterVerification: allowRemoval && self.deleteFromPhone ? file : nil)
            case .failure(let e):
                self.update(id) {
                    $0.status = .failed("Download failed: \(e.localizedDescription). The file is still on the iPhone.")
                }
                self.updateActivity()
            }
        }
    }

    private func runSync(_ id: String, removeAfterVerification: String? = nil) {
        guard let t = takes.first(where: { $0.id == id }) else { return }
        let video = t.folder.appendingPathComponent("\(id)_iphone.mov")
        let output = t.folder.appendingPathComponent("\(id).mov")
        // Where in the audio file the first video frame falls, according to the USB clock sync.
        var hint: Double?
        if let ph = t.phoneStartPhoneHost, let off = clockOffsetAtStart[id] ?? link.clockOffset, let a = t.audio {
            hint = (ph - off) - a.startHost
        }
        // Fall back to the audio on disk if the take info was lost (e.g. "Resync" or restart mid-take).
        let caf = t.folder.appendingPathComponent("\(id)_audio.caf")
        let wav = t.folder.appendingPathComponent("\(id)_audio.wav")
        let diskAudio = FileManager.default.fileExists(atPath: caf.path) ? caf
                      : (FileManager.default.fileExists(atPath: wav.path) ? wav : nil)
        let audioURL = t.audio?.url ?? diskAudio
        let adopted = adoptedTakes.contains(id)
        let keep = keepScratch
        update(id) { $0.status = .syncing; $0.detail = "Syncing…" }
        updateActivity()
        Task.detached(priority: .userInitiated) {
            do {
                let scratch = try SyncScratch(in: t.folder)
                defer { scratch.remove() }
                let staged = scratch.url.appendingPathComponent("synced.mov")
                let aligned = scratch.url.appendingPathComponent("aligned.caf")
                let cadence = try? await SyncEngine.cadence(video, expectedFPS: t.expectedFPS)
                let cadenceWarning = cadence == nil ? "⚠︎ Frame timing could not be verified" : cadence?.warning
                // Cinematic takes: render the background blur first; sync then works on the rendered file.
                // This never fails the take: without a render it syncs the sharp original.
                let cine = await Self.renderCinematicIfNeeded(video, folder: scratch.url, id: id) { msg in
                    DispatchQueue.main.async { self.update(id) { $0.detail = [cadenceWarning, msg].compactMap { $0 }.joined(separator: " · ") } }
                }
                var report = try await SyncEngine.process(
                    videoURL: cine.url ?? video, audioURL: audioURL, timestampOffset: hint, keepScratch: keep,
                    outputURL: staged, alignedAudioURL: aligned,
                    progress: { msg in DispatchQueue.main.async { self.update(id) { $0.detail = msg } } })
                try Task.checkCancellation()
                try SyncEngine.publish(staged, to: output)
                report.cadence = cadence
                report.captureWarning = t.captureWarning
                if let warning = t.captureWarning { report.warnings.append(warning) }
                if cine.url == nil, let note = cine.note { report.warnings.append(note) }
                if let cadenceWarning { report.warnings.insert(cadenceWarning, at: 0) }
                var detail = report.summary
                if cine.url != nil, let note = cine.note { detail += " · " + note }
                if adopted && audioURL == nil {
                    detail += " · reconnected mid-take (Mac audio missing)"
                }
                if let gaps = t.audio?.gapCount, gaps > 0 {
                    report.warnings.append(String(format: "⚠︎ %d audio dropout(s) on Mac, %.2f s filled with silence",
                                     gaps, t.audio?.gapSeconds ?? 0))
                }
                if let errs = t.audio?.writeErrors, errs > 0 {
                    report.warnings.append("⚠︎ \(errs) Mac audio write error(s)")
                }
                // Transcript + markers, mapped from the Mac-audio timeline onto the final video.
                // The saved file wins: marks changed by hand after the take ended are saved there.
                let pending = await MainActor.run { self.analysis[id] }
                let fromRecording = await pending?.value
                var analysisData = Self.loadAnalysis(folder: t.folder, id: id) ?? fromRecording
                if let a = analysisData, a.needsTranscriptRepair {
                    // A take from before the safety net (or one whose repair failed): try again on Re-sync.
                    analysisData = await self.repairTranscript(a, folder: t.folder, id: id)
                }
                if let a = analysisData, report.method != "none" {
                    let mapping = TranscriptMapping(offset: report.offsetSeconds, drift: report.driftPPM / 1e6,
                                                    videoDuration: report.videoDuration)
                    let minPause = await MainActor.run { self.transcripts.minPause }
                    do {
                        try TranscriptExport.write(data: a, takeID: id, videoName: output.lastPathComponent, folder: t.folder,
                                                   mapping: mapping, minPause: minPause)
                        let words = a.chunks.reduce(0) { $0 + $1.words.count }
                        let marks = a.effectiveSnaps.count
                        detail += " · transcript: \(words) words, \(marks) mistake\(marks == 1 ? "" : "s") marked"
                    } catch {
                        report.warnings.append("Transcript not written: \(error.localizedDescription)")
                    }
                }
                if let failure = analysisData?.transcriptionError { report.warnings.append(failure) }
                do {
                    try JSONEncoder().encode(report).write(to: t.folder.appendingPathComponent("\(id)_sync.json"), options: .atomic)
                } catch {
                    report.warnings.append("Could not save sync report: \(error.localizedDescription)")
                }
                if !report.warnings.isEmpty { detail += " · " + report.warnings.joined(separator: " ") }
                let doneDetail = detail
                let verified = cadence?.gaps == 0 && report.warnings.isEmpty
                await MainActor.run {
                    if let file = removeAfterVerification, verified, self.deleteFromPhone, FileManager.default.fileExists(atPath: output.path) {
                        self.link.send(.deleteFile(name: file))
                    }
                    self.update(id) { $0.status = .done; $0.output = output; $0.detail = doneDetail }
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

    struct CinematicResult {
        /// The rendered file, nil for a normal take or when rendering didn't work out.
        var url: URL?
        /// For the take's detail line.
        var note: String?
    }

    /// For a Cinematic-mode file, renders the blur into `<id>_iphone_blurred.mov` in job scratch.
    /// Never throws and never blocks the take: on any problem it says so and the caller uses the sharp original,
    /// which always stays in the take folder with its depth data. A render that took the recorder down (a marker
    /// file is left behind) is skipped once, so a bad file can't crash-loop the sync; Re-sync tries again.
    static func renderCinematicIfNeeded(_ source: URL, folder: URL, id: String,
                                        progress: @escaping @Sendable (String) -> Void) async -> CinematicResult {
        guard await CinematicBake.isCinematic(source) else { return CinematicResult() }
        let fm = FileManager.default
        let out = folder.appendingPathComponent("\(id)_iphone_blurred.mov")
        let marker = source.deletingLastPathComponent().appendingPathComponent(".\(id).cinematic-rendering")
        if fm.fileExists(atPath: marker.path) {
            try? fm.removeItem(at: marker)
            return CinematicResult(note: "⚠︎ Cinematic blur skipped (the last render attempt stopped the recorder); synced sharp, Re-sync to try again")
        }
        fm.createFile(atPath: marker.path, contents: Data())
        defer { try? fm.removeItem(at: marker) }
        final class Last: @unchecked Sendable { var pct = -1 }
        let last = Last()
        progress("Rendering Cinematic blur…")
        do {
            try await CinematicBake.ensureRendered(source: source, rendered: out) { f in
                let pct = Int(f * 100)
                guard pct != last.pct else { return }
                last.pct = pct
                progress("Rendering Cinematic blur… \(pct)%")
            }
            return CinematicResult(url: out, note: "Cinematic blur rendered")
        } catch {
            rlog("cinematic render failed for \(id): \(error.localizedDescription)")
            return CinematicResult(note: "⚠︎ Cinematic blur failed (\(error.localizedDescription)); synced sharp, Re-sync to try again")
        }
    }

    private func startCheckpointTimer() {
        stopCheckpointTimer()
        checkpointTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            guard let self, self.transcripts.isLive,
                  let id = self.transcripts.takeID,
                  let take = self.takes.first(where: { $0.id == id }) else {
                self?.stopCheckpointTimer()
                return
            }
            self.checkpointAnalysis(takeID: id, folder: take.folder)
        }
    }

    private func stopCheckpointTimer() {
        checkpointTimer?.invalidate()
        checkpointTimer = nil
    }

    /// Periodic / post-mark atomic checkpoint while recording so an engine crash keeps live transcript and marks.
    private func checkpointAnalysis(takeID: String, folder: URL) {
        var snap = transcripts.data
        snap.duration = max(snap.duration, transcripts.position)
        Self.analysisIO.async { Self.writeAnalysisAtomic(snap, folder: folder, id: takeID) }
    }

    private static func writeAnalysisAtomic(_ data: TakeAnalysisData, folder: URL, id: String) {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        try? enc.encode(data).write(to: folder.appendingPathComponent("\(id)_analysis.json"), options: .atomic)
    }

    /// The safety net for live transcription: if it went wrong during the take, transcribe the saved Mac audio
    /// file instead (seconds, on the same timeline). Keeps marks made meanwhile; never throws, never hangs.
    @MainActor
    func repairTranscript(_ data: TakeAnalysisData, folder: URL, id: String) async -> TakeAnalysisData {
        guard data.needsTranscriptRepair else { return data }
        let audio = folder.appendingPathComponent("\(id)_audio.caf")
        guard FileManager.default.fileExists(atPath: audio.path) else { return data }
        let lang = data.language.isEmpty ? transcripts.languageID : data.language
        let limit = Duration.seconds(max(120, data.duration * 2))
        let result: Result<LiveTranscriber.FileResult, Error>
        do { result = .success(try await LiveTranscriber.transcribeFile(audio, locale: Locale(identifier: lang), limit: limit)) }
        catch { result = .failure(error) }
        // Marks may have changed while this ran: build on what's shown/saved now, replace only the words.
        var latest = (transcripts.takeID == id && !transcripts.isLive) ? transcripts.data
            : (Self.loadAnalysis(folder: folder, id: id) ?? data)
        switch result {
        case .success(let r):
            rlog("transcript: \(id) re-transcribed from the audio file (\(r.chunks.count) segments; live: \(data.transcriptionError ?? "no words"))")
            latest.chunks = r.chunks
            latest.engine = r.engine.rawValue
            latest.language = r.locale.identifier
            latest.transcriptionError = nil
        case .failure(let e):
            rlog("transcript: \(id) re-transcribing the audio file failed: \(e.localizedDescription)")
            let live = latest.transcriptionError ?? "Live transcription heard no words."
            latest.transcriptionError = "\(live) Transcribing the saved audio failed too (\(e.localizedDescription)); Re-sync to try again."
        }
        Self.saveAnalysis(latest, folder: folder, id: id)
        if transcripts.takeID == id && !transcripts.isLive { transcripts.show(id, latest) }
        return latest
    }

    static func saveAnalysis(_ data: TakeAnalysisData, folder: URL, id: String) {
        // Serialized on analysisIO so the final save always runs after any queued live checkpoint.
        analysisIO.sync { writeAnalysisAtomic(data, folder: folder, id: id) }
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

// Keep the bake, aligned audio and partial mux on the take volume for atomic publication.
// A hard crash bypasses defer. Only reap our own directories whose process has exited.
struct SyncScratch {
    let url: URL

    init(in folder: URL) throws {
        url = folder.appendingPathComponent(".desk-sync-\(getpid())-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
    }

    func remove() {
        do { try FileManager.default.removeItem(at: url) }
        catch { rlog("Sync scratch cleanup failed: \(error)") }
    }

    static func reap(in folder: URL) {
        let fm = FileManager.default
        for item in (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] {
            let name = item.lastPathComponent
            let prefix = ".desk-sync-"
            let parts = name.dropFirst(prefix.count).split(separator: "-", maxSplits: 1)
            guard name.hasPrefix(prefix), parts.count == 2,
                  let pid = Int32(parts[0]), pid > 0, UUID(uuidString: String(parts[1])) != nil,
                  kill(pid, 0) == -1, errno == ESRCH,
                  let info = try? item.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                  info.isDirectory == true, info.isSymbolicLink == false else { continue }
            do { try fm.removeItem(at: item) }
            catch { rlog("Abandoned sync cleanup failed: \(error)") }
        }
    }
}
