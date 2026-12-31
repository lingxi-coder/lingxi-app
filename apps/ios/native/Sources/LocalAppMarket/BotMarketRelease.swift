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
    let archive: BotMarketArchive

    var profile: PersonalBotProfile {
        PersonalBotProfile(description: summary, persona: persona, skillNames: [], market: info)
    }
    func preview(_ path: String) async throws -> String {
        try Task.checkCancellation()
        let task = Task.detached(priority: .userInitiated) {
            try archive.withReader(authorization) { read in
                String(decoding: try read(path), as: UTF8.self)
            }
        }
        let text = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
        try Task.checkCancellation()
        try authorization.check()
        return text
    }
    var materials: PersonalBotMarketFiles {
        PersonalBotMarketFiles(authorization: authorization, info: info, licenseFile: licenseFile, archive: archive)
    }
}

/// Release and approved inventory are fetched from the configured v3 origin.
/// A listing cannot supply a different download URL or any host bindings.
struct BotMarketRelease: Decodable, Sendable {
    struct File: Codable, Equatable, Sendable {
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
        try Task.checkCancellation()
        try authorization.check()
        try validateRoute(listing: listing, version: version)
        guard archive.count == sizeBytes, UnifiedAppMarket.digest(archive) == sha256 else { throw MarketFailure("CHECKSUM_MISMATCH") }
        let declared = try Self.exact(Manifest.self, manifest)
        let inventory = try Self.exact([File].self, files)
        guard (2...200).contains(declared.files.count), inventory.count == declared.files.count + 1,
              declared.skills.count <= 100, Set(inventory.map { $0.path.lowercased() }).count == inventory.count else {
            throw MarketFailure("INVALID_BOT_INVENTORY")
        }
        let expectedDigest = try PersonalBotMarketPackage.releaseDigest(archiveHash: sha256,
            manifest: JSONSerialization.jsonObject(with: JSONEncoder().encode(manifest)),
            files: JSONSerialization.jsonObject(with: JSONEncoder().encode(files)))
        guard releaseDigest == expectedDigest else { throw MarketFailure("CHECKSUM_MISMATCH") }
        var allow: [String: File] = [:]
        for file in inventory {
            guard allow.updateValue(file, forKey: file.path) == nil else { throw MarketFailure("INVALID_BOT_INVENTORY") }
        }
        var declaredPaths = Set<String>()
        for file in declared.files {
            guard declaredPaths.insert(file.path).inserted, file.path != "lingxi-bot.json",
                  let entry = allow[file.path], entry.path.utf8.elementsEqual(file.path.utf8),
                  entry.sizeBytes == file.sizeBytes, entry.sha256 == file.sha256,
                  try Self.publicPath(file.path) else { throw MarketFailure("INVALID_BOT_FILE") }
        }
        guard allow["lingxi-bot.json"] != nil, declared.entry != declared.licenseFile,
              [declared.entry, declared.licenseFile].allSatisfy({ path in
                  declaredPaths.contains(path) && allow[path]?.path.utf8.elementsEqual(path.utf8) == true &&
                      !path.hasPrefix("skills/")
              }) else { throw MarketFailure("INVALID_BOT_INVENTORY") }
        let info = try packageInfo(declared, files: allow)
        let package = BotMarketArchive(bytes: archive, files: allow)
        let skillPaths = Set(declared.skills.map(\.path))
        var persona = ""
        try package.withReader(authorization) { read in
            for path in allow.keys {
                try autoreleasepool {
                    let data = try read(path)
                    guard !data.contains(0), let text = String(data: data, encoding: .utf8),
                          !PersonalBotMarketDraft.containsPrivateData(text) else { throw MarketFailure("INVALID_BOT_FILE") }
                    if path == "lingxi-bot.json" {
                        guard try JSONDecoder().decode(LocalAppJSON.self, from: data) == manifest else {
                            throw MarketFailure("INVALID_BOT_MANIFEST")
                        }
                    } else if path == declared.entry {
                        guard data.count <= 65536 else { throw MarketFailure("INVALID_BOT_MANIFEST") }
                        persona = text
                    } else if path == declared.licenseFile || skillPaths.contains(path) {
                        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                            throw MarketFailure(path == declared.licenseFile ? "INVALID_BOT_MANIFEST" : "INVALID_BOT_SKILL")
                        }
                    }
                }
            }
        }
        let result = PersonalBotMarketInstall(authorization: authorization, name: declared.name, summary: summary,
            persona: persona, info: info,
            capabilities: declared.capabilities.map(\.tool), licenseFile: declared.licenseFile,
            entry: declared.entry, archive: package)
        guard result.profile.validationError(name: result.name) == nil else { throw MarketFailure("INVALID_BOT_PROFILE") }
        return result
    }

    private func packageInfo(_ m: Manifest, files: [String: File]) throws -> PersonalBotMarketInfo {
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
                  let asset = files[item.path], asset.path.utf8.elementsEqual(item.path.utf8) else {
                throw MarketFailure("INVALID_BOT_SKILL")
            }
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
}

