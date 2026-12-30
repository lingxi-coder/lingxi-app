import Foundation
import Testing
@testable import LingXiAudioHelper

private final class ModelChunkProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let mode = request.url!.lastPathComponent
        let isPartial = ["resume", "misaligned", "truncated", "overlong", "invalid"].contains(mode)
        let range = request.value(forHTTPHeaderField: "Range") ?? ""
        let offset = Int(range.dropFirst("bytes=".count).dropLast()) ?? 0
        let end = offset + 6 * 64 * 1024
        let contentRange: String
        switch mode {
        case "misaligned": contentRange = "bytes 4-9/10"
        case "truncated": contentRange = "bytes \(offset)-\(end)/\(end + 1)"
        case "overlong": contentRange = "bytes \(offset)-\(end - 2)/\(end - 1)"
        case "invalid": contentRange = "bytes \(offset)-\(end)/\(end)"
        default: contentRange = "bytes \(offset)-\(end - 1)/\(end)"
        }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: isPartial ? 206 : 200, httpVersion: "HTTP/1.1",
            headerFields: [
                "ETag": "model-test",
                "Content-Range": contentRange,
            ]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for index in 0..<6 {
            client?.urlProtocol(self, didLoad: Data(repeating: UInt8(index), count: 64 * 1024))
        }
        if mode != "interrupt" { client?.urlProtocolDidFinishLoading(self) }
    }

    override func stopLoading() {}
}

private actor ModelProgress {
    var updates: [Int64] = []
    func record(_ value: Int64) { updates.append(value) }
}

struct OfflineModelTests {
    @Test
    func cacheSerializesAndReusesOnlyTheMatchingInstallation() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = OfflineModelCache<UUID>()
        @Sendable func read(_ id: String, rate: Int = 16000) async throws -> UUID {
            try await cache.withModel(modelID: id, directory: directory, sampleRate: rate, load: { UUID() }) { $0 }
        }
        let first = try await read("stt")
        try await withThrowingTaskGroup(of: UUID.self) { group in
            for _ in 0..<10 { group.addTask { try await read("stt") } }
            for try await identity in group { #expect(identity == first) }
        }
        await cache.invalidate(modelID: "unrelated")
        #expect(try await read("stt") == first)
        let differentRate = try await read("stt", rate: 48000)
        #expect(differentRate != first)
        let newModel = try await read("stt2", rate: 48000)
        #expect(newModel != differentRate)
        let previous = directory.appendingPathExtension("previous")
        try FileManager.default.moveItem(at: directory, to: previous)
        defer { try? FileManager.default.removeItem(at: previous) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let replaced = try await read("stt2", rate: 48000)
        #expect(replaced != newModel)
        await cache.invalidate(modelID: "stt2")
        let reloaded = try await read("stt2", rate: 48000)
        #expect(reloaded != replaced)
        await cache.invalidate()
        #expect(try await read("stt2", rate: 48000) != reloaded)
    }

    @Test
    func failedLoadAndCancellationDoNotPoisonTheNextRequest() async throws {
        let cache = OfflineModelCache<String>()
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        do {
            _ = try await cache.withModel(modelID: "tts", directory: root, load: { throw HelperError.unavailable("failed") }) { $0 }
            Issue.record("A failed load must not yield a model")
        } catch HelperError.unavailable { }
        let flag = AudioCancellationFlag()
        do {
            _ = try await cache.withModel(
                modelID: "tts", directory: root, checkCancellation: { try flag.check() },
                load: { flag.cancel(); return "loaded" }
            ) { _ in
                Issue.record("A request cancelled during initialization must not run")
                return ""
            }
        } catch HelperError.cancelled { }
        let fresh = AudioCancellationFlag()
        let next = try await cache.withModel(
            modelID: "tts", directory: root, checkCancellation: { try fresh.check() },
            load: { "unexpected second initialization" }
        ) { $0 }
        #expect(next == "loaded")
    }

    @Test(arguments: ["resume", "ignore", "misaligned", "interrupt", "truncated", "overlong", "invalid"])
    func chunkDownloadPreservesOrRestartsPartialFiles(_ mode: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let archive = directory.appending(path: "model.part")
        let metadata = directory.appending(path: "model.json")
        let seed = Data([1, 2, 3])
        try seed.write(to: archive)
        var request = URLRequest(url: URL(string: "https://model.invalid/\(mode)")!)
        request.setValue("bytes=3-", forHTTPHeaderField: "Range")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ModelChunkProtocol.self]
        let transfer = ModelArchiveDownload(archive: archive, metadata: metadata, offset: 3, estimate: 0)
        let progress = ModelProgress()
        let task = Task {
            try await transfer.run(request: request, configuration: configuration) { received, _ in
                await progress.record(received)
            }
        }
        if mode == "interrupt" {
            for _ in 0..<200 {
                if await progress.updates.last ?? 0 >= 256 * 1024 { break }
                try await Task.sleep(for: .milliseconds(5))
            }
            task.cancel()
            do {
                _ = try await task.value
                Issue.record("Cancellation should throw")
            } catch is CancellationError { }
            let partial = try Data(contentsOf: archive)
            #expect(partial.count >= 256 * 1024)
            #expect(partial.first == 0)
            let retry = ModelArchiveDownload(
                archive: archive, metadata: metadata, offset: Int64(partial.count), estimate: 0
            )
            var resume = URLRequest(url: URL(string: "https://model.invalid/resume")!)
            resume.setValue("bytes=\(partial.count)-", forHTTPHeaderField: "Range")
            let outcome = try await retry.run(request: resume, configuration: configuration) { _, _ in }
            #expect(outcome == .complete)
            let resumed = try Data(contentsOf: archive)
            #expect(resumed.starts(with: partial))
            #expect(resumed.count == partial.count + 6 * 64 * 1024)
            return
        }
        if ["misaligned", "invalid", "truncated", "overlong"].contains(mode) {
            do {
                _ = try await task.value
                Issue.record("A mismatched range must not complete the archive")
            } catch HelperError.download { }
            let partial = try Data(contentsOf: archive)
            #expect(partial.starts(with: seed))
            if ["misaligned", "invalid"].contains(mode) { #expect(partial == seed) }
            if mode == "truncated" { #expect(partial.count == seed.count + 6 * 64 * 1024) }
            if mode == "overlong" { #expect(partial.count < seed.count + 6 * 64 * 1024) }
            return
        }
        let outcome = try await task.value
        #expect(outcome == .complete)
        var expected = mode == "resume" ? seed : Data()
        for index in 0..<6 { expected.append(Data(repeating: UInt8(index), count: 64 * 1024)) }
        #expect(try Data(contentsOf: archive) == expected)
        #expect(try JSONDecoder().decode(ModelArchiveDownload.Metadata.self, from: Data(contentsOf: metadata)).etag == "model-test")
        let updates = await progress.updates
        #expect(updates.last == Int64(expected.count))
        #expect(updates.count <= 3)
        #expect(updates == updates.sorted())
    }
}
