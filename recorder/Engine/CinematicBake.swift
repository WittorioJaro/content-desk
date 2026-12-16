import AVFoundation
import Cinematic
import CoreVideo
import Metal
import VideoToolbox

/// A Cinematic-mode file from the iPhone holds a sharp video plus a depth (disparity) track and the focus
/// decisions; Photos/Final Cut apply the blur at playback. ffmpeg (the editor) only sees the sharp video, so we
/// render the blur into a plain movie here, before sync. Audio tracks are copied untouched and every timestamp
/// is kept, so sync and transcripts line up exactly as with the original.
enum CinematicBake {
    enum Failure: LocalizedError {
        case setup(String), render(String)
        var errorDescription: String? {
            switch self {
            case .setup(let s): return "Couldn't start the Cinematic render: \(s)"
            case .render(let s): return "Cinematic render failed: \(s)"
            }
        }
    }

    static func isCinematic(_ url: URL) async -> Bool {
        await CNAssetInfo.isCinematic(asset: AVURLAsset(url: url))
    }

    /// Returns `rendered` if it's already a finished render of `source`, else renders it (atomically).
    static func ensureRendered(source: URL, rendered: URL, progress: @escaping (Double) -> Void) async throws {
        let fm = FileManager.default
        if let r = try? fm.attributesOfItem(atPath: rendered.path)[.modificationDate] as? Date,
           let s = try? fm.attributesOfItem(atPath: source.path)[.modificationDate] as? Date, r >= s { return }
        let tmp = rendered.deletingLastPathComponent()
            .appendingPathComponent(".\(rendered.deletingPathExtension().lastPathComponent).partial.mov")
        try? fm.removeItem(at: tmp)
        do {
            try await render(source: source, to: tmp, progress: progress)
            try? fm.removeItem(at: rendered)
            try fm.moveItem(at: tmp, to: rendered)
        } catch {
            try? fm.removeItem(at: tmp)
            throw error
        }
    }

