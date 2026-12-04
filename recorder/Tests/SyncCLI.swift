import Foundation
import AVFoundation

// Usage: synccli <iphone.mov> <external.wav> <out.mov> [timestampHint] [expectedOffset expectedDriftPPM]
@main
struct SyncCLI {
    static func main() async throws {
        let a = CommandLine.arguments
        let video = URL(fileURLWithPath: a[1]), audio = URL(fileURLWithPath: a[2]), out = URL(fileURLWithPath: a[3])
        let hint = a.count > 4 && a[4] != "-" ? Double(a[4]) : nil
        let t0 = Date()
        let report = try await SyncEngine.process(videoURL: video, audioURL: audio, timestampOffset: hint, keepScratch: true,
                                                  outputURL: out, alignedAudioURL: out.deletingPathExtension().appendingPathExtension("aligned.wav"),
                                                  progress: { print("  …", $0) })
        print(report.summary)
        print("warnings:", report.warnings)
        print(String(format: "took %.1fs", Date().timeIntervalSince(t0)))
        if a.count > 6, let eo = Double(a[5]), let ed = Double(a[6]) {
            let errMs = (report.offsetSeconds - eo) * 1000
            let errPPM = report.driftPPM - ed
            print(String(format: "offset error %.3f ms, drift error %.2f ppm", errMs, errPPM))
        }
        // Verify the OUTPUT file: its DJI track (track 1) must line up with the scratch track (track 2) at start and end.
        let asset = AVURLAsset(url: out)
        let tracks = try await asset.loadTracks(withMediaType: .audio)
        let vt = try await asset.loadTracks(withMediaType: .video)
        print("output: \(vt.count) video, \(tracks.count) audio tracks, duration \(try await asset.load(.duration).seconds)")
        for (i, t) in tracks.enumerated() { print("  audio track \(i) enabled=\(try await t.load(.isEnabled)) range=\(try await t.load(.timeRange).duration.seconds)") }
        guard tracks.count >= 2 else { return }
        let dji = try await SyncEngine.readMono(asset: asset, track: tracks[0])
        let scr = try await SyncEngine.readMono(asset: asset, track: tracks[1])
        let dur = Double(scr.samples.count) / scr.rate
        for t in [2.0, dur / 2, dur - 8] {
            if let m = SyncEngine.measure(scratch: scr.samples, scratchStart: scr.startTime, external: dji.samples, sr: scr.rate,
                                          at: t, window: 5, predicted: t - dji.startTime, radius: 0.2) {
                print(String(format: "  residual at %6.1fs: %+.3f ms (conf %.0f)", t, (m.lag + dji.startTime) * 1000, m.confidence))
            }
        }
    }
}
