// Renders the Tether / TetherCam app icon (1024×1024, full-bleed; the OS applies the rounded mask).
// Usage: swift Tools/MakeIcon.swift <out.png>
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let S: CGFloat = 1024
let cs = CGColorSpace(name: CGColorSpace.displayP3)!
let ctx = CGContext(data: nil, width: Int(S), height: Int(S), bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!

func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor { CGColor(colorSpace: cs, components: [r, g, b, a])! }
func linear(_ colors: [CGColor], _ locs: [CGFloat], from: CGPoint, to: CGPoint) {
    let g = CGGradient(colorsSpace: cs, colors: colors as CFArray, locations: locs)!
    ctx.drawLinearGradient(g, start: from, end: to, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
}
func radial(_ colors: [CGColor], _ locs: [CGFloat], c: CGPoint, r: CGFloat, c0: CGPoint? = nil) {
    let g = CGGradient(colorsSpace: cs, colors: colors as CFArray, locations: locs)!
    ctx.drawRadialGradient(g, startCenter: c0 ?? c, startRadius: 0, endCenter: c, endRadius: r, options: [.drawsAfterEndLocation])
}
func circle(_ c: CGPoint, _ r: CGFloat) -> CGPath { CGPath(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r), transform: nil) }

// Background: deep graphite with a faint warm glow from the top.
linear([rgb(0.13, 0.13, 0.15), rgb(0.035, 0.035, 0.045)], [0, 1], from: CGPoint(x: 0, y: S), to: CGPoint(x: 0, y: 0))
ctx.saveGState()
radial([rgb(1, 0.62, 0.22, 0.16), rgb(1, 0.62, 0.22, 0)], [0, 1], c: CGPoint(x: S * 0.5, y: S * 1.02), r: S * 0.75)
ctx.restoreGState()

let C = CGPoint(x: S * 0.48, y: S * 0.53)

// Tether cable: an amber line rising from the bottom edge into the lens barrel.
let cable = CGMutablePath()
cable.move(to: CGPoint(x: S * 0.5, y: -10))
cable.addCurve(to: CGPoint(x: C.x, y: C.y - 300),
               control1: CGPoint(x: S * 0.5, y: S * 0.10),
               control2: CGPoint(x: C.x, y: C.y - 380))
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 40, color: rgb(1, 0.6, 0.15, 0.55))
ctx.addPath(cable); ctx.setLineWidth(30); ctx.setLineCap(.round)
ctx.setStrokeColor(rgb(1.0, 0.66, 0.24)); ctx.strokePath()
ctx.restoreGState()
// plug ferrule
let plug = CGRect(x: C.x - 34, y: C.y - 336, width: 68, height: 56)
ctx.addPath(CGPath(roundedRect: plug, cornerWidth: 14, cornerHeight: 14, transform: nil)); ctx.clip()
linear([rgb(0.85, 0.86, 0.9), rgb(0.45, 0.46, 0.5)], [0, 1], from: CGPoint(x: plug.minX, y: 0), to: CGPoint(x: plug.maxX, y: 0))
ctx.resetClip()

// Lens barrel: brushed dark metal ring with drop shadow.
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -24), blur: 60, color: rgb(0, 0, 0, 0.75))
ctx.addPath(circle(C, 300)); ctx.setFillColor(rgb(0.1, 0.1, 0.11)); ctx.fillPath()
ctx.restoreGState()
ctx.saveGState(); ctx.addPath(circle(C, 300)); ctx.clip()
linear([rgb(0.42, 0.42, 0.46), rgb(0.16, 0.16, 0.18), rgb(0.07, 0.07, 0.08)], [0, 0.5, 1],
       from: CGPoint(x: C.x - 220, y: C.y + 260), to: CGPoint(x: C.x + 220, y: C.y - 260))
ctx.restoreGState()
// inner bevel
ctx.saveGState(); ctx.addPath(circle(C, 252)); ctx.clip()
linear([rgb(0.03, 0.03, 0.035), rgb(0.2, 0.2, 0.22)], [0, 1],
       from: CGPoint(x: C.x, y: C.y + 252), to: CGPoint(x: C.x, y: C.y - 252))
ctx.restoreGState()
// glass
ctx.saveGState(); ctx.addPath(circle(C, 226)); ctx.clip()
radial([rgb(0.10, 0.14, 0.24), rgb(0.03, 0.04, 0.08), rgb(0.0, 0.0, 0.01)], [0, 0.6, 1],
       c: C, r: 226, c0: CGPoint(x: C.x - 40, y: C.y + 50))
// coating rings
for (r, a) in [(176.0, 0.10), (128.0, 0.14)] as [(CGFloat, CGFloat)] {
    ctx.addPath(circle(C, r)); ctx.setLineWidth(3); ctx.setStrokeColor(rgb(0.45, 0.55, 1, a)); ctx.strokePath()
}
// specular reflection, upper-left
ctx.saveGState()
ctx.translateBy(x: C.x - 92, y: C.y + 104); ctx.rotate(by: .pi / 5)
ctx.addPath(CGPath(ellipseIn: CGRect(x: -96, y: -40, width: 192, height: 80), transform: nil)); ctx.clip()
radial([rgb(1, 1, 1, 0.34), rgb(1, 1, 1, 0)], [0, 1], c: .zero, r: 110)
ctx.restoreGState()
ctx.restoreGState()

// Glass core: deep iris with a magenta/green anti-reflection coating glint.
ctx.saveGState(); ctx.addPath(circle(C, 226)); ctx.clip()
ctx.addPath(circle(C, 92)); ctx.setFillColor(rgb(0, 0, 0, 0.9)); ctx.fillPath()
ctx.saveGState()
ctx.translateBy(x: C.x + 70, y: C.y - 84); ctx.rotate(by: -.pi / 4)
ctx.addPath(CGPath(ellipseIn: CGRect(x: -70, y: -22, width: 140, height: 44), transform: nil)); ctx.clip()
radial([rgb(0.85, 0.35, 1, 0.45), rgb(0.3, 1, 0.6, 0.0)], [0, 1], c: .zero, r: 80)
ctx.restoreGState()
ctx.saveGState()
ctx.translateBy(x: C.x - 30, y: C.y + 30)
ctx.addPath(circle(.zero, 22)); ctx.clip()
radial([rgb(0.6, 1, 0.75, 0.35), rgb(0.6, 1, 0.75, 0)], [0, 1], c: .zero, r: 22)
ctx.restoreGState()
ctx.restoreGState()

// Tally light: the red "recording" dot, top-right of the barrel.
let dot = CGPoint(x: C.x + 262, y: C.y + 262)
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 44, color: rgb(1, 0.18, 0.15, 0.95))
ctx.addPath(circle(dot, 58)); ctx.setFillColor(rgb(1, 0.23, 0.19)); ctx.fillPath()
ctx.restoreGState()
ctx.saveGState(); ctx.addPath(circle(dot, 58)); ctx.clip()
radial([rgb(1, 0.55, 0.46), rgb(0.95, 0.17, 0.14), rgb(0.72, 0.07, 0.07)], [0, 0.55, 1],
       c: dot, r: 62, c0: CGPoint(x: dot.x - 16, y: dot.y + 18))
ctx.restoreGState()
ctx.addPath(circle(dot, 58)); ctx.setLineWidth(10); ctx.setStrokeColor(rgb(0.07, 0.07, 0.08)); ctx.strokePath()

let img = ctx.makeImage()!
let out = URL(fileURLWithPath: CommandLine.arguments[1])
let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, img, nil)
CGImageDestinationFinalize(dest)