    static func render(source: URL, to output: URL, progress: @escaping (Double) -> Void) async throws {
        let asset = AVURLAsset(url: source, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
        let info = try await CNAssetInfo(asset: asset)
        let script = try await CNScript(asset: asset)
        let sessionAttrs = try await CNRenderingSession.Attributes(asset: asset)
        guard let gpu = MTLCreateSystemDefaultDevice(), let queue = gpu.makeCommandQueue() else {
            throw Failure.setup("no Metal device")
        }
        let renderer = CNRenderingSession(commandQueue: queue, sessionAttributes: sessionAttrs,
                                          preferredTransform: info.preferredTransform, quality: .exportHigh)

        let videoTrack = info.cinematicVideoTrack
        let formats = try await videoTrack.load(.formatDescriptions)
        guard let srcDesc = formats.first else { throw Failure.setup("video track has no format") }
        let dims = CMVideoFormatDescriptionGetDimensions(srcDesc)
        let ext = CMFormatDescriptionGetExtensions(srcDesc) as? [String: Any] ?? [:]
        let bits = (ext[kCMFormatDescriptionExtension_BitsPerComponent as String] as? Int) ?? 8
        let tenBit = bits > 8
        let pixelFormat = tenBit ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        let duration = info.timeRange.duration.seconds
        let dataRate = try await videoTrack.load(.estimatedDataRate)
        let transform = try await videoTrack.load(.preferredTransform)

        // Reader: picture, depth and per-frame focus metadata (in lockstep), plus every audio track as-is.
        let reader = try AVAssetReader(asset: asset)
        let gpuBuffers: [String: Any] = [kCVPixelBufferMetalCompatibilityKey as String: true,
                                         kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()]
        let videoOut = AVAssetReaderTrackOutput(track: videoTrack, outputSettings:
            gpuBuffers.merging([kCVPixelBufferPixelFormatTypeKey as String: pixelFormat]) { $1 })
        let depthOut = AVAssetReaderTrackOutput(track: info.cinematicDisparityTrack, outputSettings:
            gpuBuffers.merging([kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_DisparityFloat16]) { $1 })
        let metaOut = AVAssetReaderTrackOutput(track: info.cinematicMetadataTrack, outputSettings: nil)
        for o in [videoOut, depthOut, metaOut] {
            o.alwaysCopiesSampleData = false
            guard reader.canAdd(o) else { throw Failure.setup("can't read the Cinematic tracks") }
            reader.add(o)
        }

        try? FileManager.default.removeItem(at: output)
        let writer = try AVAssetWriter(outputURL: output, fileType: .mov)

        var audio: [(AVAssetReaderTrackOutput, AVAssetWriterInput)] = []
        for track in try await asset.loadTracks(withMediaType: .audio) {
            let hint = try await track.load(.formatDescriptions).first
            let out = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
            out.alwaysCopiesSampleData = false
            let inp = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
            inp.expectsMediaDataInRealTime = false
            guard reader.canAdd(out), writer.canAdd(inp) else { continue }
            reader.add(out)
            writer.add(inp)
            audio.append((out, inp))
        }

        // Keep the original's color (SDR / HLG) and bit depth; a bit above its bitrate so the blur doesn't cost detail.
        var compression: [String: Any] = [
            AVVideoAverageBitRateKey: max(Int(Double(dataRate) * 1.25), 40_000_000),
            AVVideoExpectedSourceFrameRateKey: Int((try? await videoTrack.load(.nominalFrameRate)).map { $0.rounded() } ?? 30),
            AVVideoAllowFrameReorderingKey: true,
        ]
        if tenBit { compression[AVVideoProfileLevelKey] = kVTProfileLevel_HEVC_Main10_AutoLevel as String }
        var settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.hevc,
            AVVideoWidthKey: Int(dims.width),
            AVVideoHeightKey: Int(dims.height),
            AVVideoCompressionPropertiesKey: compression,
        ]
        if let p = ext[kCMFormatDescriptionExtension_ColorPrimaries as String],
           let t = ext[kCMFormatDescriptionExtension_TransferFunction as String],
           let m = ext[kCMFormatDescriptionExtension_YCbCrMatrix as String] {
            settings[AVVideoColorPropertiesKey] = [AVVideoColorPrimariesKey: p, AVVideoTransferFunctionKey: t,
                                                   AVVideoYCbCrMatrixKey: m]
        }
        let videoIn = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        videoIn.expectsMediaDataInRealTime = false
        videoIn.transform = transform
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: videoIn, sourcePixelBufferAttributes:
            gpuBuffers.merging([kCVPixelBufferPixelFormatTypeKey as String: pixelFormat,
                                kCVPixelBufferWidthKey as String: Int(dims.width),
                                kCVPixelBufferHeightKey as String: Int(dims.height)]) { $1 })
        guard writer.canAdd(videoIn) else { throw Failure.setup("can't write HEVC video") }
        writer.add(videoIn)

        guard reader.startReading() else { throw Failure.setup(reader.error?.localizedDescription ?? "reader") }
        guard writer.startWriting() else { throw Failure.setup(writer.error?.localizedDescription ?? "writer") }
        writer.startSession(atSourceTime: .zero)   // original timestamps, so offsets vs. the audio stay identical

        let fNumber = script.fNumber
        let tolerance = CMTime(value: 1, timescale: 120)
        /// Touched only from the video queue (and read after every pump has finished).
        final class State { var failure: String?; var depth: CMSampleBuffer?; var meta: CMSampleBuffer? }
        let state = State()

        /// The latest depth / metadata sample at or before `t` (they arrive one per frame, in step with the video).
        func advance(_ out: AVAssetReaderTrackOutput, _ last: CMSampleBuffer?, to t: CMTime) -> CMSampleBuffer? {
            var last = last
            while last == nil || CMSampleBufferGetPresentationTimeStamp(last!) < t - tolerance {
                guard let next = out.copyNextSampleBuffer() else { break }
                if CMSampleBufferGetNumSamples(next) == 0 { continue }
                last = next
            }
            return last
        }

