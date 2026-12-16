import Foundation
import AVFoundation

func rlog(_ message: String) { print(message) }

@main struct MicCheck {
    @MainActor static func main() async throws {
        setbuf(stdout, nil)
        guard CommandLine.arguments.count >= 3, let seconds = Int(CommandLine.arguments[2]), seconds > 0 else {
            print("Usage: miccheck new.caf seconds [--interrupt]")
            exit(2)
        }
        let file = URL(fileURLWithPath: CommandLine.arguments[1])
        guard !FileManager.default.fileExists(atPath: file.path),
              !FileManager.default.fileExists(atPath: file.appendingPathExtension("json").path) else {
            print("Please use a new file")
            exit(2)
        }
        let simulate = CommandLine.arguments.contains("--interrupt")
        let audio = AudioRecorder()
        let transcript = TranscriptCenter()
        audio.wanted = true
        for _ in 0..<100 {
            if audio.isRunning && !audio.levels.isEmpty { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        guard audio.isRunning else { print("Mic unavailable"); exit(1) }
        print("Input", audio.selectedName, audio.formatText, Date())
        audio.setTap(transcript.begin(takeID: "MIC_CHECK"))
        audio.start(url: file)
        let clock = ContinuousClock()
        let start = clock.now
        for i in 1...seconds {
            try await clock.sleep(until: start.advanced(by: .seconds(i)))
            #if MIC_CHECK
            if simulate && i == 3 { audio.simulateLostInput() }
            #endif
            if i == 1 || i % 10 == 0 {
                print(i, "seconds", transcript.position, "levels", audio.levels, "no signal", audio.noSignal, "segments", transcript.data.chunks.count)
            }
        }
        let info: AudioTakeInfo? = await withCheckedContinuation { c in audio.stop { c.resume(returning: $0) } }
        audio.wanted = false
        audio.setTap(nil)
        let result = await transcript.finishTake().value
        try JSONEncoder().encode(result).write(to: file.appendingPathExtension("json"), options: .withoutOverwriting)
        guard let info else { exit(1) }
        print("duration", Double(info.frames)/info.sampleRate, "gaps", info.gapCount, "write errors", info.writeErrors, "segments", result.chunks.count)
        guard Double(info.frames)/info.sampleRate >= Double(seconds) - 0.5, info.gapCount == (simulate ? 1 : 0), info.writeErrors == 0 else { exit(1) }
    }
}
