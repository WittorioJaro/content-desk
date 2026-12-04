import Foundation

// Everything here works on the Mac audio (WAV) timeline in seconds; `TranscriptMapping` converts to video time.

struct TranscriptWord: Codable, Equatable {
    var start: Double
    var end: Double
    var text: String
    var confidence: Double?
}

/// One finalized chunk from the speech recognizer.
struct RecognizedChunk: Codable, Equatable {
    var start: Double
    var end: Double
    var text: String
    var words: [TranscriptWord]
}

struct TimeRange: Codable, Equatable {
    var start: Double
    var end: Double
    var duration: Double { end - start }
}

struct SnapEvent: Codable, Equatable {
    var time: Double
    var strength: Double   // dB above background in the 2 kHz+ band
    var level: Double = 0  // peak level in the 2 kHz+ band, dBFS
}

/// Everything captured live for one take, on the WAV timeline. Saved as `<id>_analysis.json`.
struct TakeAnalysisData: Codable {
    var language: String = ""
    var engine: String = ""
    var duration: Double = 0
    var chunks: [RecognizedChunk] = []
    var speech: [TimeRange] = []   // raw voice activity (gaps < 0.25 s already merged)
    var snaps: [SnapEvent] = []
    var transcriptionError: String?
}

// MARK: - Voice activity + finger-snap detector

/// Streaming detector. Feed mono audio; it reports speech regions and finger snaps.
///
/// Snap = a very short, very bright transient: energy above 2 kHz jumps ≥ ~19 dB over the recent background
/// within 5 ms, is mostly high-frequency, and is gone again (≥ 15 dB down) 40–100 ms later. Speech consonants
/// fail at least one of those tests (too quiet relative to the speech around them, too dull, or too long).
final class SoundEventDetector {
    let sampleRate: Double
    var snapSensitivity: Double { didSet { updateThresholds() } }

    private(set) var speech: [TimeRange] = []
    private(set) var openSpeechStart: Double?
    private(set) var snaps: [SnapEvent] = []
    /// Seconds of continuous silence at the current end of input.
    private(set) var currentSilence: Double = 0
    private(set) var processedSeconds: Double = 0

    // filter state (RBJ biquad high-pass, 2 kHz)
    private var b0 = 0.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0
    private var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0

    private let blockSize: Int
    private var pending: [Float] = []
    private var blockIndex = 0                // index of the next block to be completed
    private var hpDB: [Double] = []           // per 2.5 ms block, ring of recent history
    private var fullDB: [Double] = []
    private var historyBase = 0               // block index of hpDB[0]
    private var nextSnapCheck = 0
    private var lastSnapBlock = -10_000

    // VAD (10 ms frames = 4 blocks)
    private var vadAcc = 0.0, vadCount = 0
    private var floorDB = -70.0
    /// Loud end of recent speech (10 ms frames, dBFS); decays slowly. A snap must be about as loud as speech.
    private var speechLevel = -30.0
    private var floorInit = false
    private var speechRun = 0, silenceRun = 0
    private var inSpeech = false
    private var speechStart = 0.0
    private var lastSpeechFrameEnd = 0.0

    private var snapThreshold = 19.0
    private var snapMinLevel = -42.0

    init(sampleRate: Double, snapSensitivity: Double = 0.5) {
        self.sampleRate = sampleRate
        self.snapSensitivity = snapSensitivity
        blockSize = max(32, Int(sampleRate * 0.0025))
        let w0 = 2 * Double.pi * 2000 / sampleRate, q = 0.7071
        let alpha = sin(w0) / (2 * q), cw = cos(w0), a0 = 1 + alpha
        b0 = (1 + cw) / 2 / a0; b1 = -(1 + cw) / a0; b2 = (1 + cw) / 2 / a0
        a1 = -2 * cw / a0; a2 = (1 - alpha) / a0
        updateThresholds()
    }

    private func updateThresholds() {
        let s = min(max(snapSensitivity, 0), 1)
        snapThreshold = 26 - 14 * s        // 26 dB (strict) … 12 dB (sensitive)
        snapMinLevel = -24 - 16 * s        // −24 dBFS … −40 dBFS in the 2 kHz+ band
    }

