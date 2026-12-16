import Foundation
import CoreMedia

/// Wire protocol shared by the iPhone app (TetherCam) and the Mac app (Tether).
/// Transport: TCP on the iPhone's loopback interface, reached from the Mac through usbmuxd (USB cable only).
/// Framing: [UInt32 big-endian length of (type + payload)] [UInt8 FrameType] [payload]
enum TetherProtocol {
    static let port: UInt16 = 47820
    static let version = 1
    /// Seconds on the host clock (mach absolute time). Same clock that AVFoundation capture timestamps are converted to.
    static var hostTime: Double { CMClockGetTime(CMClockGetHostTimeClock()).seconds }
}

enum FrameType: UInt8 {
    case json = 1       // ToPhone / ToMac message
    case preview = 2    // JPEG preview frame
    case nv12Preview = 5 // big-endian UInt16 width, height, UInt32 pixel format, packed Y and CbCr planes
    case h264Preview = 4 // independently decodable SPS, PPS and AVCC sample
    case fileChunk = 3  // raw bytes of the file announced by the last .fileBegin
}

// MARK: - Camera settings

enum Lens: String, Codable, CaseIterable, Identifiable {
    case ultraWide, wide, telephoto, front
    var id: String { rawValue }
    var label: String {
        switch self {
        case .ultraWide: return "0.5× Ultra Wide"
        case .wide: return "1× Main"
        case .telephoto: return "Telephoto"
        case .front: return "Front"
        }
    }
}

enum VideoCodec: String, Codable, CaseIterable, Identifiable {
    case hevc, h264, proRes422, proRes422HQ
    var id: String { rawValue }
    var label: String {
        switch self {
        case .hevc: return "HEVC"
        case .h264: return "H.264"
        case .proRes422: return "ProRes 422"
        case .proRes422HQ: return "ProRes 422 HQ"
        }
    }
    var isProRes: Bool { self == .proRes422 || self == .proRes422HQ }
}

enum ColorMode: String, Codable, CaseIterable, Identifiable {
    case sdr, hlg, appleLog
    var id: String { rawValue }
    var label: String {
        switch self {
        case .sdr: return "SDR (Rec.709)"
        case .hlg: return "HDR (HLG)"
        case .appleLog: return "Apple Log"
        }
    }
}

enum Stabilization: String, Codable, CaseIterable, Identifiable {
    case off, standard, cinematic, cinematicExtended
    var id: String { rawValue }
    var label: String {
        switch self {
        case .off: return "Off"
        case .standard: return "Standard"
        case .cinematic: return "Cinematic"
        case .cinematicExtended: return "Cinematic Extended"
        }
    }
}

enum CaptureOrientation: String, Codable, CaseIterable, Identifiable {
    case auto, landscape, landscapeFlipped, portrait, portraitFlipped
    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: return "Auto (follow phone)"
        case .landscape: return "Landscape"
        case .landscapeFlipped: return "Landscape (flipped)"
        case .portrait: return "Portrait"
        case .portraitFlipped: return "Portrait (flipped)"
        }
    }
    /// Rotation angle applied to the capture connection, nil = follow the device.
    var fixedAngle: CGFloat? {
        switch self {
        case .auto: return nil
        case .landscape: return 0
        case .portrait: return 90
        case .landscapeFlipped: return 180
        case .portraitFlipped: return 270
        }
    }
}

enum BitrateMode: String, Codable, CaseIterable, Identifiable {
    case standard, high
    var id: String { rawValue }
    var label: String { self == .standard ? "Standard" : "High" }
}

struct CameraSettings: Codable, Equatable {
    var lens: Lens = .wide
    var fps: Int = 30
    var codec: VideoCodec = .hevc
    var color: ColorMode = .sdr
    var stabilization: Stabilization = .standard
    var orientation: CaptureOrientation = .auto
    var bitrate: BitrateMode = .standard
    /// Freeze auto exposure and auto white balance for the duration of a take (restored to auto afterwards).
    var lockOnRecord = true
    /// Cinematic mode: the phone records depth alongside the video and the Mac renders the background blur
    /// into the take after the copy (the file from the phone itself is sharp).
    var cinematic = false

    init() {}

    // Tolerant decoding so settings saved by an older build (missing keys) are kept, not reset.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = CameraSettings.defaults
        lens = (try? c.decodeIfPresent(Lens.self, forKey: .lens)) ?? d.lens
        fps = (try? c.decodeIfPresent(Int.self, forKey: .fps)) ?? d.fps
        codec = (try? c.decodeIfPresent(VideoCodec.self, forKey: .codec)) ?? d.codec
        color = (try? c.decodeIfPresent(ColorMode.self, forKey: .color)) ?? d.color
        stabilization = (try? c.decodeIfPresent(Stabilization.self, forKey: .stabilization)) ?? d.stabilization
        orientation = (try? c.decodeIfPresent(CaptureOrientation.self, forKey: .orientation)) ?? d.orientation
        bitrate = (try? c.decodeIfPresent(BitrateMode.self, forKey: .bitrate)) ?? d.bitrate
        lockOnRecord = (try? c.decodeIfPresent(Bool.self, forKey: .lockOnRecord)) ?? d.lockOnRecord
        cinematic = (try? c.decodeIfPresent(Bool.self, forKey: .cinematic)) ?? d.cinematic
    }
    private static let defaults = CameraSettings()
}

