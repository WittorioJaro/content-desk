// cdface: face rectangles in images, with Apple's Vision framework. Used to aim zooms and the picture-in-picture
// circle at the speaker. Usage: cdface <image> ...   Prints one JSON line per image:
//   {"file": "...", "faces": [{"x": 0.62, "y": 0.18, "w": 0.12, "h": 0.21, "confidence": 0.98}]}
// (normalized, origin top left).
import Foundation
import Vision
import ImageIO

for path in CommandLine.arguments.dropFirst() {
    var faces: [[String: Double]] = []
    let url = URL(fileURLWithPath: path)
    if let src = CGImageSourceCreateWithURL(url as CFURL, nil), let img = CGImageSourceCreateImageAtIndex(src, 0, nil) {
        let req = VNDetectFaceRectanglesRequest()
        let handler = VNImageRequestHandler(cgImage: img, options: [:])
        try? handler.perform([req])
        for f in req.results ?? [] {
            let b = f.boundingBox
            faces.append(["x": b.origin.x, "y": 1 - b.origin.y - b.size.height, "w": b.size.width, "h": b.size.height, "confidence": Double(f.confidence)])
        }
    }
    let obj: [String: Any] = ["file": path, "faces": faces]
    if let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) { print(s) }
}
