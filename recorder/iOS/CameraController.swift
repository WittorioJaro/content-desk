import AVFoundation
import CoreImage
import UIKit

/// Owns the capture session. Recording happens 100% locally on the iPhone with AVCaptureMovieFileOutput
/// (nothing about the recorded video depends on the USB link). A separate low-res JPEG stream feeds the Mac preview.
final class CameraController: NSObject, ObservableObject {
    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "tether.session", qos: .userInitiated)
    private let previewQueue = DispatchQueue(label: "tether.preview", qos: .utility)
    private let movieOutput = AVCaptureMovieFileOutput()
    private let dataOutput = AVCaptureVideoDataOutput()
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
    private let ciContext = CIContext(options: [.cacheIntermediates: false])
    private let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
    /// Called with a JPEG frame. Set once at startup.
    var previewSink: ((Data) -> Void)?
    /// Returns false when the link is congested or absent (frame is skipped, never queued).
    var canSendPreview: (() -> Bool)?

    // Events, delivered on the session queue.
    var onRecordingStarted: ((_ takeId: String, _ file: String, _ startHost: Double?) -> Void)?
    var onRecordingFinished: ((_ takeId: String, _ file: String, _ size: Int64, _ error: String?) -> Void)?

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
                if !self.session.isRunning { self.session.startRunning() }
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
                if !self.session.isRunning { self.session.startRunning() }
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

    private func device(for lens: Lens) -> AVCaptureDevice? {
        switch lens {
        case .wide: return AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
        case .ultraWide: return AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back)
        case .telephoto: return AVCaptureDevice.default(.builtInTelephotoCamera, for: .video, position: .back)
        case .front: return AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
        }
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
            Self.is4K(f) && Self.supports(f, fps: s.fps) && f.supportedColorSpaces.contains(cs)
        }
        func score(_ f: AVCaptureDevice.Format) -> Int {
            var sc = 0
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
        c.lenses = Lens.allCases.filter { device(for: $0) != nil }
        let fourK = dev.formats.filter(Self.is4K)
        c.fpsOptions = [24, 25, 30, 48, 50, 60, 100, 120].filter { fps in fourK.contains { Self.supports($0, fps: fps) } }
        c.codecs = VideoCodec.allCases
        c.colors = ColorMode.allCases.filter { mode in fourK.contains { $0.supportedColorSpaces.contains(Self.colorSpace(mode)) } }
        let f = dev.activeFormat
        c.minISO = f.minISO
        c.maxISO = f.maxISO
        c.minShutter = f.minExposureDuration.seconds.finiteOrZero
        c.maxShutter = min(f.maxExposureDuration.seconds.finiteOrZero, 1.0 / Double(settings.fps))
        c.minBias = max(dev.minExposureTargetBias, -4)
        c.maxBias = min(dev.maxExposureTargetBias, 4)
        c.minZoom = Double(dev.minAvailableVideoZoomFactor)
        c.maxZoom = Double(min(dev.maxAvailableVideoZoomFactor, 15))
        c.supportsManualFocus = dev.isLockingFocusWithCustomLensPositionSupported
        return c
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
        if movieOutput.isRecording { return "Can't change the camera format while recording." }
        var s = requested
        if device(for: s.lens) == nil { s.lens = .wide }
        guard let dev = device(for: s.lens) else { return "No camera available." }

        session.beginConfiguration()
        if videoInput?.device != dev {
            if let old = videoInput { session.removeInput(old); videoInput = nil }
            if let input = try? AVCaptureDeviceInput(device: dev), session.canAddInput(input) {
                session.addInput(input)
                videoInput = input
            }
        }
        session.commitConfiguration()
        guard videoInput != nil else { return "Could not open the \(s.lens.label) camera." }

        var error: String?
        var candidates = candidateFormats(dev, s)
        if candidates.isEmpty && s.color != .sdr {
            error = "\(s.color.label) isn't available at 4K \(s.fps) fps on this lens. Using SDR."
            s.color = .sdr
            candidates = candidateFormats(dev, s)
        }
        if candidates.isEmpty {
            error = "4K \(s.fps) fps isn't available on this lens. Using 30 fps."
            s.fps = 30
            candidates = candidateFormats(dev, s)
        }
        var chosen = false
        for fmt in candidates.prefix(8) {
            setFormat(dev, fmt, s)
            if movieOutput.availableVideoCodecTypes.contains(s.codec.avType) { chosen = true; break }
        }
        if !chosen {
            if let first = candidates.first { setFormat(dev, first, s) }
            if s.codec != .hevc {
                error = "\(s.codec.label) isn't available at 4K \(s.fps) fps \(s.color.label) (ProRes 4K60 needs an external SSD). Using HEVC."
            }
            s.codec = .hevc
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
                let maxDur = min(f.maxExposureDuration.seconds, 1.0 / Double(self.settings.fps))
                let dur = min(max(shutter ?? dev.exposureDuration.seconds, f.minExposureDuration.seconds), maxDur)
                let isoV = min(max(iso ?? dev.iso, f.minISO), f.maxISO)
                dev.setExposureModeCustom(duration: CMTime(seconds: dur, preferredTimescale: 1_000_000_000), iso: isoV)
            }
        }
    }

    func setFocus(mode: ControlMode, lensPosition: Float?) {
        withDevice { dev in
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
            let z = min(max(CGFloat(factor), dev.minAvailableVideoZoomFactor), min(dev.maxAvailableVideoZoomFactor, 15))
            dev.videoZoomFactor = z
        }
    }

    func focusAndExpose(at p: CGPoint) {
        withDevice { dev in
            let poi = self.devicePoint(p)
            if dev.isFocusPointOfInterestSupported, dev.focusMode != .locked {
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
            guard !self.movieOutput.isRecording else { return }
            guard self.session.isRunning else {
                self.onRecordingFinished?(takeId, "", 0, "Camera isn't running")
                return
            }
            let safe = takeId.replacingOccurrences(of: "/", with: "_")
            let url = Self.recordingsDirectory.appendingPathComponent("\(safe).mov")
            try? FileManager.default.removeItem(at: url)
            self.applyRotationOnQueue()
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
            var st = PhoneState()
            st.settings = self.settings
            st.capabilities = self.cachedCapabilities
            if let dev = self.videoInput?.device {
                let d = CMVideoFormatDescriptionGetDimensions(dev.activeFormat.formatDescription)
                st.activeFormat = "\(d.width)×\(d.height) · \(self.settings.fps) fps · \(self.settings.codec.label) · \(self.settings.color.label)"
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
                st.zoom = Double(dev.videoZoomFactor).finiteOrZero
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
            completion(st)
        }
    }

    private func publishUI() {
        let format = "4K · \(settings.fps) fps · \(settings.codec.label) · \(settings.color.label)"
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

extension CameraController: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let cfg = previewLock.withLock { previewConfig }
        guard cfg.enabled, let sink = previewSink, canSendPreview?() ?? false else { return }
        let now = CACurrentMediaTime()
        guard now - lastPreviewTime >= 1.0 / Double(cfg.fps) - 0.005 else { return }
        lastPreviewTime = now
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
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
