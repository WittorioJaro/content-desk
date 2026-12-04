import Foundation
import Combine

/// The recording engine behind Content Desk's Record step: the same pieces the standalone Tether app had
/// (iPhone link, Mac audio, takes, sync, live transcript, TetherCam installer), without a window of its own.
/// Content Desk starts it as a helper process and draws the interface; see Bridge.swift for the protocol.
final class RecorderModel {
    let link = PhoneLink()
    let audio = AudioRecorder()
    let installer = PhoneInstaller()
    let transcripts = TranscriptCenter()
    let takes: TakeManager
    private var bag: Set<AnyCancellable> = []

    init() {
        takes = TakeManager(link: link, audio: audio, transcripts: transcripts)
        link.$state.receive(on: RunLoop.main).sink { [weak takes] s in takes?.phoneStateChanged(s) }.store(in: &bag)

        // Plugging in the iPhone (or starting with it attached) checks / renews / installs / opens TetherCam.
        link.$usbSerial.removeDuplicates().receive(on: RunLoop.main)
            .sink { [weak installer] in installer?.deviceChanged($0) }.store(in: &bag)
        link.$status.receive(on: RunLoop.main)
            .sink { [weak installer] in installer?.linkChanged(connected: $0 == .connected) }.store(in: &bag)
        // Never replace the phone app while a take is recording or copying.
        Publishers.CombineLatest(takes.$takes, link.$state).receive(on: RunLoop.main)
            .sink { [weak installer] takes, state in
                let busy = (state?.isRecording ?? false)
                    || takes.contains { $0.status.isActive || $0.status == .downloading }
                installer?.setBusy(busy)
            }.store(in: &bag)
    }

    /// Something is recording, copying or syncing: quitting now would lose work.
    var busy: Bool { (link.state?.isRecording ?? false) || takes.takes.contains { $0.status.isBusy } }
}

@main
enum Recorder {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        setvbuf(stdout, nil, _IONBF, 0)
        let model = RecorderModel()
        let bridge = Bridge(model: model)
        bridge.start()
        withExtendedLifetime((model, bridge)) {
            RunLoop.main.run()
        }
    }
}
