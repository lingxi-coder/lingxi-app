import Foundation
import CryptoKit

/// Verify the immutable downloaded artifact without extracting it. The native
/// remix importer validates the ZIP structure, signed inventory and paths.
enum MarketRemixArchive {
    static func readVerified(_ url: URL, size: Int, sha256: String) throws -> Data {
        let bytes = try Data(contentsOf: url)
        let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        guard bytes.count == size, digest == sha256 else { throw MarketFailure("HASH_MISMATCH") }
        return bytes
    }
}

struct MarketVersion: Codable, Equatable, Identifiable, Sendable {
    let id: String; let appId: String; let sequence: Int
    let format: String; let filename: String; let sizeBytes: Int?; let sha256: String?; let notes: String
    let manifest: UnifiedAppManifest?; let releaseDigest: String?
}
struct MarketApp: Codable, Equatable, Identifiable, Sendable {
    let id: String; let name: String; let summary: String; let category: String
    let platforms: [String]; let coverUrl: String?; let currentVersion: MarketVersion?
}
struct MarketDistribution: Decodable, Sendable {
    struct File: Codable, Sendable { let path: String; let sizeBytes: Int; let sha256: String; let executable: Bool }
    struct Artifact: Codable, Sendable { let format: String; let filename: String; let sizeBytes: Int; let sha256: String; let downloadUrl: URL }
    let schema: Int; let appId: String; let versionId: String; let sequence: Int; let releaseDigest: String
    let manifest: UnifiedAppManifest; let files: [File]; let dependencies: [File]; let artifact: Artifact
    let executionConsentRequired: Bool
    // Keep the signed JSON values as well as their typed UI projections.
    // In particular, explicit null and omitted fields are distinct inputs.
    let signedManifest: LocalAppJSON
    let signedFiles: LocalAppJSON
    let signedDependencies: LocalAppJSON

    private enum CodingKeys: String, CodingKey {
        case schema, appId, versionId, sequence, releaseDigest, manifest, files, dependencies, artifact, executionConsentRequired
    }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schema = try values.decode(Int.self, forKey: .schema)
        appId = try values.decode(String.self, forKey: .appId)
        versionId = try values.decode(String.self, forKey: .versionId)
        sequence = try values.decode(Int.self, forKey: .sequence)
        releaseDigest = try values.decode(String.self, forKey: .releaseDigest)
        manifest = try values.decode(UnifiedAppManifest.self, forKey: .manifest)
        files = try values.decode([File].self, forKey: .files)
        dependencies = try values.decode([File].self, forKey: .dependencies)
        artifact = try values.decode(Artifact.self, forKey: .artifact)
        executionConsentRequired = try values.decode(Bool.self, forKey: .executionConsentRequired)
        signedManifest = try values.decode(LocalAppJSON.self, forKey: .manifest)
        signedFiles = try values.decode(LocalAppJSON.self, forKey: .files)
        signedDependencies = try values.decode(LocalAppJSON.self, forKey: .dependencies)
    }
}
struct MarketUpdate: Codable, Equatable, Sendable {
    let appId: String; let status: String; let currentVersionId: String?; let currentSequence: Int?
}
struct MarketFailure: Error, LocalizedError, Sendable {
    let code: String; let message: String
    var errorDescription: String? { message }
    init(_ code: String, _ message: String? = nil) { self.code = code; self.message = message ?? code }
}
private struct MarketEnvelope<T: Decodable>: Decodable { let data: T }
private struct MarketErrorEnvelope: Decodable { let error: Detail; struct Detail: Decodable { let code: String; let message: String } }

private final class MarketRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    private let baseURL: URL
    private let followsRedirects: Bool
    init(baseURL: URL, followsRedirects: Bool) {
        self.baseURL = baseURL
        self.followsRedirects = followsRedirects
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard followsRedirects else { completionHandler(nil); return }
        let authenticated = task.originalRequest?.value(forHTTPHeaderField: "Authorization") != nil
        let sameOrigin = request.url?.host == baseURL.host && request.url?.port == baseURL.port
        completionHandler(request.url?.scheme == "https" && (!authenticated || sameOrigin) ? request : nil)
    }
}

