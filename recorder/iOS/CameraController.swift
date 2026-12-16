import AVFoundation
import CoreImage
import VideoToolbox
import UIKit
import Accelerate

/// Owns the capture session. Recording happens 100% locally on the iPhone with AVCaptureMovieFileOutput
/// (nothing about the recorded video depends on the USB link). A separate low-res stream feeds the Mac preview.
final class CameraController: NSObject, ObservableObject {
    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "tether.session", qos: .userInitiated)
    private let previewQueue = DispatchQueue(label: "tether.preview", qos: .utility)
    private let movieOutput = AVCaptureMovieFileOutput()
    private let dataOutput = AVCaptureVideoDataOutput()
    /// Only attached while Cinematic is on: the Cinematic algorithm needs its face/body detections.
    private let metadataOutput = AVCaptureMetadataOutput()
    private var videoInput: AVCaptureDeviceInput?
    private var audioInput: AVCaptureDeviceInput?
    private var configured = false

    // sessionQueue state
    private(set) var settings: CameraSettings
    private var formatError: String?
    private var runtimeError: String?
    private var cachedCapabilities = Capabilities()
    private var horizonAngle: CGFloat = 0
    private var appliedAngle: CGFloat = 0
    private let geometryLock = NSLock()
    private var _geometry: (angle: CGFloat, front: Bool) = (90, false)
    /// Rotation of the recorded image and whether it's the front camera (any thread), for the level.
    var captureGeometry: (angle: CGFloat, front: Bool) { geometryLock.withLock { _geometry } }
    private var recordingTakeId: String?
    private var startReported = false
    private var lastFinishedTakeId: String?
    /// Which auto modes we froze for the current take, so we can hand them back afterwards.
    private var heldForTake = (exposure: false, whiteBalance: false)

    // main-thread rotation handling
    private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
    private var rotationObservers: [NSKeyValueObservation] = []
    private weak var previewLayer: AVCaptureVideoPreviewLayer?

    // preview streaming (previewQueue)
    private let previewLock = NSLock()
    private var previewConfig = (enabled: true, maxWidth: 960, fps: 24)
    private var lastPreviewTime: CFTimeInterval = 0
    private var hardware = false
    private var usb = false
    private var stressed = false
    var usbSink: ((Data) -> Void)?
    func useUSBPreview() { previewLock.withLock { usb = true } }
    private var limited = false
    private var previewDrops = 0
    private var paused = false
    private var cooling = false
    private var remoteIdle = false
    @Published var uiCooling = false

    private func updateStandby() {
        guard configured, !isRecording else { return }
        let thermal = ProcessInfo.processInfo.thermalState
        if thermal == .critical || (!session.isRunning && thermal == .serious && cinematicOn) || (session.isRunning && videoInput?.device.systemPressureState.level == .critical) {
            cooling = true
        } else if thermal == .nominal || thermal == .fair {
            cooling = false
        }
        let standby = cooling || remoteIdle
        if standby && session.isRunning { session.stopRunning() }
        if !standby && !session.isRunning { session.startRunning() }
        let show = cooling
        DispatchQueue.main.async { if self.uiCooling != show { self.uiCooling = show } }
    }

    func setRemoteIdle(_ idle: Bool) {
        sessionQueue.async {
            self.remoteIdle = idle
            self.updateStandby()
        }
    }
    private var warning: String?
    private var lastDuration = 0.0
    private var lastAdvance = 0.0
    private var encoder: MonitorEncoder?
    var hardwareSink: ((Data) -> Void)?
    func useHardware(_ enabled: Bool) { previewLock.withLock { hardware = enabled; usb = false } }

    // Only the session queue changes connections. Once shed during a take, the
    // remote preview stays off until finalization to avoid repeatedly reconfiguring capture.
    private func pauseMonitor(_ value: Bool) {
        guard paused != value else { return }
        paused = value
        dataOutput.connection(with: .video)?.isEnabled = !value
        if value { previewQueue.async { self.encoder = nil } }
    }

    private func monitorCapture(_ state: inout PhoneState) {
        guard let device = videoInput?.device else { return }
        let pressure = device.systemPressureState.level
        state.cameraPressure = pressure.rawValue
        let hot = pressure == .serious || pressure == .critical || pressure == .shutdown ||
            state.thermal == "serious" || state.thermal == "critical"
        let drops = previewLock.withLock {
            stressed = hot || previewDrops >= 3
            limited = state.isRecording || hot || pressure == .fair || state.thermal == "fair"
            return previewDrops
        }
        if state.isRecording {
            let now = CACurrentMediaTime()
            if state.recordingSeconds > lastDuration {
                lastAdvance = now
                lastDuration = state.recordingSeconds
            } else if now - lastAdvance > 1.5 && movieOutput.isRecording {
                warning = "Recording clock stalled — check camera"
            }
            // Keep a low-rate monitor at serious pressure. Critical pressure or a
            // stalled movie clock takes precedence over all preview work.
            if pressure == .critical || pressure == .shutdown || state.thermal == "critical" || warning != nil {
                pauseMonitor(true)
            }
            state.captureWarning = warning ?? (hot ? "High camera load" : nil)
            state.previewDrops = drops
        }
        state.previewPaused = paused
    }

    private let ciContext = CIContext(options: [.cacheIntermediates: false])
    private let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
    /// Called with a JPEG frame. Set once at startup.
    var previewSink: ((Data) -> Void)?
    /// Returns false when the link is congested or absent (frame is skipped, never queued).
    var canSendPreview: (() -> Bool)?

    // Events, delivered on the session queue.
    var onRecordingStarted: ((_ takeId: String, _ file: String, _ startHost: Double?) -> Void)?
    var onRecordingFinished: ((_ takeId: String, _ file: String, _ size: Int64, _ error: String?) -> Void)?
    /// What Cinematic is tracking, delivered on the metadata queue (~15 Hz; an empty list when it stops).
    var onSubjects: (([Subject]) -> Void)?
    private let metadataQueue = DispatchQueue(label: "tether.metadata", qos: .userInitiated)
    private let subjectsLock = NSLock()
    private var _latestSubjects: [Subject] = []
    private var lastSubjectsSent: CFTimeInterval = 0
    private var sentEmptySubjects = true

    private let flagLock = NSLock()
    private var _isRecording = false
    var isRecording: Bool { flagLock.withLock { _isRecording } }

    // UI (main thread)
    @Published var uiRecording = false
    @Published var uiRecordingStart: Date?
    @Published var uiFormat = ""
    @Published var uiError: String?

    static let recordingsDirectory: URL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    private static let settingsKey = "cameraSettings"

    override init() {
        if let data = UserDefaults.standard.data(forKey: Self.settingsKey),
           let s = try? JSONDecoder().decode(CameraSettings.self, from: data) {
            settings = s
        } else {
            settings = CameraSettings()
        }
        super.init()
    }

    // MARK: - Lifecycle

    func start() {
        Task {
            _ = await AVCaptureDevice.requestAccess(for: .video)
            _ = await AVCaptureDevice.requestAccess(for: .audio)
            sessionQueue.async {
                self.configureIfNeeded()
                self.updateStandby()
            }
        }
    }

    func attachPreviewLayer(_ layer: AVCaptureVideoPreviewLayer) {
        previewLayer = layer
        layer.session = session
        sessionQueue.async {
            let dev = self.videoInput?.device
            DispatchQueue.main.async { self.rebuildRotationCoordinator(device: dev) }
        }
    }

    private func configureIfNeeded() {
        guard !configured else { return }
        configured = true
        session.beginConfiguration()
        session.sessionPreset = .inputPriority
        session.automaticallyConfiguresCaptureDeviceForWideColor = false
        if let mic = AVCaptureDevice.default(for: .audio),
           let input = try? AVCaptureDeviceInput(device: mic),
           session.canAddInput(input) {
            session.addInput(input)
            audioInput = input
        }
        // Write a movie fragment header every 10 s so a power loss or crash never loses the recording.
        movieOutput.movieFragmentInterval = CMTime(seconds: 10, preferredTimescale: 600)
        if session.canAddOutput(movieOutput) { session.addOutput(movieOutput) }
        dataOutput.automaticallyConfiguresOutputBufferDimensions = false
        dataOutput.deliversPreviewSizedOutputBuffers = true
        dataOutput.alwaysDiscardsLateVideoFrames = true
        dataOutput.setSampleBufferDelegate(self, queue: previewQueue)
        if session.canAddOutput(dataOutput) { session.addOutput(dataOutput) }
        session.commitConfiguration()
        _ = applySettingsOnQueue(settings)

        let nc = NotificationCenter.default
        nc.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) { [weak self] note in
            guard let self else { return }
            let err = note.userInfo?[AVCaptureSessionErrorKey] as? AVError
            self.sessionQueue.async {
                self.runtimeError = "Camera error: \(err?.localizedDescription ?? "unknown")"
                self.publishUI()
                // Try to recover (e.g. media services reset).
                self.updateStandby()
            }
        }
        nc.addObserver(forName: AVCaptureSession.wasInterruptedNotification, object: session, queue: nil) { [weak self] note in
            var reason = "interrupted"
            if let raw = note.userInfo?[AVCaptureSessionInterruptionReasonKey] as? Int,
               let r = AVCaptureSession.InterruptionReason(rawValue: raw) {
                switch r {
                case .videoDeviceNotAvailableInBackground: reason = "app is in the background"
                case .audioDeviceInUseByAnotherClient: reason = "microphone in use by another app"
                case .videoDeviceInUseByAnotherClient: reason = "camera in use by another app"
                case .videoDeviceNotAvailableDueToSystemPressure: reason = "phone is too hot"
                default: break
                }
            }
            self?.sessionQueue.async { self?.runtimeError = "Camera \(reason)"; self?.publishUI() }
        }
        nc.addObserver(forName: AVCaptureSession.interruptionEndedNotification, object: session, queue: nil) { [weak self] _ in
            self?.sessionQueue.async { self?.runtimeError = nil; self?.publishUI() }
        }
    }

    // MARK: - Devices & formats

    private func device(for lens: Lens, cinematic: Bool = false) -> AVCaptureDevice? {
        if cinematic { return cinematicDevice(front: lens == .front) }
        switch lens {
        case .wide: return AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
        case .ultraWide: return AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back)
        case .telephoto: return AVCaptureDevice.default(.builtInTelephotoCamera, for: .video, position: .back)
        case .front: return AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
        }
    }

    /// Cinematic needs a depth-capable virtual camera: Dual Wide (1× main + ultra wide for depth) on the back,
    /// TrueDepth on the front. The first one that has a Cinematic format wins.
    private func cinematicDevice(front: Bool) -> AVCaptureDevice? {
        let types: [AVCaptureDevice.DeviceType] = front ? [.builtInTrueDepthCamera]
                                                        : [.builtInDualWideCamera, .builtInTripleCamera, .builtInDualCamera]
        for t in types {
            if let d = AVCaptureDevice.default(t, for: .video, position: front ? .front : .back),
               d.formats.contains(where: \.isCinematicVideoCaptureSupported) { return d }
        }
        return nil
    }

    private lazy var cinematicSupported: Bool = cinematicDevice(front: false) != nil || cinematicDevice(front: true) != nil

    private static func supportsCinematic(_ f: AVCaptureDevice.Format, fps: Int) -> Bool {
        guard f.isCinematicVideoCaptureSupported, let r = f.videoFrameRateRangeForCinematicVideo else { return false }
        return r.minFrameRate <= Double(fps) + 0.01 && r.maxFrameRate >= Double(fps) - 0.01
    }

    private static func is4K(_ f: AVCaptureDevice.Format) -> Bool {
        let d = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
        return d.width == 3840 && d.height == 2160
    }

    private static func supports(_ f: AVCaptureDevice.Format, fps: Int) -> Bool {
        let r = Double(fps)
        return f.videoSupportedFrameRateRanges.contains { $0.minFrameRate <= r + 0.01 && $0.maxFrameRate >= r - 0.01 }
    }

    private static func isTenBit(_ f: AVCaptureDevice.Format) -> Bool {
        let sub = CMFormatDescriptionGetMediaSubType(f.formatDescription)
        return sub == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange || sub == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange
    }

    private static func colorSpace(_ c: ColorMode) -> AVCaptureColorSpace {
        switch c {
        case .sdr: return .sRGB
        case .hlg: return .HLG_BT2020
        case .appleLog: return .appleLog
        }
    }

    private func candidateFormats(_ dev: AVCaptureDevice, _ s: CameraSettings) -> [AVCaptureDevice.Format] {
        let wantTenBit = s.color != .sdr || s.codec.isProRes
        let cs = Self.colorSpace(s.color)
        let list = dev.formats.filter { f in
            guard f.supportedColorSpaces.contains(cs) else { return false }
            // Cinematic prefers 4K but takes the best Cinematic format there is (older phones are 1080p only).
            if s.cinematic { return Self.supportsCinematic(f, fps: s.fps) && Self.supports(f, fps: s.fps) }
            return Self.is4K(f) && Self.supports(f, fps: s.fps)
        }
        func score(_ f: AVCaptureDevice.Format) -> Int {
            var sc = 0
            if Self.is4K(f) { sc += 2000 }
            if Self.isTenBit(f) == wantTenBit { sc += 1000 }
            let sub = CMFormatDescriptionGetMediaSubType(f.formatDescription)
            if sub == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange || sub == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange { sc += 100 }
            if f.isVideoBinned { sc -= 300 }
            let maxFR = f.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? 0
            sc -= Int(maxFR) // prefer the format whose max fps is closest to what we need
            return sc
        }
        return list.sorted { score($0) > score($1) }
    }

    private func computeCapabilities(_ dev: AVCaptureDevice) -> Capabilities {
        var c = Capabilities()
        c.cinematic = cinematicSupported
        let cine = cinematicOn
        if cine {
            c.lenses = [Lens.wide, .front].filter { cinematicDevice(front: $0 == .front) != nil }
        } else {
            c.lenses = Lens.allCases.filter { device(for: $0) != nil }
        }
        let usable = cine ? dev.formats.filter(\.isCinematicVideoCaptureSupported) : dev.formats.filter(Self.is4K)
        c.fpsOptions = [24, 25, 30, 48, 50, 60, 100, 120].filter { fps in
            usable.contains { Self.supports($0, fps: fps) && (!cine || Self.supportsCinematic($0, fps: fps)) }
        }
        c.codecs = VideoCodec.allCases
        c.colors = ColorMode.allCases.filter { mode in usable.contains { $0.supportedColorSpaces.contains(Self.colorSpace(mode)) } }
        let f = dev.activeFormat
        c.minISO = f.minISO
        c.maxISO = f.maxISO
        c.minShutter = f.minExposureDuration.seconds.finiteOrZero
        c.maxShutter = min(f.maxExposureDuration.seconds.finiteOrZero, 1.0 / Double(settings.fps))
        c.minBias = max(dev.minExposureTargetBias, -4)
        c.maxBias = min(dev.maxExposureTargetBias, 4)
        let z = zoomRange(dev)
        c.minZoom = Double(z.lowerBound / zoomScale(dev))
        c.maxZoom = Double(z.upperBound / zoomScale(dev))
        c.supportsManualExposure = dev.isExposureModeSupported(.custom)
        c.supportsManualWB = dev.isLockingWhiteBalanceWithCustomDeviceGainsSupported
        c.supportsManualFocus = !cine && dev.isLockingFocusWithCustomLensPositionSupported
        return c
    }

    // MARK: - Cinematic

    /// Cinematic capture is enabled on the current input (sessionQueue).
    private var cinematicOn: Bool { videoInput?.isCinematicVideoCaptureEnabled ?? false }

    /// Turns Cinematic capture on or off for the current input and format. Returns whether it's on.
    private func setCinematic(_ on: Bool) -> Bool {
        guard let input = videoInput else { return false }
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        if on, input.isCinematicVideoCaptureSupported {
            input.isCinematicVideoCaptureEnabled = true
            if !session.outputs.contains(metadataOutput), session.canAddOutput(metadataOutput) { session.addOutput(metadataOutput) }
            // Setting types the output doesn't offer raises an Objective-C exception (a crash): check first,
            // and run without Cinematic rather than risk it.
            let required = metadataOutput.requiredMetadataObjectTypesForCinematicVideoCapture
            guard session.outputs.contains(metadataOutput),
                  Set(required).isSubset(of: Set(metadataOutput.availableMetadataObjectTypes)) else {
                input.isCinematicVideoCaptureEnabled = false
                if session.outputs.contains(metadataOutput) { session.removeOutput(metadataOutput) }
                return false
            }
            metadataOutput.metadataObjectTypes = required
            metadataOutput.setMetadataObjectsDelegate(self, queue: metadataQueue)
            return true
        }
        if session.outputs.contains(metadataOutput) {
            metadataOutput.metadataObjectTypes = []
            session.removeOutput(metadataOutput)
        }
        if input.isCinematicVideoCaptureEnabled { input.isCinematicVideoCaptureEnabled = false }
        subjectsLock.withLock { _latestSubjects = [] }
        metadataQueue.async { self.publishSubjects([], force: true) }
        return false
    }

    /// Cinematic runs on a virtual camera that may hop between its lenses on its own (to the ultra wide when
    /// something is close or the light is low), which looks like the picture zooming in and out. Keep it on the
    /// 1× main camera; the other lens still feeds the depth.
    private func lockToMainLens(_ dev: AVCaptureDevice) {
        guard dev.isVirtualDevice,
              let main = dev.constituentDevices.first(where: { $0.deviceType == .builtInWideAngleCamera }),
              (try? dev.lockForConfiguration()) != nil else { return }
        defer { dev.unlockForConfiguration() }
        // `.locked` keeps the lens that's active now, which at the 1× zoom we just set is the main camera.
        if dev.primaryConstituentDeviceSwitchingBehavior != .unsupported, dev.activePrimaryConstituent == main {
            dev.setPrimaryConstituentDeviceSwitchingBehavior(.locked, restrictedSwitchingBehaviorConditions: [])
        }
    }

    /// Zoom factors we show are relative to the 1× main camera; a virtual camera (Cinematic's Dual Wide)
    /// counts from its widest lens, so its 1× main camera sits at 2.
    private func zoomScale(_ dev: AVCaptureDevice) -> CGFloat {
        let m = dev.displayVideoZoomFactorMultiplier
        return m > 0 ? 1 / m : 1
    }

    private func zoomRange(_ dev: AVCaptureDevice) -> ClosedRange<CGFloat> {
        if cinematicOn {
            let f = dev.activeFormat
            let lo = max(f.videoMinZoomFactorForCinematicVideo, dev.minAvailableVideoZoomFactor)
            let hi = min(f.videoMaxZoomFactorForCinematicVideo, dev.maxAvailableVideoZoomFactor)
            if hi > lo { return lo...hi }
        }
        return dev.minAvailableVideoZoomFactor...min(dev.maxAvailableVideoZoomFactor, 15 * zoomScale(dev))
    }

    // MARK: - Settings

    func apply(_ s: CameraSettings, completion: @escaping (String?) -> Void) {
        sessionQueue.async {
            self.configureIfNeeded()
            completion(self.applySettingsOnQueue(s))
        }
    }

    private func applySettingsOnQueue(_ requested: CameraSettings) -> String? {
        // Behaviour-only change (no format change): apply instantly without touching the session.
        var formatOnly = requested
        formatOnly.lockOnRecord = settings.lockOnRecord
        if formatOnly == settings, videoInput != nil {
            settings = requested
            if let data = try? JSONEncoder().encode(requested) { UserDefaults.standard.set(data, forKey: Self.settingsKey) }
            return nil
        }
        if isRecording { return "Can't change the camera format while recording." }
        var s = requested
        var error: String?
        if s.cinematic {
            if s.lens != .front { s.lens = .wide }
            if cinematicDevice(front: s.lens == .front) == nil { s.lens = .wide }
            if cinematicDevice(front: false) == nil {
                s.cinematic = false
                error = "Cinematic mode isn't available on this iPhone."
            }
        }
        if device(for: s.lens, cinematic: s.cinematic) == nil { s.lens = .wide }
        guard let dev = device(for: s.lens, cinematic: s.cinematic) else { return "No camera available." }

        _ = setCinematic(false)   // formats and cameras can only change with Cinematic off
        session.beginConfiguration()
        if videoInput?.device != dev {
            if let old = videoInput { session.removeInput(old); videoInput = nil }
            if let input = try? AVCaptureDeviceInput(device: dev), session.canAddInput(input) {
                session.addInput(input)
                videoInput = input
                // A virtual camera (Cinematic's Dual Wide) opens on its ultra wide: go to the 1× main camera now,
                // so the picture never jumps to 0.5× while the format is chosen.
                if dev.isVirtualDevice, (try? dev.lockForConfiguration()) != nil {
                    let z = zoomScale(dev)
                    if z >= dev.minAvailableVideoZoomFactor && z <= dev.maxAvailableVideoZoomFactor { dev.videoZoomFactor = z }
                    dev.unlockForConfiguration()
                }
            }
        }
        session.commitConfiguration()
        guard videoInput != nil else { return "Could not open the \(s.lens.label) camera." }

        var candidates = candidateFormats(dev, s)
        let scope = s.cinematic ? "in Cinematic mode" : "on this lens"
        if candidates.isEmpty && s.color != .sdr {
            error = "\(s.color.label) isn't available \(s.cinematic ? "" : "at 4K ")\(s.fps) fps \(scope). Using SDR."
            s.color = .sdr
            candidates = candidateFormats(dev, s)
        }
        if candidates.isEmpty {
            error = "\(s.cinematic ? "" : "4K ")\(s.fps) fps isn't available \(scope). Using 30 fps."
            s.fps = 30
            candidates = candidateFormats(dev, s)
        }
        var chosen = false
        for fmt in candidates.prefix(8) {
            setFormat(dev, fmt, s)
            if s.cinematic { _ = setCinematic(true) }
            if movieOutput.availableVideoCodecTypes.contains(s.codec.avType) { chosen = true; break }
            if s.cinematic { _ = setCinematic(false) }
        }
        if !chosen {
            if let first = candidates.first {
                setFormat(dev, first, s)
                if s.cinematic { _ = setCinematic(true) }
            }
            if s.codec != .hevc {
                error = "\(s.codec.label) isn't available at \(s.fps) fps \(s.color.label)\(s.cinematic ? " in Cinematic mode" : " (ProRes 4K60 needs an external SSD)"). Using HEVC."
            }
            s.codec = .hevc
        }
        if s.cinematic && !cinematicOn {
            error = "Cinematic mode couldn't start with this format."
            s.cinematic = false
        }
        if cinematicOn, let d = videoInput?.device { lockToMainLens(d) }
        // Start at the 1× main camera framing (a virtual camera's zoom 1 is its ultra wide).
        if s.cinematic, let d = videoInput?.device, (try? d.lockForConfiguration()) != nil {
            let r = zoomRange(d)
            d.videoZoomFactor = min(max(zoomScale(d), r.lowerBound), r.upperBound)
            d.unlockForConfiguration()
        }

        settings = s
        if let data = try? JSONEncoder().encode(s) { UserDefaults.standard.set(data, forKey: Self.settingsKey) }
        configureConnections()
        cachedCapabilities = computeCapabilities(dev)
        formatError = error
        publishUI()
        DispatchQueue.main.async { self.rebuildRotationCoordinator(device: dev) }
        return error
    }

    private func setFormat(_ dev: AVCaptureDevice, _ fmt: AVCaptureDevice.Format, _ s: CameraSettings) {
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        do {
            try dev.lockForConfiguration()
            dev.activeFormat = fmt
            let cs = Self.colorSpace(s.color)
            if fmt.supportedColorSpaces.contains(cs) { dev.activeColorSpace = cs }
            let d = CMTime(value: 1, timescale: CMTimeScale(s.fps))
            dev.activeVideoMinFrameDuration = d
            dev.activeVideoMaxFrameDuration = d   // lock the frame rate: AE may never lengthen frames
            if dev.isSmoothAutoFocusSupported { dev.isSmoothAutoFocusEnabled = true }
            dev.unlockForConfiguration()
        } catch {
            formatError = "Could not configure camera: \(error.localizedDescription)"
        }
    }

    private func configureConnections() {
        if let c = movieOutput.connection(with: .video) {
            var out: [String: Any] = [AVVideoCodecKey: settings.codec.avType]
            if settings.bitrate == .high, !settings.codec.isProRes,
               movieOutput.supportedOutputSettingsKeys(for: c).contains(AVVideoCompressionPropertiesKey) {
                let base: Double = settings.codec == .hevc ? 100_000_000 : 150_000_000
                out[AVVideoCompressionPropertiesKey] = [AVVideoAverageBitRateKey: Int(base * max(1, Double(settings.fps) / 30))]
            }
            movieOutput.setOutputSettings(out, for: c)
            if c.isVideoStabilizationSupported { c.preferredVideoStabilizationMode = settings.stabilization.avMode }
        }
        applyRotationOnQueue()
    }

    // MARK: - Rotation

    private func rebuildRotationCoordinator(device: AVCaptureDevice?) {
        rotationObservers = []
        rotationCoordinator = nil
        guard let device else { return }
        let rc = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: previewLayer)
        rotationCoordinator = rc
        if let conn = previewLayer?.connection, conn.isVideoRotationAngleSupported(rc.videoRotationAngleForHorizonLevelPreview) {
            conn.videoRotationAngle = rc.videoRotationAngleForHorizonLevelPreview
        }
        rotationObservers.append(rc.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.new]) { [weak self] rc, _ in
            let a = rc.videoRotationAngleForHorizonLevelPreview
            DispatchQueue.main.async {
                if let conn = self?.previewLayer?.connection, conn.isVideoRotationAngleSupported(a) { conn.videoRotationAngle = a }
            }
        })
        rotationObservers.append(rc.observe(\.videoRotationAngleForHorizonLevelCapture, options: [.initial, .new]) { [weak self] rc, _ in
            let a = rc.videoRotationAngleForHorizonLevelCapture
            self?.sessionQueue.async {
                self?.horizonAngle = a
                self?.applyRotationOnQueue()
            }
        })
    }

    private func applyRotationOnQueue() {
        // Orientation is fixed for the duration of a take.
        guard !movieOutput.isRecording else { return }
        let angle = settings.orientation.fixedAngle ?? horizonAngle
        for c in [movieOutput.connection(with: .video), dataOutput.connection(with: .video)] {
            if let c, c.isVideoRotationAngleSupported(angle) { c.videoRotationAngle = angle }
        }
        appliedAngle = angle
        let front = settings.lens == .front
        geometryLock.withLock { _geometry = (angle, front) }
    }

    /// Converts a point in the (rotated) preview image into the sensor's point-of-interest space.
    private func devicePoint(_ p: CGPoint) -> CGPoint {
        switch Int(appliedAngle.rounded()) % 360 {
        case 90: return CGPoint(x: p.y, y: 1 - p.x)
        case 180: return CGPoint(x: 1 - p.x, y: 1 - p.y)
        case 270: return CGPoint(x: 1 - p.y, y: p.x)
        default: return p
        }
    }

    // MARK: - Manual controls

    private func withDevice(_ body: @escaping (AVCaptureDevice) -> Void) {
        sessionQueue.async {
            guard let dev = self.videoInput?.device else { return }
            do {
                try dev.lockForConfiguration()
                body(dev)
                dev.unlockForConfiguration()
            } catch {
                self.runtimeError = "Could not lock camera: \(error.localizedDescription)"
            }
        }
    }

    func setExposure(mode: ControlMode, iso: Float?, shutter: Double?, bias: Float?) {
        withDevice { dev in
            self.heldForTake.exposure = false   // the user took control mid-take
            switch mode {
            case .auto:
                if dev.isExposureModeSupported(.continuousAutoExposure) { dev.exposureMode = .continuousAutoExposure }
                if let bias {
                    dev.setExposureTargetBias(min(max(bias, dev.minExposureTargetBias), dev.maxExposureTargetBias))
                }
            case .locked:
                if dev.isExposureModeSupported(.locked) { dev.exposureMode = .locked }
            case .manual:
                guard dev.isExposureModeSupported(.custom) else { return }
                let f = dev.activeFormat
                // Never allow a shutter longer than one frame: that would silently drop the frame rate.
                // Clamp in CMTime space so Double->CMTime rounding can't fall outside [minExposureDuration, maxExposureDuration].
                let frameDur = CMTime(value: 1, timescale: CMTimeScale(self.settings.fps))
                let maxDur = CMTimeMinimum(f.maxExposureDuration, frameDur)
                let rawDur = shutter.map { CMTime(seconds: $0, preferredTimescale: 1_000_000_000) } ?? dev.exposureDuration
                let dur = CMTimeMaximum(f.minExposureDuration, CMTimeMinimum(rawDur, maxDur))
                let isoV = min(max(iso ?? dev.iso, f.minISO), f.maxISO)
                dev.setExposureModeCustom(duration: dur, iso: isoV)
            }
        }
    }

    /// Best detected person/pet to focus on in Cinematic mode (prefers face/head, closest to `point` if given).
    private func pickCinematicSubject(at point: CGPoint? = nil) -> Subject? {
        let list = subjectsLock.withLock { _latestSubjects }.filter { $0.id >= 0 }
        let isHead: (Subject) -> Bool = { $0.kind == "face" || $0.kind == "petHead" }
        let isPerson: (Subject) -> Bool = { isHead($0) || $0.kind == "body" || $0.kind == "pet" }
        let dist2: (Subject, CGPoint) -> Double = { s, p in
            let dx = (s.x + s.w / 2) - Double(p.x), dy = (s.y + s.h / 2) - Double(p.y)
            return dx * dx + dy * dy
        }
        if let p = point {
            let px = Double(p.x), py = Double(p.y)
            let contains: (Subject, Double) -> Bool = { s, pad in
                px >= s.x - pad && px <= s.x + s.w + pad && py >= s.y - pad && py <= s.y + s.h + pad
            }
            // Prefer a head/face whose box (with slight margin matching the UI square) contains the click.
            if let head = list.filter({ isHead($0) && contains($0, 0.04) }).min(by: { dist2($0, p) < dist2($1, p) }) {
                return head
            }
            // Clicking on a person's body focuses on their face if we have the matching group, else the body.
            if let body = list.filter({ isPerson($0) && contains($0, 0.02) }).min(by: { ($0.w * $0.h) < ($1.w * $1.h) }) {
                if let g = body.group, g >= 0, let head = list.first(where: { isHead($0) && $0.group == g }) {
                    return head
                }
                return body
            }
            return nil
        }
        let heads = list.filter(isHead)
        if let big = heads.max(by: { ($0.w * $0.h) < ($1.w * $1.h) }) { return big }
        return list.filter(isPerson).max(by: { ($0.w * $0.h) < ($1.w * $1.h) })
    }

    func setFocus(mode: ControlMode, lensPosition: Float?) {
        withDevice { dev in
            // Cinematic owns the focus mode (setting it throws): auto = follow the main subject, lock = stay put.
            if self.cinematicOn {
                let center = CGPoint(x: 0.5, y: 0.5)
                if mode == .auto {
                    if let sub = self.pickCinematicSubject() {
                        dev.setCinematicVideoTrackingFocus(detectedObjectID: sub.id, focusMode: .weak)
                    } else {
                        dev.setCinematicVideoTrackingFocus(at: center, focusMode: .weak)
                    }
                } else {
                    if let sub = self.pickCinematicSubject() {
                        dev.setCinematicVideoTrackingFocus(detectedObjectID: sub.id, focusMode: .strong)
                    } else {
                        dev.setCinematicVideoFixedFocus(at: center, focusMode: .strong)
                    }
                }
                return
            }
            switch mode {
            case .auto:
                if dev.isFocusModeSupported(.continuousAutoFocus) { dev.focusMode = .continuousAutoFocus }
            case .locked:
                if dev.isFocusModeSupported(.locked) { dev.focusMode = .locked }
            case .manual:
                guard dev.isLockingFocusWithCustomLensPositionSupported else { return }
                let pos = min(max(lensPosition ?? dev.lensPosition, 0), 1)
                dev.setFocusModeLocked(lensPosition: pos)
            }
        }
    }

    func setWhiteBalance(mode: ControlMode, temperature: Float?, tint: Float?) {
        withDevice { dev in
            self.heldForTake.whiteBalance = false
            switch mode {
            case .auto:
                if dev.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) { dev.whiteBalanceMode = .continuousAutoWhiteBalance }
            case .locked:
                if dev.isWhiteBalanceModeSupported(.locked) { dev.whiteBalanceMode = .locked }
            case .manual:
                guard dev.isLockingWhiteBalanceWithCustomDeviceGainsSupported else { return }
                let current = dev.temperatureAndTintValues(for: dev.deviceWhiteBalanceGains)
                let tt = AVCaptureDevice.WhiteBalanceTemperatureAndTintValues(
                    temperature: temperature ?? current.temperature, tint: tint ?? current.tint)
                var g = dev.deviceWhiteBalanceGains(for: tt)
                let maxG = dev.maxWhiteBalanceGain
                g.redGain = min(max(g.redGain, 1), maxG)
                g.greenGain = min(max(g.greenGain, 1), maxG)
                g.blueGain = min(max(g.blueGain, 1), maxG)
                dev.setWhiteBalanceModeLocked(with: g)
            }
        }
    }

    func setZoom(_ factor: Double) {
        withDevice { dev in
            let r = self.zoomRange(dev)
            dev.videoZoomFactor = min(max(CGFloat(factor) * self.zoomScale(dev), r.lowerBound), r.upperBound)
        }
    }

    func focusAndExpose(at p: CGPoint) {
        withDevice { dev in
            let poi = self.devicePoint(p)
            if self.cinematicOn {
                // Tap on a detected face/person locks onto that detectedObjectID (using `at: point` on a face
                // can instead grab the background as a salient object and lock focus behind the subject).
                if let sub = self.pickCinematicSubject(at: p) {
                    dev.setCinematicVideoTrackingFocus(detectedObjectID: sub.id, focusMode: .strong)
                } else {
                    dev.setCinematicVideoTrackingFocus(at: poi, focusMode: .strong)
                }
            } else if dev.isFocusPointOfInterestSupported, dev.focusMode != .locked {
                dev.focusPointOfInterest = poi
                dev.focusMode = .continuousAutoFocus
            }
            if dev.isExposurePointOfInterestSupported, dev.exposureMode != .custom, dev.exposureMode != .locked {
                dev.exposurePointOfInterest = poi
                dev.exposureMode = .continuousAutoExposure
            }
        }
    }

    func setPreview(enabled: Bool, maxWidth: Int, fps: Int) {
        previewLock.withLock {
            previewConfig = (enabled, min(max(maxWidth, 320), 1920), min(max(fps, 1), 30))
        }
    }

    // MARK: - Recording

    func startRecording(takeId: String) {
        sessionQueue.async {
            guard !self.isRecording else { return }
            self.remoteIdle = false
            self.updateStandby()
            guard self.session.isRunning else {
                self.onRecordingFinished?(takeId, "", 0, self.cooling ? "Camera cooling down" : "Camera isn't running")
                return
            }
            let safe = takeId.replacingOccurrences(of: "/", with: "_")
            let url = Self.recordingsDirectory.appendingPathComponent("\(safe).mov")
            guard !FileManager.default.fileExists(atPath: url.path) else {
                self.onRecordingFinished?(takeId, "", 0, "Take already exists")
                return
            }
            self.applyRotationOnQueue()
            self.lastAdvance = CACurrentMediaTime()
            self.lastDuration = 0
            self.warning = nil
            self.previewLock.withLock { self.previewDrops = 0; self.limited = true }
            self.pauseMonitor(false)
            self.holdAutoModesForTake()
            self.recordingTakeId = takeId
            self.startReported = false
            self.flagLock.withLock { self._isRecording = true }
            self.movieOutput.startRecording(to: url, recordingDelegate: self)
        }
    }

    /// Freeze auto exposure / auto WB at their current values so they can't pump during the take.
    /// Manual or already-locked settings are left exactly as they are. Runs on the session queue.
    private func holdAutoModesForTake() {
        heldForTake = (false, false)
        guard settings.lockOnRecord, let dev = videoInput?.device else { return }
        do {
            try dev.lockForConfiguration()
            if dev.exposureMode == .continuousAutoExposure || dev.exposureMode == .autoExpose,
               dev.isExposureModeSupported(.locked) {
                dev.exposureMode = .locked
                heldForTake.exposure = true
            }
            if dev.whiteBalanceMode == .continuousAutoWhiteBalance || dev.whiteBalanceMode == .autoWhiteBalance,
               dev.isWhiteBalanceModeSupported(.locked) {
                dev.whiteBalanceMode = .locked
                heldForTake.whiteBalance = true
            }
            dev.unlockForConfiguration()
        } catch {
            runtimeError = "Could not lock exposure for recording: \(error.localizedDescription)"
        }
    }

    /// Give back auto exposure / WB after the take — unless the user changed them mid-take.
    private func releaseAutoModesAfterTake() {
        defer { heldForTake = (false, false) }
        guard heldForTake.exposure || heldForTake.whiteBalance, let dev = videoInput?.device else { return }
        do {
            try dev.lockForConfiguration()
            if heldForTake.exposure, dev.exposureMode == .locked { dev.exposureMode = .continuousAutoExposure }
            if heldForTake.whiteBalance, dev.whiteBalanceMode == .locked { dev.whiteBalanceMode = .continuousAutoWhiteBalance }
            dev.unlockForConfiguration()
        } catch {}
    }

    func stopRecording() {
        sessionQueue.async {
            if self.movieOutput.isRecording { self.movieOutput.stopRecording() }
        }
    }

    // MARK: - State

    func snapshot(_ completion: @escaping (PhoneState) -> Void) {
        sessionQueue.async {
            if self.cooling || ProcessInfo.processInfo.thermalState == .critical ||
                self.videoInput?.device.systemPressureState.level == .critical { self.updateStandby() }
            var st = PhoneState()
            if self.cooling { st.captureWarning = "Cooling down — camera paused" }
            st.settings = self.settings
            st.capabilities = self.cachedCapabilities
            if let dev = self.videoInput?.device {
                let d = CMVideoFormatDescriptionGetDimensions(dev.activeFormat.formatDescription)
                st.activeFormat = "\(d.width)×\(d.height) · \(self.settings.fps) fps · \(self.settings.codec.label) · \(self.settings.color.label)\(self.cinematicOn ? " · Cinematic" : "")"
                switch dev.exposureMode {
                case .custom: st.exposureMode = .manual
                case .locked: st.exposureMode = .locked
                default: st.exposureMode = .auto
                }
                st.iso = dev.iso.finiteOrZero
                st.shutter = dev.exposureDuration.seconds.finiteOrZero
                st.bias = dev.exposureTargetBias.finiteOrZero
                st.exposureOffset = dev.exposureTargetOffset.finiteOrZero
                switch dev.focusMode {
                case .locked: st.focusMode = .locked
                default: st.focusMode = .auto
                }
                st.lensPosition = dev.lensPosition.finiteOrZero
                switch dev.whiteBalanceMode {
                case .locked: st.wbMode = .locked
                default: st.wbMode = .auto
                }
                let tt = dev.temperatureAndTintValues(for: dev.deviceWhiteBalanceGains)
                st.temperature = tt.temperature.finiteOrZero
                st.tint = tt.tint.finiteOrZero
                st.zoom = Double(dev.videoZoomFactor / self.zoomScale(dev)).finiteOrZero
                st.autoLockedForTake = self.heldForTake.exposure || self.heldForTake.whiteBalance
            }
            st.sessionRunning = self.session.isRunning
            // Our flag stays true until the file is fully finalized (didFinishRecording), unlike movieOutput.isRecording.
            st.isRecording = self.isRecording
            st.recordingTakeId = st.isRecording ? self.recordingTakeId : nil
            st.recordingSeconds = self.movieOutput.recordedDuration.seconds.finiteOrZero
            st.lastFinishedTakeId = self.lastFinishedTakeId
            st.lastError = self.runtimeError ?? self.formatError
            DeviceStatus.shared.fill(&st)
            self.monitorCapture(&st)
            completion(st)
        }
    }

    private func publishUI() {
        let format = "4K · \(settings.fps) fps · \(settings.codec.label) · \(settings.color.label)\(settings.cinematic ? " · Cinematic" : "")"
        let err = runtimeError ?? formatError
        DispatchQueue.main.async {
            self.uiFormat = format
            self.uiError = err
        }
    }

    static func listRecordings() -> [RemoteFile] {
        let fm = FileManager.default
        let urls = (try? fm.contentsOfDirectory(at: recordingsDirectory,
                                                 includingPropertiesForKeys: [.fileSizeKey, .creationDateKey])) ?? []
        return urls.filter { ["mov", "mp4"].contains($0.pathExtension.lowercased()) }.compactMap { url in
            let v = try? url.resourceValues(forKeys: [.fileSizeKey, .creationDateKey])
            return RemoteFile(name: url.lastPathComponent, size: Int64(v?.fileSize ?? 0), created: v?.creationDate ?? Date())
        }.sorted { $0.created > $1.created }
    }

    func isRecordingFile(named name: String) -> Bool {
        guard isRecording, let id = sessionQueue.sync(execute: { recordingTakeId }) else { return false }
        return name == "\(id.replacingOccurrences(of: "/", with: "_")).mov"
    }
}