    func process(_ samples: [Float]) {
        pending.append(contentsOf: samples)
        var offset = 0
        while pending.count - offset >= blockSize {
            processBlock(pending, from: offset)
            offset += blockSize
        }
        if offset > 0 { pending.removeFirst(offset) }
        processedSeconds = Double(blockIndex * blockSize) / sampleRate
    }

    /// Flush at the end of the take: close any open speech region and check trailing snap candidates.
    func finish() {
        checkSnaps(upTo: blockIndex, final: true)
        if inSpeech { speech.append(TimeRange(start: speechStart, end: lastSpeechFrameEnd)); inSpeech = false }
        openSpeechStart = nil
    }

    private func processBlock(_ buf: [Float], from start: Int) {
        var full = 0.0, hp = 0.0
        for i in start..<(start + blockSize) {
            let x = Double(buf[i])
            let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1; x1 = x; y2 = y1; y1 = y
            full += x * x
            hp += y * y
        }
        full /= Double(blockSize); hp /= Double(blockSize)
        hpDB.append(10 * log10(max(hp, 1e-12)))
        fullDB.append(10 * log10(max(full, 1e-12)))
        blockIndex += 1

        // VAD on 10 ms frames
        vadAcc += full; vadCount += 1
        if vadCount == 4 {
            vad(10 * log10(max(vadAcc / 4, 1e-12)), endTime: Double(blockIndex * blockSize) / sampleRate)
            vadAcc = 0; vadCount = 0
        }

        checkSnaps(upTo: blockIndex, final: false)

        // keep ~1 s of block history
        let keep = 400
        if hpDB.count > keep + 200 {
            let drop = hpDB.count - keep
            hpDB.removeFirst(drop); fullDB.removeFirst(drop); historyBase += drop
        }
    }

    private func vad(_ db: Double, endTime: Double) {
        if !floorInit { floorDB = db; floorInit = true }
        // Noise floor: follows quickly downwards, creeps up ~1 dB/s, so speech never becomes "the floor".
        if db < floorDB { floorDB = 0.7 * floorDB + 0.3 * db } else { floorDB += 0.01 }
        let threshold = max(floorDB + 10, -62)
        let isSpeech = db > threshold
        let frame = 0.01
        speechLevel = isSpeech ? max(db, speechLevel - 0.005) : max(-40, speechLevel - 0.005)
        if isSpeech {
            speechRun += 1; silenceRun = 0
            if !inSpeech && speechRun >= 2 {
                inSpeech = true
                speechStart = endTime - Double(speechRun) * frame
                openSpeechStart = speechStart
            }
            if inSpeech { lastSpeechFrameEnd = endTime }
            currentSilence = 0
        } else {
            silenceRun += 1; speechRun = 0
            currentSilence = Double(silenceRun) * frame
            // Gaps under 0.25 s are part of the same phrase.
            if inSpeech && silenceRun >= 25 {
                speech.append(TimeRange(start: speechStart, end: lastSpeechFrameEnd))
                inSpeech = false
                openSpeechStart = nil
            }
        }
    }

    private func hp(_ i: Int) -> Double? { let j = i - historyBase; return j >= 0 && j < hpDB.count ? hpDB[j] : nil }
    private func fb(_ i: Int) -> Double? { let j = i - historyBase; return j >= 0 && j < fullDB.count ? fullDB[j] : nil }