        func renderFrame(_ sample: CMSampleBuffer) -> Bool {
            let t = CMSampleBufferGetPresentationTimeStamp(sample)
            guard let src = CMSampleBufferGetImageBuffer(sample) else { return true }   // skip empty samples
            state.depth = advance(depthOut, state.depth, to: t)
            state.meta = advance(metaOut, state.meta, to: t)
            guard let depthSample = state.depth, let depth = CMSampleBufferGetImageBuffer(depthSample),
                  let meta = state.meta,
                  var attrs = CNRenderingSession.FrameAttributes(sampleBuffer: meta, sessionAttributes: sessionAttrs) else {
                state.failure = "missing depth or focus data at \(String(format: "%.2f", t.seconds)) s"
                return false
            }
            // The script holds the focus track (with its smooth transitions) and the recorded aperture.
            if let frame = script.frame(at: t, tolerance: tolerance) { attrs.focusDisparity = frame.focusDisparity }
            attrs.fNumber = fNumber
            guard let pool = adaptor.pixelBufferPool else { state.failure = "no output buffers"; return false }
            var dst: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, pool, &dst)
            guard let dst, let cmd = queue.makeCommandBuffer() else { state.failure = "out of GPU memory"; return false }
            if let a = CVBufferCopyAttachments(src, .shouldPropagate) { CVBufferSetAttachments(dst, a, .shouldPropagate) }
            guard renderer.encodeRender(to: cmd, frameAttributes: attrs, sourceImage: src, sourceDisparity: depth,
                                        destinationImage: dst) else {
                state.failure = "the renderer rejected frame at \(String(format: "%.2f", t.seconds)) s"
                return false
            }
            cmd.commit()
            cmd.waitUntilCompleted()
            if let e = cmd.error { state.failure = e.localizedDescription; return false }
            guard adaptor.append(dst, withPresentationTime: t) else {
                state.failure = writer.error?.localizedDescription ?? "couldn't write a frame"
                return false
            }
            if duration > 0 { progress(min(1, t.seconds / duration)) }
            return true
        }

        // Each input pulls on its own queue so the writer can interleave audio and video.
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                await pump(videoIn, label: "video") {
                    guard state.failure == nil, let s = videoOut.copyNextSampleBuffer() else { return false }
                    return renderFrame(s) || { reader.cancelReading(); return false }()
                }
            }
            for (i, (out, inp)) in audio.enumerated() {
                group.addTask {
                    await pump(inp, label: "audio\(i)") {
                        guard let s = out.copyNextSampleBuffer() else { return false }
                        return inp.append(s)
                    }
                }
            }
        }

        if let failure = state.failure {
            writer.cancelWriting()
            throw Failure.render(failure)
        }
        if reader.status == .failed {
            writer.cancelWriting()
            throw Failure.render(reader.error?.localizedDescription ?? "couldn't read the iPhone file")
        }
        await writer.finishWriting()
        if writer.status != .completed {
            throw Failure.render(writer.error?.localizedDescription ?? "couldn't finish the file")
        }
        progress(1)
    }

    /// Feeds `input` from `next` whenever it's ready, until `next` returns false; then marks it finished.
    private static func pump(_ input: AVAssetWriterInput, label: String, _ next: @escaping () -> Bool) async {
        let q = DispatchQueue(label: "cinematic.\(label)", qos: .userInitiated)
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            var finished = false
            input.requestMediaDataWhenReady(on: q) {
                while !finished && input.isReadyForMoreMediaData {
                    if !next() {
                        finished = true
                        input.markAsFinished()
                        done.resume()
                    }
                }
            }
        }
    }
}