// MARK: - Recording delegate

extension CameraController: AVCaptureFileOutputRecordingDelegate {
    func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, startPTS: CMTime, from connections: [AVCaptureConnection]) {
        var host: Double?
        if let clock = session.synchronizationClock {
            let t = CMSyncConvertTime(startPTS, from: clock, to: CMClockGetHostTimeClock())
            if t.isNumeric { host = t.seconds }
        }
        reportStart(fileURL: fileURL, host: host)
    }

    func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]) {
        reportStart(fileURL: fileURL, host: nil)
    }

    private func reportStart(fileURL: URL, host: Double?) {
        sessionQueue.async {
            guard !self.startReported, let id = self.recordingTakeId else { return }
            self.startReported = true
            self.onRecordingStarted?(id, fileURL.lastPathComponent, host)
            DispatchQueue.main.async {
                self.uiRecording = true
                self.uiRecordingStart = Date()
            }
        }
    }

    func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL, from connections: [AVCaptureConnection], error: Error?) {
        var message: String?
        if let error = error as NSError? {
            let finishedOK = (error.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool) ?? false
            message = finishedOK ? "Recording stopped early: \(error.localizedDescription)" : error.localizedDescription
        }
        let size = (try? FileManager.default.attributesOfItem(atPath: outputFileURL.path)[.size] as? NSNumber)?.int64Value ?? 0
        sessionQueue.async {
            let id = self.recordingTakeId ?? outputFileURL.deletingPathExtension().lastPathComponent
            self.recordingTakeId = nil
            self.lastFinishedTakeId = id
            self.flagLock.withLock { self._isRecording = false }
            self.pauseMonitor(false)
            self.updateStandby()
            self.releaseAutoModesAfterTake()
            self.applyRotationOnQueue()
            self.onRecordingFinished?(id, outputFileURL.lastPathComponent, size, message)
            DispatchQueue.main.async {
                self.uiRecording = false
                self.uiRecordingStart = nil
            }
        }
    }
}

