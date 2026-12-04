import CoreMotion
import Foundation

/// The phone's attitude for the level on the Mac: horizon tilt (roll), up/down tilt (pitch) and heading (yaw),
/// worked out in the frame of the recorded image.
final class MotionSource {
    private let manager = CMMotionManager()
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.maxConcurrentOperationCount = 1
        q.qualityOfService = .userInitiated
        return q
    }()
    /// Rotation of the recorded image (degrees) and whether it's the front camera.
    var geometry: () -> (angle: CGFloat, front: Bool) = { (90, false) }
    var onMotion: ((Motion) -> Void)?

    func start() {
        guard manager.isDeviceMotionAvailable, !manager.isDeviceMotionActive else { return }
        manager.deviceMotionUpdateInterval = 1.0 / 20
        let magnetic = CMMotionManager.availableAttitudeReferenceFrames().contains(.xMagneticNorthZVertical)
        let frame: CMAttitudeReferenceFrame = magnetic ? .xMagneticNorthZVertical : .xArbitraryCorrectedZVertical
        manager.startDeviceMotionUpdates(using: frame, to: queue) { [weak self] m, _ in
            guard let self, let m else { return }
            let g = self.geometry()
            self.onMotion?(Self.compute(m, angle: Double(g.angle), front: g.front, absolute: magnetic))
        }
    }

    func stop() {
        if manager.isDeviceMotionActive { manager.stopDeviceMotionUpdates() }
    }

    /// Device axes: x right, y up (portrait), z out of the screen. A video rotation angle A (0 = landscape with
    /// the port on the right, 90 = portrait, 180, 270) puts the image's up direction at (cos A, sin A, 0).
    static func compute(_ m: CMDeviceMotion, angle: Double, front: Bool, absolute: Bool) -> Motion {
        let a = angle * .pi / 180
        let g = (x: m.gravity.x, y: m.gravity.y, z: m.gravity.z)
        let u = (x: cos(a), y: sin(a), z: 0.0)
        let f = (x: 0.0, y: 0.0, z: front ? 1.0 : -1.0)
        // right = forward × up
        let r = (x: f.y * u.z - f.z * u.y, y: f.z * u.x - f.x * u.z, z: f.x * u.y - f.y * u.x)
        let gu = g.x * u.x + g.y * u.y + g.z * u.z
        let gr = g.x * r.x + g.y * r.y + g.z * r.z
        let gf = g.x * f.x + g.y * f.y + g.z * f.z
        let roll = atan2(-gr, -gu) * 180 / .pi
        let pitch = asin(max(-1, min(1, gf))) * 180 / .pi

        // Heading of the lens in the reference frame (z up). Which way the matrix maps is decided by where
        // it puts "up" relative to gravity, so this doesn't depend on reading the convention right.
        let R = m.attitude.rotationMatrix
        let up = (x: -g.x, y: -g.y, z: -g.z)
        let col3 = R.m13 * up.x + R.m23 * up.y + R.m33 * up.z
        let row3 = R.m31 * up.x + R.m32 * up.y + R.m33 * up.z
        let fx: Double, fy: Double
        if col3 >= row3 { fx = R.m31 * f.z; fy = R.m32 * f.z } else { fx = R.m13 * f.z; fy = R.m23 * f.z }
        let heading: Double? = hypot(fx, fy) > 0.2 ? atan2(fy, fx) * 180 / .pi : nil
        return Motion(roll: roll, pitch: pitch, heading: heading, absolute: absolute)
    }
}
