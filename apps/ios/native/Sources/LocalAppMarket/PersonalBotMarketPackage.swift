import Foundation
import ZIPFoundation

/// Only these six explicit public fields can reach the market. The package
/// builder never receives a project path, session, model or private memory.
struct PersonalBotMarketDraft: Equatable, Sendable {
    var name: String
    var summary: String
    var persona: String
    var version = "1.0.0"
    var license = ""
    var licenseText = ""

    func validated() throws -> Self {
        var result = self
        result.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        result.summary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        result.version = version.trimmingCharacters(in: .whitespacesAndNewlines)
        result.license = license.trimmingCharacters(in: .whitespacesAndNewlines)
        let fields = [result.name, result.summary, persona, result.version, result.license, licenseText]
        guard fields.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !$0.utf8.contains(0) }),
              result.name.utf16.count <= 60, !result.name.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              result.summary.unicodeScalars.count <= 160, result.version.utf8.count <= 128,
              result.version.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$"#, options: .regularExpression) != nil,
              result.license.utf8.count <= 128, persona.utf8.count <= 65536, licenseText.utf8.count <= 1_048_576 else {
            throw MarketFailure("INVALID_BOT_METADATA", String(localized: "local_bot_market_invalid"))
        }
        guard !fields.contains(where: Self.containsPrivateData) else {
            throw MarketFailure("SECRET_MATERIAL_FORBIDDEN", String(localized: "local_bot_market_secret"))
        }
        return result
    }

    static func containsPrivateData(_ text: String) -> Bool {
        // Apply the Desktop and registry check to metadata as well as files.
        let sensitive = #"(?i)-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|"type"\s*:\s*"service_account"|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b|(?:credentialSlot|ownerUid|sessionId|bindingId|api[_-]?key|access[_-]?token|password)["']?\s*[=:]|(?:/Users/|/home/|[A-Z]:\\Users\\|/(?:private/)?var/mobile/|/data/(?:user|data)/|/storage/emulated/)"#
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
        let persona = Data(draft.persona.utf8), license = Data(draft.licenseText.utf8)
        let personaFile = Self.file("persona.md", persona), licenseFile = Self.file("LICENSE", license)
        let contents: [String: Any] = [
            "schema": 1, "kind": "bot", "name": draft.name, "version": draft.version,
            "license": draft.license, "licenseFile": "LICENSE", "entry": "persona.md",
            "skills": [], "resources": [], "examples": [],
            "capabilities": [["tool": "chat.read_messages", "operations": ["read"]]],
            "runtime": [
                "minimumBotPackageVersion": 1, "requiresTeamExecutionVersion": 2,
                "hostingTargets": ["macos", "windows", "linux"],
                "memberClients": ["web", "desktop", "ios", "android"]
            ],
            "files": [personaFile, licenseFile]
        ]
        let manifest = try Self.canonical(contents)
        let files = [("LICENSE", license), ("lingxi-bot.json", manifest), ("persona.md", persona)]
        let archive = try Archive(accessMode: .create)
        for (path, data) in files {
            try Task.checkCancellation()
            try archive.addEntry(with: path, type: .file, uncompressedSize: Int64(data.count),
                                 modificationDate: Date(timeIntervalSince1970: 946684800), permissions: 0o644) { offset, count in
                data.subdata(in: Int(offset)..<min(Int(offset) + count, data.count))
            }
        }
        guard let bytes = archive.data, !bytes.isEmpty else { throw MarketFailure("EMPTY_BOT_PACKAGE") }
        let hash = UnifiedAppMarket.digest(bytes)
        let inventory = [licenseFile, Self.file("lingxi-bot.json", manifest), personaFile].map {
            $0.merging(["executable": false]) { _, new in new }
        }
        digest = try Self.releaseDigest(archiveHash: hash, manifest: contents, files: inventory)
        self.draft = draft
        self.manifest = manifest
        self.bytes = bytes
        self.sha256 = hash
    }
}