// MARK: - Preview frames

extension CameraController: AVCaptureMetadataOutputObjectsDelegate {
    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        let angle = Int(captureGeometry.angle.rounded()) % 360
        // Metadata comes in the sensor's unrotated space; turn it like the preview (inverse of devicePoint).
        func toPreview(_ p: CGPoint) -> CGPoint {
            switch angle {
            case 90: return CGPoint(x: 1 - p.y, y: p.x)
            case 180: return CGPoint(x: 1 - p.x, y: 1 - p.y)
            case 270: return CGPoint(x: p.y, y: 1 - p.x)
            default: return p
            }
        }
        var list: [Subject] = []
        for o in objects where o.bounds.width > 0 && o.bounds.height > 0 {
            let a = toPreview(o.bounds.origin), b = toPreview(CGPoint(x: o.bounds.maxX, y: o.bounds.maxY))
            let kind: String
            switch o.type {
            case .face: kind = "face"
            case .humanBody, .humanFullBody: kind = "body"
            case .catBody, .dogBody: kind = "pet"
            case .catHead, .dogHead: kind = "petHead"
            default: kind = "object"
            }
            let focus: String
            switch o.cinematicVideoFocusMode {
            case .strong: focus = "strong"
            case .weak: focus = "weak"
            default: focus = "none"
            }
            list.append(Subject(id: o.objectID, x: Double(min(a.x, b.x)), y: Double(min(a.y, b.y)),
                                w: Double(abs(b.x - a.x)), h: Double(abs(b.y - a.y)),
                                kind: kind, focus: focus, fixed: o.isFixedFocus, group: o.groupID))
        }
        subjectsLock.withLock { _latestSubjects = list }
        publishSubjects(list, force: false)
    }

    /// On the metadata queue. Throttled to ~15 Hz; an empty list goes out once.
    private func publishSubjects(_ list: [Subject], force: Bool) {
        let now = CACurrentMediaTime()
        if list.isEmpty {
            guard force || !sentEmptySubjects else { return }
        } else if !force && now - lastSubjectsSent < 1.0 / 15 {
            return
        }
        lastSubjectsSent = now
        sentEmptySubjects = list.isEmpty
        onSubjects?(list)
    }
}

