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
    var strength: Double   // dB the click rises in 5-10 ms (2.5 kHz+ band)
    var level: Double = 0  // its level in that band, dB
    /// Marked by hand (the Mark mistake button) instead of heard.
    var manual: Bool? = nil
}

/// Everything captured live for one take, on the WAV timeline. Saved as `<id>_analysis.json`.
struct TakeAnalysisData: Codable {
    var language: String = ""
    var engine: String = ""
    var duration: Double = 0
    var chunks: [RecognizedChunk] = []
    var speech: [TimeRange] = []   // raw voice activity (gaps < 0.25 s already merged)
    var snaps: [SnapEvent] = []        // heard by the detector
    var transcriptionError: String?
    /// Mistakes marked by hand (WAV time), and detected snaps the person said weren't one (within 0.2 s).
    var manualSnaps: [Double]? = nil
    var dismissedSnaps: [Double]? = nil

    /// Quiet speech can be recognized below the energy detector's threshold.
    func livePause(at position: Double, detectedSilence: Double) -> Double {
        guard let last = chunks.last else { return detectedSilence }
        return max(0, min(detectedSilence, position - last.end))
    }

    /// Live transcription went wrong (an error, or no words although there was speech): the take's transcript
    /// should be redone from the saved audio file. Not when transcription was switched off (no engine, no error).
    var needsTranscriptRepair: Bool {
        if transcriptionError != nil { return true }
        return !engine.isEmpty && chunks.isEmpty && speech.reduce(0) { $0 + $1.duration } > 1
    }

    /// The mistake marks that count: detected ones not dismissed, plus the manual ones, in time order.
    var effectiveSnaps: [SnapEvent] {
        let gone = dismissedSnaps ?? []
        let heard = snaps.filter { s in !gone.contains { abs($0 - s.time) < 0.2 } }
        let hand = (manualSnaps ?? []).map { SnapEvent(time: $0, strength: 0, level: 0, manual: true) }
        return (heard + hand).sorted { $0.time < $1.time }
    }

    /// Marks a mistake at `t`, or, if a mark is already within 0.3 s of it, removes that mark.
    mutating func toggleMark(at t: Double) {
        if let m = (manualSnaps ?? []).firstIndex(where: { abs($0 - t) < 0.3 }) { manualSnaps?.remove(at: m); return }
        if let s = effectiveSnaps.first(where: { abs($0.time - t) < 0.3 && $0.manual != true }) {
            dismissedSnaps = (dismissedSnaps ?? []) + [s.time]; return
        }
        if let d = (dismissedSnaps ?? []).firstIndex(where: { abs($0 - t) < 0.3 }) { dismissedSnaps?.remove(at: d); return }
        manualSnaps = ((manualSnaps ?? []) + [t]).sorted()
    }
}

// MARK: - Voice activity + finger-snap detector

/// A 2nd-order (RBJ) filter section.
private struct Biquad {
    var b0 = 0.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0
    var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0
    init(highPass fc: Double, rate: Double) { self.init(fc, rate, high: true) }
    init(lowPass fc: Double, rate: Double) { self.init(fc, rate, high: false) }
    private init(_ fc: Double, _ rate: Double, high: Bool) {
        let w0 = 2 * Double.pi * min(fc, rate * 0.45) / rate, q = 0.7071
        let alpha = sin(w0) / (2 * q), cw = cos(w0), a0 = 1 + alpha
        if high { b0 = (1 + cw) / 2 / a0; b1 = -(1 + cw) / a0; b2 = (1 + cw) / 2 / a0 }
        else { b0 = (1 - cw) / 2 / a0; b1 = (1 - cw) / a0; b2 = (1 - cw) / 2 / a0 }
        a1 = -2 * cw / a0; a2 = (1 - alpha) / a0
    }
    mutating func run(_ x: Double) -> Double {
        let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        x2 = x1; x1 = x; y2 = y1; y1 = y
        return y
    }
    mutating func reset() { x1 = 0; x2 = 0; y1 = 0; y2 = 0 }
}

