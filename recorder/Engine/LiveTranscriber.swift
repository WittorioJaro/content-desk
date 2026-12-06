import Foundation
import AVFoundation
import Speech

/// On-device live transcription (macOS 26 SpeechAnalyzer). Uses SpeechTranscriber (long-form model) when the
/// language supports it, otherwise DictationTranscriber (covers more languages, e.g. Polish).
/// Audio arrives on the recorder's queue on the WAV timeline; results come back with WAV-timeline times.
final class LiveTranscriber: @unchecked Sendable {
    enum Engine: String { case transcriber = "SpeechTranscriber", dictation = "DictationTranscriber" }

    /// Finalized chunk, or the current volatile (still changing) text.
    var onFinal: ((RecognizedChunk) -> Void)?
    var onVolatile: ((String) -> Void)?
    var onError: ((String) -> Void)?

    let engine: Engine
    let locale: Locale

    private let module: any SpeechModule
    private let analyzer: SpeechAnalyzer
    private let format: AVAudioFormat
    private let continuation: AsyncStream<AnalyzerInput>.Continuation
    private let stream: AsyncStream<AnalyzerInput>
    private var converter: AVAudioConverter?
    private var inputFormat: AVAudioFormat?
    private var resultsTask: Task<Void, Never>?
    private var sentFirst = false
    private var droppedStreak = 0
    private var degraded = false
    private let lock = NSLock()
    private var finished = false

    /// Cap queued buffers so a stalled SpeechAnalyzer can never grow memory unboundedly.
    private static let maxBufferedInputs = 256

    private init(engine: Engine, locale: Locale, module: any SpeechModule, format: AVAudioFormat) {
        self.engine = engine
        self.locale = locale
        self.module = module
        self.format = format
        analyzer = SpeechAnalyzer(modules: [module], options: .init(priority: .userInitiated, modelRetention: .processLifetime))
        (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingNewest(Self.maxBufferedInputs))
    }

    // MARK: - Languages & models

