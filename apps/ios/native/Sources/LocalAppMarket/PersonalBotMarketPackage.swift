import Foundation
import ZIPFoundation

private let marketTrim = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{feff}"))
private let maxArchiveBytes = 25 * 1024 * 1024

struct PersonalBotMarketDraftSkill: Equatable, Sendable {
    var name: String
    var text: String
    var path: String { "skills/\(name)/SKILL.md" }

    // A skill name is a directory in a public source archive. Apply both the
    // registry's publicSourcePath restrictions and the Bot-specific exclusions.
    private static let reserved: Set<String> = [
        "memory", "memories", "state", "bindings", "session", "sessions", "chat", "chats", "history",
        "node_modules", "vendor", "venv", "data", "runtime", "workspaces", "revisions", "logs",
        "transcripts", "browser", "profile", "profiles", "cookies", "cache", "caches", "tmp", "temp"
    ]
    private static let forbidden = #"(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)|(^|[._-])(credentials?|secrets?|tokens?|private[-_]?keys?|service[-_]?account|id_rsa|id_ed25519)([._-]|$)|\.(sqlite3?|db|db3|jsonl|pem|p12|pfx|key|keystore|jks|log)$"#

    func validated() throws -> Self {
        let name = name.trimmingCharacters(in: marketTrim)
        guard name.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z"#, options: .regularExpression) != nil,
              !name.contains(".."), !name.hasSuffix("."), !Self.reserved.contains(name.lowercased()),
              name.range(of: Self.forbidden, options: .regularExpression) == nil,
              text.utf8.count <= 1_048_576, !text.utf8.contains(0),
              text.rangeOfCharacter(from: marketTrim.inverted) != nil else {
            throw PersonalBotMarketDraft.invalidExtras
        }
        let skill = Self(name: name, text: text)
        try PersonalBotMarketDraft.checkPublic([skill.path, text])
        return skill
    }
}

/// Only explicit public fields can reach the market. The package builder
/// never receives a project path, session, model, resource grant or private memory.
struct PersonalBotMarketDraft: Equatable, Sendable {
    var name: String
    var summary: String
    var persona: String
    var version = "1.0.0"
    var license = ""
    var licenseText = ""
    var skills: [PersonalBotMarketDraftSkill] = []
    var resources: [String] = []
    var examples: [String] = []

    static let maxSkills = 100
    fileprivate static var invalidExtras: MarketFailure {
        MarketFailure("INVALID_BOT_EXTRAS", String(localized: "local_bot_market_invalid_extras"))
    }

    func validated() throws -> Self {
        var result = self
        result.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        result.summary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        result.version = version.trimmingCharacters(in: .whitespacesAndNewlines)
        result.license = license.trimmingCharacters(in: .whitespacesAndNewlines)
        let fields = [result.name, result.summary, persona, result.version, result.license, licenseText]
        guard fields.allSatisfy({ $0.rangeOfCharacter(from: marketTrim.inverted) != nil && !$0.utf8.contains(0) }),
              result.name.utf16.count <= 60, !result.name.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              result.summary.unicodeScalars.count <= 160, result.version.utf8.count <= 128,
              result.version.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$"#, options: .regularExpression) != nil,
              result.license.utf8.count <= 128, persona.utf8.count <= 65536, licenseText.utf8.count <= 1_048_576 else {
            throw MarketFailure("INVALID_BOT_METADATA", String(localized: "local_bot_market_invalid"))
        }
        try Self.checkPublic(fields)
        // ZIP entries are stored uncompressed. Reject excessive input before
        // allocating the archive, then check its actual size including headers.
        guard skills.count <= Self.maxSkills, resources.count <= 100, examples.count <= 20,
              skills.reduce(persona.utf8.count + licenseText.utf8.count, { $0 + $1.text.utf8.count }) <= maxArchiveBytes
        else { throw Self.invalidExtras }
        result.skills = try skills.map {
            try Task.checkCancellation()
            return try $0.validated()
        }
        result.resources = resources.map { $0.trimmingCharacters(in: marketTrim) }
        result.examples = examples.map { $0.trimmingCharacters(in: marketTrim) }
        guard Set(result.skills.map { $0.name.lowercased() }).count == skills.count,
              result.resources.allSatisfy(BotMarketHandoff.validID), Set(result.resources).count == resources.count,
              result.examples.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 2000 && !$0.utf8.contains(0) }),
              Set(result.examples.map { Data($0.utf8) }).count == examples.count else { throw Self.invalidExtras }
        try Self.checkPublic(result.resources + result.examples)
        return result
    }

    fileprivate static func checkPublic(_ fields: [String]) throws {
        guard !fields.contains(where: containsPrivateData) else {
            throw MarketFailure("SECRET_MATERIAL_FORBIDDEN", String(localized: "local_bot_market_secret"))
        }
    }

    static func containsPrivateData(_ text: String) -> Bool {
        // Match JavaScript's ASCII word boundaries even next to Chinese text.
        let sensitive = #"(?i)-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|"type"\s*:\s*"service_account"|"#
            + #"(?<![A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])|"#
            + #"(?:credentialSlot|ownerUid|sessionId|bindingId|api[_-]?key|access[_-]?token|password)["']?\s*[=:]|"#
            + #"(?:/Users/|/home/|[A-Z]:\\Users\\|/(?:private/)?var/mobile/|/data/(?:user|data)/|/storage/emulated/)"#
        return text.range(of: sensitive, options: .regularExpression) != nil
    }
}

