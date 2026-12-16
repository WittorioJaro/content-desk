import Foundation
import AVFoundation

// The two-path form only reads media. The three-path form writes a synthetic take in a test directory.
@main
struct MediaCheck {
    static func main() async {
        do { try await run() } catch {
            print("Media check failed — \(error.localizedDescription)")
            exit(1)
        }
    }

    static func run() async throws {
        if CommandLine.arguments.dropFirst().first == "--replacement-test" {
            let fm = FileManager.default
            let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try fm.createDirectory(at: dir, withIntermediateDirectories: false)
            defer { try? fm.removeItem(at: dir) }
            let movie = dir.appendingPathComponent("take.mov")
            let good = Data("previous take".utf8)
            try good.write(to: movie)
            do {
                try await SyncEngine.replaceMovie(at: movie) { partial in
                    try Data([1]).write(to: partial)
                    throw POSIXError(.ENOSPC)
                }
                throw SyncEngine.Failure.export("accepted incomplete render")
            } catch let error as POSIXError where error.code == .ENOSPC {}
            guard try Data(contentsOf: movie) == good, try fm.contentsOfDirectory(atPath: dir.path) == ["take.mov"] else {
                throw SyncEngine.Failure.export("failed render damaged existing take")
            }
            try await SyncEngine.replaceMovie(at: movie) { try Data([2]).write(to: $0) }
            guard try Data(contentsOf: movie) == Data([2]) else { throw SyncEngine.Failure.export("replacement failed") }
            print("PASS: disk-full failure preserved previous movie and removed partial, retry succeeded")
            return
        }
        let args = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath: $0) }
        if args.count == 1 {
            let report = try await SyncEngine.cadence(args[0], expectedFPS: 30)
            print(String(decoding: try JSONEncoder().encode(report), as: UTF8.self))
            return
        }
        guard args.count == 2 || args.count == 3 else {
            throw SyncEngine.Failure.read("usage: mediacheck phone.mov mic.caf [new-output.mov]")
        }
        if args.count == 3 {
            let aligned = args[2].appendingPathExtension("caf")
            guard !FileManager.default.fileExists(atPath: args[2].path),
                  !FileManager.default.fileExists(atPath: aligned.path) else {
                throw SyncEngine.Failure.export("Test outputs already exist")
            }
            let report = try await SyncEngine.process(videoURL: args[0], audioURL: args[1],
                timestampOffset: nil, keepScratch: false, outputURL: args[2],
                alignedAudioURL: aligned, progress: { _ in })
            print(String(decoding: try JSONEncoder().encode(report), as: UTF8.self))
            return
        }
        let source = AVURLAsset(url: args[0])
        let target = AVURLAsset(url: args[1])
        guard let video = try await source.loadTracks(withMediaType: .video).first,
              let scratch = try await source.loadTracks(withMediaType: .audio).first,
              let mic = try await target.loadTracks(withMediaType: .audio).first else {
            throw SyncEngine.Failure.read("Missing video or audio track")
        }
        let range = try await video.load(.timeRange)
        let a = try await SyncEngine.readMono(asset: source, track: scratch)
        let b = SyncEngine.resample(try await SyncEngine.readMono(asset: target, track: mic), to: a.rate)
        guard let match = SyncEngine.estimate(scratch: a.samples, scratchStart: a.startTime - range.start.seconds,
            external: b.samples, sampleRate: a.rate, hint: nil, duration: range.duration.seconds) else {
            throw SyncEngine.Failure.read("No reliable audio match")
        }
        print("offsetSeconds=\(match.offset + b.startTime) driftPPM=\(match.drift * 1e6) checkpoints=\(match.checkpoints) residualMs=\(match.residualMs)")
    }
}
