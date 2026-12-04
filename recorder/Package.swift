// swift-tools-version:5.10
// The recording engine Content Desk runs as a helper process (Contents/MacOS/content-desk-recorder).
// It talks to the app over stdin (JSON lines) and stdout (framed JSON + JPEG preview), see Engine/Bridge.swift.
import PackageDescription

let package = Package(
    name: "ContentDeskRecorder",
    platforms: [.macOS("26.0")],
    targets: [
        .executableTarget(
            name: "content-desk-recorder",
            path: ".",
            exclude: ["build", "iOS", "Tests", "Tools", "TetherCam.xcodeproj", "project.yml"],
            sources: ["Engine", "Shared"]
        ),
    ],
    swiftLanguageVersions: [.v5]
)
