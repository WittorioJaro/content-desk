import Foundation
import AVFoundation

// Checks for the Record step's mistake marks: the live snap detector on synthetic audio, marking and unmarking by
// hand, and how marks split and flag transcript segments. Run with `make test-recorder`.
@main
struct MarksCheck {
    static var failures = 0
    static func expect(_ ok: Bool, _ what: String) {
        print(ok ? "✓ \(what)" : "✗ \(what)")
        if !ok { failures += 1 }
    }

    /// 6 s at 48 kHz: a voiced hum and a slow hiss (speech-like), optionally a snap at `snapAt` (broadband, ~4 ms
    /// decay, like a real one) and speech again `speechAfter` seconds after it.
    static func take(snapAt: Double? = nil, speechAfter: Double? = nil, click: Bool = false) -> [Float] {
        let sr = 48000.0
        var seed: UInt64 = 7
        func r() -> Double { seed = seed &* 6364136223846793005 &+ 1442695040888963407; return Double(seed >> 11) / Double(1 << 53) - 0.5 }
        var x = [Float](repeating: 0, count: Int(sr * 6))
        for i in x.indices { x[i] = Float(0.0005 * r()) }
        func voice(_ a: Double, _ b: Double) {
            for i in Int(a * sr)..<Int(b * sr) { x[i] += Float(0.2 * sin(2 * .pi * 150 * Double(i) / sr) + 0.08 * sin(2 * .pi * 450 * Double(i) / sr)) }
        }
        voice(0.5, 1.5); voice(3.0, 3.6)
        for i in Int(1.6 * sr)..<Int(1.8 * sr) { x[i] += Float(0.15 * sin(.pi * (Double(i) - 1.6 * sr) / (0.2 * sr)) * r()) }
        if let s = snapAt {
            if let gap = speechAfter { voice(s + gap, min(5.9, s + gap + 1.0)) }
            var prev = 0.0
            for k in 0..<Int(0.05 * sr) {
                let n = r()
                x[Int(s * sr) + k] += Float((click ? n - prev : n) * 0.9 * exp(-Double(k) / (0.004 * sr)))
                prev = n
            }
        }
        return x
    }

    static func detect(_ x: [Float]) -> [SnapEvent] {
        let d = SoundEventDetector(sampleRate: 48000)
        var i = 0
        while i < x.count { let j = min(x.count, i + 1024); d.process(Array(x[i..<j])); i = j }
        d.finish()
        return d.snaps
    }

