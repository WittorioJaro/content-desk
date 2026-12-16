import SwiftUI
import Combine
import AVFoundation

@main
struct TetherCamApp: App {
    @StateObject private var camera: CameraController
    @StateObject private var server: PhoneServer
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let cam = CameraController()
        _camera = StateObject(wrappedValue: cam)
        _server = StateObject(wrappedValue: PhoneServer(camera: cam))
    }

    var body: some Scene {
        WindowGroup {
            PhoneView()
                .environmentObject(camera)
                .environmentObject(server)
                .onAppear {
                    UIApplication.shared.isIdleTimerDisabled = true
                    DeviceStatus.shared.startUpdating()
                    camera.start()
                    server.startListening()
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active {
                        UIApplication.shared.isIdleTimerDisabled = true
                        camera.start()
                        server.startListening() // iOS may reclaim the listening socket while suspended
                    }
                }
        }
    }
}

struct PhoneView: View {
    @EnvironmentObject var camera: CameraController
    @EnvironmentObject var server: PhoneServer
    @State private var now = Date()
    @State private var dimmed = false
    private let ticker = Timer.publish(every: 0.5, on: .main, in: .common).autoconnect()

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            CameraPreview(camera: camera).ignoresSafeArea()
            VStack {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 4) {
                        Label(server.macConnected ? "Mac connected (USB)" : "Waiting for Mac — plug in USB-C and open Tether",
                              systemImage: server.macConnected ? "cable.connector" : "cable.connector.slash")
                            .foregroundStyle(server.macConnected ? .green : .yellow)
                        Text(camera.uiFormat)
                        if camera.uiCooling { Text("Cooling down — camera paused").foregroundStyle(.orange) }
                        Text("Mic: \(DeviceStatus.shared.micName)")
                        if let e = camera.uiError { Text(e).foregroundStyle(.orange) }
                    }
                    .font(.caption.weight(.medium))
                    .padding(8)
                    .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))
                    Spacer()
                    Button { dimmed = true } label: {
                        Image(systemName: "moon.fill").padding(10).background(.black.opacity(0.55), in: Circle())
                    }
                    .foregroundStyle(.white)
                }
                Spacer()
                HStack(spacing: 16) {
                    if camera.uiRecording, let start = camera.uiRecordingStart {
                        Text(timecode(now.timeIntervalSince(start)))
                            .font(.system(.title3, design: .monospaced).weight(.semibold))
                            .padding(.horizontal, 10).padding(.vertical, 4)
                            .background(.red, in: RoundedRectangle(cornerRadius: 6))
                    }
                    Button {
                        if camera.uiRecording { camera.stopRecording() }
                        else { camera.startRecording(takeId: "TAKE_" + Self.stamp()) }
                    } label: {
                        ZStack {
                            Circle().stroke(.white, lineWidth: 4).frame(width: 72, height: 72)
                            if camera.uiRecording {
                                RoundedRectangle(cornerRadius: 6).fill(.red).frame(width: 30, height: 30)
                            } else {
                                Circle().fill(.red).frame(width: 58, height: 58)
                            }
                        }
                    }
                    .disabled(camera.uiCooling)
                }
            }
            .padding()
            .foregroundStyle(.white)

            if dimmed {
                // Saves battery & heat on long takes. Recording continues; tap to wake.
                Color.black.ignoresSafeArea()
                    .overlay(alignment: .bottom) {
                        Text(camera.uiRecording ? "● REC — tap to wake" : "Tap to wake")
                            .font(.caption).foregroundStyle(.gray).padding(.bottom, 30)
                    }
                    .onTapGesture { dimmed = false }
            }
        }
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
        .onReceive(ticker) { now = $0 }
    }

    static func stamp() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd_HHmmss"
        return f.string(from: Date())
    }

    private func timecode(_ t: TimeInterval) -> String {
        let s = Int(max(t, 0))
        return String(format: "%02d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
    }
}

struct CameraPreview: UIViewRepresentable {
    let camera: CameraController

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    func makeUIView(context: Context) -> PreviewView {
        let v = PreviewView()
        v.previewLayer.videoGravity = .resizeAspect
        camera.attachPreviewLayer(v.previewLayer)
        return v
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}