extension CameraController: AVCaptureVideoDataOutputSampleBufferDelegate {
    // Bound the USB payload without running a second video encoder. Copy only
    // selected frames, never retaining a camera buffer across a socket write.
    private static func usbFrame(_ pb: CVPixelBuffer, limit: Int) -> Data? {
        let format = CVPixelBufferGetPixelFormatType(pb)
        guard format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
              format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
              CVPixelBufferGetPlaneCount(pb) == 2,
              CVPixelBufferLockBaseAddress(pb, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
        let longest = max(w, h), bound = min(longest, limit)
        guard longest > 0 else { return nil }
        let width = w * bound / longest & ~1, height = h * bound / longest & ~1
        guard width > 0, height > 0 else { return nil }
        var packet = Data(count: 8 + width * height * 3 / 2)
        let ok = packet.withUnsafeMutableBytes { (out: UnsafeMutableRawBufferPointer) -> Bool in
            out.storeBytes(of: UInt16(width).bigEndian, as: UInt16.self)
            out.storeBytes(of: UInt16(height).bigEndian, toByteOffset: 2, as: UInt16.self)
            out.storeBytes(of: format.bigEndian, toByteOffset: 4, as: UInt32.self)
            for i in 0...1 {
                guard let src = CVPixelBufferGetBaseAddressOfPlane(pb, i) else { return false }
                var from = vImage_Buffer(data: src, height: UInt(CVPixelBufferGetHeightOfPlane(pb, i)),
                    width: UInt(CVPixelBufferGetWidthOfPlane(pb, i)), rowBytes: CVPixelBufferGetBytesPerRowOfPlane(pb, i))
                var to = vImage_Buffer(data: out.baseAddress!.advanced(by: 8 + i * width * height),
                    height: UInt(height >> i), width: UInt(width >> i), rowBytes: width)
                let flags = vImage_Flags(kvImageDoNotTile)
                let status = i == 0 ? vImageScale_Planar8(&from, &to, nil, flags) : vImageScale_CbCr8(&from, &to, nil, flags)
                if status != kvImageNoError { return false }
            }
            return true
        }
        return ok ? packet : nil
    }

    func captureOutput(_ output: AVCaptureOutput, didDrop sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        if isRecording { previewLock.withLock { previewDrops += 1 } }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let (cfg, useAVC, useUSB) = previewLock.withLock {
            var cfg = previewConfig
            cfg.maxWidth = min(cfg.maxWidth, stressed ? 480 : limited ? 640 : 960)
            cfg.fps = min(cfg.fps, stressed ? 3 : limited ? 10 : 15)
            return (cfg, hardware, usb)
        }
        guard cfg.enabled, let sink = previewSink, canSendPreview?() ?? false else { return }
        let now = CACurrentMediaTime()
        guard now - lastPreviewTime >= 1.0 / Double(cfg.fps) - 0.005 else { return }
        lastPreviewTime = now
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        if useUSB, let send = usbSink, let bytes = Self.usbFrame(pb, limit: cfg.maxWidth) {
            send(bytes)
            return
        }
        if useAVC, let send = hardwareSink {
            let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
            let size = w >= h ? (cfg.maxWidth, cfg.maxWidth * h / w) : (cfg.maxWidth * w / h, cfg.maxWidth)
            let dims = (size.0 & ~1, size.1 & ~1)
            if encoder == nil || encoder!.size != dims { encoder = MonitorEncoder(dims) }
            if encoder?.submit(pb, at: CMSampleBufferGetPresentationTimeStamp(sampleBuffer), send: send) == true { return }
            // An unsupported hardware configuration can still use the legacy preview.
            useHardware(false)
            encoder = nil
        } else { encoder = nil }
        autoreleasepool {
            var image = CIImage(cvPixelBuffer: pb)
            let scale = min(1, CGFloat(cfg.maxWidth) / max(image.extent.width, 1))
            if scale < 1 {
                image = image.samplingLinear().transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            }
            let quality = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
            guard let jpeg = ciContext.jpegRepresentation(of: image, colorSpace: srgb, options: [quality: 0.65]) else { return }
            sink(jpeg)
        }
    }
}

// MARK: - Helpers

extension VideoCodec {
    var avType: AVVideoCodecType {
        switch self {
        case .hevc: return .hevc
        case .h264: return .h264
        case .proRes422: return .proRes422
        case .proRes422HQ: return .proRes422HQ
        }
    }
}

extension Stabilization {
    var avMode: AVCaptureVideoStabilizationMode {
        switch self {
        case .off: return .off
        case .standard: return .standard
        case .cinematic: return .cinematic
        case .cinematicExtended: return .cinematicExtended
        }
    }
}

/// Battery / thermal / storage / mic info, refreshed on the main thread, readable from any thread.
final class DeviceStatus {
    static let shared = DeviceStatus()
    private let lock = NSLock()
    private var battery: Float = -1
    private var charging = false
    private var thermal = "nominal"
    private var free: Int64 = 0
    private var mic = ""
    private var timer: Timer?

