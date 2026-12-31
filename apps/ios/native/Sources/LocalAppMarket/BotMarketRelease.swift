import Foundation
import ZIPFoundation

/// A verified package exists only while the owner reviews it. The project gets
/// the approved metadata and selected files, never the archive or market auth.
struct PersonalBotMarketInstall: Equatable, Sendable {
    let authorization: PersonalBotMarketAuthorization
    var owner: String { authorization.owner }
    let name: String
    let summary: String
    let persona: String
    let info: PersonalBotMarketInfo
    let capabilities: [String]
    let licenseFile: String
    let entry: String
    let files: [String: Data]

    var profile: PersonalBotProfile {
        PersonalBotProfile(description: summary, persona: persona, skillNames: [], market: info)
    }
    func file(_ path: String) -> String {
        files[path].map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
    var materials: PersonalBotMarketFiles {
        PersonalBotMarketFiles(authorization: authorization, info: info, license: files[licenseFile] ?? Data(),
                               skills: Dictionary(uniqueKeysWithValues: info.skills.map {
                                   ($0.name, files["skills/\($0.name)/SKILL.md"] ?? Data())
                               }))
    }
}

/// Release and approved inventory are fetched from the configured v3 origin.
/// A listing cannot supply a different download URL or any host bindings.
struct BotMarketRelease: Decodable, Sendable {
    struct File: Codable, Sendable {
        let path: String
        let sizeBytes: Int
        let sha256: String
        let executable: Bool
    }
    struct Manifest: Codable, Sendable {
        struct Asset: Codable, Sendable { let path: String; let sizeBytes: Int; let sha256: String }
        struct Skill: Codable, Sendable { let path: String }
        struct Resource: Codable, Sendable { let id: String; let binding: String; let required: Bool }
        struct Capability: Codable, Sendable { let tool: String; let operations: [String] }
        struct Runtime: Codable, Sendable {
            let minimumBotPackageVersion: Int
            let requiresTeamExecutionVersion: Int
            let hostingTargets: [String]
            let memberClients: [String]
        }
        let schema: Int
        let kind: String
        let name: String
        let version: String
        let license: String
        let entry: String
        let licenseFile: String
        let skills: [Skill]
        let resources: [Resource]
        let capabilities: [Capability]
        let runtime: Runtime
        let examples: [String]
        let files: [Asset]
    }

    let id: String
    let appId: String
    let schema: Int
    let format: String
    let resourceKind: String
    let publishedAt: String
    let downloadPath: String
    let sizeBytes: Int
    let manifest: LocalAppJSON
    let dependencies: [LocalAppJSON]
    let files: LocalAppJSON
    let sha256: String
    let releaseDigest: String

    private static func exact<T: Codable>(_ type: T.Type, _ signed: LocalAppJSON) throws -> T {
        let value = try JSONDecoder().decode(type, from: JSONEncoder().encode(signed))
        guard try LocalAppJSON.encode(value) == signed else { throw MarketFailure("INVALID_BOT_MANIFEST") }
        return value
    }

    func validateRoute(listing: String, version: String) throws {
        guard appId == listing, id == version, BotMarketHandoff.validID(appId), BotMarketHandoff.validID(id),
              schema == 3, resourceKind == "bot", format == "zip", !publishedAt.isEmpty, dependencies.isEmpty,
              downloadPath == "/api/v3/bots/\(appId)/versions/\(id)/download",
              (1...25 * 1024 * 1024).contains(sizeBytes),
              sha256.range(of: #"^[a-f0-9]{64}\z"#, options: .regularExpression) != nil else {
            throw MarketFailure("INVALID_BOT_RELEASE")
        }
    }

    func verified(listing: String, version: String, summary: String,
                  authorization: PersonalBotMarketAuthorization, archive: Data) throws -> PersonalBotMarketInstall {
        try authorization.check()
        try validateRoute(listing: listing, version: version)
        guard archive.count == sizeBytes, UnifiedAppMarket.digest(archive) == sha256 else { throw MarketFailure("CHECKSUM_MISMATCH") }
        let declared = try Self.exact(Manifest.self, manifest)
        let inventory = try Self.exact([File].self, files)
        let expectedDigest = try PersonalBotMarketPackage.releaseDigest(archiveHash: sha256,
            manifest: JSONSerialization.jsonObject(with: JSONEncoder().encode(manifest)),
            files: JSONSerialization.jsonObject(with: JSONEncoder().encode(files)))
        guard releaseDigest == expectedDigest else { throw MarketFailure("CHECKSUM_MISMATCH") }
        let info = try packageInfo(declared)
        guard (2...200).contains(declared.files.count), inventory.count == declared.files.count + 1,
              Set(inventory.map { $0.path.lowercased() }).count == inventory.count,
              Set(declared.files.map(\.path)).count == declared.files.count,
              !declared.files.contains(where: { $0.path == "lingxi-bot.json" }) else {
            throw MarketFailure("INVALID_BOT_INVENTORY")
        }
        let allow = Dictionary(uniqueKeysWithValues: inventory.map { ($0.path, $0) })
        for file in declared.files {
            guard let entry = allow[file.path], entry.sizeBytes == file.sizeBytes, entry.sha256 == file.sha256,
                  try Self.publicPath(file.path) else { throw MarketFailure("INVALID_BOT_FILE") }
        }
        guard allow["lingxi-bot.json"] != nil, declared.entry != declared.licenseFile,
              [declared.entry, declared.licenseFile].allSatisfy({ path in
                  declared.files.contains(where: { $0.path == path }) && !path.hasPrefix("skills/")
              }) else { throw MarketFailure("INVALID_BOT_INVENTORY") }
        let contents = try Self.read(archive, allowed: allow)
        guard let raw = contents["lingxi-bot.json"],
              try JSONDecoder().decode(LocalAppJSON.self, from: raw) == manifest,
              let role = contents[declared.entry], role.count <= 65536,
              let license = contents[declared.licenseFile],
              !String(decoding: license, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw MarketFailure("INVALID_BOT_MANIFEST")
        }
        for skill in declared.skills {
            guard let data = contents[skill.path],
                  !String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw MarketFailure("INVALID_BOT_SKILL")
            }
        }
        try authorization.check()
        let result = PersonalBotMarketInstall(authorization: authorization, name: declared.name, summary: summary,
            persona: String(decoding: role, as: UTF8.self), info: info,
            capabilities: declared.capabilities.map(\.tool), licenseFile: declared.licenseFile,
            entry: declared.entry, files: contents)
        guard result.profile.validationError(name: result.name) == nil else { throw MarketFailure("INVALID_BOT_PROFILE") }
        return result
    }