/// Only compressed bytes and signed metadata cross task boundaries. Each operation
/// owns its ZIP cursor and the nonescaping reader can be reused for the entire install.
struct BotMarketArchive: Equatable, Sendable {
    let bytes: Data
    let files: [String: BotMarketRelease.File]

    func withReader<Result>(_ authorization: PersonalBotMarketAuthorization,
                            _ body: (_ read: (String) throws -> Data) throws -> Result) throws -> Result {
        try Task.checkCancellation()
        try authorization.check()
        let count = try MarketPackageFiles.validateZIP(bytes)
        let archive = try Archive(data: bytes, accessMode: .read)
        var entries: [String: Entry] = [:]
        var visited = 0
        var total = 0
        for entry in archive {
            try Task.checkCancellation()
            visited += 1
            if entry.type == .directory {
                let path = try MarketPackageFiles.safePath(entry.path)
                guard entry.uncompressedSize == 0, files.keys.contains(where: { $0.hasPrefix(path + "/") })
                else { throw MarketFailure("INVALID_DIRECTORY") }
                continue
            }
            let flags = (entry.fileAttributes[.posixPermissions] as? NSNumber)?.intValue ?? 0
            guard entry.type == .file, flags & 0o111 == 0, let file = files[entry.path],
                  entry.path.utf8.elementsEqual(file.path.utf8),
                  !file.executable, entries[file.path] == nil, (0...1_048_576).contains(file.sizeBytes),
                  entry.uncompressedSize == UInt64(file.sizeBytes) else { throw MarketFailure("INVALID_ENTRY") }
            total += file.sizeBytes
            guard total <= 100 * 1024 * 1024 else { throw MarketFailure("EXPANDED_SIZE_LIMIT") }
            entries[file.path] = entry
        }
        guard visited == count else { throw MarketFailure("INVALID_ZIP") }
        guard entries.count == files.count else { throw MarketFailure("INVALID_BOT_INVENTORY") }
        let result = try body { path in
            try Task.checkCancellation()
            try authorization.check()
            guard let entry = entries[path], let file = files[path], path.utf8.elementsEqual(file.path.utf8) else {
                throw MarketFailure("INVALID_ENTRY")
            }
            var data = Data(capacity: file.sizeBytes)
            let crc = try archive.extract(entry, skipCRC32: false) { chunk in
                try Task.checkCancellation()
                guard data.count + chunk.count <= file.sizeBytes else { throw MarketFailure("INVALID_ENTRY") }
                data.append(chunk)
            }
            guard crc == entry.checksum, data.count == file.sizeBytes, UnifiedAppMarket.digest(data) == file.sha256 else {
                throw MarketFailure("INVALID_BOT_FILE")
            }
            return data
        }
        try Task.checkCancellation()
        try authorization.check()
        return result
    }
}