enum ControlMode: String, Codable, CaseIterable, Identifiable {
    case auto, locked, manual
    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: return "Auto"
        case .locked: return "Lock"
        case .manual: return "Manual"
        }
    }
}

struct Capabilities: Codable, Equatable {
    var lenses: [Lens] = [.wide]
    var fpsOptions: [Int] = [30]
    var codecs: [VideoCodec] = [.hevc]
    var colors: [ColorMode] = [.sdr]
    var minISO: Float = 50
    var maxISO: Float = 3200
    var minShutter: Double = 1.0 / 8000
    var maxShutter: Double = 1.0 / 30
    var minBias: Float = -3
    var maxBias: Float = 3
    var minZoom: Double = 1
    var maxZoom: Double = 10
    var supportsManualFocus = true
    /// Optional so a Mac still decodes an older TetherCam's state (virtual Cinematic cameras can't do custom exposure/WB).
    var supportsManualExposure: Bool?
    var supportsManualWB: Bool?
    /// The phone can record in Cinematic mode. Optional so a Mac still decodes an older TetherCam's state.
    var cinematic: Bool?
}

struct PhoneState: Codable, Equatable {
    var settings = CameraSettings()
    var capabilities = Capabilities()
    var activeFormat = ""

    var exposureMode: ControlMode = .auto
    var iso: Float = 0
    var shutter: Double = 0
    var bias: Float = 0
    var exposureOffset: Float = 0   // metering offset in EV (how far from "correct" the current exposure is)

    var focusMode: ControlMode = .auto
    var lensPosition: Float = 0

    var wbMode: ControlMode = .auto
    /// True while exposure / WB are held by "lock on record" (they return to auto after the take).
    var autoLockedForTake = false
    var temperature: Float = 5600
    var tint: Float = 0

    var zoom: Double = 1

    var sessionRunning = false
    var isRecording = false
    var recordingTakeId: String?
    var recordingSeconds: Double = 0
    var lastFinishedTakeId: String?

    var battery: Float = -1
    var charging = false
    var thermal = "nominal"
    var cameraPressure: String?
    var previewTransport: String? // filled by the Mac from the received frame type
    var previewPaused: Bool?
    var previewDrops: Int?
    var captureWarning: String?
    var freeBytes: Int64 = 0
    var micName = ""
    var lastError: String?
}

/// How the camera is held, in the frame of the recorded image (so it's right in portrait and landscape).
struct Motion: Codable, Equatable {
    /// The true horizon's angle in the image, degrees, clockwise (0 = level).
    var roll: Double
    /// Degrees the camera points below the horizon (negative = above).
    var pitch: Double
    /// Compass-style heading of the lens, degrees (counterclockwise seen from above), nil when pointing
    /// straight up or down. Relative to magnetic north when `absolute`, else to where motion tracking started.
    var heading: Double?
    var absolute: Bool
}

/// Something Cinematic mode has detected (a face, body, pet or object), like the boxes in the Camera app.
struct Subject: Codable, Equatable {
    var id: Int
    /// Normalized rect in the preview image (0,0 = top-left), already rotated like the preview.
    var x: Double, y: Double, w: Double, h: Double
    /// "face", "body", "object", ...
    var kind: String
    /// Cinematic is keeping this one in focus: "strong" (you picked it), "weak" (auto) or "none".
    var focus: String
    var fixed: Bool
    /// Same value for the face and body of one person (nil or -1 = no group).
    var group: Int?
}

struct RemoteFile: Codable, Equatable, Identifiable {
    var name: String
    var size: Int64
    var created: Date
    var id: String { name }
}

// MARK: - Messages

enum ToPhone: Codable {
    case hello(version: Int)
    case ping(macTime: Double)
    case applySettings(CameraSettings)
    case setExposure(mode: ControlMode, iso: Float?, shutter: Double?, bias: Float?)
    case setFocus(mode: ControlMode, lensPosition: Float?)
    case setWhiteBalance(mode: ControlMode, temperature: Float?, tint: Float?)
    case setZoom(factor: Double)
    /// Normalized point in the preview image (0,0 = top-left).
    case pointOfInterest(x: Double, y: Double)
    case startRecording(takeId: String)
    case stopRecording
    case listFiles
    case getFile(name: String, offset: Int64)
    case deleteFile(name: String)
    case useUSBPreview
    case useHardwarePreview
    case setPreview(enabled: Bool, maxWidth: Int, fps: Int)
}

enum ToMac: Codable {
    case hello(version: Int, device: String)
    case pong(macTime: Double, phoneTime: Double)
    case state(PhoneState)
    /// startHostTime: phone host-clock time of the first frame in the file.
    case recordingStarted(takeId: String, file: String, startHostTime: Double?)
    case recordingFinished(takeId: String, file: String, size: Int64, error: String?)
    case files([RemoteFile])
    case fileBegin(name: String, offset: Int64, size: Int64)
    case fileEnd(name: String, size: Int64)
    case fileError(name: String, message: String)
    case error(String)
    /// ~20 times a second while the Mac is connected (newer TetherCam builds only).
    case motion(Motion)
    /// ~15 times a second while Cinematic is on; an empty list when it turns off (newer TetherCam builds only).
    case subjects([Subject])
}

extension Float { var finiteOrZero: Float { isFinite ? self : 0 } }
extension Double { var finiteOrZero: Double { isFinite ? self : 0 } }

extension FramedConnection {
    func sendMessage<T: Encodable>(_ message: T) {
        guard let data = try? JSONEncoder().encode(message) else { return }
        send(.json, data)
    }
}
