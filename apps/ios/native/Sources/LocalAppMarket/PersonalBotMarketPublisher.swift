import Foundation

struct PersonalBotMarketVersion: Decodable, Sendable {
    struct Upload: Decodable, Sendable {
        let method: String
        let path: String
        let contentType: String
    }
    struct Failure: Decodable, Sendable { let code: String }
    let id: String
    let appId: String
    let resourceKind: String
    let schema: Int
    let status: String
    let expectedBytes: Int
    let sizeBytes: Int?
    let sha256: String?
    let releaseDigest: String?
    let upload: Upload?
    let error: Failure?

    private static let received: Set<String> = ["uploaded", "queued", "processing", "pending_review", "published", "rejected"]
    private static let ingested: Set<String> = ["pending_review", "published", "rejected"]

    /// Uploads.upload returns a compact receipt, not the complete version DTO.
    static func verifyUpload(_ bytes: Data, version: String, package: PersonalBotMarketPackage) throws {
        struct Receipt: Decodable {
            struct Details: Decodable { let id: String; let status: String; let sizeBytes: Int; let sha256: String }
            let data: Details
        }
        let result = try JSONDecoder().decode(Receipt.self, from: bytes).data
        guard result.id == version, received.contains(result.status),
              result.sizeBytes == package.bytes.count, result.sha256 == package.sha256
        else { throw MarketFailure("INVALID_UPLOAD_RECEIPT") }
    }

    func validate(listing: String, version: String?, package: PersonalBotMarketPackage) throws {
        guard BotMarketHandoff.validID(id), version == nil || version == id, listing == appId, resourceKind == "bot",
              schema == 3, expectedBytes == package.bytes.count,
              sizeBytes == package.bytes.count || (sizeBytes == nil && !Self.received.contains(status)),
              sha256 == package.sha256 || (sha256 == nil && !Self.received.contains(status)),
              releaseDigest == package.digest || (releaseDigest == nil && !Self.ingested.contains(status)),
              Self.received.contains(status) || ["awaiting_upload", "uploading", "failed", "cancelled"].contains(status) else {
            throw MarketFailure("INVALID_VERSION_RESPONSE")
        }
        if version == nil {
            guard upload?.method == "PUT", upload?.contentType == "application/octet-stream",
                  upload?.path == "/api/v3/versions/\(id)/artifact" else { throw MarketFailure("INVALID_UPLOAD_URL") }
        }
    }
}

struct PersonalBotListingChange: Error, Equatable, Sendable {
    let listing: String
    let revision: Int
    let name, summary, newName, newSummary: String

    var patch: [String: LocalAppJSON] {
        var fields: [String: LocalAppJSON] = [:]
        if name != newName { fields["name"] = .string(newName) }
        if summary != newSummary { fields["summary"] = .string(newSummary) }
        return fields
    }
}

/// Use one durable set of mutation IDs per endpoint, author, Bot and reviewed
/// release. Retry after an ambiguous response resumes the same upload.
struct PersonalBotMarketPublisher {
    let api: MarketAPI
    let receipts: LocalAppPublicationReceipts
    let owner: String
    let botID: String

    private struct Listing: Decodable {
        struct Permissions: Decodable { let canEdit: Bool }
        let id, resourceKind, name, summary: String
        let revision: Int
        let permissions: Permissions

        func validate(_ listing: String) throws {
            guard listing == id, resourceKind == "bot", permissions.canEdit,
                  (1...9_007_199_254_740_991).contains(revision)
            else { throw MarketFailure("INVALID_LISTING_RESPONSE") }
        }
    }

    @MainActor
    private func reconcileListing(_ id: String, scope: String, draft: PersonalBotMarketDraft,
                                  approved: PersonalBotListingChange?, authorize: () async throws -> String) async throws {
        let current: Listing = try await api.authenticatedValue("bots/\(id)", bearer: authorize())
        try current.validate(id)
        guard current.name != draft.name || current.summary != draft.summary else { return }
        let change = PersonalBotListingChange(listing: id, revision: current.revision,
            name: current.name, summary: current.summary, newName: draft.name, newSummary: draft.summary)
        guard let approved else { throw change }
        guard change == approved else { throw MarketFailure("REVISION_CONFLICT") }
        let digest = try UnifiedAppMarket.digest(JSONEncoder().encode([draft.name, draft.summary]))
        let key = try await receipts.mutationKey("\(scope):metadata:\(id):\(current.revision):\(digest)")
        let updated: Listing = try await api.patchBotListing(id, revision: current.revision, fields: change.patch,
            bearer: authorize(), idempotencyKey: key)
        try updated.validate(id)
        guard updated.revision == current.revision + 1, updated.name == draft.name, updated.summary == draft.summary
        else { throw MarketFailure("INVALID_LISTING_RESPONSE") }
    }

