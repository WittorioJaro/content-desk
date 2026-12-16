// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "ContentDesk",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "ContentDeskCore"),
        .target(name: "ContentDeskServerKit", dependencies: ["ContentDeskCore"],
                linkerSettings: [.linkedLibrary("sqlite3")]),
        .executableTarget(name: "ContentDeskServer", dependencies: ["ContentDeskServerKit"]),
        .executableTarget(name: "ContentDeskChecks", dependencies: ["ContentDeskCore", "ContentDeskServerKit"]),
    ]
)
