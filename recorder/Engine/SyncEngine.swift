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

    struct Report: Codable {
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
        let videoStart = vRange.start.seconds
        let videoDuration = vRange.duration.seconds

        var report = Report(method: "none", offsetSeconds: 0, driftPPM: 0, checkpoints: 0, residualMs: 0,
                            confidence: 0, timestampOffsetSeconds: timestampOffset, videoDuration: videoDuration)

        guard let audioURL else {
            progress("Writing file…")
            try await mux(asset: asset, videoTrack: vTrack, videoRange: vRange, audioURL: nil,
                          keepScratch: true, outputURL: outputURL)
            return report
        }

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
                vDSP_desamp(pending, vDSP_Stride(factor), taps, o.baseAddress! + old, vDSP_Length(n), vDSP_Length(taps.count))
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
                      let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc)?.pointee else { continue }
                nativeRate = asbd.mSampleRate
                decimator = Decimator(factor: max(1, Int(nativeRate / targetRate)))
                start = CMSampleBufferGetPresentationTimeStamp(sb).seconds
                if let d = try? await asset.load(.duration), d.seconds.isFinite {
                    samples.reserveCapacity(Int(d.seconds * targetRate) + 4096)
                }
            }
            guard let bb = CMSampleBufferGetDataBuffer(sb) else { continue }
            let count = CMBlockBufferGetDataLength(bb) / MemoryLayout<Float>.size
            guard count > 0 else { continue }
            if chunk.count < count { chunk = [Float](repeating: 0, count: count) }
            chunk.withUnsafeMutableBytes { raw in
                _ = CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: count * 4, destination: raw.baseAddress!)
            }
            chunk.withUnsafeBufferPointer { decimator!.push(UnsafeBufferPointer(rebasing: $0[0..<count]), into: &samples) }
        }
        if reader.status == .failed { throw Failure.read(reader.error?.localizedDescription ?? "read failed") }
        guard let d = decimator, nativeRate > 0 else { return Mono(samples: [], startTime: 0, rate: targetRate) }
        let rate = nativeRate / Double(d.factor)
        return Mono(samples: samples, startTime: (start ?? 0) + Double(d.delay) / nativeRate, rate: rate)
    }

    /// Linear-interpolation resample (only used when the two recordings have different native rates).
    static func resample(_ m: Mono, to rate: Double) -> Mono {
        guard abs(m.rate - rate) > 1e-6, !m.samples.isEmpty else { return m }
        let n = Int(Double(m.samples.count) * rate / m.rate)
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
        let refStart = Int(((t - scratchStart) * sr).rounded())
        let refLen = Int(window * sr)
        guard refStart >= 0, refStart + refLen <= scratch.count, refLen > 1024 else { return nil }
        let ref = scratch[refStart..<(refStart + refLen)]
        // Skip near-silent windows: nothing to lock onto.
        var rms: Float = 0
        ref.withUnsafeBufferPointer { vDSP_rmsqv($0.baseAddress!, 1, &rms, vDSP_Length(refLen)) }
        guard rms > 3e-4 else { return nil }

        let tStart = max(0, Int(((predicted - radius) * sr).rounded(.down)))
        let tEnd = min(external.count, Int(((predicted + window + radius) * sr).rounded(.up)))
        guard tEnd - tStart >= refLen + 2 else { return nil }
        guard let r = correlate(ref: ref, target: external[tStart..<tEnd], sampleRate: sr) else { return nil }
        let externalTime = (Double(tStart) + r.lag) / sr
        return (externalTime - t, r.confidence)
    }

    static func estimate(scratch: [Float], scratchStart: Double, external: [Float], sampleRate sr: Double,
                         hint: Double?, duration: Double) -> Estimate? {
        let scratchDur = Double(scratch.count) / sr
        let s0 = scratchStart
        let s1 = scratchStart + scratchDur
        guard scratchDur > 2, external.count > Int(sr) else { return nil }

        // 1. Coarse lock: long windows, wide search. Try a few positions in case the start is silent.
        let coarseWindow = min(20, scratchDur - 1)
        let radius = hint != nil ? 2.0 : 15.0
        var best: (t: Double, lag: Double, conf: Double)?
        let positions = [0.02, 0.35, 0.7].map { s0 + 0.25 + $0 * max(0, scratchDur - coarseWindow - 0.5) }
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
                    p.baseAddress!.update(from: src.baseAddress!, count: src.count)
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
                    var split = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                    padded.withUnsafeBytes { raw in
                        vDSP_ctoz(raw.bindMemory(to: DSPComplex.self).baseAddress!, 2, &split, 1, vDSP_Length(half))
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
        let lo = max(1, Int(120 / binHz))
        let hi = min(half - 1, Int(min(6500, sampleRate / 2 - 100) / binHz))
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
                var split = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                vDSP_fft_zrip(setup, &split, 1, vDSP_Length(log2n), FFTDirection(FFT_INVERSE))
                corr.withUnsafeMutableBytes { raw in
                    vDSP_ztoc(&split, 1, raw.bindMemory(to: DSPComplex.self).baseAddress!, 2, vDSP_Length(half))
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

    // MARK: - Rendering

    /// Writes a 24-bit WAV at the external file's sample rate whose sample 0 lines up with the first video frame
    /// and whose length equals the video duration. Drift is removed by resampling.
    static func renderAligned(audioURL: URL, offset: Double, drift: Double, duration: Double, outputURL: URL) throws {
        let inFile = try AVAudioFile(forReading: audioURL, commonFormat: .pcmFormatFloat32, interleaved: false)
        let fmt = inFile.processingFormat
        let sr = fmt.sampleRate
        let ch = fmt.channelCount
        try? FileManager.default.removeItem(at: outputURL)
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

        let total = Int64((duration * sr).rounded())
        var written: Int64 = 0
        let chunk: AVAudioFrameCount = 32768
        guard let scratch = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else { return }

        func write(_ buf: AVAudioPCMBuffer, from start: Int) throws {
            let available = Int64(buf.frameLength) - Int64(start)
            let n = Int(min(available, total - written))
            guard n > 0 else { return }
            if start == 0 && n == Int(buf.frameLength) {
                try outFile.write(from: buf)
            } else {
                scratch.frameLength = AVAudioFrameCount(n)
                for c in 0..<Int(ch) {
                    scratch.floatChannelData![c].update(from: buf.floatChannelData![c] + start, count: n)
                }
                try outFile.write(from: scratch)
            }
            written += Int64(n)
        }

        func writeSilence(_ frames: Int64) throws {
            guard let z = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else { return }
            var remaining = min(frames, total - written)
            while remaining > 0 {
                let n = AVAudioFrameCount(min(remaining, Int64(chunk)))
                z.frameLength = n
                for c in 0..<Int(ch) { vDSP_vclr(z.floatChannelData![c], 1, vDSP_Length(n)) }
                try outFile.write(from: z)
                written += Int64(n)
                remaining -= Int64(n)
            }
        }

        // In the drift-corrected timeline, video time 0 sits at offset / (1 + drift).
        var skip = Int64((offset / (1 + drift) * sr).rounded())
        if skip < 0 {
            try writeSilence(-skip)   // DJI recording started after the video
            skip = 0
        }

        guard let readBuf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else { return }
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
                        feed.floatChannelData![c].update(from: readBuf.floatChannelData![c], count: Int(readBuf.frameLength))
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
            if let aTrack = try await aAsset.loadTracks(withMediaType: .audio).first,
               let ca = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) {
                let aRange = try await aTrack.load(.timeRange)
                let dur = CMTimeMinimum(aRange.duration, videoRange.duration)
                try ca.insertTimeRange(CMTimeRange(start: aRange.start, duration: dur), of: aTrack, at: .zero)
            }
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

        try? FileManager.default.removeItem(at: outputURL)
        guard let export = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetPassthrough) else {
            throw Failure.export("export session")
        }
        export.metadata = (try? await asset.load(.metadata)) ?? []
        export.shouldOptimizeForNetworkUse = false
        do {
            try await export.export(to: outputURL, as: .mov)
        } catch {
            throw Failure.export(error.localizedDescription)
        }
    }
}
