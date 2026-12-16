import Foundation
import Combine

/// Live transcript + pause / finger-snap markers for the take being recorded, and the settings for them.
/// Analysis runs on exactly the audio that goes into the take's WAV, so every timestamp lines up with it.
final class TranscriptCenter: ObservableObject {
    // Settings
    @Published var enabled: Bool { didSet { d.set(enabled, forKey: "transcribe") } }
    @Published var languageID: String { didSet { d.set(languageID, forKey: "transcriptLanguage"); prepareModel() } }
    @Published var minPause: Double { didSet { d.set(minPause, forKey: "minPause") } }
    @Published var snapSensitivity: Double {
        didSet { d.set(snapSensitivity, forKey: "snapSensitivity"); let s = snapSensitivity; queue.async { self.detector?.snapSensitivity = s } }
    }
    @Published private(set) var languages: [Locale] = []
    @Published private(set) var modelStatus = ""

    // Live state (main thread)
    @Published private(set) var takeID: String?
    @Published private(set) var isLive = false
    // A speech recognizer can finalize words after another take has started.
    // Its callbacks keep their own analysis and cannot mutate the next take.
    private final class Session {
        var data = TakeAnalysisData()
    }
    private var current = Session()
    private(set) var data: TakeAnalysisData {
        get { current.data }
        set { objectWillChange.send(); current.data = newValue }
    }
    private func edit(_ session: Session, _ body: (inout TakeAnalysisData) -> Void) {
        if current === session { objectWillChange.send() }
        body(&session.data)
    }
    @Published private(set) var volatileText = ""
    @Published private(set) var openSpeechStart: Double?
    @Published private(set) var position: Double = 0
    @Published private(set) var silence: Double = 0
    @Published private(set) var lastSnapAt: Date?

    var segments: [TranscriptSegment] {
        Segmenter.segments(data, openSpeechStart: openSpeechStart, now: position, minPause: minPause)
    }

    private let d = Prefs.d
    private let queue = DispatchQueue(label: "tether.transcript", qos: .userInitiated)
    // queue state
    private var detector: SoundEventDetector?
    private var transcriber: LiveTranscriber?
    private var backlog: [([Float], Int64, Double)] = []
    private var backlogSamples = 0
    private var backlogDegraded = false
    private var sessionToken = 0
    private var transcriberFailed = false
    private var lastPublish = 0.0
    private var publishedSnaps = 0
    /// Cap pre-load backlog (~30 s at 48 kHz ≈ 5.7 MB) so a slow/stalled model load can't grow memory unboundedly.
    private static let maxBacklogSamples = 48_000 * 30
    static let defaultMinPause = 3.0
    static let minPauseRange = 0.4...8.0

    init() {
        enabled = d.object(forKey: "transcribe") as? Bool ?? true
        languageID = d.string(forKey: "transcriptLanguage") ?? "en-US"
        // Pauses for emphasis run 1–2 s: splitting there made one thought into several segments. 3 s by default
        // (once moved up from the old 1 s default, for settings saved before).
        if !d.bool(forKey: "minPause3"), let old = d.object(forKey: "minPause") as? Double, old < Self.defaultMinPause {
            d.set(Self.defaultMinPause, forKey: "minPause")
        }
        d.set(true, forKey: "minPause3")
        minPause = d.object(forKey: "minPause") as? Double ?? Self.defaultMinPause
        snapSensitivity = d.object(forKey: "snapSensitivity") as? Double ?? 0.5
        Task {
            let langs = await LiveTranscriber.allLanguages()
            await MainActor.run { self.languages = langs }
        }
        prepareModel()
    }

    private func prepareModel() {
        guard enabled else { return }
        let locale = Locale(identifier: languageID)
        modelStatus = "Checking speech model…"
        Task {
            let state = await LiveTranscriber.prepareModel(for: locale) { p in
                DispatchQueue.main.async { self.modelStatus = String(format: "Downloading speech model… %.0f%%", p * 100) }
            }
            await MainActor.run {
                guard self.languageID == locale.identifier else { return }
                switch state {
                case .ready: self.modelStatus = "On-device model ready"
                case .unsupported: self.modelStatus = "This language isn't supported for transcription"
                case .downloading(let p): self.modelStatus = String(format: "Downloading… %.0f%%", p * 100)
                case .failed(let e): self.modelStatus = "Model unavailable: \(e)"
                }
            }
        }
    }

    // MARK: - Take lifecycle

