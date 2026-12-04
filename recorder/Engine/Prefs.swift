import Foundation

/// The recorder's settings. Its own defaults domain, seeded once from the standalone Tether app's settings so
/// your input device, transcript language and the rest carry over.
enum Prefs {
    static let d: UserDefaults = {
        let d = UserDefaults(suiteName: "local.contentdesk.recorder") ?? .standard
        if !d.bool(forKey: "importedTether"), let old = UserDefaults(suiteName: "dev.wj.tether") {
            for k in ["audioDevice", "keepScratch", "deleteFromPhone", "transcribe", "transcriptLanguage", "minPause", "snapSensitivity"] {
                if d.object(forKey: k) == nil, let v = old.object(forKey: k) { d.set(v, forKey: k) }
            }
            d.set(true, forKey: "importedTether")
        }
        return d
    }()
}
