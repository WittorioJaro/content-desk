import Foundation

/// Standalone YouTube version of a piece (title + script/notes), seeded from the X article on first edit.
public struct YouTubeDraft: Codable, Equatable {
    public var title: String
    public var body: String

    public init(title: String = "", body: String = "") {
        self.title = title
        self.body = body
    }
}

/// When each version of a piece was marked posted (the X article, the YouTube video). nil = not posted.
public struct PostedMarks: Codable, Equatable {
    public var x: Date?
    public var youtube: Date?

    public init(x: Date? = nil, youtube: Date? = nil) {
        self.x = x
        self.youtube = youtube
    }
}

/// An article written by the user. Article text is only ever typed by the user.
/// The body is plain text, one block per line: `# Heading`, `## Subheading`, `---` (divider),
/// `![](wd-image:<sha256>.<ext>)` (an image, synced as a blob), anything else is a paragraph line.
public struct Article: Codable, Identifiable, Equatable {
    public var id: UUID
    public var title: String
    public var body: String
    public var youtube: YouTubeDraft?
    public var posted: PostedMarks?
    public var created: Date
    public var updated: Date

    public init(id: UUID = UUID(), title: String = "Untitled", body: String = "", youtube: YouTubeDraft? = nil, created: Date = Date()) {
        self.id = id
        self.title = title
        self.body = body
        self.youtube = youtube
        self.created = created
        self.updated = created
    }

    public var wordCount: Int { WordCounter.count(body) }
}

/// A prompt / idea / thing to think about from the ideas inbox. Kept separate from articles.
public struct Idea: Codable, Identifiable, Equatable {
    public var id: UUID
    public var text: String
    public var source: String
    public var added: Date
    public var done: Bool
    /// Last change (e.g. ticking it done). Used to pick the newest version when syncing.
    public var updated: Date?
    /// The spark record (tension context, question, rating, status…). Kept as-is: the app owns its shape.
    public var spark: JSONValue?

    public init(id: UUID = UUID(), text: String, source: String, added: Date = Date(), done: Bool = false) {
        self.id = id
        self.text = text
        self.source = source
        self.added = added
        self.done = done
    }

    var lastChange: Date { updated ?? added }
}

/// Taste rules for the Sparks panel. Newest edit wins.
public struct TasteRules: Codable, Equatable {
    public var by: String
    public var text: String
    public var updated: Date

    public init(by: String, text: String, updated: Date) {
        self.by = by
        self.text = text
        self.updated = updated
    }
}

/// Any JSON value, kept exactly as received (for records only the app interprets).
public enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    struct Key: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    public init(from decoder: Decoder) throws {
        if let c = try? decoder.container(keyedBy: Key.self) {
            var o: [String: JSONValue] = [:]
            for k in c.allKeys { o[k.stringValue] = try c.decode(JSONValue.self, forKey: k) }
            self = .object(o)
            return
        }
        if var a = try? decoder.unkeyedContainer() {
            var out: [JSONValue] = []
            while !a.isAtEnd { out.append(try a.decode(JSONValue.self)) }
            self = .array(out)
            return
        }
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else { self = .string(try c.decode(String.self)) }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .null: var c = encoder.singleValueContainer(); try c.encodeNil()
        case .bool(let b): var c = encoder.singleValueContainer(); try c.encode(b)
        case .number(let n): var c = encoder.singleValueContainer(); try c.encode(n)
        case .string(let s): var c = encoder.singleValueContainer(); try c.encode(s)
        case .array(let a): var c = encoder.unkeyedContainer(); for v in a { try c.encode(v) }
        case .object(let o):
            var c = encoder.container(keyedBy: Key.self)
            for (k, v) in o { try c.encode(v, forKey: Key(stringValue: k)) }
        }
    }
}

public struct CoverSeedData: Codable, Equatable {
    public var keywords: [String]
    public var sentenceLengths: [Int]
    public var hash: UInt32
    public var wordCount: Int

    public init(keywords: [String], sentenceLengths: [Int], hash: UInt32, wordCount: Int) {
        self.keywords = keywords
        self.sentenceLengths = sentenceLengths
        self.hash = hash
        self.wordCount = wordCount
    }
}

/// Either a drawn cover (`kind == "gen"`) or a painted PNG cover (`kind == "image"`, blob keyed by `hash`).
public struct CoverChoice: Codable, Equatable {
    public var kind: String
    public var name: String?
    public var style: Int?
    public var variant: Int?
    public var seed: CoverSeedData?
    public var file: String?
    public var hash: String?
    public var idea: String?

    public init(kind: String, name: String? = nil, style: Int? = nil, variant: Int? = nil,
                seed: CoverSeedData? = nil, file: String? = nil, hash: String? = nil, idea: String? = nil) {
        self.kind = kind
        self.name = name
        self.style = style
        self.variant = variant
        self.seed = seed
        self.file = file
        self.hash = hash
        self.idea = idea
    }
}

public struct CoverBasis: Codable, Equatable {
    public var title: String
    public var words: Int

    public init(title: String, words: Int) {
        self.title = title
        self.words = words
    }
}