    private func checkSnaps(upTo available: Int, final: Bool) {
        let lookahead = 40   // 100 ms
        while nextSnapCheck < available - (final ? 0 : lookahead) {
            let i = nextSnapCheck
            nextSnapCheck += 1
            let relative = speechLevel - 16 + 8 * (1 - min(max(snapSensitivity, 0), 1))   // speech − 12 dB at default
            guard i - lastSnapBlock > 120, let peak = hp(i), peak >= snapMinLevel, peak >= relative,
                  let before = hp(i - 2), peak - before >= 10 else { continue }
            // local maximum over the next 10 ms
            var isMax = true
            for k in 1...4 { if let v = hp(i + k), v > peak { isMax = false } }
            guard isMax else { continue }
            // background: mean power 20–150 ms before
            var acc = 0.0, n = 0
            for k in 8...60 { if let v = hp(i - k) { acc += pow(10, v / 10); n += 1 } }
            guard n >= 20 else { continue }
            let bg = 10 * log10(max(acc / Double(n), 1e-12))
            let rise = peak - bg
            guard rise >= snapThreshold else { continue }
            // bright: most of the energy is above 2 kHz
            guard let full = fb(i), peak - full >= -5 else { continue }
            // short: gone 40–100 ms later
            var tail = -200.0
            for k in 16...lookahead { if let v = hp(i + k) { tail = max(tail, v) } }
            guard peak - tail >= 15 else { continue }
            lastSnapBlock = i
            snaps.append(SnapEvent(time: Double(i * blockSize) / sampleRate, strength: rise, level: peak))
        }
    }
}

// MARK: - Segmentation

struct TranscriptSegment: Identifiable, Equatable {
    var id: Int
    var start: Double
    var end: Double
    var text: String
    var words: [TranscriptWord]
    /// A finger snap right after this segment (the take was marked as a mistake).
    var snapAfter: SnapEvent?
    /// This segment starts like an earlier one: probably a retake of segment `retakeOf`.
    var retakeOf: Int?
    /// Pause before this segment, seconds.
    var pauseBefore: Double
}

enum Segmenter {
    /// Splits the take into segments at pauses ≥ `minPause` and at finger snaps, and attaches the words.
    static func segments(_ d: TakeAnalysisData, openSpeechStart: Double? = nil, now: Double? = nil, minPause: Double) -> [TranscriptSegment] {
        var regions = d.speech
        if let s = openSpeechStart, let now { regions.append(TimeRange(start: s, end: now)) }
        // A snap itself registers as a tiny burst of "speech": drop such regions.
        regions.removeAll { r in r.duration < 0.3 && d.snaps.contains { $0.time >= r.start - 0.05 && $0.time <= r.end + 0.05 } }
        // Words outside any voice region (e.g. very quiet speech) still need a home.
        for w in d.chunks.flatMap(\.words) where !regions.contains(where: { w.start < $0.end + 0.2 && w.end > $0.start - 0.2 }) {
            regions.append(TimeRange(start: w.start, end: w.end))
        }
        regions.sort { $0.start < $1.start }

        // Merge regions separated by less than minPause, unless a snap sits in between.
        var merged: [TimeRange] = []
        for r in regions {
            if var last = merged.last, r.start - last.end < minPause,
               !d.snaps.contains(where: { $0.time > last.end - 0.05 && $0.time < r.start + 0.05 }) {
                last.end = max(last.end, r.end)
                merged[merged.count - 1] = last
            } else {
                merged.append(r)
            }
        }

        // A snap in the middle of talking still ends the segment there.
        var split: [TimeRange] = []
        for r in merged {
            var cur = r
            for snap in d.snaps.sorted(by: { $0.time < $1.time }) where snap.time > cur.start + 0.3 && snap.time < cur.end - 0.3 {
                split.append(TimeRange(start: cur.start, end: snap.time - 0.02))
                cur.start = snap.time + 0.12
            }
            split.append(cur)
        }
        merged = split

        let words = d.chunks.flatMap(\.words)
        let wordless = d.chunks.filter { $0.words.isEmpty }
        var out: [TranscriptSegment] = []
        for (i, r) in merged.enumerated() {
            let lo = i > 0 ? (merged[i - 1].end + r.start) / 2 : -Double.infinity
            let hi = i + 1 < merged.count ? (r.end + merged[i + 1].start) / 2 : Double.infinity
            let ws = words.filter { let m = ($0.start + $0.end) / 2; return m >= lo && m < hi }
            var text = join(ws.map(\.text))
            if ws.isEmpty {
                text = wordless.filter { let m = ($0.start + $0.end) / 2; return m >= lo && m < hi }.map(\.text).joined(separator: " ")
            }
            let nextStart = i + 1 < merged.count ? merged[i + 1].start : Double.infinity
            let snap = d.snaps.first { $0.time >= r.end - 0.05 && $0.time < nextStart }
            // Cover every word assigned to the segment, without running into the neighbours.
            var start = r.start, end = r.end
            if let first = ws.first { start = max(min(start, first.start), i > 0 ? merged[i - 1].end : 0) }
            if let last = ws.last { end = min(max(end, last.end), nextStart) }
            out.append(TranscriptSegment(id: i + 1, start: start, end: end, text: text.trimmingCharacters(in: .whitespaces),
                                         words: ws, snapAfter: snap, retakeOf: nil,
                                         pauseBefore: i > 0 ? r.start - merged[i - 1].end : r.start))
        }
        markRetakes(&out)
        return out
    }