    /// Starts analysing a take. Returns the tap to install on the audio recorder.
    func begin(takeID: String) -> AudioRecorder.Tap {
        let transcribe = enabled
        let locale = Locale(identifier: languageID)
        let session = Session()
        current = session
        self.takeID = takeID
        isLive = true
        data = TakeAnalysisData()
        data.language = locale.identifier
        volatileText = ""
        openSpeechStart = nil
        position = 0
        silence = 0
        let token = queue.sync { () -> Int in
            self.sessionToken += 1
            self.detector = nil
            self.transcriber = nil
            self.backlog = []
            self.backlogSamples = 0
            self.backlogDegraded = false
            self.transcriberFailed = !transcribe
            self.publishedSnaps = 0
            self.lastPublish = 0
            return self.sessionToken
        }
        if transcribe {
            Task {
                do {
                    let t = try await LiveTranscriber.start(locale: locale)
                    t.onFinal = { [weak self] c in DispatchQueue.main.async { self?.edit(session) { $0.chunks.append(c) } } }
                    t.onVolatile = { [weak self] s in DispatchQueue.main.async { if self?.current === session { self?.volatileText = s } } }
                    t.onError = { [weak self] e in DispatchQueue.main.async { self?.edit(session) { $0.transcriptionError = e } } }
                    let attached: Bool = await withCheckedContinuation { cont in
                        self.queue.async {
                            guard self.sessionToken == token else { cont.resume(returning: false); return }
                            // Catch up on audio recorded while the model was loading.
                            for (m, f, r) in self.backlog { t.append(m, startFrame: f, sampleRate: r) }
                            self.backlog = []
                            self.backlogSamples = 0
                            self.transcriber = t
                            cont.resume(returning: true)
                        }
                    }
                    if attached {
                        await MainActor.run { self.edit(session) { $0.engine = t.engine.rawValue; $0.language = t.locale.identifier } }
                    } else {
                        await t.cancel()
                    }
                } catch {
                    let stillCurrent: Bool = await withCheckedContinuation { cont in
                        self.queue.async {
                            guard self.sessionToken == token else { cont.resume(returning: false); return }
                            self.transcriberFailed = true
                            self.backlog = []
                            self.backlogSamples = 0
                            cont.resume(returning: true)
                        }
                    }
                    if stillCurrent {
                        await MainActor.run { self.edit(session) { $0.transcriptionError = error.localizedDescription } }
                    }
                }
            }
        }
        return { [weak self] mono, frame, rate in
            self?.queue.async { [weak self] in
                guard let self, self.sessionToken == token else { return }
                self.ingest(mono, frame, rate, session)
            }
        }
    }

    private func ingest(_ mono: [Float], _ frame: Int64, _ rate: Double, _ session: Session) {
        guard rate.isFinite, rate > 0 else { return }
        if detector == nil { detector = SoundEventDetector(sampleRate: rate, snapSensitivity: snapSensitivitySnapshot()) }
        detector?.process(mono)
        if let t = transcriber {
            t.append(mono, startFrame: frame, sampleRate: rate)
        } else if !transcriberFailed {
            backlog.append((mono, frame, rate))
            backlogSamples += mono.count
            var dropped = false
            while backlogSamples > Self.maxBacklogSamples && backlog.count > 1 {
                let old = backlog.removeFirst()
                backlogSamples -= old.0.count
                dropped = true
            }
            if dropped && !backlogDegraded {
                backlogDegraded = true
                DispatchQueue.main.async {
                    if self.current === session && self.data.transcriptionError == nil {
                        self.data.transcriptionError = "Live transcription delayed while loading; earliest audio was skipped (recording unaffected)."
                    }
                }
            }
        }

        let pos = Double(frame + Int64(mono.count)) / rate
        if pos - lastPublish >= 0.2, let det = detector {
            lastPublish = pos
            let speech = det.speech, snaps = det.snaps, open = det.openSpeechStart, sil = det.currentSilence
            let newSnap = snaps.count > publishedSnaps
            publishedSnaps = snaps.count
            DispatchQueue.main.async {
                guard self.current === session else { return }
                self.data.speech = speech
                self.data.snaps = snaps
                self.openSpeechStart = open
                self.position = pos
                self.silence = self.data.livePause(at: pos, detectedSilence: sil)
                if newSnap { self.lastSnapAt = Date() }
            }
        }
    }

    private func snapSensitivitySnapshot() -> Double {
        // read on the analysis queue; value is only written from main, so a slightly stale read is fine
        Prefs.d.object(forKey: "snapSensitivity") as? Double ?? 0.5
    }

    /// Detach the tap synchronously before the next start can reuse the analysis queue.
    /// Recognition finishes independently and returns the old session's data.
    func finishTake() -> Task<TakeAnalysisData, Never> {
        let session = current
        let (det, trans) = queue.sync {
            sessionToken += 1
            detector?.finish()
            let pair = (detector, transcriber)
            transcriber = nil
            detector = nil
            backlog = []
            backlogSamples = 0
            backlogDegraded = false
            return pair
        }
        return Task { @MainActor in
            if let trans { await trans.finish() }
            // Let the final result callbacks land.
            try? await Task.sleep(for: .milliseconds(150))
            if let det {
                self.edit(session) {
                    $0.speech = det.speech
                    $0.snaps = det.snaps
                    $0.duration = det.processedSeconds
                }
            }
            if self.current === session {
                self.openSpeechStart = nil
                self.volatileText = ""
                self.isLive = false
            }
            return session.data
        }
    }

    /// Marks a mistake at WAV time `t` (live: now, when nil), or removes the mark that's there. True if one was added.
    @discardableResult
    func toggleMark(at t: Double?) -> Bool {
        guard let at = t ?? (isLive ? position : nil) else { return false }
        let before = data.effectiveSnaps.count
        data.toggleMark(at: at)
        let added = data.effectiveSnaps.count > before
        if added && isLive { lastSnapAt = Date() }
        return added
    }

    /// Nothing to show (a project without takes yet).
    func clear() {
        guard !isLive else { return }
        takeID = nil
        current = Session()
        position = 0
    }

    /// Show a finished take's transcript (e.g. after Re-sync) in the live panel.
    func show(_ takeID: String, _ data: TakeAnalysisData) {
        current = Session()
        self.takeID = takeID
        self.data = data
        isLive = false
        position = data.duration
    }
}
