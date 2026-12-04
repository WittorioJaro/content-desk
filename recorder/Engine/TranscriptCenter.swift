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
    @Published private(set) var data = TakeAnalysisData()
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
    private var transcriberFailed = false
    private var lastPublish = 0.0
    private var publishedSnaps = 0

    init() {
        enabled = d.object(forKey: "transcribe") as? Bool ?? true
        languageID = d.string(forKey: "transcriptLanguage") ?? "en-US"
        minPause = d.object(forKey: "minPause") as? Double ?? 1.0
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
        self.takeID = takeID
        isLive = true
        data = TakeAnalysisData()
        data.language = locale.identifier
        volatileText = ""
        openSpeechStart = nil
        position = 0
        silence = 0
        queue.async {
            self.detector = nil
            self.transcriber = nil
            self.backlog = []
            self.transcriberFailed = !transcribe
            self.publishedSnaps = 0
            self.lastPublish = 0
        }
        if transcribe {
            Task {
                do {
                    let t = try await LiveTranscriber.start(locale: locale)
                    t.onFinal = { [weak self] c in DispatchQueue.main.async { self?.data.chunks.append(c) } }
                    t.onVolatile = { [weak self] s in DispatchQueue.main.async { self?.volatileText = s } }
                    t.onError = { [weak self] e in DispatchQueue.main.async { self?.data.transcriptionError = e } }
                    await MainActor.run { self.data.engine = t.engine.rawValue; self.data.language = t.locale.identifier }
                    self.queue.async {
                        // Catch up on audio recorded while the model was loading.
                        for (m, f, r) in self.backlog { t.append(m, startFrame: f, sampleRate: r) }
                        self.backlog = []
                        self.transcriber = t
                    }
                } catch {
                    await MainActor.run { self.data.transcriptionError = error.localizedDescription }
                    self.queue.async { self.transcriberFailed = true; self.backlog = [] }
                }
            }
        }
        return { [weak self] mono, frame, rate in
            self?.queue.async { self?.ingest(mono, frame, rate) }
        }
    }

    private func ingest(_ mono: [Float], _ frame: Int64, _ rate: Double) {
        if detector == nil { detector = SoundEventDetector(sampleRate: rate, snapSensitivity: snapSensitivitySnapshot()) }
        detector?.process(mono)
        if let t = transcriber { t.append(mono, startFrame: frame, sampleRate: rate) }
        else if !transcriberFailed { backlog.append((mono, frame, rate)) }

        let pos = Double(frame + Int64(mono.count)) / rate
        if pos - lastPublish >= 0.2, let det = detector {
            lastPublish = pos
            let speech = det.speech, snaps = det.snaps, open = det.openSpeechStart, sil = det.currentSilence
            let newSnap = snaps.count > publishedSnaps
            publishedSnaps = snaps.count
            DispatchQueue.main.async {
                self.data.speech = speech
                self.data.snaps = snaps
                self.openSpeechStart = open
                self.position = pos
                self.silence = sil
                if newSnap { self.lastSnapAt = Date() }
            }
        }
    }

    private func snapSensitivitySnapshot() -> Double {
        // read on the analysis queue; value is only written from main, so a slightly stale read is fine
        Prefs.d.object(forKey: "snapSensitivity") as? Double ?? 0.5
    }

    /// Stops analysis (after the recorder has stopped feeding the tap) and returns the take's data.
    func end() async -> TakeAnalysisData {
        let (det, trans): (SoundEventDetector?, LiveTranscriber?) = await withCheckedContinuation { c in
            queue.async {
                self.detector?.finish()
                let r = (self.detector, self.transcriber)
                self.transcriber = nil
                self.detector = nil
                self.backlog = []
                c.resume(returning: r)
            }
        }
        if let trans { await trans.finish() }
        // Let the main-thread result callbacks land.
        try? await Task.sleep(for: .milliseconds(150))
        return await MainActor.run {
            if let det {
                self.data.speech = det.speech
                self.data.snaps = det.snaps
                self.data.duration = det.processedSeconds
            }
            self.openSpeechStart = nil
            self.volatileText = ""
            self.isLive = false
            return self.data
        }
    }

    /// Nothing to show (a project without takes yet).
    func clear() {
        guard !isLive else { return }
        takeID = nil
        data = TakeAnalysisData()
        position = 0
    }

    /// Show a finished take's transcript (e.g. after Re-sync) in the live panel.
    func show(_ takeID: String, _ data: TakeAnalysisData) {
        self.takeID = takeID
        self.data = data
        isLive = false
        position = data.duration
    }
}