    static func pick(_ wanted: Locale) async -> (Engine, Locale)? {
        if let l = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) { return (.transcriber, l) }
        let lang = wanted.language.languageCode?.identifier
        let dict = await DictationTranscriber.supportedLocales
        if let l = dict.first(where: { $0.identifier(.bcp47) == wanted.identifier(.bcp47) })
            ?? dict.first(where: { $0.language.languageCode?.identifier == lang }) {
            return (.dictation, l)
        }
        return nil
    }

    /// Every language either engine can do, for the picker.
    static func allLanguages() async -> [Locale] {
        let a = await SpeechTranscriber.supportedLocales
        let b = await DictationTranscriber.supportedLocales
        var seen = Set<String>()
        return (a + b).filter { seen.insert($0.identifier(.bcp47)).inserted }
            .sorted { ($0.localizedString(forIdentifier: $0.identifier) ?? "") < ($1.localizedString(forIdentifier: $1.identifier) ?? "") }
    }

    private static func makeModule(_ engine: Engine, _ locale: Locale) -> any SpeechModule {
        switch engine {
        case .transcriber:
            return SpeechTranscriber(locale: locale, transcriptionOptions: [],
                                     reportingOptions: [.volatileResults, .fastResults],
                                     attributeOptions: [.audioTimeRange, .transcriptionConfidence])
        case .dictation:
            return DictationTranscriber(locale: locale, contentHints: [],
                                        transcriptionOptions: [.punctuation],
                                        reportingOptions: [.volatileResults, .frequentFinalization],
                                        attributeOptions: [.audioTimeRange, .transcriptionConfidence])
        }
    }

    enum ModelState: Equatable { case unsupported, ready, downloading(Double), failed(String) }

    /// Makes sure the on-device model for `locale` is installed; downloads it if needed.
    static func prepareModel(for wanted: Locale, progress: @escaping (Double) -> Void) async -> ModelState {
        guard let (engine, locale) = await pick(wanted) else { return .unsupported }
        let module = makeModule(engine, locale)
        do {
            _ = try? await AssetInventory.reserve(locale: locale)
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                let p = request.progress
                let obs = p.observe(\.fractionCompleted) { p, _ in progress(p.fractionCompleted) }
                try await request.downloadAndInstall()
                obs.invalidate()
            }
            return .ready
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    // MARK: - Session

    static func start(locale wanted: Locale) async throws -> LiveTranscriber {
        guard let (engine, locale) = await pick(wanted) else {
            throw NSError(domain: "Tether", code: 1, userInfo: [NSLocalizedDescriptionKey: "Transcription isn't available for \(wanted.identifier)."])
        }
        let module = makeModule(engine, locale)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
            throw NSError(domain: "Tether", code: 2, userInfo: [NSLocalizedDescriptionKey: "No audio format for the speech model."])
        }
        let t = LiveTranscriber(engine: engine, locale: locale, module: module, format: format)
        try await t.analyzer.prepareToAnalyze(in: format)
        try await t.analyzer.start(inputSequence: t.stream)
        t.listen()
        return t
    }

    private func listen() {
        resultsTask = Task { [weak self] in
            guard let self else { return }
            do {
                switch self.module {
                case let m as SpeechTranscriber:
                    for try await r in m.results { self.handle(text: r.text, range: r.range, isFinal: r.isFinal) }
                case let m as DictationTranscriber:
                    for try await r in m.results { self.handle(text: r.text, range: r.range, isFinal: r.isFinal) }
                default: break
                }
            } catch {
                self.onError?(error.localizedDescription)
            }
        }
    }

    private func handle(text: AttributedString, range: CMTimeRange, isFinal: Bool) {
        let plain = String(text.characters)
        guard isFinal else { onVolatile?(plain); return }
        var words: [TranscriptWord] = []
        for run in text.runs {
            let piece = String(text[run.range].characters)
            guard !piece.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let tr = run.audioTimeRange else { continue }
            words.append(TranscriptWord(start: tr.start.seconds, end: tr.end.seconds, text: piece,
                                        confidence: run.transcriptionConfidence))
        }
        let chunk = RecognizedChunk(start: range.start.seconds, end: range.end.seconds,
                                    text: plain.trimmingCharacters(in: .whitespacesAndNewlines), words: words)
        if !chunk.text.isEmpty { onFinal?(chunk) }
        onVolatile?("")
    }

    /// Feed mono audio positioned on the WAV timeline. Called on the analysis queue.
    func append(_ mono: [Float], startFrame: Int64, sampleRate: Double) {
        guard lock.withLock({ !finished }), !mono.isEmpty,
              sampleRate.isFinite, sampleRate > 0, format.sampleRate.isFinite, format.sampleRate > 0 else { return }
        if inputFormat?.sampleRate != sampleRate {
            inputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)
            converter = inputFormat.flatMap { AVAudioConverter(from: $0, to: format) }
        }
        guard let inputFormat, let converter else { return }
        // Feed in <= 1 s chunks so AVAudioFrameCount (UInt32) can never overflow on a long gap.
        let maxChunk = max(1, Int(min(sampleRate.rounded(), 96_000)))
        let ratio = format.sampleRate / sampleRate
        let timescale = CMTimeScale(min(max(sampleRate.rounded(), 1), Double(Int32.max)))
        var offset = 0
        while offset < mono.count {
            let count = min(maxChunk, mono.count - offset)
            let capD = Double(count) * ratio + 64
            guard capD.isFinite, capD >= 1, capD <= Double(AVAudioFrameCount.max),
                  let inBuf = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(count)),
                  let dst = inBuf.floatChannelData?[0],
                  let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(capD)) else { return }
            inBuf.frameLength = AVAudioFrameCount(count)
            mono.withUnsafeBufferPointer { src in
                guard let base = src.baseAddress else { return }
                dst.update(from: base + offset, count: count)
            }
            var given = false
            var err: NSError?
            converter.convert(to: out, error: &err) { _, status in
                if given { status.pointee = .noDataNow; return nil }
                given = true
                status.pointee = .haveData
                return inBuf
            }
            if err == nil, out.frameLength > 0 {
                // Every buffer carries its place on the audio timeline: if the bounded stream drops old buffers
                // while the analyzer lags, later words still land at the right time (the editor cuts by them).
                sentFirst = true
                let input = AnalyzerInput(buffer: out, bufferStartTime: CMTime(value: startFrame + Int64(offset), timescale: timescale))
                switch continuation.yield(input) {
                case .enqueued(let remaining) where remaining == 0:
                    droppedStreak += 1
                    if droppedStreak == 50, !degraded {
                        degraded = true
                        onError?("Live transcription fell behind; some audio was skipped (recording unaffected).")
                    }
                case .dropped:
                    if !degraded {
                        degraded = true
                        onError?("Live transcription fell behind; some audio was skipped (recording unaffected).")
                    }
                case .enqueued:
                    droppedStreak = 0
                case .terminated:
                    return
                @unknown default:
                    break
                }
            }
            offset += count
        }
    }

    /// Finish: flush the last words. Returns when all results are in (or after a timeout).
    func finish() async {
        lock.withLock { finished = true }
        continuation.finish()
        do { try await analyzer.finalizeAndFinishThroughEndOfInput() } catch { onError?(error.localizedDescription) }
        let task = resultsTask
        let done = await withTaskGroup(of: Bool.self) { g in
            g.addTask { await task?.value; return true }
            g.addTask { try? await Task.sleep(for: .seconds(20)); return false }
            let first = await g.next() ?? false
            g.cancelAll()
            return first
        }
        if !done { resultsTask?.cancel() }
    }

    func cancel() async {
        lock.withLock { finished = true }
        continuation.finish()
        await analyzer.cancelAndFinishNow()
        resultsTask?.cancel()
    }
}