/// Streaming detector. Feed mono audio; it reports speech regions and finger snaps.
///
/// Snap = a click whose energy is mostly above 2.5 kHz, that rises ≥ 12 dB within 5–10 ms, has dropped ≥ 10 dB again
/// 20–35 ms later, sits in one or two 2.5 ms blocks, and is about as loud in that band as the loudest speech
/// (sibilants). A "sure" snap rises ≥ 25 dB and has some body below 2.5 kHz (a mouse click has nearly none).
/// It doesn't need quiet around it, so "word, snap, word" said quickly is found too.
/// Same method as the editor's offline detector (editor/lib/snaps.mjs), which was measured against the speaker's own
/// finished edits; the audio is band-limited to 8 kHz so the numbers mean the same at any sample rate.
final class SoundEventDetector {
    let sampleRate: Double
    var snapSensitivity: Double

    private(set) var speech: [TimeRange] = []
    private(set) var openSpeechStart: Double?
    private(set) var snaps: [SnapEvent] = []
    /// Seconds of continuous silence at the current end of input.
    private(set) var currentSilence: Double = 0
    private(set) var processedSeconds: Double = 0

    private var lp1: Biquad, lp2: Biquad, hp1: Biquad, hp2: Biquad

    private let blockSize: Int
    private var pending: [Float] = []
    private var blockIndex = 0                // index of the next block to be completed
    private var hpDB: [Double] = []           // per 2.5 ms block, ring of recent history
    private var fullDB: [Double] = []
    private var historyBase = 0               // block index of hpDB[0]
    private var nextSnapCheck = 0
    private var lastSnapBlock = -10_000
    /// Histogram of high-band block levels (0.25 dB bins from -140 dB): the loud end of speech, as the take goes.
    private var hist = [Int](repeating: 0, count: 600)
    private var histCount = 0

    // VAD (10 ms frames = 4 blocks)
    private var vadAcc = 0.0, vadCount = 0
    private var floorDB = -70.0
    private var floorInit = false
    private var speechRun = 0, silenceRun = 0
    private var inSpeech = false
    private var speechStart = 0.0
    private var lastSpeechFrameEnd = 0.0

    /// A snap candidate waits here until the half second after it is known: a click your tongue makes as you open
    /// your mouth sounds just like a snap, but voice follows it right away; after a real snap you pause first.
    private struct Pending { var event: SnapEvent; var voicedFrames: Int }
    private var pendingSnaps: [Pending] = []
    static let clickGuard = (from: 0.12, to: 0.6, voicedFrames: 10)   // seconds after the click; 10 ms frames

    init(sampleRate: Double, snapSensitivity: Double = 0.5) {
        self.sampleRate = sampleRate
        self.snapSensitivity = snapSensitivity
        blockSize = max(32, Int(sampleRate * 0.0025))
        lp1 = Biquad(lowPass: 8000, rate: sampleRate); lp2 = Biquad(lowPass: 8000, rate: sampleRate)
        hp1 = Biquad(highPass: 2500, rate: sampleRate); hp2 = Biquad(highPass: 2500, rate: sampleRate)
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
        settlePendingSnaps(now: .infinity)
        if inSpeech { speech.append(TimeRange(start: speechStart, end: lastSpeechFrameEnd)); inSpeech = false }
        openSpeechStart = nil
    }