    static func main() {
        var quiet = TakeAnalysisData()
        expect(quiet.livePause(at: 300, detectedSilence: 106) == 106, "use detector before recognition")
        quiet.chunks.append(RecognizedChunk(start: 241, end: 245, text: "Audio marker six", words: []))
        expect(quiet.livePause(at: 300, detectedSilence: 106) == 55, "pause cannot include recognized quiet speech")
        expect(quiet.livePause(at: 300, detectedSilence: 2) == 2, "recent voice activity ends a pause")
        expect(quiet.livePause(at: 244.9, detectedSilence: 2) == 0, "recognition ahead of meter cannot show a negative pause")
        // One isolated matching sound cannot validate an entire long recording.
        var isolated = [Float](repeating: 0, count: 32 * 16000)
        isolated.replaceSubrange(16000..<32000, with: take()[24000..<40000])
        let isolatedMatch = SyncEngine.estimate(scratch: isolated, scratchStart: 0, external: isolated,
                                                sampleRate: 16000, hint: nil, duration: 32)
        expect(isolatedMatch == nil, "one matching window cannot certify long-take sync")

        // Detector
        let one = detect(take(snapAt: 2.4))
        expect(one.count == 1 && abs(one[0].time - 2.4) < 0.02, "a snap is found (\(one.map(\.time)))")
        // A tongue click as you open your mouth sounds like a snap, but voice follows it at once.
        for gap in [0.04, 0.15, 0.3] {
            expect(detect(take(snapAt: 2.4, speechAfter: gap)).isEmpty, "a click with voice \(gap) s after it is a mouth click, not a snap")
        }
        for gap in [0.7, 1.2] {
            let after = detect(take(snapAt: 2.4, speechAfter: gap))
            expect(after.contains { abs($0.time - 2.4) < 0.02 }, "a snap is found when talking starts again \(gap) s later (\(after.map(\.time)))")
        }
        expect(detect(take()).isEmpty, "speech alone (a vowel, a sibilant) has no snaps")
        expect(detect(take(snapAt: 2.4, click: true)).isEmpty, "a click with all its energy up high (a mouse) isn't a snap")
        var glitched = take(snapAt: 4.4)
        for i in 96000..<96100 { glitched[i] = i % 2 == 0 ? .nan : .infinity }
        let afterGlitch = detect(glitched)   // must not trap
        expect(afterGlitch.contains { abs($0.time - 4.4) < 0.02 }, "a NaN/inf glitch in the audio doesn't crash, and snaps after it are still found")

        // A wordless blip (a click, a lip smack) between two sentences isn't a segment of its own.
        var blip = TakeAnalysisData()
        blip.speech = [TimeRange(start: 0.5, end: 3), TimeRange(start: 6, end: 6.15), TimeRange(start: 9, end: 10)]
        blip.chunks = [RecognizedChunk(start: 0.5, end: 3, text: "Hello there.", words: [TranscriptWord(start: 0.6, end: 1.2, text: "Hello"), TranscriptWord(start: 1.3, end: 2.8, text: " there.")]),
                       RecognizedChunk(start: 9, end: 10, text: "Again.", words: [TranscriptWord(start: 9.1, end: 9.8, text: "Again.")])]
        let bs = Segmenter.segments(blip, minPause: 3)
        expect(bs.map(\.id) == [1, 2] && bs.map(\.text) == ["Hello there.", "Again."] && abs((bs.last?.pauseBefore ?? 0) - 6) < 0.01,
               "a short wordless blip between sentences is dropped (\(bs.map(\.text)), pause \(bs.last?.pauseBefore ?? -1))")
        // Talking that has only just begun (no words yet) doesn't flash up an empty block.
        let fresh = Segmenter.segments(blip, openSpeechStart: 14, now: 14.2, minPause: 3)
        expect(fresh.count == 2, "a fresh 0.2 s of voice with no words yet isn't shown as a segment")
        let longer = Segmenter.segments(blip, openSpeechStart: 14, now: 15, minPause: 3)
        expect(longer.count == 3 && longer.last?.text == "", "once it lasts, it is shown (waiting for its words)")

        // Marks by hand
        var d = TakeAnalysisData()
        d.snaps = [SnapEvent(time: 5, strength: 30)]
        d.toggleMark(at: 2)
        expect(d.effectiveSnaps.map(\.time) == [2, 5] && d.effectiveSnaps[0].manual == true, "Mark mistake adds a manual mark")
        d.toggleMark(at: 2.1)
        expect(d.effectiveSnaps.map(\.time) == [5], "clicking a manual mark removes it")
        d.toggleMark(at: 5.05)
        expect(d.effectiveSnaps.isEmpty && d.dismissedSnaps == [5], "clicking a heard snap dismisses it")
        d.toggleMark(at: 5)
        expect(d.effectiveSnaps.map(\.time) == [5] && (d.dismissedSnaps ?? []).isEmpty, "clicking it again brings it back")

        // Segments: a mark ends the segment before it and flags it; a dismissed snap does neither.
        var s = TakeAnalysisData()
        s.speech = [TimeRange(start: 1, end: 4)]
        s.chunks = [RecognizedChunk(start: 1, end: 4, text: "one two three four", words: [
            TranscriptWord(start: 1, end: 1.5, text: "one"), TranscriptWord(start: 1.6, end: 2.1, text: "two"),
            TranscriptWord(start: 2.9, end: 3.4, text: "three"), TranscriptWord(start: 3.5, end: 4, text: "four")])]
        s.manualSnaps = [2.5]
        var segs = Segmenter.segments(s, minPause: 1)
        expect(segs.count == 2 && segs[0].text == "one two" && segs[0].snapAfter?.manual == true, "a mark by hand splits and flags the segment before it (\(segs.map(\.text)))")
        s.manualSnaps = nil
        s.snaps = [SnapEvent(time: 2.5, strength: 30)]
        s.dismissedSnaps = [2.5]
        segs = Segmenter.segments(s, minPause: 1)
        expect(segs.count == 1 && segs[0].snapAfter == nil, "a dismissed snap doesn't split or flag anything")

        // Non-finite timecodes must never trap.
        expect(TranscriptExport.tc(.nan) == "00:00:00.000", "TranscriptExport.tc handles NaN")
        expect(TranscriptExport.tc(.infinity) == "00:00:00.000", "TranscriptExport.tc handles +Inf")
        expect(TranscriptExport.tc(-.infinity) == "00:00:00.000", "TranscriptExport.tc handles -Inf")
        expect(TranscriptExport.tc(1e15).contains(":"), "TranscriptExport.tc handles huge values")

        // Long synthetic take (~2 h, ~20,000 words, ~1,000 speech regions, ~40 snaps): must segment quickly (< 200 ms).
        var longTake = TakeAnalysisData()
        var t = 1.0
        var allWords: [TranscriptWord] = []
        for segIdx in 0..<1000 {
            let segStart = t
            let isRetake = segIdx > 0 && segIdx % 25 == 0
            let phrase = isRetake ? ["welcome", "back", "everybody", "let", "us", "try"] : ["word\(segIdx)", "alpha", "beta", "gamma", "delta", "epsilon"]
            var segWords: [TranscriptWord] = []
            for k in 0..<20 {
                let wStart = t
                let wEnd = t + 0.25
                let txt = k < phrase.count ? phrase[k] : "tok\(k)"
                segWords.append(TranscriptWord(start: wStart, end: wEnd, text: txt))
                t += 0.28
            }
            allWords.append(contentsOf: segWords)
            // Leave every 10th segment without a speech region to exercise quiet-word region synthesis.
            if segIdx % 10 != 0 {
                longTake.speech.append(TimeRange(start: segStart, end: t))
            }
            if segIdx % 25 == 24 {
                longTake.snaps.append(SnapEvent(time: t + 0.1, strength: 28))
            }
            t += 1.6   // >= minPause so segments split cleanly
        }
        longTake.chunks = [RecognizedChunk(start: 1.0, end: t, text: "", words: allWords)]
        let t0 = CFAbsoluteTimeGetCurrent()
        let longSegs = Segmenter.segments(longTake, minPause: 1.0)
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
        let totalWords = longSegs.reduce(0) { $0 + $1.words.count }
        expect(elapsedMs < 200, String(format: "2 h synthetic take (20k words) segments in %.1f ms (< 200 ms)", elapsedMs))
        expect(totalWords == allWords.count, "2 h synthetic take keeps all \(allWords.count) words (got \(totalWords))")
        expect(longSegs.count >= 1000, "2 h synthetic take produces expected segments (\(longSegs.count))")

        // Crash-safe CAF (readable without close) + legacy WAV header repair + aligned CAF output.
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("cd-markscheck-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        do {
            let sr = 48000.0
            let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sr, channels: 2, interleaved: false)!
            let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4800)!
            buf.frameLength = 4800
            for c in 0..<2 {
                let p = buf.floatChannelData![c]
                for i in 0..<4800 { p[i] = Float(0.25 * sin(2 * .pi * 440 * Double(i) / sr)) }
            }
            // 1. CAF readable even while still open (simulating abrupt process death before close()).
            let cafURL = tmpDir.appendingPathComponent("live_audio.caf")
            let cafWriter = try AVAudioFile(forWriting: cafURL, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: sr,
                AVNumberOfChannelsKey: 2,
                AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsFloatKey: true,
                AVLinearPCMIsBigEndianKey: false,
            ], commonFormat: .pcmFormatFloat32, interleaved: false)
            try cafWriter.write(from: buf)
            let cafReader = try AVAudioFile(forReading: cafURL)
            // CoreAudio flushes in 32 KB blocks (4096 stereo float32 frames), so flushed audio is readable without close().
            expect(cafReader.length >= 4096 && cafReader.length <= 4800, "CAF audio is readable before close (\(cafReader.length) frames)")
            cafWriter.close()
            let cafClosed = try AVAudioFile(forReading: cafURL)
            expect(cafClosed.length == 4800, "CAF audio has all frames after close (\(cafClosed.length) frames)")

            // 2. Legacy WAV with RIFF/data sizes zeroed (abrupt crash): repairWAVHeaderIfNeeded fixes it.
            let wavURL = tmpDir.appendingPathComponent("crashed_audio.wav")
            let wavWriter = try AVAudioFile(forWriting: wavURL, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: sr,
                AVNumberOfChannelsKey: 2,
                AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsFloatKey: true,
                AVLinearPCMIsBigEndianKey: false,
            ], commonFormat: .pcmFormatFloat32, interleaved: false)
            try wavWriter.write(from: buf)
            wavWriter.close()
            var wavBytes = try Data(contentsOf: wavURL)
            // Zero RIFF size (bytes 4..8) and data chunk size.
            wavBytes.replaceSubrange(4..<8, with: Data([0, 0, 0, 0]))
            if let dataTag = wavBytes.range(of: Data("data".utf8)) {
                wavBytes.replaceSubrange(dataTag.upperBound..<(dataTag.upperBound + 4), with: Data([0, 0, 0, 0]))
            }
            try wavBytes.write(to: wavURL)
            let repaired = SyncEngine.repairWAVHeaderIfNeeded(wavURL)
            let wavReader = try AVAudioFile(forReading: wavURL)
            expect(repaired && wavReader.length == 4800, "legacy crashed WAV header is repaired (\(wavReader.length) frames)")

            // 3. renderAligned writing 24-bit PCM CAF succeeds and produces expected duration.
            let alignedURL = tmpDir.appendingPathComponent("aligned.caf")
            try SyncEngine.renderAligned(audioURL: cafURL, offset: 0, drift: 0, duration: 0.1, outputURL: alignedURL)
            let alignedReader = try AVAudioFile(forReading: alignedURL)
            expect(alignedReader.length == 4800, "SyncEngine.renderAligned writes readable 24-bit CAF (\(alignedReader.length) frames)")
        } catch {
            expect(false, "CAF / WAV repair checks threw: \(error)")
        }

        print(failures == 0 ? "all passed" : "\(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