    private func packageInfo(_ m: Manifest) throws -> PersonalBotMarketInfo {
        let runtime = m.runtime
        guard m.schema == 1, m.kind == "bot", m.name.utf16.count <= 60, runtime.minimumBotPackageVersion == 1,
              runtime.requiresTeamExecutionVersion == 2, (1...3).contains(runtime.hostingTargets.count),
              runtime.hostingTargets.allSatisfy({ ["macos", "windows", "linux"].contains($0) }),
              runtime.memberClients.count <= 4, runtime.memberClients.contains("ios"),
              runtime.memberClients.allSatisfy({ ["web", "desktop", "ios", "android"].contains($0) }),
              m.resources.allSatisfy({ $0.binding == "installer" }), m.capabilities.count <= 2,
              m.capabilities.allSatisfy({ ["chat.read_messages", "shared_resource.search"].contains($0.tool)
                  && $0.operations == ["read"] }) else { throw MarketFailure("UNSUPPORTED_BOT_RELEASE") }
        let skills = try m.skills.map { item -> PersonalBotMarketInfo.Skill in
            let parts = item.path.split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 3, parts[0] == "skills", parts[2] == "SKILL.md",
                  let asset = m.files.first(where: { $0.path == item.path }) else { throw MarketFailure("INVALID_BOT_SKILL") }
            return .init(name: String(parts[1]), sha256: asset.sha256)
        }
        let info = PersonalBotMarketInfo(listingId: appId, versionId: id, releaseDigest: releaseDigest,
            version: m.version, license: m.license, skills: skills,
            resources: m.resources.map { .init(id: $0.id, required: $0.required) }, examples: m.examples)
        guard info.validationError() == nil else { throw MarketFailure("INVALID_BOT_MANIFEST") }
        return info
    }

    private static func publicPath(_ path: String) throws -> Bool {
        let clean = try MarketPackageFiles.safePath(path)
        let blocked: Set<String> = ["memory", "memories", "state", "bindings", "credential", "credentials",
                                    "session", "sessions", "chat", "chats", "history"]
        let lower = path.lowercased()
        return path.utf8.elementsEqual(clean.utf8) && path.utf8.count <= 240 &&
            (lower.hasSuffix(".md") || lower.hasSuffix(".txt") || lower == "license" || lower == "notice") &&
            lower.split(separator: "/").allSatisfy { !blocked.contains(String($0)) }
    }

    private static func read(_ bytes: Data, allowed: [String: File]) throws -> [String: Data] {
        let count = try MarketPackageFiles.validateZIP(bytes)
        let archive = try Archive(data: bytes, accessMode: .read)
        let entries = Array(archive)
        guard entries.count == count else { throw MarketFailure("INVALID_ZIP") }
        var contents: [String: Data] = [:]
        var total = 0
        for entry in entries {
            try Task.checkCancellation()
            if entry.type == .directory {
                let path = try MarketPackageFiles.safePath(entry.path)
                guard entry.uncompressedSize == 0, allowed.keys.contains(where: { $0.hasPrefix(path + "/") })
                else { throw MarketFailure("INVALID_DIRECTORY") }
                continue
            }
            let flags = (entry.fileAttributes[.posixPermissions] as? NSNumber)?.intValue ?? 0
            guard entry.type == .file, flags & 0o111 == 0, let file = allowed[entry.path],
                  entry.path.utf8.elementsEqual(file.path.utf8),
                  !file.executable, contents[file.path] == nil, (0...1_048_576).contains(file.sizeBytes),
                  entry.uncompressedSize == UInt64(file.sizeBytes) else { throw MarketFailure("INVALID_ENTRY") }
            total += file.sizeBytes
            guard total <= 100 * 1024 * 1024 else { throw MarketFailure("EXPANDED_SIZE_LIMIT") }
            var data = Data()
            let crc = try archive.extract(entry, skipCRC32: false) { chunk in
                try Task.checkCancellation()
                guard data.count + chunk.count <= file.sizeBytes else { throw MarketFailure("INVALID_ENTRY") }
                data.append(chunk)
            }
            guard crc == entry.checksum, data.count == file.sizeBytes, UnifiedAppMarket.digest(data) == file.sha256,
                  !data.contains(0), let text = String(data: data, encoding: .utf8),
                  !PersonalBotMarketDraft.containsPrivateData(text) else { throw MarketFailure("INVALID_BOT_FILE") }
            contents[file.path] = data
        }
        guard contents.count == allowed.count else { throw MarketFailure("INVALID_BOT_INVENTORY") }
        return contents
    }
}
