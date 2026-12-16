import Foundation

// Run with the main recorder closed. Do not retain any preview frames.
@main
struct PreviewCheck {
    static func main() throws {
        let listener = USBMuxListener()
        let found = DispatchSemaphore(value: 0)
        var device: Int?
        listener.onAttach = { id, props in
            guard props["ConnectionType"] as? String == "USB",
                  props["SerialNumber"] as? String == CommandLine.arguments.last else { return }
            device = id
            found.signal()
        }
        listener.start()
        guard found.wait(timeout: .now()+5) == .success, let device else { exit(2) }
        let queue = DispatchQueue(label: "preview.test")
        let connection = FramedConnection(fd: try USBMux.connect(deviceID: device, port: TetherProtocol.port), callbackQueue: queue)
        var counts = [0,0,0], bytes = [0,0,0]
        var pressure = ""
        let ready = DispatchSemaphore(value: 0)
        connection.onFrame = { type, data in
            if type == .json, case let .state(state)? = try? JSONDecoder().decode(ToMac.self, from: data) {
                guard !state.isRecording else { exit(3) }
                pressure = state.thermal
                ready.signal()
            }
            guard type == .preview || type == .h264Preview || type == .nv12Preview else { return }
            let i = type == .preview ? 0 : type == .h264Preview ? 1 : 2
            counts[i] += 1
            bytes[i] += data.count
        }
        connection.start()
        guard ready.wait(timeout: .now()+5) == .success else { exit(4) }
        connection.sendMessage(ToPhone.setPreview(enabled: true, maxWidth: 960, fps: 15))
        var ok = true
        for index in 0...2 {
            if index == 1 { connection.sendMessage(ToPhone.useHardwarePreview) }
            if index == 2 { connection.sendMessage(ToPhone.useUSBPreview) }
            Thread.sleep(forTimeInterval: 2)
            queue.sync { counts = [0,0,0]; bytes = [0,0,0] }
            Thread.sleep(forTimeInterval: 10)
            queue.sync {
                let other = counts.reduce(0, +) - counts[index]
                print(["JPEG", "H.264", "NV12"][index], "frames/s", Double(counts[index])/10,
                      "bytes/s", bytes[index]/10, "thermal", pressure, "other frames", other)
                if counts[index] == 0 || other > 0 { ok = false }
            }
        }
        connection.sendMessage(ToPhone.setPreview(enabled: false, maxWidth: 960, fps: 15))
        Thread.sleep(forTimeInterval: 0.3)
        connection.close()
        if !ok { exit(1) }
    }
}
