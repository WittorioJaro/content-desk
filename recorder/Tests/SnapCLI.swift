import Foundation

// Runs the live finger-snap detector over a recording, the way the Record step feeds it (small buffers, in order).
// Usage: snapcli <mono 16-bit WAV> [sensitivity 0..1]   ->  one snap per line: time strength level
@main
struct SnapCLI {
    static func main() throws {
        let a = CommandLine.arguments
        let data = try Data(contentsOf: URL(fileURLWithPath: a[1]))
        let sens = a.count > 2 ? Double(a[2]) ?? 0.5 : 0.5
        // minimal WAV reader: fmt + data chunks, 16-bit PCM mono
        var off = 12, rate = 48000.0, samples: [Float] = []
        while off + 8 <= data.count {
            let id = String(decoding: data[off..<off + 4], as: UTF8.self)
            let len = Int(data[off + 4..<off + 8].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
            if id == "fmt " { rate = Double(data[off + 12..<off + 16].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }) }
            if id == "data" {
                let n = min(len, data.count - off - 8) / 2
                samples = [Float](repeating: 0, count: n)
                data.withUnsafeBytes { raw in
                    for i in 0..<n { samples[i] = Float(raw.loadUnaligned(fromByteOffset: off + 8 + i * 2, as: Int16.self)) / 32768 }
                }
                break
            }
            off += 8 + len + (len & 1)
        }
        let det = SoundEventDetector(sampleRate: rate, snapSensitivity: sens)
        var i = 0
        while i < samples.count { let j = min(samples.count, i + 1024); det.process(Array(samples[i..<j])); i = j }
        det.finish()
        for s in det.snaps { print(String(format: "%.3f %.1f %.1f", s.time, s.strength, s.level)) }
    }
}