    func startUpdating() {
        UIDevice.current.isBatteryMonitoringEnabled = true
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.refresh() }
    }

    private func refresh() {
        let dev = UIDevice.current
        let thermalState: String
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: thermalState = "nominal"
        case .fair: thermalState = "fair"
        case .serious: thermalState = "serious"
        case .critical: thermalState = "critical"
        @unknown default: thermalState = "unknown"
        }
        let values = try? URL(fileURLWithPath: NSHomeDirectory())
            .resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        let micName = AVAudioSession.sharedInstance().currentRoute.inputs.first?.portName ?? "—"
        lock.withLock {
            battery = dev.batteryLevel
            charging = dev.batteryState == .charging || dev.batteryState == .full
            thermal = thermalState
            free = values?.volumeAvailableCapacityForImportantUsage ?? 0
            mic = micName
        }
    }

    func fill(_ st: inout PhoneState) {
        lock.withLock {
            st.battery = battery
            st.charging = charging
            st.thermal = thermal
            st.freeBytes = free
            st.micName = mic
        }
    }

    var micName: String { lock.withLock { mic } }
}

// Copy into an encoder-owned, downsized buffer. No camera buffer crosses the callback boundary.
// Every sample is independent so a congested link can skip any number of preview frames.
private final class MonitorEncoder {
    let size: (Int, Int)
    private let session: VTCompressionSession
    private let transfer: VTPixelTransferSession
    private let slot = DispatchSemaphore(value: 1)