struct PersonalBotMarketPackage: Sendable {
    let draft: PersonalBotMarketDraft
    let manifest: Data
    let bytes: Data
    let sha256: String
    let digest: String

    static func canonical(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
    }

    static func file(_ path: String, _ data: Data) -> [String: Any] {
        ["path": path, "sizeBytes": data.count, "sha256": UnifiedAppMarket.digest(data)]
    }

    static func releaseDigest(archiveHash: String, manifest: Any, files: Any) throws -> String {
        try UnifiedAppMarket.digest(canonical([
            "schema": 1, "artifactSha256": archiveHash, "manifest": manifest,
            "files": files, "dependencies": []
        ]))
    }

    init(_ input: PersonalBotMarketDraft) throws {
        let draft = try input.validated()
        func asset(_ path: String, _ data: Data) -> (path: String, data: Data, metadata: [String: Any]) {
            (path, data, Self.file(path, data))
        }
        var files = [asset("persona.md", Data(draft.persona.utf8)), asset("LICENSE", Data(draft.licenseText.utf8))]
        for skill in draft.skills {
            try Task.checkCancellation()
            files.append(asset(skill.path, Data(skill.text.utf8)))
        }
        var capabilities: [[String: Any]] = [["tool": "chat.read_messages", "operations": ["read"]]]
        if !draft.resources.isEmpty {
            capabilities.append(["tool": "shared_resource.search", "operations": ["read"]])
        }
        let contents: [String: Any] = [
            "schema": 1, "kind": "bot", "name": draft.name, "version": draft.version,
            "license": draft.license, "licenseFile": "LICENSE", "entry": "persona.md",
            "skills": draft.skills.map { ["path": $0.path] },
            "resources": draft.resources.map { ["id": $0, "binding": "installer", "required": true] as [String: Any] },
            "examples": draft.examples, "capabilities": capabilities,
            "runtime": [
                "minimumBotPackageVersion": 1, "requiresTeamExecutionVersion": 2,
                "hostingTargets": ["macos", "windows", "linux"],
                "memberClients": ["web", "desktop", "ios", "android"]
            ],
            "files": files.map(\.metadata)
        ]
        let manifest = try Self.canonical(contents)
        try PersonalBotMarketDraft.checkPublic([String(decoding: manifest, as: UTF8.self)])
        // The manifest preserves selection order. The signed inventory uses
        // the registry's path order and includes lingxi-bot.json itself.
        files.append(asset("lingxi-bot.json", manifest))
        files.sort { $0.path < $1.path }
        let archive = try Archive(accessMode: .create)
        for (path, data, _) in files {
            try Task.checkCancellation()
            try archive.addEntry(with: path, type: .file, uncompressedSize: Int64(data.count),
                                 modificationDate: Date(timeIntervalSince1970: 946684800), permissions: 0o644) { offset, count in
                data.subdata(in: Int(offset)..<min(Int(offset) + count, data.count))
            }
        }
        guard let bytes = archive.data, !bytes.isEmpty else { throw MarketFailure("EMPTY_BOT_PACKAGE") }
        guard bytes.count <= maxArchiveBytes else { throw PersonalBotMarketDraft.invalidExtras }
        let hash = UnifiedAppMarket.digest(bytes)
        let inventory = files.map {
            $0.metadata.merging(["executable": false]) { _, new in new }
        }
        digest = try Self.releaseDigest(archiveHash: hash, manifest: contents, files: inventory)
        self.draft = draft
        self.manifest = manifest
        self.bytes = bytes
        self.sha256 = hash
    }
}
