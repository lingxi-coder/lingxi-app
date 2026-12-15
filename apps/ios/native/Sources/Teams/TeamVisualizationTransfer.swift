import CryptoKit
import Foundation

@MainActor
enum TeamVisualizationTransfer {
    nonisolated static let maximumBytes = 50 * 1024 * 1024
    nonisolated static let partBytes = 2 * 1024 * 1024
    static let editableChars = 128 * 1024
    private static let concurrentReads = 2
    typealias Request = @MainActor ([String: Any]) async throws -> [String: Any]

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

    static func upload(_ transfer: Prepared, plan: [String: Any], request: Request) async throws {
        guard let message = plan["message"] as? String, let version = plan["version"] as? String,
              let missing = plan["missing"] as? [Int],
              missing.count <= transfer.parts.count, missing.allSatisfy(transfer.parts.indices.contains) else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        for index in missing {
            let encoded = try await encode(transfer.payload, index: index)
            try Task.checkCancellation()
            _ = try await request(["action": "putPart", "message": message, "version": version, "index": index,
                                   "data": encoded])
        }
    }

    private static func encodedPart(_ index: Int, request: Request) async throws -> String {
        try Task.checkCancellation()
        let response = try await request(["action": "readPart", "index": index])
        guard let encoded = response["data"] as? String else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return encoded
    }

    static func open(_ request: @escaping Request) async throws -> [String: Any] {
        try Task.checkCancellation()
        let opened = try await request(["action": "open"])
        guard let manifest = opened["package"] as? [String: Any], let title = manifest["title"] as? String,
              let htmlBytes = manifest["htmlBytes"] as? Int, (1...maximumBytes).contains(htmlBytes),
              let assets = manifest["assets"] as? [[String: Any]], assets.count <= 32,
              let parts = manifest["parts"] as? [String], parts.count <= maximumBytes / partBytes,
              let state = opened["state"] else { throw TeamMessageFailure(code: "INVALID_DATA") }
        var total = htmlBytes
        for asset in assets {
            guard let bytes = asset["bytes"] as? Int, (0...(maximumBytes - total)).contains(bytes) else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            total += bytes
        }
        guard parts.count == (total + partBytes - 1) / partBytes else { throw TeamMessageFailure(code: "INVALID_DATA") }
        var payload = Data(count: total)
        for start in stride(from: 0, to: parts.count, by: concurrentReads) {
            try Task.checkCancellation()
            try await withThrowingTaskGroup(of: (Int, Data).self) { group in
                for index in start..<min(start + concurrentReads, parts.count) {
                    let offset = index * partBytes, size = min(partBytes, total - offset), expected = parts[index]
                    group.addTask {
                        let encoded = try await encodedPart(index, request: request)
                        try Task.checkCancellation()
                        guard encoded.utf8.count == (size + 2) / 3 * 4,
                              let bytes = Data(base64Encoded: encoded), bytes.count == size, digest(bytes) == expected else {
                            throw TeamMessageFailure(code: "INVALID_DATA")
                        }
                        return (offset, bytes)
                    }
                }
                for try await (offset, bytes) in group {
                    payload.replaceSubrange(offset..<(offset + bytes.count), with: bytes)
                }
            }
        }
        try Task.checkCancellation()
        guard let html = String(data: payload[..<htmlBytes], encoding: .utf8),
              !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        var bundleAssets: [String: [String: String]] = [:]
        var start = htmlBytes
        for asset in assets {
            guard let name = asset["name"] as? String, let mime = asset["mime"] as? String,
                  let count = asset["bytes"] as? Int, bundleAssets[name] == nil,
                  let data = String(data: payload[start..<(start + count)], encoding: .ascii) else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            bundleAssets[name] = ["mime": mime, "data": data]
            start += count
        }
        return ["bundle": ["title": title, "html": html, "assets": bundleAssets], "state": state]
    }
}