    @MainActor
    func submit(_ package: PersonalBotMarketPackage, approved: PersonalBotListingChange? = nil,
                authorize: () async throws -> String) async throws -> PersonalBotMarketVersion {
        let scope = UnifiedAppMarket.digest(Data("\(api.baseURL.absoluteString)\0\(owner)\0\(botID)".utf8))
        let listing: String
        if let existing = try await receipts.get(scope + ":listing") {
            guard BotMarketHandoff.validID(existing) else { throw MarketFailure("INVALID_LISTING_RESPONSE") }
            listing = existing
            try await reconcileListing(listing, scope: scope, draft: package.draft, approved: approved, authorize: authorize)
        } else {
            struct Created: Decodable { let id: String; let resourceKind: String }
            let draft = package.draft
            let metadata: [String: LocalAppJSON] = [
                "name": .string(draft.name), "summary": .string(draft.summary), "description": .string(draft.summary),
                "instructions": .string(""), "category": .string("tools")
            ]
            let key = try await receipts.mutationKey(scope + ":createListing")
            let response: Created = try await api.authenticatedValue("bots", bearer: authorize(), body: metadata, idempotencyKey: key)
            guard BotMarketHandoff.validID(response.id), response.resourceKind == "bot" else {
                throw MarketFailure("INVALID_LISTING_RESPONSE")
            }
            listing = response.id
            try await receipts.set(scope + ":listing", response.id)
        }
        let release = scope + ":" + package.digest
        let attempt = try await receipts.get(release + ":attempt") ?? "initial"
        var prefix = release + ":" + attempt
        var version: PersonalBotMarketVersion?
        if let id = try await receipts.get(prefix + ":version") {
            guard BotMarketHandoff.validID(id) else { throw MarketFailure("INVALID_VERSION_RESPONSE") }
            let existing: PersonalBotMarketVersion = try await api.authenticatedValue("versions/\(id)", bearer: authorize())
            try existing.validate(listing: listing, version: id, package: package)
            if existing.status == "failed", existing.error?.code == "UPLOAD_EXPIRED" {
                let next = try await receipts.mutationKey(prefix + ":replacement")
                try await receipts.set(release + ":attempt", next)
                prefix = release + ":" + next
            } else {
                version = existing
            }
        }
        if version == nil {
            let body: [String: LocalAppJSON] = [
                "format": .string("zip"), "filename": .string("source.zip"),
                "sizeBytes": .number(Double(package.bytes.count)), "sha256": .string(package.sha256),
                "notes": .string("Bot " + package.draft.version)
            ]
            let key = try await receipts.mutationKey(prefix + ":createVersion")
            let created: PersonalBotMarketVersion = try await api.authenticatedValue("bots/\(listing)/versions",
                bearer: authorize(), body: body, idempotencyKey: key)
            try created.validate(listing: listing, version: nil, package: package)
            try await receipts.set(prefix + ":version", created.id)
            version = created
        }
        guard let version else { throw MarketFailure("INVALID_VERSION_RESPONSE") }
        switch version.status {
        case "awaiting_upload", "uploading":
            let key = try await receipts.mutationKey(prefix + ":upload")
            let receipt = try await api.upload(versionID: version.id, artifact: package.bytes, bearer: authorize(), idempotencyKey: key)
            try PersonalBotMarketVersion.verifyUpload(receipt, version: version.id, package: package)
        case "uploaded": break
        default: return version
        }
        let key = try await receipts.mutationKey(prefix + ":publish")
        let result: PersonalBotMarketVersion = try await api.authenticatedValue("versions/\(version.id)/publish",
            bearer: authorize(), body: [:], idempotencyKey: key)
        try result.validate(listing: listing, version: version.id, package: package)
        return result
    }
}