    private func processBlock(_ buf: [Float], from start: Int) {
        var full = 0.0, hp = 0.0, raw = 0.0
        for i in start..<(start + blockSize) {
            // A glitched buffer (NaN/inf) must never reach the filters: their state would stay NaN for good.
            let x = buf[i].isFinite ? Double(buf[i]) : 0
            raw += x * x
            let l = lp2.run(lp1.run(x))
            let h = hp2.run(hp1.run(l))
            full += l * l
            hp += h * h
        }
        full /= Double(blockSize); hp /= Double(blockSize); raw /= Double(blockSize)
        if !hp.isFinite || !full.isFinite || !raw.isFinite {
            // Filters blew up anyway: start them over and count this block as silence.
            lp1.reset(); lp2.reset(); hp1.reset(); hp2.reset()
            hp = 0; full = 0; raw = 0
        }
        let h = 10 * log10(max(hp, 1e-12))
        hpDB.append(h)
        fullDB.append(10 * log10(max(full, 1e-12)))
        // Clamp in Double before converting: Int() traps on anything out of range.
        hist[Int(min(Double(hist.count - 1), max(0, (h + 140) * 4)))] += 1
        histCount += 1
        blockIndex += 1

        // VAD on 10 ms frames
        vadAcc += raw; vadCount += 1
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
        if !pendingSnaps.isEmpty {
            let g = Self.clickGuard
            if isSpeech {
                for i in pendingSnaps.indices {
                    let dt = endTime - pendingSnaps[i].event.time
                    if dt > g.from && dt <= g.to { pendingSnaps[i].voicedFrames += 1 }
                }
            }
            settlePendingSnaps(now: endTime)
        }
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

    /// Candidates whose guard window has passed become snaps, unless voice followed them (a mouth click).
    private func settlePendingSnaps(now: Double) {
        let g = Self.clickGuard
        while let p = pendingSnaps.first, now == .infinity || now - p.event.time > g.to {
            pendingSnaps.removeFirst()
            if p.voicedFrames < g.voicedFrames { snaps.append(p.event) }
        }
    }

    private func hp(_ i: Int) -> Double? { let j = i - historyBase; return j >= 0 && j < hpDB.count ? hpDB[j] : nil }
    private func fb(_ i: Int) -> Double? { let j = i - historyBase; return j >= 0 && j < fullDB.count ? fullDB[j] : nil }

    /// The 99.5th percentile of the high band so far: the loud end of the speaker's sibilants.
    private func loudHigh() -> Double {
        let target = Int(Double(histCount) * 0.995)
        var acc = 0
        for (i, n) in hist.enumerated() { acc += n; if acc > target { return Double(i) / 4 - 140 } }
        return 0
    }

    private func checkSnaps(upTo available: Int, final: Bool) {
        let lookahead = 14   // 35 ms
        let s = min(max(snapSensitivity, 0), 1)
        let minStrength = -3 + (0.5 - s) * 12     // dB vs the loud end of speech: +3 strict … -9 sensitive
        let minRise = 25 - (s - 0.5) * 10          // 30 strict … 20 sensitive
        while nextSnapCheck < available - (final ? 0 : lookahead) {
            let i = nextSnapCheck
            nextSnapCheck += 1
            guard i - lastSnapBlock > 60, let h = hp(i), histCount > 400 else { continue }   // one per 150 ms; ~1 s in
            let loud = loudHigh()
            guard h >= loud - 12 else { continue }
            var isMax = true
            for k in -4...4 where k != 0 { if let v = hp(i + k), v > h { isMax = false; break } }
            guard isMax, let b3 = hp(i - 3), let b4 = hp(i - 4) else { continue }
            let rise = h - max(b3, b4)
            var after = -200.0
            for k in 8...14 { if let v = hp(i + k) { after = max(after, v) } }
            let decay = h - after
            guard let f = fb(i) else { continue }
            let bright = h - f
            var sum = 0.0
            for k in -3...3 { if let v = hp(i + k) { sum += pow(10, v / 10) } }
            let conc = h - 10 * log10(max(sum, 1e-12))
            let strength = h - loud
            guard rise >= minRise, decay >= 10, bright >= -6, bright <= -1, conc >= -4, strength >= minStrength else { continue }
            lastSnapBlock = i
            pendingSnaps.append(Pending(event: SnapEvent(time: (Double(i) + 0.5) * Double(blockSize) / sampleRate, strength: rise, level: h),
                                        voicedFrames: 0))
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
    /// First index in sorted `snaps` with `time >= target` (or `> target` when `strict`).
    private static func snapLowerBound(_ snaps: [SnapEvent], _ target: Double, strict: Bool = false) -> Int {
        var lo = 0, hi = snaps.count
        while lo < hi {
            let mid = (lo + hi) >> 1
            if strict ? (snaps[mid].time <= target) : (snaps[mid].time < target) { lo = mid + 1 } else { hi = mid }
        }
        return lo
    }

    private static func hasSnap(_ snaps: [SnapEvent], from lo: Double, to hi: Double, open: Bool = false) -> Bool {
        let i = snapLowerBound(snaps, lo, strict: open)
        guard i < snaps.count else { return false }
        return open ? (snaps[i].time < hi) : (snaps[i].time <= hi)
    }

    private static func firstSnap(_ snaps: [SnapEvent], from lo: Double, below hi: Double) -> SnapEvent? {
        let i = snapLowerBound(snaps, lo, strict: false)
        return (i < snaps.count && snaps[i].time < hi) ? snaps[i] : nil
    }

    /// Splits the take into segments at pauses ≥ `minPause` and at finger snaps, and attaches the words.
    /// Runs in O((W + R + S) log(R + S)) via sorted sweeps so multi-hour takes stay fast.
    /// Wordless voice activity shorter than this is noise, not a segment.
    static let minNoiseSegment = 0.4

    static func segments(_ d: TakeAnalysisData, openSpeechStart: Double? = nil, now: Double? = nil, minPause: Double) -> [TranscriptSegment] {
        let snaps = d.effectiveSnaps
        var regions = d.speech
        if let s = openSpeechStart, let now { regions.append(TimeRange(start: s, end: now)) }
        // A snap itself registers as a tiny burst of "speech": drop such regions.
        regions.removeAll { r in r.duration < 0.3 && hasSnap(snaps, from: r.start - 0.05, to: r.end + 0.05) }
        regions.sort { $0.start < $1.start }

        // Disjoint union of existing regions so each word's coverage check is O(log R) instead of O(R).
        var cov: [TimeRange] = []
        cov.reserveCapacity(regions.count)
        for r in regions {
            if let last = cov.last, r.start <= last.end {
                if r.end > last.end { cov[cov.count - 1].end = r.end }
            } else {
                cov.append(r)
            }
        }
        func coveredByCov(_ w: TranscriptWord) -> Bool {
            let limit = w.end + 0.2
            var lo = 0, hi = cov.count
            while lo < hi {
                let mid = (lo + hi) >> 1
                if cov[mid].start < limit { lo = mid + 1 } else { hi = mid }
            }
            return lo > 0 && cov[lo - 1].end > w.start - 0.2
        }

        // Words outside any voice region (e.g. very quiet speech) still need a home.
        let words = d.chunks.flatMap(\.words)
        var added: [TimeRange] = []
        var addedSorted = true
        var lastAddedStart = -Double.infinity
        var addedMaxEnd = -Double.infinity
        for w in words {
            if coveredByCov(w) { continue }
            let coveredByAdded: Bool
            if added.isEmpty {
                coveredByAdded = false
            } else if addedSorted && w.start >= lastAddedStart && w.end >= w.start {
                coveredByAdded = w.start < addedMaxEnd + 0.2
            } else {
                coveredByAdded = added.contains { w.start < $0.end + 0.2 && w.end > $0.start - 0.2 }
            }
            if !coveredByAdded {
                if w.start < lastAddedStart { addedSorted = false }
                lastAddedStart = max(lastAddedStart, w.start)
                addedMaxEnd = max(addedMaxEnd, w.end)
                added.append(TimeRange(start: w.start, end: w.end))
            }
        }
        if !added.isEmpty {
            regions.append(contentsOf: added)
            regions.sort { $0.start < $1.start }
        }

        // A short burst of voice with no words in it (a click, a lip smack, a bump, or talking that has only just
        // begun) is noise: as a segment of its own it flashes up empty and vanishes, and merged into the next one
        // it drags that one's start back into the silence.
        let spans = (words.map { TimeRange(start: $0.start, end: $0.end) }
                     + d.chunks.filter { $0.words.isEmpty }.map { TimeRange(start: $0.start, end: $0.end) })
            .filter { $0.start.isFinite && $0.end.isFinite }
            .sorted { $0.start < $1.start }
        var spanMaxEnd: [Double] = []   // running max of ends, so "does any span reach back to t" is one lookup
        spanMaxEnd.reserveCapacity(spans.count)
        for sp in spans { spanMaxEnd.append(max(spanMaxEnd.last ?? -.infinity, sp.end)) }
        func hasWords(_ r: TimeRange) -> Bool {
            var lo = 0, hi = spans.count           // spans starting before r.end + 0.2
            while lo < hi { let m = (lo + hi) >> 1; if spans[m].start < r.end + 0.2 { lo = m + 1 } else { hi = m } }
            return lo > 0 && spanMaxEnd[lo - 1] > r.start - 0.2
        }
        regions.removeAll { $0.duration < minNoiseSegment && !hasWords($0) }

        // Merge regions separated by less than minPause, unless a snap sits in between.
        var merged: [TimeRange] = []
        merged.reserveCapacity(regions.count)
        for r in regions {
            if var last = merged.last, r.start - last.end < minPause,
               !hasSnap(snaps, from: last.end - 0.05, to: r.start + 0.05, open: true) {
                last.end = max(last.end, r.end)
                merged[merged.count - 1] = last
            } else {
                merged.append(r)
            }
        }

        // A snap in the middle of talking still ends the segment there.
        var split: [TimeRange] = []
        split.reserveCapacity(merged.count)
        for r in merged {
            var cur = r
            var si = snapLowerBound(snaps, cur.start + 0.3, strict: true)
            while si < snaps.count {
                let snap = snaps[si]
                if snap.time >= cur.end - 0.3 { break }
                if snap.time > cur.start + 0.3 {
                    split.append(TimeRange(start: cur.start, end: snap.time - 0.02))
                    cur.start = snap.time + 0.12
                }
                si += 1
            }
            split.append(cur)
        }
        merged = split
        guard !merged.isEmpty else { return [] }

        let wordless = d.chunks.filter { $0.words.isEmpty }
        /// Each word (and each chunk without word timings) goes to the region nearest its middle.
        func assign(_ merged: [TimeRange]) -> ([[TranscriptWord]], [[RecognizedChunk]]) {
            var mids: [Double] = []
            mids.reserveCapacity(max(0, merged.count - 1))
            var monotonic = true
            for i in 0..<(merged.count - 1) {
                let m = (merged[i].end + merged[i + 1].start) / 2
                if let prev = mids.last, m < prev { monotonic = false }
                mids.append(m)
            }

            var bucketWords = [[TranscriptWord]](repeating: [], count: merged.count)
            var bucketWordless = [[RecognizedChunk]](repeating: [], count: merged.count)
            if monotonic {
                @inline(__always)
                func bucket(for mid: Double, cursor: inout Int, prev: inout Double) -> Int {
                    if mid >= prev {
                        while cursor < mids.count && mids[cursor] <= mid { cursor += 1 }
                    } else {
                        var lo = 0, hi = mids.count
                        while lo < hi {
                            let c = (lo + hi) >> 1
                            if mids[c] <= mid { lo = c + 1 } else { hi = c }
                        }
                        cursor = lo
                    }
                    prev = mid
                    return cursor
                }
                var wi = 0, prevW = -Double.infinity
                for w in words {
                    let m = (w.start + w.end) / 2
                    guard m.isFinite else { continue }
                    bucketWords[bucket(for: m, cursor: &wi, prev: &prevW)].append(w)
                }
                var ci = 0, prevC = -Double.infinity
                for ch in wordless {
                    let m = (ch.start + ch.end) / 2
                    guard m.isFinite else { continue }
                    bucketWordless[bucket(for: m, cursor: &ci, prev: &prevC)].append(ch)
                }
            } else {
                for (i, r) in merged.enumerated() {
                    let lo = i > 0 ? (merged[i - 1].end + r.start) / 2 : -Double.infinity
                    let hi = i + 1 < merged.count ? (r.end + merged[i + 1].start) / 2 : Double.infinity
                    bucketWords[i] = words.filter { let m = ($0.start + $0.end) / 2; return m >= lo && m < hi }
                    if bucketWords[i].isEmpty {
                        bucketWordless[i] = wordless.filter { let m = ($0.start + $0.end) / 2; return m >= lo && m < hi }
                    }
                }
            }
            return (bucketWords, bucketWordless)
        }
        let (bucketWords, bucketWordless) = assign(merged)

        var out: [TranscriptSegment] = []
        out.reserveCapacity(merged.count)
        for (i, r) in merged.enumerated() {
            let ws = bucketWords[i]
            var text = join(ws.map(\.text))
            if ws.isEmpty {
                text = bucketWordless[i].map(\.text).joined(separator: " ")
            }
            let nextStart = i + 1 < merged.count ? merged[i + 1].start : Double.infinity
            let snap = firstSnap(snaps, from: r.end - 0.05, below: nextStart)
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
        let prefixes = segs.map { Array(tokens($0.text).prefix(8)) }
        for i in segs.indices {
            let a = prefixes[i]
            guard a.count >= 3 else { continue }
            for j in stride(from: i - 1, through: max(0, i - 3), by: -1) {
                let b = prefixes[j]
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
    func video(_ t: Double) -> Double {
        let denom = 1 + drift
        guard t.isFinite, offset.isFinite, denom.isFinite, abs(denom) > 1e-9 else { return 0 }
        let v = (t - offset) / denom
        return v.isFinite ? v : 0
    }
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
        /// Of `snaps`, the ones marked by hand; and detected snaps the speaker said weren't a mistake.
        var manualSnaps: [Double]?
        var dismissedSnaps: [Double]?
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
        let inside = { (t: Double) in t >= 0 && t <= dur }
        let snaps = data.effectiveSnaps.map { v($0.time) }.filter(inside)
        let manual = (data.manualSnaps ?? []).map(v).filter(inside), dismissed = (data.dismissedSnaps ?? []).map(v).filter(inside)
        let file = File(take: takeID, video: videoName, language: data.language, engine: data.engine,
                        videoDuration: dur.isFinite ? dur : data.duration, minPause: minPause,
                        segments: fileSegs, snaps: snaps, manualSnaps: manual.isEmpty ? nil : manual,
                        dismissedSnaps: dismissed.isEmpty ? nil : dismissed, note: data.transcriptionError)
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        try enc.encode(file).write(to: folder.appendingPathComponent("\(takeID)_transcript.json"), options: .atomic)
        try markdown(file).write(to: folder.appendingPathComponent("\(takeID)_transcript.md"), atomically: true, encoding: .utf8)
        try srt(file).write(to: folder.appendingPathComponent("\(takeID).srt"), atomically: true, encoding: .utf8)
    }

    static func tc(_ t: Double, ms: Bool = true) -> String {
        let total = t.isFinite ? min(max(0, t), 1e9) : 0
        let whole = Int(total)
        let h = whole / 3600, m = (whole / 60) % 60, s = whole % 60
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
        - ✂ **MISTAKE** = the speaker snapped (or pressed Mark mistake) to mark the preceding segment as a mistake.
        - ↺ **retake of #n** = this segment restarts segment n (the earlier one is usually the bad one).

        """
        for s in f.segments {
            md += "\n**#\(s.id)** `\(tc(s.start)) → \(tc(s.end))`"
            if s.pauseBefore >= 1.5, s.id > 1 { md += " · after \(String(format: "%.1f", s.pauseBefore)) s pause" }
            if let r = s.retakeOf { md += " · ↺ retake of #\(r)" }
            md += "\n\(s.text.isEmpty ? "_(no words recognised)_" : s.text)\n"
            if let snap = s.snapAfter { md += "\n✂ **MISTAKE** (\(f.manualSnaps?.contains(snap) == true ? "marked by hand" : "snap")) at `\(tc(snap))`\n" }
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