public struct CoverSuggestions: Codable, Equatable {
    public var at: Date
    public var basis: CoverBasis
    public var covers: [CoverChoice]
    public var autoRuns: Int

    public init(at: Date, basis: CoverBasis, covers: [CoverChoice], autoRuns: Int = 0) {
        self.at = at
        self.basis = basis
        self.covers = covers
        self.autoRuns = autoRuns
    }
}

/// One mode's cover/thumbnail slot: chosen artwork (or removal timestamp) and latest Codex suggestions.
public struct CoverSlot: Codable, Equatable {
    public var selected: CoverChoice?
    public var selectedAt: Date?
    public var suggestions: CoverSuggestions?

    public init(selected: CoverChoice? = nil, selectedAt: Date? = nil, suggestions: CoverSuggestions? = nil) {
        self.selected = selected
        self.selectedAt = selectedAt
        self.suggestions = suggestions
    }

    public var isEmpty: Bool { selected == nil && selectedAt == nil && suggestions == nil }

    public var referencedBlobHashes: Set<String> {
        var out: Set<String> = []
        if let h = selected?.hash, selected?.kind == "image" { out.insert(h) }
        for c in suggestions?.covers ?? [] where c.kind == "image" {
            if let h = c.hash { out.insert(h) }
        }
        return out
    }
}

/// Synced cover state for one article: X cover at top level, plus optional standalone YouTube thumbnail slot.
public struct ArticleCover: Codable, Equatable {
    public var selected: CoverChoice?
    public var selectedAt: Date?
    public var suggestions: CoverSuggestions?
    public var youtube: CoverSlot?

    public init(selected: CoverChoice? = nil, selectedAt: Date? = nil, suggestions: CoverSuggestions? = nil, youtube: CoverSlot? = nil) {
        self.selected = selected
        self.selectedAt = selectedAt
        self.suggestions = suggestions
        self.youtube = youtube
    }

    public var isEmpty: Bool { selected == nil && selectedAt == nil && suggestions == nil && (youtube?.isEmpty ?? true) }

    public var referencedBlobHashes: Set<String> {
        var out: Set<String> = []
        if let h = selected?.hash, selected?.kind == "image" { out.insert(h) }
        for c in suggestions?.covers ?? [] where c.kind == "image" {
            if let h = c.hash { out.insert(h) }
        }
        if let yt = youtube { out.formUnion(yt.referencedBlobHashes) }
        return out
    }
}

public struct AppState: Codable, Equatable {
    public var articles: [Article] = []
    public var ideas: [Idea] = []
    public var accountability = Accountability()
    /// Deleted article id -> deletion time, so deletions sync between Macs.
    public var tombstones: [String: Date] = [:]
    /// Article id -> chosen cover & Codex suggestions (PNG bytes sync separately via /v1/blobs).
    public var covers: [String: ArticleCover] = [:]
    /// Taste rules for the Sparks panel.
    public var taste: TasteRules?
    public init() {}

    enum CodingKeys: String, CodingKey { case articles, ideas, accountability, tombstones, covers, taste }

    // Every field is optional on decode so files written by older versions still load.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        articles = try c.decodeIfPresent([Article].self, forKey: .articles) ?? []
        ideas = try c.decodeIfPresent([Idea].self, forKey: .ideas) ?? []
        accountability = try c.decodeIfPresent(Accountability.self, forKey: .accountability) ?? Accountability()
        tombstones = try c.decodeIfPresent([String: Date].self, forKey: .tombstones) ?? [:]
        covers = try c.decodeIfPresent([String: ArticleCover].self, forKey: .covers) ?? [:]
        taste = try? c.decodeIfPresent(TasteRules.self, forKey: .taste)
    }

    public var referencedBlobHashes: Set<String> {
        var out: Set<String> = []
        for cov in covers.values { out.formUnion(cov.referencedBlobHashes) }
        return out
    }
}

/// Shared JSON settings for disk and network. Dates are written as exact seconds since 2001-01-01 (so they
/// round-trip without precision loss between Macs); ISO-8601 strings from v1 files still decode.
public enum JSONCoding {
    public static func encoder(pretty: Bool = true) -> JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .custom { date, enc in
            var c = enc.singleValueContainer()
            try c.encode(date.timeIntervalSinceReferenceDate)
        }
        if pretty { e.outputFormatting = [.prettyPrinted, .sortedKeys] }
        return e
    }

    public static func decoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { dec in
            let c = try dec.singleValueContainer()
            if let t = try? c.decode(Double.self) { return Date(timeIntervalSinceReferenceDate: t) }
            let s = try c.decode(String.self)
            let f = ISO8601DateFormatter()
            if let date = f.date(from: s) { return date }
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = f.date(from: s) { return date }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "Unrecognised date: \(s)")
        }
        return d
    }
}

public enum WordCounter {
    public static func count(_ text: String) -> Int {
        var n = 0
        text.enumerateSubstrings(in: text.startIndex..., options: [.byWords, .substringNotRequired]) { _, _, _, _ in n += 1 }
        return n
    }
}
