import Foundation
import AVFoundation
import Accelerate

/// Aligns the Mac-recorded DJI audio to the iPhone video and muxes them into one file.
///
/// How: the iPhone movie always contains a scratch track from the phone's own mic. We cross-correlate
/// (GCC-PHAT) the DJI audio against that scratch track at many points through the take. That gives
/// the start offset *and* the clock drift between the DJI receiver and the iPhone (two independent
/// crystals drift ~10–50 ppm, i.e. up to ~0.1 s over 30 min). The DJI audio is then resampled to
/// the iPhone clock, trimmed/padded to start exactly at the first video frame, and muxed without
/// re-encoding the video. If audio matching fails, the USB clock-sync timestamps are used instead.
enum SyncEngine {
    static let analysisRate = 16_000.0

    // Walk the sample table in presentation order. No 4K decoding or video copy required.
    struct Cadence: Codable {
        var frames: Int
        var fps: Double
        var gaps: Int
        var firstGapSeconds: Double?
        var longestIntervalMs: Double
        var warning: String? {
            guard gaps > 0 else { return nil }
            return String(format: "⚠︎ %d irregular frame intervals, first at %.2f s, longest %.1f ms", gaps, firstGapSeconds ?? 0, longestIntervalMs)
        }
    }

    static func cadence(_ url: URL, expectedFPS: Int?) async throws -> Cadence {
        let asset = AVURLAsset(url: url)
        guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw Failure.noVideoTrack }
        let range = try await track.load(.timeRange)
        guard let cursor = track.makeSampleCursor(presentationTimeStamp: range.start) else {
            throw Failure.read("No video sample table")
        }
        var times = [Double]()
        repeat {
            let time = cursor.presentationTimeStamp.seconds
            guard time.isFinite else { throw Failure.read("Invalid frame timestamp") }
            times.append(time)
        } while cursor.stepInPresentationOrder(byCount: 1) == 1
        guard times.count > 1 else { throw Failure.read("Too few video frames") }
        let intervals = zip(times.dropFirst(), times).map(-)
        let typical = median(intervals)
        guard typical > 0 else { throw Failure.read("Invalid frame intervals") }
        let fps = expectedFPS.map(Double.init) ?? (1 / typical).rounded()
        guard fps > 0 else { throw Failure.read("Invalid capture rate") }
        var result = Cadence(frames: times.count, fps: fps, gaps: 0, longestIntervalMs: 0)
        for (i, dt) in intervals.enumerated() {
            result.longestIntervalMs = max(result.longestIntervalMs, dt * 1000)
            if dt <= 0 || dt > 1.5 / fps {
                if result.gaps == 0 { result.firstGapSeconds = times[i] - range.start.seconds }
                result.gaps += 1
            }
        }
        return result
    }

    struct Report: Codable {
        var cadence: Cadence?
        var captureWarning: String?
        var method: String              // "audio-match", "timestamps", "none"
        var offsetSeconds: Double       // position in the DJI recording that lines up with the first video frame
        var driftPPM: Double
        var checkpoints: Int
        var residualMs: Double
        var confidence: Double
        var timestampOffsetSeconds: Double?
        var videoDuration: Double
        var warnings: [String] = []
        var summary: String {
            switch method {
            case "audio-match":
                return String(format: "Synced by audio match · offset %.3f s · drift %+.1f ppm · %d checkpoints · ±%.2f ms",
                              offsetSeconds, driftPPM, checkpoints, residualMs)
            case "timestamps":
                return String(format: "Synced by USB timestamps · offset %.3f s (audio match failed)", offsetSeconds)
            case "phone": return "Using iPhone audio"
            default:
                return "Video only"
            }
        }
    }

    enum Failure: LocalizedError {
        case noVideoTrack, read(String), export(String)
        var errorDescription: String? {
            switch self {
            case .noVideoTrack: return "The iPhone file has no video track."
            case .read(let s): return "Could not read media: \(s)"
            case .export(let s): return "Could not write the final file: \(s)"
            }
        }
    }

    // MARK: - Pipeline

    /// - Parameters:
    ///   - timestampOffset: DJI-file time (s) of the first video frame according to the USB clock sync, if known.
    static func process(videoURL: URL, audioURL: URL?, timestampOffset: Double?, keepScratch: Bool,
                        outputURL: URL, alignedAudioURL: URL,
                        progress: @escaping (String) -> Void) async throws -> Report {
        let asset = AVURLAsset(url: videoURL, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
        guard let vTrack = try await asset.loadTracks(withMediaType: .video).first else { throw Failure.noVideoTrack }
        let vRange = try await vTrack.load(.timeRange)
        let videoStart = vRange.start.seconds.isFinite ? vRange.start.seconds : 0
        let videoDuration = vRange.duration.seconds
        guard videoDuration.isFinite, videoDuration > 0 else {
            throw Failure.read("invalid video duration")
        }

        var report = Report(method: "none", offsetSeconds: 0, driftPPM: 0, checkpoints: 0, residualMs: 0,
                            confidence: 0, timestampOffsetSeconds: timestampOffset, videoDuration: videoDuration)

        guard let audioURL else {
            if try await asset.loadTracks(withMediaType: .audio).isEmpty {
                report.warnings.append("No audio track was recorded.")
            } else {
                report.method = "phone"
            }
            progress("Writing file…")
            try await mux(asset: asset, videoTrack: vTrack, videoRange: vRange, audioURL: nil,
                          keepScratch: true, outputURL: outputURL)
            return report
        }

        // Legacy RIFF WAV files left after an abrupt crash can have RIFF/data chunk sizes set to 0.
        repairWAVHeaderIfNeeded(audioURL)

        func renderAndMux(_ offset: Double, _ drift: Double) async throws {
            progress(abs(drift) > 0.5e-6 ? "Correcting drift…" : "Aligning audio…")
            try renderAligned(audioURL: audioURL, offset: offset, drift: drift,
                              duration: videoDuration, outputURL: alignedAudioURL)
            progress("Writing file…")
            try await mux(asset: asset, videoTrack: vTrack, videoRange: vRange, audioURL: alignedAudioURL,
                          keepScratch: keepScratch, outputURL: outputURL)
        }

        var a: Double? = nil
        var b = 0.0
        if let scratchTrack = try await asset.loadTracks(withMediaType: .audio).first {
            progress("Analysing audio…")
            let scratch = try await readMono(asset: asset, track: scratchTrack)
            let audioAsset = AVURLAsset(url: audioURL)
            guard let djiTrack = try await audioAsset.loadTracks(withMediaType: .audio).first else {
                throw Failure.read("external audio file has no audio")
            }
            let dji = resample(try await readMono(asset: audioAsset, track: djiTrack), to: scratch.rate)
            // A disconnected receiver may leave a perfectly readable but short CAF.
            // Avoid exporting a mostly silent movie when a full reference track exists.
            let micSeconds = Double(dji.samples.count) / dji.rate
            let referenceSeconds = Double(scratch.samples.count) / scratch.rate
            let short = micSeconds + 1 < videoDuration
            let silent = !dji.samples.contains { abs($0) > 1e-6 }
            if (short || silent), referenceSeconds + 0.25 >= videoDuration,
               scratch.samples.contains(where: { abs($0) > 1e-6 }) {
                report.method = "phone"
                report.warnings.append(short ? "Mac mic recording ended early. Original audio kept separately." :
                    "Mac mic recording was silent. Check the transmitter.")
                report.offsetSeconds = timestampOffset ?? 0
                try await mux(asset: asset, videoTrack: vTrack, videoRange: vRange, audioURL: nil,
                              keepScratch: true, outputURL: outputURL)
                return report
            }
            progress("Matching audio…")
            if let est = estimate(scratch: scratch.samples, scratchStart: scratch.startTime - videoStart,
                                  external: dji.samples, sampleRate: scratch.rate,
                                  hint: timestampOffset.map { $0 - dji.startTime }, duration: videoDuration) {
                a = est.offset + dji.startTime
                b = est.drift
                report.method = "audio-match"
                report.checkpoints = est.checkpoints
                report.residualMs = est.residualMs
                report.confidence = est.confidence
                if let t = timestampOffset, abs(t - est.offset) > 0.25 {
                    report.warnings.append(String(format: "Audio match and USB timestamps disagree by %.2f s; used audio match.",
                                                  est.offset - t))
                }
            } else {
                report.warnings.append("Couldn't match the DJI audio to the iPhone's mic (too quiet or no common sound).")
            }
        } else {
            report.warnings.append("iPhone file has no scratch audio track.")
        }
        if a == nil, let t = timestampOffset {
            a = t
            b = 0
            report.method = "timestamps"
        }
        guard let offset = a else {
            report.warnings.append("No sync information — audio placed at start of video.")
            report.method = "timestamps"
            report.offsetSeconds = 0
            try await renderAndMux(0, 0)
            return report
        }
        report.offsetSeconds = offset
        report.driftPPM = b * 1e6
        try await renderAndMux(offset, b)
        return report
    }

    // MARK: - Reading

    struct Mono {
        var samples: [Float]
        var startTime: Double   // asset time of samples[0]
        var rate: Double
    }

    /// Streaming FIR low-pass + integer decimation (sample-exact timing, unlike on-the-fly SRC).
    struct Decimator {
        let factor: Int
        let taps: [Float]
        private var pending: [Float] = []

        init(factor: Int) {
            self.factor = factor
            let n = factor == 1 ? 1 : 16 * factor + 1
            var h = [Float](repeating: 0, count: n)
            if factor == 1 { h[0] = 1 } else {
                for i in 0..<n {
                    let x = Double(i - n / 2) / Double(factor)
                    let sinc = x == 0 ? 1.0 : sin(Double.pi * x) / (Double.pi * x)
                    let w = 0.54 - 0.46 * cos(2 * Double.pi * Double(i) / Double(n - 1))
                    h[i] = Float(sinc * w / Double(factor))
                }
            }
            taps = h
        }

        /// Input-sample delay of the filter (output sample k is centred on input k·factor + delay).
        var delay: Int { taps.count / 2 }

        mutating func push(_ x: UnsafeBufferPointer<Float>, into out: inout [Float]) {
            pending.append(contentsOf: x)
            guard pending.count >= taps.count else { return }
            let n = (pending.count - taps.count) / factor + 1
            let old = out.count
            out.append(contentsOf: repeatElement(0, count: n))
            out.withUnsafeMutableBufferPointer { o in
                guard let base = o.baseAddress else { return }
                vDSP_desamp(pending, vDSP_Stride(factor), taps, base + old, vDSP_Length(n), vDSP_Length(taps.count))
            }
            pending.removeFirst(n * factor)
        }
    }

    /// Decodes a track at its native sample rate (downmixed to mono) and decimates to roughly `targetRate`.
    static func readMono(asset: AVAsset, track: AVAssetTrack, targetRate: Double = analysisRate) async throws -> Mono {
        let reader = try AVAssetReader(asset: asset)
        let out = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ])
        out.alwaysCopiesSampleData = false
        guard reader.canAdd(out) else { throw Failure.read("cannot decode audio track") }
        reader.add(out)
        guard reader.startReading() else { throw Failure.read(reader.error?.localizedDescription ?? "start failed") }
        var samples: [Float] = []
        var decimator: Decimator?
        var nativeRate = 0.0
        var start: Double?
        var chunk: [Float] = []
        while let sb = out.copyNextSampleBuffer() {
            if decimator == nil {
                guard let desc = CMSampleBufferGetFormatDescription(sb),
                      let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc)?.pointee,
                      asbd.mSampleRate.isFinite, asbd.mSampleRate > 0, targetRate.isFinite, targetRate > 0 else { continue }
                nativeRate = asbd.mSampleRate
                let ratio = nativeRate / targetRate
                let factor = ratio.isFinite ? max(1, Int(min(ratio, 1024))) : 1
                decimator = Decimator(factor: factor)
                let pts = CMSampleBufferGetPresentationTimeStamp(sb).seconds
                start = pts.isFinite ? pts : 0
                if let d = try? await asset.load(.duration), d.seconds.isFinite, d.seconds > 0 {
                    let est = d.seconds * targetRate
                    if est.isFinite && est < 5e8 { samples.reserveCapacity(Int(est) + 4096) }
                }
            }
            guard let bb = CMSampleBufferGetDataBuffer(sb) else { continue }
            let count = CMBlockBufferGetDataLength(bb) / MemoryLayout<Float>.size
            guard count > 0 else { continue }
            if chunk.count < count { chunk = [Float](repeating: 0, count: count) }
            chunk.withUnsafeMutableBytes { raw in
                guard let base = raw.baseAddress else { return }
                _ = CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: count * 4, destination: base)
            }
            if var d = decimator {
                chunk.withUnsafeBufferPointer { d.push(UnsafeBufferPointer(rebasing: $0[0..<count]), into: &samples) }
                decimator = d
            }
        }
        if reader.status == .failed { throw Failure.read(reader.error?.localizedDescription ?? "read failed") }
        guard let d = decimator, nativeRate > 0 else { return Mono(samples: [], startTime: 0, rate: targetRate) }
        let rate = nativeRate / Double(d.factor)
        return Mono(samples: samples, startTime: (start ?? 0) + Double(d.delay) / nativeRate, rate: rate)
    }

    /// Linear-interpolation resample (only used when the two recordings have different native rates).
    static func resample(_ m: Mono, to rate: Double) -> Mono {
        guard m.rate.isFinite, m.rate > 0, rate.isFinite, rate > 0, abs(m.rate - rate) > 1e-6, !m.samples.isEmpty else { return m }
        let nD = Double(m.samples.count) * rate / m.rate
        guard nD.isFinite, nD >= 1, nD < 5e8 else { return m }
        let n = Int(nD)
        var out = [Float](repeating: 0, count: n)
        let step = m.rate / rate
        m.samples.withUnsafeBufferPointer { x in
            for i in 0..<n {
                let pos = Double(i) * step
                let j = Int(pos)
                guard j + 1 < x.count else { out[i] = x[min(j, x.count - 1)]; continue }
                let f = Float(pos - Double(j))
                out[i] = x[j] * (1 - f) + x[j + 1] * f
            }
        }
        return Mono(samples: out, startTime: m.startTime, rate: rate)
    }

    // MARK: - Estimation

    struct Estimate {
        var offset: Double      // external time (s) at video time 0
        var drift: Double       // external clock rate − 1   (external time = offset + (1 + drift) · videoTime)
        var checkpoints: Int
        var residualMs: Double
        var confidence: Double
    }

    /// Finds the external-recording time that matches the scratch window starting at video time `t`.
    static func measure(scratch: [Float], scratchStart: Double, external: [Float], sr: Double,
                        at t: Double, window: Double, predicted: Double, radius: Double) -> (lag: Double, confidence: Double)? {
        guard t.isFinite, scratchStart.isFinite, sr.isFinite, sr > 0, window.isFinite, window > 0,
              predicted.isFinite, radius.isFinite else { return nil }
        let refStartD = ((t - scratchStart) * sr).rounded()
        let refLenD = window * sr
        guard refStartD.isFinite, refLenD.isFinite, abs(refStartD) < Double(Int.max / 2), refLenD > 0, refLenD < Double(Int.max / 2) else { return nil }
        let refStart = Int(refStartD)
        let refLen = Int(refLenD)
        guard refStart >= 0, refStart + refLen <= scratch.count, refLen > 1024 else { return nil }
        let ref = scratch[refStart..<(refStart + refLen)]
        // Skip near-silent windows: nothing to lock onto.
        var rms: Float = 0
        ref.withUnsafeBufferPointer {
            guard let base = $0.baseAddress else { return }
            vDSP_rmsqv(base, 1, &rms, vDSP_Length(refLen))
        }
        guard rms.isFinite, rms > 3e-4 else { return nil }

        let tStartD = ((predicted - radius) * sr).rounded(.down)
        let tEndD = ((predicted + window + radius) * sr).rounded(.up)
        guard tStartD.isFinite, tEndD.isFinite else { return nil }
        let tStart = max(0, min(external.count, Int(min(max(tStartD, 0), Double(external.count)))))
        let tEnd = max(0, min(external.count, Int(min(max(tEndD, 0), Double(external.count)))))
        guard tEnd - tStart >= refLen + 2 else { return nil }
        guard let r = correlate(ref: ref, target: external[tStart..<tEnd], sampleRate: sr) else { return nil }
        let externalTime = (Double(tStart) + r.lag) / sr
        return (externalTime - t, r.confidence)
    }

    static func estimate(scratch: [Float], scratchStart: Double, external: [Float], sampleRate sr: Double,
                         hint: Double?, duration: Double) -> Estimate? {
        guard sr.isFinite, sr > 0, sr < Double(Int.max / 2), scratchStart.isFinite else { return nil }
        let scratchDur = Double(scratch.count) / sr
        let s0 = scratchStart
        let s1 = scratchStart + scratchDur
        guard scratchDur > 2, external.count > Int(sr) else { return nil }

        // A long FFT can prefer a single unrelated transient when the two clocks drift.
        // Retry with less accumulated drift before falling back to USB timing.
        for seconds in [20.0, 5.0] {
            if let result = estimateWindows(scratch: scratch, scratchStart: scratchStart, external: external,
                                            sr: sr, hint: hint, s0: s0, s1: s1,
                                            coarseWindow: min(seconds, scratchDur - 1)) {
                return result
            }
            if scratchDur <= 6 { break }
        }
        return nil
    }

    private static func estimateWindows(scratch: [Float], scratchStart: Double, external: [Float],
                                        sr: Double, hint: Double?, s0: Double, s1: Double,
                                        coarseWindow: Double) -> Estimate? {
        // 1. Coarse lock: long windows, wide search. Try a few positions in case the start is silent.
        let radius = hint != nil ? 2.0 : 15.0
        var best: (t: Double, lag: Double, conf: Double)?
        let positions = [0.02, 0.35, 0.7].map { s0 + 0.25 + $0 * max(0, s1 - s0 - coarseWindow - 0.5) }
        for t in positions {
            let predicted = (hint ?? 0) + t
            if let m = measure(scratch: scratch, scratchStart: s0, external: external, sr: sr, at: t,
                               window: coarseWindow, predicted: predicted, radius: radius),
               m.confidence > (best?.conf ?? 0) {
                best = (t + coarseWindow / 2, m.lag, m.confidence)
            }
            if let b = best, b.conf > 25 { break }
        }
        guard let coarse = best, coarse.conf >= 8 else { return nil }

        // 2. Fine checkpoints through the whole take to measure drift.
        let window = 5.0
        let step = max(8.0, (s1 - s0) / 60)
        var points: [(t: Double, lag: Double, w: Double)] = []
        var t = s0 + 0.25
        while t + window <= s1 {
            let center = t + window / 2
            let r = 0.06 + 300e-6 * abs(center - coarse.t)
            if let m = measure(scratch: scratch, scratchStart: s0, external: external, sr: sr, at: t,
                               window: window, predicted: coarse.lag + t, radius: r),
               m.confidence >= 7 {
                points.append((center, m.lag, m.confidence))
                if ProcessInfo.processInfo.environment["SYNC_DEBUG"] != nil {
                    print(String(format: "    t=%7.2f lag=%.5f conf=%.1f", center, m.lag, m.confidence))
                }
            }
            t += step
        }

        // Long recordings have multiple independent windows. Never report an isolated
        // coarse peak as a successful sync with zero residual error.
        guard s1 - s0 < 16 || points.count >= 2 else { return nil }
        var offset = coarse.lag
        var drift = 0.0
        var residual = 0.0
        if points.count >= 2 {
            var fit = linearFit(points)
            // Reject outliers (echo / wrong peak), then refit.
            let res = points.map { abs($0.lag - (fit.a + fit.b * $0.t)) }
            let mad = median(res)
            let keep = zip(points, res).filter { $0.1 <= max(0.002, 4 * mad) }.map { $0.0 }
            if keep.count >= 2 { fit = linearFit(keep); points = keep }
            let span = (points.map(\.t).max() ?? 0) - (points.map(\.t).min() ?? 0)
            if points.count >= 3 && span >= 45 && abs(fit.b) < 500e-6 {
                offset = fit.a
                drift = fit.b
            } else {
                offset = median(points.map(\.lag))   // too short to measure drift reliably
            }
            let r = points.map { $0.lag - (offset + drift * $0.t) }
            residual = sqrt(r.map { $0 * $0 }.reduce(0, +) / Double(r.count)) * 1000
        }
        // lag(t) = offset + drift·t  ⇒ external time = offset + (1 + drift)·t
        return Estimate(offset: offset, drift: drift, checkpoints: max(points.count, 1),
                        residualMs: residual, confidence: coarse.conf)
    }

    private static func linearFit(_ p: [(t: Double, lag: Double, w: Double)]) -> (a: Double, b: Double) {
        let sw = p.map(\.w).reduce(0, +)
        guard sw.isFinite, sw > 0 else { return (p.first?.lag ?? 0, 0) }
        let mt = p.map { $0.w * $0.t }.reduce(0, +) / sw
        let ml = p.map { $0.w * $0.lag }.reduce(0, +) / sw
        let stt = p.map { $0.w * ($0.t - mt) * ($0.t - mt) }.reduce(0, +)
        let stl = p.map { $0.w * ($0.t - mt) * ($0.lag - ml) }.reduce(0, +)
        let b = stt > 1e-9 ? stl / stt : 0
        return (ml - b * mt, b)
    }

    private static func median(_ v: [Double]) -> Double {
        guard !v.isEmpty else { return 0 }
        let s = v.sorted()
        return s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2
    }

    /// GCC-PHAT cross-correlation. Returns lag (in samples, sub-sample precision) such that
    /// target[lag + i] ≈ ref[i], and a confidence (peak / RMS of the correlation).
    static func correlate(ref: ArraySlice<Float>, target: ArraySlice<Float>, sampleRate: Double) -> (lag: Double, confidence: Double)? {
        let nr = ref.count, nt = target.count
        guard nr > 256, nt >= nr else { return nil }
        var log2n = 0
        while (1 << log2n) < nt { log2n += 1 }
        let n = 1 << log2n
        let half = n / 2
        guard let setup = vDSP_create_fftsetup(vDSP_Length(log2n), FFTRadix(kFFTRadix2)) else { return nil }
        defer { vDSP_destroy_fftsetup(setup) }

        func forward(_ x: ArraySlice<Float>) -> ([Float], [Float]) {
            var padded = [Float](repeating: 0, count: n)
            padded.withUnsafeMutableBufferPointer { p in
                x.withUnsafeBufferPointer { src in
                    guard let dst = p.baseAddress, let s = src.baseAddress else { return }
                    dst.update(from: s, count: src.count)
                }
            }
            // remove DC
            var mean: Float = 0
            vDSP_meanv(padded, 1, &mean, vDSP_Length(x.count))
            var neg = -mean
            vDSP_vsadd(padded, 1, &neg, &padded, 1, vDSP_Length(x.count))
            var re = [Float](repeating: 0, count: half)
            var im = [Float](repeating: 0, count: half)
            re.withUnsafeMutableBufferPointer { rp in
                im.withUnsafeMutableBufferPointer { ip in
                    guard let rb = rp.baseAddress, let ib = ip.baseAddress else { return }
                    var split = DSPSplitComplex(realp: rb, imagp: ib)
                    padded.withUnsafeBytes { raw in
                        guard let cb = raw.bindMemory(to: DSPComplex.self).baseAddress else { return }
                        vDSP_ctoz(cb, 2, &split, 1, vDSP_Length(half))
                    }
                    vDSP_fft_zrip(setup, &split, 1, vDSP_Length(log2n), FFTDirection(FFT_FORWARD))
                }
            }
            return (re, im)
        }

        let (rRe, rIm) = forward(ref)
        let (tRe, tIm) = forward(target)

        // Cross spectrum T · conj(R), PHAT-weighted (whitened) and band-limited to speech frequencies.
        var cRe = [Float](repeating: 0, count: half)
        var cIm = [Float](repeating: 0, count: half)
        let binHz = sampleRate / Double(n)
        guard binHz.isFinite, binHz > 0 else { return nil }
        let lo = max(1, Int(min(Double(half - 1), 120 / binHz)))
        let hi = min(half - 1, Int(max(0, min(6500, sampleRate / 2 - 100) / binHz)))
        if lo < hi {
            for k in lo...hi {
                let re = tRe[k] * rRe[k] + tIm[k] * rIm[k]
                let im = tIm[k] * rRe[k] - tRe[k] * rIm[k]
                let mag = (re * re + im * im).squareRoot()
                let w: Float = 1 / (powf(mag, 0.85) + 1e-20)
                cRe[k] = re * w
                cIm[k] = im * w
            }
        }

        var corr = [Float](repeating: 0, count: n)
        cRe.withUnsafeMutableBufferPointer { rp in
            cIm.withUnsafeMutableBufferPointer { ip in
                guard let rb = rp.baseAddress, let ib = ip.baseAddress else { return }
                var split = DSPSplitComplex(realp: rb, imagp: ib)
                vDSP_fft_zrip(setup, &split, 1, vDSP_Length(log2n), FFTDirection(FFT_INVERSE))
                corr.withUnsafeMutableBytes { raw in
                    guard let cb = raw.bindMemory(to: DSPComplex.self).baseAddress else { return }
                    vDSP_ztoc(&split, 1, cb, 2, vDSP_Length(half))
                }
            }
        }

        let valid = nt - nr + 1
        var peakIdx = 0
        var peak: Float = 0
        var sumSq: Double = 0
        for i in 0..<valid {
            let v = abs(corr[i])
            sumSq += Double(v * v)
            if v > peak { peak = v; peakIdx = i }
        }
        let rms = (sumSq / Double(valid)).squareRoot()
        guard rms > 0, peak > 0 else { return nil }
        var lag = Double(peakIdx)
        if peakIdx > 0 && peakIdx < valid - 1 {
            let y0 = Double(abs(corr[peakIdx - 1])), y1 = Double(peak), y2 = Double(abs(corr[peakIdx + 1]))
            let d = y0 - 2 * y1 + y2
            if abs(d) > 1e-12 { lag += max(-0.5, min(0.5, 0.5 * (y0 - y2) / d)) }
        }
        return (lag, Double(peak) / rms)
    }

    /// Repairs a legacy RIFF WAV whose RIFF/data chunk sizes were left at 0 after an abrupt crash.
    @discardableResult
    static func repairWAVHeaderIfNeeded(_ url: URL) -> Bool {
        guard url.pathExtension.lowercased() == "wav" else { return false }
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let fileSize = (attrs[.size] as? NSNumber)?.uint64Value,
              fileSize >= 44, fileSize <= UInt64(UInt32.max) + 8,
              let h = try? FileHandle(forUpdating: url) else { return false }
        defer { try? h.close() }
        func readU32LE(_ d: Data, at o: Int) -> UInt32 {
            UInt32(d[o]) | (UInt32(d[o + 1]) << 8) | (UInt32(d[o + 2]) << 16) | (UInt32(d[o + 3]) << 24)
        }
        func readU16LE(_ d: Data, at o: Int) -> UInt16 {
            UInt16(d[o]) | (UInt16(d[o + 1]) << 8)
        }
        guard let head = try? h.read(upToCount: 12), head.count == 12,
              String(data: head[0..<4], encoding: .ascii) == "RIFF",
              String(data: head[8..<12], encoding: .ascii) == "WAVE" else { return false }
        let riffSize = readU32LE(head, at: 4)
        var pos: UInt64 = 12
        var blockAlign: UInt16 = 0
        var chunks = 0
        while pos + 8 <= fileSize && chunks < 64 {
            chunks += 1
            guard (try? h.seek(toOffset: pos)) != nil,
                  let ch = try? h.read(upToCount: 8), ch.count == 8 else { return false }
            let fourCC = String(data: ch[0..<4], encoding: .ascii) ?? ""
            let size = readU32LE(ch, at: 4)
            if fourCC == "fmt " && size >= 16 {
                if let body = try? h.read(upToCount: 16), body.count >= 14 {
                    blockAlign = readU16LE(body, at: 12)
                }
            } else if fourCC == "data" {
                let payloadStart = pos + 8
                guard fileSize > payloadStart else { return false }
                var actualData = fileSize - payloadStart
                if blockAlign > 0 { actualData -= actualData % UInt64(blockAlign) }
                guard actualData > 0, actualData <= UInt64(UInt32.max) else { return false }
                let needsRepair = riffSize == 0 || size == 0 || (riffSize <= 36 && actualData > 0)
                guard needsRepair else { return false }
                var newRiff = UInt32(min(UInt64(UInt32.max), payloadStart + actualData - 8)).littleEndian
                var newData = UInt32(actualData).littleEndian
                do {
                    try h.seek(toOffset: 4)
                    try h.write(contentsOf: Data(bytes: &newRiff, count: 4))
                    try h.seek(toOffset: pos + 4)
                    try h.write(contentsOf: Data(bytes: &newData, count: 4))
                    try h.synchronize()
                    return true
                } catch {
                    return false
                }
            }
            let step = UInt64(size) + (UInt64(size) & 1)
            if step > fileSize - pos - 8 { break }
            pos += 8 + step
        }
        return false
    }

    // MARK: - Rendering

    /// Writes a 24-bit PCM file (CAF or WAV by extension) at the external file's sample rate whose sample 0
    /// lines up with the first video frame and whose length equals the video duration. Drift is removed by resampling.
    static func renderAligned(audioURL: URL, offset: Double, drift: Double, duration: Double, outputURL: URL) throws {
        repairWAVHeaderIfNeeded(audioURL)
        let inFile = try AVAudioFile(forReading: audioURL, commonFormat: .pcmFormatFloat32, interleaved: false)
        let fmt = inFile.processingFormat
        let sr = fmt.sampleRate
        let ch = fmt.channelCount
        guard sr.isFinite, sr > 0, duration.isFinite, duration > 0,
              offset.isFinite, drift.isFinite, 1 + drift > 1e-6 else {
            throw Failure.read("invalid audio timing parameters")
        }
        let totalD = (duration * sr).rounded()
        let skipD = (offset / (1 + drift) * sr).rounded()
        guard totalD.isFinite, totalD > 0, totalD < Double(Int64.max / 2),
              skipD.isFinite, abs(skipD) < Double(Int64.max / 2) else {
            throw Failure.read("audio duration or offset out of range")
        }
        let staging = temporarySibling(of: outputURL)
        defer { try? FileManager.default.removeItem(at: staging) }
        try writeAligned(inFile, fmt, sr, ch, totalD, skipD, drift, staging)
        try publish(staging, to: outputURL)
    }

    private static func writeAligned(_ inFile: AVAudioFile, _ fmt: AVAudioFormat, _ sr: Double,
                                     _ ch: AVAudioChannelCount, _ totalD: Double, _ skipD: Double,
                                     _ drift: Double, _ outputURL: URL) throws {
        let outFile = try AVAudioFile(forWriting: outputURL, settings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: sr,
            AVNumberOfChannelsKey: ch,
            AVLinearPCMBitDepthKey: 24,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ], commonFormat: .pcmFormatFloat32, interleaved: false)
        defer { outFile.close() }

        let total = Int64(totalD)
        var written: Int64 = 0
        let chunk: AVAudioFrameCount = 32768
        guard let scratch = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk),
              let scratchData = scratch.floatChannelData else { throw Failure.read("Could not allocate audio buffer") }

        func write(_ buf: AVAudioPCMBuffer, from start: Int) throws {
            let available = Int64(buf.frameLength) - Int64(start)
            let n = Int(min(available, total - written))
            guard n > 0 else { return }
            if start == 0 && n == Int(buf.frameLength) {
                try outFile.write(from: buf)
            } else {
                guard let srcData = buf.floatChannelData else { throw Failure.read("Could not allocate audio buffer") }
                scratch.frameLength = AVAudioFrameCount(n)
                for c in 0..<Int(ch) {
                    scratchData[c].update(from: srcData[c] + start, count: n)
                }
                try outFile.write(from: scratch)
            }
            written += Int64(n)
        }

        func writeSilence(_ frames: Int64) throws {
            guard let z = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk),
                  let zData = z.floatChannelData else { throw Failure.read("Could not allocate audio buffer") }
            var remaining = min(frames, total - written)
            while remaining > 0 {
                let n = AVAudioFrameCount(min(remaining, Int64(chunk)))
                z.frameLength = n
                for c in 0..<Int(ch) { vDSP_vclr(zData[c], 1, vDSP_Length(n)) }
                try outFile.write(from: z)
                written += Int64(n)
                remaining -= Int64(n)
            }
        }

        // In the drift-corrected timeline, video time 0 sits at offset / (1 + drift).
        var skip = Int64(skipD)
        if skip < 0 {
            try writeSilence(-skip)   // DJI recording started after the video
            skip = 0
        }

        guard let readBuf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else { throw Failure.read("Could not allocate audio buffer") }
        if abs(drift) < 0.5e-6 {
            inFile.framePosition = min(skip, inFile.length)
            while written < total && inFile.framePosition < inFile.length {
                try inFile.read(into: readBuf, frameCount: chunk)
                if readBuf.frameLength == 0 { break }
                try write(readBuf, from: 0)
            }
        } else {
            // Relabel the input as running at sr·(1+drift) and resample to sr: removes the clock drift.
            guard let inFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sr * (1 + drift),
                                            channels: ch, interleaved: false),
                  let converter = AVAudioConverter(from: inFmt, to: fmt),
                  let feed = AVAudioPCMBuffer(pcmFormat: inFmt, frameCapacity: chunk),
                  let feedData = feed.floatChannelData,
                  let readData = readBuf.floatChannelData,
                  let outBuf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else {
                throw Failure.read("could not create resampler")
            }
            converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
            converter.sampleRateConverterAlgorithm = AVSampleRateConverterAlgorithm_Mastering
            var eof = false
            var readError: Error?
            var toSkip = skip
            while written < total {
                var convError: NSError?
                let status = converter.convert(to: outBuf, error: &convError) { _, inStatus in
                    if eof || inFile.framePosition >= inFile.length {
                        eof = true
                        inStatus.pointee = .endOfStream
                        return nil
                    }
                    do { try inFile.read(into: readBuf, frameCount: chunk) } catch { readError = error }
                    if readBuf.frameLength == 0 {
                        eof = true
                        inStatus.pointee = .endOfStream
                        return nil
                    }
                    feed.frameLength = readBuf.frameLength
                    for c in 0..<Int(ch) {
                        feedData[c].update(from: readData[c], count: Int(readBuf.frameLength))
                    }
                    inStatus.pointee = .haveData
                    return feed
                }
                if let readError { throw readError }
                if status == .error { throw convError ?? Failure.read("resampler error") }
                var start = 0
                if toSkip > 0 {
                    let d = min(toSkip, Int64(outBuf.frameLength))
                    toSkip -= d
                    start = Int(d)
                }
                try write(outBuf, from: start)
                if status == .endOfStream || (outBuf.frameLength == 0 && eof) { break }
            }
        }
        if written < total { try writeSilence(total - written) }   // DJI recording ended before the video
    }

    private static func temporarySibling(of url: URL) -> URL {
        url.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).partial.\(url.pathExtension)")
    }

    private static func publish(_ staging: URL, to destination: URL) throws {
        guard rename(staging.path, destination.path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    // Re-sync must leave the previous movie playable on cancellation or disk errors.
    static func replaceMovie(at output: URL, write: (URL) async throws -> Void) async throws {
        let staging = temporarySibling(of: output)
        defer { try? FileManager.default.removeItem(at: staging) }
        try await write(staging)
        try Task.checkCancellation()
        try publish(staging, to: output)
    }

    // MARK: - Muxing

    static func mux(asset: AVURLAsset, videoTrack: AVAssetTrack, videoRange: CMTimeRange, audioURL: URL?,
                    keepScratch: Bool, outputURL: URL) async throws {
        let comp = AVMutableComposition()
        guard let cv = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            throw Failure.export("composition")
        }
        try cv.insertTimeRange(videoRange, of: videoTrack, at: .zero)
        cv.preferredTransform = try await videoTrack.load(.preferredTransform)

        if let audioURL {
            let aAsset = AVURLAsset(url: audioURL, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
            guard let aTrack = try await aAsset.loadTracks(withMediaType: .audio).first,
                  let ca = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
                throw Failure.export("Missing aligned microphone track")
            }
            let aRange = try await aTrack.load(.timeRange)
            let dur = CMTimeMinimum(aRange.duration, videoRange.duration)
            guard dur.seconds > 0 else { throw Failure.export("Empty aligned microphone track") }
            try ca.insertTimeRange(CMTimeRange(start: aRange.start, duration: dur), of: aTrack, at: .zero)
        }
        if keepScratch || audioURL == nil,
           let sTrack = try await asset.loadTracks(withMediaType: .audio).first,
           let cs = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) {
            let sRange = try await sTrack.load(.timeRange)
            let inter = sRange.intersection(videoRange)
            if !inter.isEmpty {
                try cs.insertTimeRange(inter, of: sTrack, at: CMTimeSubtract(inter.start, videoRange.start))
            }
            // Present but muted by default, so players only play the DJI track.
            if audioURL != nil { cs.isEnabled = false }
        }

        guard let export = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetPassthrough) else {
            throw Failure.export("export session")
        }
        export.metadata = (try? await asset.load(.metadata)) ?? []
        export.shouldOptimizeForNetworkUse = false
        do {
            try await replaceMovie(at: outputURL) { staging in
                try await export.export(to: staging, as: .mov)
            }
        } catch {
            throw Failure.export(error.localizedDescription)
        }
    }
}