    /// Words come with their own leading spaces from the recognizer most of the time; normalise.
    static func join(_ parts: [String]) -> String {
        var s = ""
        for p in parts {
            if s.isEmpty || p.hasPrefix(" ") || p.first.map({ ",.!?;:)".contains($0) }) == true { s += p } else { s += " " + p }
        }
        return s.replacingOccurrences(of: "  ", with: " ")
    }

    /// Flags segments that restart what an earlier segment (within the last three) said.
    static func markRetakes(_ segs: inout [TranscriptSegment]) {
        func tokens(_ t: String) -> [String] {
            t.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        }
        for i in segs.indices {
            let a = Array(tokens(segs[i].text).prefix(8))
            guard a.count >= 3 else { continue }
            for j in stride(from: i - 1, through: max(0, i - 3), by: -1) {
                let b = Array(tokens(segs[j].text).prefix(8))
                guard b.count >= 3 else { continue }
                let n = min(a.count, b.count)
                if Double(lcs(Array(a.prefix(n)), Array(b.prefix(n)))) / Double(n) >= 0.7 {
                    segs[i].retakeOf = segs[j].id
                    break
                }
            }
        }
    }

    private static func lcs(_ a: [String], _ b: [String]) -> Int {
        var dp = [Int](repeating: 0, count: b.count + 1)
        for x in a {
            var prev = 0
            for j in 1...b.count {
                let tmp = dp[j]
                dp[j] = x == b[j - 1] ? prev + 1 : max(dp[j], dp[j - 1])
                prev = tmp
            }
        }
        return dp[b.count]
    }
}

// MARK: - Export

/// WAV time → video time (from the sync report): external = offset + (1 + drift) · video.
struct TranscriptMapping {
    var offset: Double
    var drift: Double
    var videoDuration: Double
    func video(_ t: Double) -> Double { (t - offset) / (1 + drift) }
    static let identity = TranscriptMapping(offset: 0, drift: 0, videoDuration: .infinity)
}

enum TranscriptExport {
    struct FileSegment: Codable {
        var id: Int
        var start: Double
        var end: Double
        var text: String
        var pauseBefore: Double
        var snapAfter: Double?
        var retakeOf: Int?
        var words: [TranscriptWord]
    }
    struct File: Codable {
        var take: String
        var video: String
        var language: String
        var engine: String
        var timeBase = "seconds from the first video frame"
        var videoDuration: Double
        var minPause: Double
        var segments: [FileSegment]
        var snaps: [Double]
        var note: String?
    }

