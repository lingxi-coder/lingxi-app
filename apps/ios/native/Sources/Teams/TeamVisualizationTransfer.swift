import CryptoKit
import Foundation
#if canImport(UIKit)
import UIKit
#endif

@MainActor
enum TeamVisualizationTransfer {
    nonisolated static let maximumBytes = 50 * 1024 * 1024
    nonisolated static let partBytes = 2 * 1024 * 1024
    nonisolated static let partType = "application/octet-stream"

    nonisolated static func acceptsBinary(_ header: String?) -> Bool {
        header?.split(separator: ",").contains { $0.trimmingCharacters(in: .whitespaces).lowercased() == partType } == true
    }

    nonisolated static func partLocator(_ packet: [String: Any], teamID: String, generation: Int, conversation: String) throws -> String {
        var locator = packet
        locator["data"] = nil
        locator["teamId"] = teamID
        locator["generation"] = generation
        locator["conversationId"] = conversation
        let header = try JSONSerialization.data(withJSONObject: locator, options: .withoutEscapingSlashes)
        guard header.count <= 1024, let value = String(data: header, encoding: .ascii) else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        return value
    }
    static let editableChars = 128 * 1024
    nonisolated private static let concurrentParts = 2
    nonisolated static let bridgeBytes = 256 * 1024
    typealias Request = @MainActor ([String: Any]) async throws -> [String: Any]

    struct CacheKey: Hashable {
        let uid: String
        let teamID: String
        let generation: Int
        let channelGeneration: Int?
        let conversation: String
        let message: String
        let version: String
    }

    // Bound payloads before allocation. A FIFO queue prevents starvation of large cards.
    @MainActor final class DownloadBudget {
        private struct Waiter {
            let id: UUID
            let bytes: Int
            let continuation: CheckedContinuation<Void, Error>
        }
        private var queue: [Waiter] = []
        private var used = 0
        private var active = 0
        private let limit: Int
        init(limit: Int = maximumBytes) { self.limit = limit }

