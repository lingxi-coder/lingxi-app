import Foundation

/// Persist the mutation identity before any server write. A failed disk write
/// stops publication; a retry can recover a server result with the same key.
actor LocalAppPublicationReceipts {
    // Separate market screens share one writer per physical receipts file.
    // Its synchronous methods never suspend between reading and committing.
    private actor Registry {
        var stores: [String: LocalAppPublicationReceipts] = [:]

        func open(_ directory: URL) throws -> LocalAppPublicationReceipts {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let canonical = directory.standardizedFileURL.resolvingSymlinksInPath()
            if let store = stores[canonical.path] { return store }
            let store = LocalAppPublicationReceipts(directory: canonical)
            stores[canonical.path] = store
            return store
        }
    }

    private static let registry = Registry()
    static func open(directory: URL) async throws -> LocalAppPublicationReceipts {
        try await registry.open(directory)
    }

    private let file: URL
    private init(directory: URL) {
        file = directory.appendingPathComponent("receipts.json")
    }
    private func load() throws -> [String: String] {
        guard FileManager.default.fileExists(atPath: file.path) else { return [:] }
        return try JSONDecoder().decode([String: String].self, from: Data(contentsOf: file))
    }
    func get(_ name: String) throws -> String? { try load()[name] }
    func set(_ name: String, _ value: String) throws {
        var values = try load()
        values[name] = value
        try JSONEncoder().encode(values).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        try handle.synchronize()
    }
    func mutationKey(_ name: String) throws -> String {
        if let previous = try get(name) { return previous }
        let value = UUID().uuidString
        try set(name, value)
        return value
    }
    func fixedValue(_ name: String, proposed: String) throws -> String {
        if let value = try get(name) { return value }
        try set(name, proposed)
        return proposed
    }
    func preparedArchive(_ archive: URL, releaseKey: String, proposed: Data) throws -> Data {
        try archiveAndDigest(archive, releaseKey: releaseKey, proposed: proposed).bytes
    }

    func reviewedArchiveDigest(_ archive: URL, releaseKey: String, reviewed: Data) throws -> String {
        let cached = try archiveAndDigest(archive, releaseKey: releaseKey, proposed: reviewed)
        guard cached.bytes == reviewed else {
            throw MarketFailure("PUBLISH_ARCHIVE_CHANGED", "Retry the reviewed publication or create a new local release.")
        }
        guard reviewed.count <= 25 * 1024 * 1024 else { throw MarketFailure("UPLOAD_TOO_LARGE") }
        return cached.digest
    }

    private func archiveAndDigest(_ archive: URL, releaseKey: String, proposed: Data) throws -> (bytes: Data, digest: String) {
        let hashKey = releaseKey + ":archiveHash"
        if FileManager.default.fileExists(atPath: archive.path), let expected = try get(hashKey) {
            let bytes = try Data(contentsOf: archive)
            guard UnifiedAppMarket.digest(bytes) == expected else { throw MarketFailure("PUBLISH_ARCHIVE_CHANGED") }
            return (bytes, expected)
        }
        guard try get(releaseKey + ":createVersion") == nil,
              try get(releaseKey + ":versionID") == nil else { throw MarketFailure("PUBLISH_ARCHIVE_MISSING", "Preserve the pending publication for recovery.") }
        // No version request can precede its durable key. An unsubmitted orphan
        // archive can be recreated after a failed receipt write.
        try FileManager.default.createDirectory(at: archive.deletingLastPathComponent(), withIntermediateDirectories: true)
        try proposed.write(to: archive, options: .atomic)
        let handle = try FileHandle(forWritingTo: archive)
        defer { try? handle.close() }
        try handle.synchronize()
        let digest = UnifiedAppMarket.digest(proposed)
        try set(hashKey, digest)
        return (proposed, digest)
    }
}