    /// Writes `<id>_transcript.json`, `<id>_transcript.md` and `<id>.srt` next to the take.
    static func write(data: TakeAnalysisData, takeID: String, videoName: String, folder: URL,
                      mapping: TranscriptMapping, minPause: Double) throws {
        let segs = Segmenter.segments(data, minPause: minPause)
        let dur = mapping.videoDuration
        func v(_ t: Double) -> Double { (mapping.video(t) * 1000).rounded() / 1000 }
        let fileSegs: [FileSegment] = segs.compactMap { s in
            let a = v(s.start), b = v(s.end)
            guard b > 0, a < dur else { return nil }
            return FileSegment(id: s.id, start: max(0, a), end: min(dur, b), text: s.text, pauseBefore: (s.pauseBefore * 100).rounded() / 100,
                               snapAfter: s.snapAfter.map { v($0.time) }, retakeOf: s.retakeOf,
                               words: s.words.map { TranscriptWord(start: v($0.start), end: v($0.end), text: $0.text.trimmingCharacters(in: .whitespaces), confidence: $0.confidence) })
        }
        let snaps = data.snaps.map { v($0.time) }.filter { $0 >= 0 && $0 <= dur }
        let file = File(take: takeID, video: videoName, language: data.language, engine: data.engine,
                        videoDuration: dur.isFinite ? dur : data.duration, minPause: minPause,
                        segments: fileSegs, snaps: snaps, note: data.transcriptionError)
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        try enc.encode(file).write(to: folder.appendingPathComponent("\(takeID)_transcript.json"))
        try markdown(file).write(to: folder.appendingPathComponent("\(takeID)_transcript.md"), atomically: true, encoding: .utf8)
        try srt(file).write(to: folder.appendingPathComponent("\(takeID).srt"), atomically: true, encoding: .utf8)
    }

    static func tc(_ t: Double, ms: Bool = true) -> String {
        let total = max(0, t)
        let h = Int(total) / 3600, m = (Int(total) / 60) % 60, s = Int(total) % 60
        let f = Int(((total - floor(total)) * 1000).rounded()) % 1000
        return ms ? String(format: "%02d:%02d:%02d.%03d", h, m, s, f) : String(format: "%02d:%02d:%02d", h, m, s)
    }

    /// Readable by a person and by a language model asked to cut the A-roll.
    static func markdown(_ f: File) -> String {
        var md = """
        # \(f.take) — transcript

        - Video: `\(f.video)` · \(tc(f.videoDuration)) · language: \(f.language)
        - Times are from the first video frame (HH:MM:SS.mmm).
        - Segments are split at pauses ≥ \(String(format: "%.1f", f.minPause)) s and at finger snaps.
        - ✂ **SNAP** = the speaker snapped to mark the preceding segment as a mistake.
        - ↺ **retake of #n** = this segment restarts segment n (the earlier one is usually the bad one).

        """
        for s in f.segments {
            md += "\n**#\(s.id)** `\(tc(s.start)) → \(tc(s.end))`"
            if s.pauseBefore >= 1.5, s.id > 1 { md += " · after \(String(format: "%.1f", s.pauseBefore)) s pause" }
            if let r = s.retakeOf { md += " · ↺ retake of #\(r)" }
            md += "\n\(s.text.isEmpty ? "_(no words recognised)_" : s.text)\n"
            if let snap = s.snapAfter { md += "\n✂ **SNAP** at `\(tc(snap))`\n" }
        }
        let attached = Set(f.segments.compactMap(\.snapAfter))
        let loose = f.snaps.filter { !attached.contains($0) }
        if !loose.isEmpty { md += "\n---\nOther snaps: " + loose.map { "`\(tc($0))`" }.joined(separator: ", ") + "\n" }
        if let n = f.note { md += "\n> Note: \(n)\n" }
        return md
    }

    static func srt(_ f: File) -> String {
        func t(_ x: Double) -> String { tc(x).replacingOccurrences(of: ".", with: ",") }
        var out = ""
        var n = 1
        for s in f.segments where !s.text.isEmpty {
            // Keep subtitles readable: break long segments at word boundaries into ≤ 7 s / ~84 chars.
            var group: [TranscriptWord] = []
            func flush() {
                guard let a = group.first, let b = group.last else { return }
                out += "\(n)\n\(t(a.start)) --> \(t(max(b.end, a.start + 0.3)))\n\(Segmenter.join(group.map(\.text)))\n\n"
                n += 1
                group = []
            }
            if s.words.isEmpty {
                out += "\(n)\n\(t(s.start)) --> \(t(s.end))\n\(s.text)\n\n"; n += 1
                continue
            }
            for w in s.words {
                if let a = group.first, w.end - a.start > 7 || Segmenter.join((group + [w]).map(\.text)).count > 84 { flush() }
                group.append(w)
            }
            flush()
        }
        return out
    }
}