        func acquire(_ bytes: Int) async throws {
            try Task.checkCancellation()
            guard (1...limit).contains(bytes) else { throw TeamMessageFailure(code: "VISUALIZATION_TOO_LARGE") }
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    queue.append(Waiter(id: id, bytes: bytes, continuation: continuation))
                    drain()
                }
            } onCancel: {
                Task { @MainActor in
                    guard let index = self.queue.firstIndex(where: { $0.id == id }) else { return }
                    self.queue.remove(at: index).continuation.resume(throwing: CancellationError())
                    self.drain()
                }
            }
        }

        func release(_ bytes: Int) {
            used -= bytes
            active -= 1
            drain()
        }

        private func drain() {
            while active < 2, let next = queue.first, next.bytes <= limit - used {
                queue.removeFirst()
                used += next.bytes
                active += 1
                next.continuation.resume()
            }
        }
    }
    private static let uncachedBudget = DownloadBudget()

    // The messaging model owns one short-lived cache. Never retain personal state,
    // grants, watch snapshots or cursors alongside the verified package.
    @MainActor final class BundleCache {
        fileprivate let budget = DownloadBudget()
        private struct Entry {
            let manifest: Data
            let bundle: [String: Any]
            let size: Int
            let expires: ContinuousClock.Instant
            let eviction: Task<Void, Never>
        }
        private var entries: [CacheKey: Entry] = [:]
        private var retained = 0
        private let limit: Int
        private let ttl: Duration
        // Track only active opens. Revoking one card invalidates its pending
        // responses even before the first payload has entered the cache.
        fileprivate final class Lease {
            var readers = 0
            var revoked = false

            func check() throws {
                if revoked { throw CancellationError() }
            }
        }
        private var active: [CacheKey: Lease] = [:]

        fileprivate func begin(_ key: CacheKey) -> Lease {
            let lease = active[key] ?? Lease()
            active[key] = lease
            lease.readers += 1
            return lease
        }

        fileprivate func current(_ key: CacheKey, _ lease: Lease?) -> Bool {
            active[key] === lease
        }

        fileprivate func finish(_ key: CacheKey, _ lease: Lease) {
            lease.readers -= 1
            if lease.readers == 0, current(key, lease) { active[key] = nil }
        }
        #if canImport(UIKit)
        private var warning: NSObjectProtocol?
        #endif

        init(limit: Int = maximumBytes, ttl: Duration = .seconds(60)) {
            self.limit = limit
            self.ttl = ttl
            #if canImport(UIKit)
            warning = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification,
                                                             object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.removeAll() }
            }
            #endif
        }

        deinit {
            #if canImport(UIKit)
            if let warning { NotificationCenter.default.removeObserver(warning) }
            #endif
            for entry in entries.values { entry.eviction.cancel() }
        }

        func forget(_ key: CacheKey) {
            active.removeValue(forKey: key)?.revoked = true
            evict(key)
        }

        private func evict(_ key: CacheKey) {
            guard let entry = entries.removeValue(forKey: key) else { return }
            entry.eviction.cancel()
            retained -= entry.size
        }

        func removeAll() {
            active.removeAll()
            for entry in entries.values { entry.eviction.cancel() }
            entries.removeAll()
            retained = 0
        }

        fileprivate func lookup(_ key: CacheKey, manifest: Data) -> [String: Any]? {
            guard let entry = entries[key] else { return nil }
            guard entry.expires > .now, entry.manifest == manifest else { evict(key); return nil }
            return entry.bundle
        }

        fileprivate func remember(_ key: CacheKey, manifest: Data, bundle: [String: Any], size: Int) {
            evict(key)
            guard size <= limit else { return }
            while retained + size > limit || entries.count >= 16 {
                guard let oldest = entries.min(by: { $0.value.expires < $1.value.expires }) else { break }
                evict(oldest.key)
            }
            let expires = ContinuousClock.now.advanced(by: ttl)
            let eviction = Task { [weak self] in
                try? await Task.sleep(until: expires, clock: .continuous)
                guard !Task.isCancelled else { return }
                self?.evict(key)
            }
            retained += size
            entries[key] = Entry(manifest: manifest, bundle: bundle, size: size, expires: expires, eviction: eviction)
        }
    }

    // Walk UTF-8 by byte offset. The surface's streaming TextDecoder reassembles
    // scalars split across chunks. Await delivery before encoding the next one.
    nonisolated static func streamText(_ text: String, asset: String?,
                                       deliver: @MainActor (String) async throws -> Void) async throws {
        let utf8 = text.utf8
        var start = utf8.startIndex
        while start != utf8.endIndex {
            try Task.checkCancellation()
            let end = utf8.index(start, offsetBy: bridgeBytes, limitedBy: utf8.endIndex) ?? utf8.endIndex
            var value = ["data": Data(utf8[start..<end]).base64EncodedString()]
            value["asset"] = asset
            let packet: [String: Any] = ["type": "initializePart", "value": value]
            let encoded = try JSONSerialization.data(withJSONObject: packet, options: .withoutEscapingSlashes)
            try Task.checkCancellation()
            try await deliver(String(decoding: encoded, as: UTF8.self))
            start = end
        }
    }

    struct Prepared: Sendable {
        let title: String
        let htmlBytes: Int
        let assets: [(name: String, mime: String, bytes: Int)]
        let parts: [String]
        let payload: Data

        var manifest: [String: Any] {
            let values: [[String: Any]] = assets.map { ["name": $0.name, "mime": $0.mime, "bytes": $0.bytes] }
            return ["title": title, "htmlBytes": htmlBytes, "assets": values, "parts": parts]
        }
    }

    // Keep only the immutable input and its manifest while the server builds.
    // Swift String equality normalizes Unicode, but part hashes cover exact bytes.
    struct RetryManifest {
        let manifest: [String: Any]
        private let title: String
        private let html: String
        private let assets: [String: [String: String]]

        init(bundle: [String: Any], manifest: [String: Any]) {
            self.manifest = manifest
            title = bundle["title"] as? String ?? ""
            html = bundle["html"] as? String ?? ""
            assets = bundle["assets"] as? [String: [String: String]] ?? [:]
        }

        func matches(_ bundle: [String: Any]) async -> Bool {
            guard let newTitle = bundle["title"] as? String, title.utf8.elementsEqual(newTitle.utf8),
                  let newHTML = bundle["html"] as? String else { return false }
            let newAssets = bundle["assets"] as? [String: [String: String]] ?? [:]
            return await Self.sameContent(html, newHTML, assets, newAssets)
        }

        nonisolated private static func sameContent(_ html: String, _ newHTML: String,
            _ assets: [String: [String: String]], _ newAssets: [String: [String: String]]) async -> Bool {
            guard assets.count == newAssets.count, html.utf8.elementsEqual(newHTML.utf8) else { return false }
            for (name, asset) in assets {
                guard let index = newAssets.index(forKey: name), newAssets[index].key.utf8.elementsEqual(name.utf8),
                      let mime = asset["mime"], let data = asset["data"],
                      let otherMime = newAssets[index].value["mime"], let otherData = newAssets[index].value["data"],
                      mime.utf8.elementsEqual(otherMime.utf8), data.utf8.elementsEqual(otherData.utf8) else { return false }
            }
            return true
        }
    }

    nonisolated private static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func prepare(_ bundle: [String: Any]) async throws -> Prepared {
        guard let title = bundle["title"] as? String, let html = bundle["html"] as? String else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        let assets = bundle["assets"] as? [String: [String: String]] ?? [:]
        return try await build(title: title, html: html, assets: assets)
    }

    // Keep [String: Any] on the main actor. Only immutable Swift values cross to the worker.
    nonisolated private static func build(title: String, html: String, assets: [String: [String: String]]) async throws -> Prepared {
        try Task.checkCancellation()
        let whitespace = CharacterSet.whitespacesAndNewlines
        guard html.unicodeScalars.contains(where: { !whitespace.contains($0) }) else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        let htmlBytes = html.utf8.count
        let assetValues = try assets.keys.sorted().map { name -> (String, String, String) in
            guard let value = assets[name], let mime = value["mime"], let data = value["data"] else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            return (name, mime, data)
        }
        let bytes = assetValues.reduce(htmlBytes) { $0 + $1.2.utf8.count }
        guard bytes <= maximumBytes else { throw TeamMessageFailure(code: "VISUALIZATION_TOO_LARGE") }
        var payload = Data()
        payload.reserveCapacity(bytes)
        func append(_ value: String) throws {
            var text = value
            try text.withUTF8 { bytes in
                guard let base = bytes.baseAddress else { return }
                for offset in stride(from: 0, to: bytes.count, by: partBytes) {
                    try Task.checkCancellation()
                    payload.append(base.advanced(by: offset), count: min(partBytes, bytes.count - offset))
                }
            }
        }
        try append(html)
        var manifestAssets: [(String, String, Int)] = []
        for (name, mime, data) in assetValues {
            manifestAssets.append((name, mime, data.utf8.count))
            try append(data)
        }
        let parts = try stride(from: 0, to: bytes, by: partBytes).map { start in
            try Task.checkCancellation()
            return digest(payload[start..<min(start + partBytes, bytes)])
        }
        try Task.checkCancellation()
        return Prepared(title: title, htmlBytes: htmlBytes, assets: manifestAssets, parts: parts, payload: payload)
    }

    nonisolated private static func encode(_ payload: Data, index: Int) async throws -> String {
        try Task.checkCancellation()
        let start = index * partBytes
        return payload[start..<min(start + partBytes, payload.count)].base64EncodedString()
    }

    nonisolated static func uploadBody(teamID: String, generation: Int, conversationID: String,
                                       message: String, version: String, index: Int, data: String) async throws -> Data {
        try Task.checkCancellation()
        let body: [String: Any] = ["action": "putPart", "teamId": teamID, "generation": generation,
                                   "conversationId": conversationID, "message": message, "version": version,
                                   "index": index, "data": data]
        return try JSONSerialization.data(withJSONObject: body, options: .withoutEscapingSlashes)
    }

    static func upload(_ transfer: Prepared, plan: [String: Any], request: @escaping Request) async throws {
        guard let message = plan["message"] as? String, let version = plan["version"] as? String,
              let missing = plan["missing"] as? [Int],
              missing.count <= transfer.parts.count, Set(missing).count == missing.count,
              missing.allSatisfy(transfer.parts.indices.contains) else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        let binary = plan["binaryParts"] as? Bool == true
        try await withThrowingTaskGroup(of: Void.self) { group in
            for (position, index) in missing.enumerated() {
                if position >= concurrentParts { try await group.next() }
                try Task.checkCancellation()
                group.addTask {
                    if binary {
                        let start = index * partBytes
                        let bytes = transfer.payload.subdata(in: start..<min(start + partBytes, transfer.payload.count))
                        try await putPart(index, bytes, message, version, request)
                    } else {
                        let encoded = try await encode(transfer.payload, index: index)
                        try await putPart(index, encoded, message, version, request)
                    }
                }
            }
            while try await group.next() != nil {}
        }
    }

    private static func putPart<T: Sendable>(_ index: Int, _ data: T, _ message: String, _ version: String, _ request: Request) async throws {
        try Task.checkCancellation()
        _ = try await request(["action": "putPart", "message": message, "version": version, "index": index, "data": data])
    }

    private enum Part: Sendable { case bytes(Data), encoded(String) }

    private static func readPart(_ index: Int, request: Request) async throws -> Part {
        try Task.checkCancellation()
        let response = try await request(["action": "readPart", "index": index])
        if let bytes = response["data"] as? Data { return .bytes(bytes) }
        guard let encoded = response["data"] as? String else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return .encoded(encoded)
    }

    static func transientNetworkFailure(_ error: Error) -> Bool {
        guard let error = error as? URLError else { return false }
        switch error.code {
        case .timedOut, .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed:
            return true
        default: return false
        }
    }

    nonisolated static func partResponse(_ bytes: Data) async throws -> String {
        try Task.checkCancellation()
        guard let response = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let encoded = response["data"] as? String else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return encoded
    }

    static func open(cached: (cache: BundleCache, key: CacheKey)? = nil, request: @escaping Request) async throws -> [String: Any] {
        try Task.checkCancellation()
        let lease = cached.map { $0.cache.begin($0.key) }
        defer { if let cached, let lease { cached.cache.finish(cached.key, lease) } }
        let opened: [String: Any]
        do {
            opened = try await request(["action": "open"])
        } catch {
            if let cached, !Task.isCancelled, cached.cache.current(cached.key, lease), !transientNetworkFailure(error) {
                cached.cache.forget(cached.key)
            }
            throw error
        }
        try Task.checkCancellation()
        try lease?.check()
        guard let manifest = opened["package"] as? [String: Any], let title = manifest["title"] as? String,
              let htmlBytes = manifest["htmlBytes"] as? Int, (1...maximumBytes).contains(htmlBytes),
              let assets = manifest["assets"] as? [[String: Any]], assets.count <= 32,
              let parts = manifest["parts"] as? [String], parts.count <= maximumBytes / partBytes,
              let state = opened["state"] else { throw TeamMessageFailure(code: "INVALID_DATA") }
        var total = htmlBytes
        var descriptors: [(String, String, Int)] = []
        for asset in assets {
            guard let name = asset["name"] as? String, let mime = asset["mime"] as? String,
                  let bytes = asset["bytes"] as? Int, (0...(maximumBytes - total)).contains(bytes) else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            descriptors.append((name, mime, bytes))
            total += bytes
        }
        guard parts.count == (total + partBytes - 1) / partBytes else { throw TeamMessageFailure(code: "INVALID_DATA") }
        let identity = try cached.map { _ in try JSONSerialization.data(withJSONObject: manifest, options: .sortedKeys) }
        if let cached, let identity, cached.cache.current(cached.key, lease),
           let bundle = cached.cache.lookup(cached.key, manifest: identity) {
            return ["bundle": bundle, "state": state]
        }
        let budget = cached?.cache.budget ?? uncachedBudget
        try await budget.acquire(total)
        defer { budget.release(total) }
        try Task.checkCancellation()
        try lease?.check()
        let (html, bundleAssets) = try await download(parts: parts, total: total, htmlBytes: htmlBytes,
                                                      assets: descriptors, request: request)
        try Task.checkCancellation()
        try lease?.check()
        let bundle: [String: Any] = ["title": title, "html": html, "assets": bundleAssets]
        if let cached, let identity, cached.cache.current(cached.key, lease) {
            cached.cache.remember(cached.key, manifest: identity, bundle: bundle, size: total)
        }
        return ["bundle": bundle, "state": state]
    }

    nonisolated private static func decode(_ payload: Data, htmlBytes: Int,
                                            assets: [(String, String, Int)]) throws -> (String, [String: [String: String]]) {
        guard let html = String(data: payload[..<htmlBytes], encoding: .utf8),
              html.unicodeScalars.contains(where: { !CharacterSet.whitespacesAndNewlines.contains($0) }) else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        var bundleAssets: [String: [String: String]] = [:]
        var start = htmlBytes
        for (name, mime, count) in assets {
            try Task.checkCancellation()
            guard bundleAssets[name] == nil,
                  let data = String(data: payload[start..<(start + count)], encoding: .ascii) else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            bundleAssets[name] = ["mime": mime, "data": data]
            start += count
        }
        return (html, bundleAssets)
    }

    nonisolated private static func download(parts: [String], total: Int, htmlBytes: Int,
                                             assets: [(String, String, Int)], request: @escaping Request) async throws
        -> (String, [String: [String: String]]) {
        try Task.checkCancellation()
        var payload = Data(count: total)
        try await withThrowingTaskGroup(of: (Int, Data).self) { group in
            for (index, expected) in parts.enumerated() {
                if index >= concurrentParts, let (offset, bytes) = try await group.next() {
                    payload.replaceSubrange(offset..<(offset + bytes.count), with: bytes)
                }
                try Task.checkCancellation()
                let offset = index * partBytes, size = min(partBytes, total - offset)
                group.addTask {
                    let part = try await readPart(index, request: request)
                    try Task.checkCancellation()
                    let bytes: Data
                    switch part {
                    case .bytes(let data): bytes = data
                    case .encoded(let encoded):
                        guard encoded.utf8.count == (size + 2) / 3 * 4, let data = Data(base64Encoded: encoded) else {
                            throw TeamMessageFailure(code: "INVALID_DATA")
                        }
                        bytes = data
                    }
                    guard bytes.count == size, digest(bytes) == expected else {
                        throw TeamMessageFailure(code: "INVALID_DATA")
                    }
                    return (offset, bytes)
                }
            }
            for try await (offset, bytes) in group {
                payload.replaceSubrange(offset..<(offset + bytes.count), with: bytes)
            }
        }
        try Task.checkCancellation()
        return try decode(payload, htmlBytes: htmlBytes, assets: assets)
    }
}