/// Anonymous catalog/distribution calls and explicitly authenticated publishing.
final class MarketAPI: Sendable {
    let baseURL: URL
    private let redirects: MarketRedirects
    private let session: URLSession

    init(baseURL: URL, configuration: URLSessionConfiguration = .ephemeral, followsRedirects: Bool = true) throws {
        guard baseURL.scheme == "https", baseURL.host != nil, baseURL.user == nil, baseURL.password == nil else { throw MarketFailure("HTTPS_REQUIRED") }
        self.baseURL = baseURL
        configuration.httpAdditionalHeaders = nil
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        let redirects = MarketRedirects(baseURL: baseURL, followsRedirects: followsRedirects)
        self.redirects = redirects
        self.session = URLSession(configuration: configuration, delegate: redirects, delegateQueue: nil)
    }

    deinit { session.finishTasksAndInvalidate() }

    var browseURL: URL? {
        guard var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = "/"; parts.queryItems = [URLQueryItem(name: "platform", value: "ios")]; parts.fragment = nil
        return parts.url
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        redirects.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request, completionHandler: completionHandler)
    }

    func bestDistribution(_ id: String, targets: [UnifiedAppManifest.Target], versionID: String? = nil) async throws -> MarketDistribution {
        try await Self.selectDistribution(targets: targets) { target in
            try await self.distribution(id, target: target, versionID: versionID)
        }
    }

    static func selectDistribution(targets: [UnifiedAppManifest.Target],
                                   fetch: @escaping @Sendable (UnifiedAppManifest.Target) async throws -> MarketDistribution) async throws -> MarketDistribution {
        try Task.checkCancellation()
        return try await withThrowingTaskGroup(of: (Int, MarketDistribution?).self) { group in
            for (index, target) in targets.enumerated() {
                group.addTask {
                    try Task.checkCancellation()
                    do {
                        return (index, try await fetch(target))
                    } catch let error as MarketFailure where error.code == "NO_COMPATIBLE_RELEASE" {
                        return (index, nil)
                    }
                }
            }
            var candidates = Array<MarketDistribution?>(repeating: nil, count: targets.count)
            for try await (index, result) in group { candidates[index] = result }
            try Task.checkCancellation()
            // Preserve target order on equal sequence, regardless of network completion order.
            guard let result = candidates.compactMap({ $0 }).max(by: { $0.sequence < $1.sequence }) else {
                throw MarketFailure("NO_COMPATIBLE_RELEASE", "No release supports this device and distribution channel.")
            }
            return result
        }
    }

    func capabilities() async throws {
        struct Value: Decodable { let apiVersion: String }
        let envelope: MarketEnvelope<Value> = try await request("capabilities")
        guard envelope.data.apiVersion == "v2" else { throw MarketFailure("UNSUPPORTED_MARKET_API") }
    }
    func detail(_ id: String) async throws -> MarketApp { let r: MarketEnvelope<MarketApp> = try await request("apps/\(try identifier(id))"); return r.data }
    func distribution(_ id: String, target: UnifiedAppManifest.Target, versionID: String? = nil) async throws -> MarketDistribution {
        var path = "apps/\(try identifier(id))"
        if let versionID { path += "/versions/\(try identifier(versionID))" }; path += "/distribution"
        let r: MarketEnvelope<MarketDistribution> = try await request(path, body: ["target": try .encode(target)])
        guard r.data.schema == 2, r.data.appId == id, versionID == nil || r.data.versionId == versionID else { throw MarketFailure("DISTRIBUTION_ID_MISMATCH") }
        guard r.data.manifest.targets.contains(where: { $0.platform == target.platform && $0.environment == target.environment &&
            ($0.channels?.isEmpty != false || !Set($0.channels ?? []).isDisjoint(with: target.channels ?? [])) }) else {
            throw MarketFailure("NO_COMPATIBLE_RELEASE", "This release does not support this device's platform and runtime.")
        }
        return r.data
    }
    func publish(_ path: String, body: [String: LocalAppJSON], bearer: String, idempotencyKey: String? = nil) async throws -> LocalAppJSON {
        let r: MarketEnvelope<LocalAppJSON> = try await request(path, body: body, bearer: bearer, idempotencyKey: idempotencyKey); return r.data
    }
    func authenticatedValue<T: Decodable>(_ path: String, bearer: String, body: [String: LocalAppJSON]? = nil, idempotencyKey: String? = nil) async throws -> T {
        guard !path.hasPrefix("/"), !path.contains(".."), !path.contains("#"), !path.contains(":") else { throw MarketFailure("INVALID_ROUTE") }
        let envelope: MarketEnvelope<T> = try await request(path, body: body, bearer: bearer, idempotencyKey: idempotencyKey)
        return envelope.data
    }
    /// The server's appTag binds the exact listing ID and reviewed revision.
    func patchBotListing<T: Decodable>(_ id: String, revision: Int, fields: [String: LocalAppJSON],
                                       bearer: String, idempotencyKey: String) async throws -> T {
        guard (1...9_007_199_254_740_991).contains(revision), !fields.isEmpty,
              Set(fields.keys).isSubset(of: ["name", "summary"]) else { throw MarketFailure("INVALID_BOT_METADATA") }
        let url = baseURL.appendingPathComponent("bots/\(try identifier(id))")
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "PATCH"
        request.httpBody = try JSONEncoder().encode(fields)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        request.setValue("\"app-\(id)-r\(revision)\"", forHTTPHeaderField: "If-Match")
        let (data, response) = try await session.data(for: request)
        try Self.check(response, data: data)
        return try JSONDecoder().decode(MarketEnvelope<T>.self, from: data).data
    }

    func ownedVersion(_ id: String, bearer: String) async throws -> LocalAppJSON {
        let value: MarketEnvelope<LocalAppJSON> = try await request("versions/\(try identifier(id))", bearer: bearer)
        return value.data
    }
    @discardableResult
    func upload(versionID: String, artifact: Data, bearer: String, idempotencyKey: String? = nil) async throws -> Data {
        var request = URLRequest(url: baseURL.appendingPathComponent("versions/\(try identifier(versionID))/artifact"))
        request.httpMethod = "PUT"; request.httpBody = artifact; request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        if let idempotencyKey { request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key") }
        let (data,response) = try await session.data(for: request); try Self.check(response,data:data)
        return data
    }
    /// Never forward a bearer to a URL supplied by a listing. The caller uses
    /// the redirect-denying market session and pins the catalog's release ID.
    func botArchive(listing: String, version: String, size: Int, bearer: String) async throws -> Data {
        guard (1...25 * 1024 * 1024).contains(size) else { throw MarketFailure("INVALID_BOT_SIZE") }
        let path = "bots/\(try identifier(listing))/versions/\(try identifier(version))/download"
        let url = baseURL.appendingPathComponent(path)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        let transfer = MarketArtifactDownload(destination: .botArchive(url), size: size, redirects: redirects)
        return try await transfer.run(request: request, configuration: session.configuration)
    }

    private func identifier(_ id: String) throws -> String {
        guard id.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else { throw MarketFailure("INVALID_ID") }; return id
    }
    private func request<T: Decodable>(_ path: String, query: [URLQueryItem] = [], body: [String: LocalAppJSON]? = nil, bearer: String? = nil, idempotencyKey: String? = nil) async throws -> T {
        var parts = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        parts.queryItems = query.isEmpty ? nil : query
        var request = URLRequest(url: parts.url!)
        if let body { request.setValue(idempotencyKey ?? UUID().uuidString, forHTTPHeaderField: "Idempotency-Key"); request.httpMethod = "POST"; request.httpBody = try JSONEncoder().encode(body); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let bearer {
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        let (data,response) = try await session.data(for: request); try Self.check(response,data:data)
        return try JSONDecoder().decode(T.self, from:data)
    }
    static func check(_ response: URLResponse, data: Data = Data()) throws {
        guard let http = response as? HTTPURLResponse, response.url?.scheme == "https" else { throw MarketFailure("HTTPS_REQUIRED") }
        guard (200..<300).contains(http.statusCode) else {
            if let error = try? JSONDecoder().decode(MarketErrorEnvelope.self, from:data) { throw MarketFailure(error.error.code,error.error.message) }
            throw MarketFailure("HTTP_\(http.statusCode)")
        }
    }
    func download(_ artifact: MarketDistribution.Artifact, to destination: URL, progress: @escaping @Sendable (Double) async -> Void) async throws {
        guard artifact.downloadUrl.scheme == "https", artifact.sizeBytes > 0, artifact.sizeBytes <= 25 * 1024 * 1024 else { throw MarketFailure("INVALID_ARTIFACT") }
        let transfer = MarketArtifactDownload(destination: .file(destination), size: artifact.sizeBytes, redirects: redirects)
        _ = try await transfer.run(request: URLRequest(url: artifact.downloadUrl), configuration: session.configuration, progress: progress)
    }
}

/// URLSession serializes response, chunk and completion callbacks. The cancellation
/// handler only touches the task, never the file or the delegate's accounting.
private final class MarketArtifactDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum Destination {
        case file(URL)
        case botArchive(URL)

        var sizeError: MarketFailure {
            switch self {
            case .file: return MarketFailure("SIZE_MISMATCH")
            case .botArchive: return MarketFailure("INVALID_BOT_SIZE")
            }
        }
    }
    private let destination: Destination
    private let size: Int
    private let redirects: MarketRedirects
    private let lock = NSLock()
    private var task: URLSessionDataTask?
    private let samples = AsyncStream<Double>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private var completion: CheckedContinuation<Void, Error>?
    private var file: FileHandle?
    private var archive = Data()
    private var accepted = false
    private var received = 0
    private var published = 0
    private var failure: Error?

    init(destination: Destination, size: Int, redirects: MarketRedirects) {
        self.destination = destination
        self.size = size
        self.redirects = redirects
    }

    func run(request: URLRequest, configuration: URLSessionConfiguration,
             progress: (@Sendable (Double) async -> Void)? = nil) async throws -> Data {
        try Task.checkCancellation()
        let pump = progress.map { report in
            Task { for await value in samples.stream { await report(value) } }
        }
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    completion = continuation
                    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
                    let transfer = session.dataTask(with: request)
                    lock.withLock { task = transfer }
                    if Task.isCancelled { transfer.cancel() } else { transfer.resume() }
                }
            } onCancel: {
                self.lock.withLock { self.task }?.cancel()
            }
        } catch {
            pump?.cancel()
            await pump?.value
            try Task.checkCancellation()
            throw error
        }
        await pump?.value
        try Task.checkCancellation()
        await progress?(1)
        return archive
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        if case .botArchive = destination { completionHandler(nil); return }
        redirects.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        do {
            try MarketAPI.check(response)
            guard !accepted else { throw destination.sizeError }
            switch destination {
            case .botArchive(let pinnedURL):
                guard response.url == pinnedURL,
                      response.expectedContentLength < 0 || response.expectedContentLength == size else {
                    throw destination.sizeError
                }
                archive.reserveCapacity(size)
            case .file(let url):
                guard response.expectedContentLength <= 25 * 1024 * 1024 else { throw MarketFailure("SIZE_LIMIT") }
                guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
                    throw CocoaError(.fileWriteUnknown)
                }
                file = try FileHandle(forWritingTo: url)
            }
            accepted = true
            completionHandler(.allow)
        } catch {
            failure = error
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard failure == nil, accepted, dataTask.state != .canceling else { return }
        do {
            guard data.count <= size - received else { throw destination.sizeError }
            if let file { try file.write(contentsOf: data) } else { archive.append(data) }
            received += data.count
            if file != nil, received - published >= 65536, received < size {
                published = received
                samples.continuation.yield(Double(received) / Double(size))
            }
        } catch {
            failure = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        lock.withLock { self.task = nil }
        do { try file?.close() } catch { failure = failure ?? error }
        samples.continuation.finish()
        if let error = failure ?? error {
            completion?.resume(throwing: error)
        } else if !accepted || received != size {
            completion?.resume(throwing: destination.sizeError)
        } else {
            completion?.resume()
        }
        completion = nil
        file = nil
    }
}