    init?(_ size: (Int, Int)) {
        self.size = size
        var vt: VTCompressionSession?
        var scaler: VTPixelTransferSession?
        let spec = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary
        let attrs = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange] as CFDictionary
        guard VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &scaler) == noErr, let scaler,
              VTCompressionSessionCreate(allocator: nil, width: Int32(size.0), height: Int32(size.1),
                codecType: kCMVideoCodecType_H264, encoderSpecification: spec, imageBufferAttributes: attrs,
                compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &vt) == noErr, let vt else { return nil }
        transfer = scaler
        session = vt
        let props: [CFString: Any] = [kVTCompressionPropertyKey_RealTime: true,
            kVTCompressionPropertyKey_AllowFrameReordering: false, kVTCompressionPropertyKey_MaxKeyFrameInterval: 1,
            kVTCompressionPropertyKey_MaxFrameDelayCount: 0, kVTCompressionPropertyKey_AverageBitRate: 4_000_000]
        guard VTSessionSetProperties(vt, propertyDictionary: props as CFDictionary) == noErr,
              VTCompressionSessionPrepareToEncodeFrames(vt) == noErr else { return nil }
    }

    deinit { VTCompressionSessionInvalidate(session) }

    func submit(_ source: CVPixelBuffer, at time: CMTime, send: @escaping (Data) -> Void) -> Bool {
        guard slot.wait(timeout: .now()) == .success else { return true }
        var copy: CVPixelBuffer?
        guard let pool = VTCompressionSessionGetPixelBufferPool(session),
              CVPixelBufferPoolCreatePixelBuffer(nil, pool, &copy) == noErr, let copy,
              VTPixelTransferSessionTransferImage(transfer, from: source, to: copy) == noErr else { slot.signal(); return false }
        let status = VTCompressionSessionEncodeFrame(session, imageBuffer: copy, presentationTimeStamp: time,
            duration: .invalid, frameProperties: nil, infoFlagsOut: nil) { [slot] status, _, sample in
            defer { slot.signal() }
            guard status == noErr, let sample, let desc = sample.formatDescription, let block = sample.dataBuffer else { return }
            var packet = Data()
            for index in 0...1 {
                var ptr: UnsafePointer<UInt8>?
                var length = 0
                guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, parameterSetIndex: index,
                    parameterSetPointerOut: &ptr, parameterSetSizeOut: &length, parameterSetCountOut: nil,
                    nalUnitHeaderLengthOut: nil) == noErr, let ptr, length < 65536 else { return }
                withUnsafeBytes(of: UInt16(length).bigEndian) { packet.append(contentsOf: $0) }
                packet.append(ptr, count: length)
            }
            guard let bytes = try? block.dataBytes() else { return }
            packet.append(bytes)
            send(packet)
        }
        if status != noErr { slot.signal(); return false }
        return true
    }
}
