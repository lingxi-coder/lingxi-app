import Foundation

/// A single request owns the partial file until URLSession finishes cancellation.
/// The session's serial delegate queue writes chunks directly to disk. Only the
/// newest progress sample waits for the model store if snapshot publication lags.
final class ModelArchiveDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Metadata: Codable {
        let etag: String?
        let lastModified: String?
    }
    enum Outcome { case complete, restart }
    private let archive: URL
    private let metadata: URL
    private let offset: Int64
    private let estimate: Int64
    private let progress = AsyncStream<(Int64, Int64)>.makeStream(bufferingPolicy: .bufferingNewest(1))
    private let lock = NSLock()
    private var task: URLSessionDataTask?

    // After resume(), only the serial delegate queue touches these fields.
    private var continuation: CheckedContinuation<Result<Outcome, Error>, Never>?
    private var handle: FileHandle?
    private var written: Int64 = 0
    private var expected: Int64 = 0
    private var lastPublished: Int64 = 0
    private var failure: Error?
    private var restart = false

    init(archive: URL, metadata: URL, offset: Int64, estimate: Int64) {
        self.archive = archive
        self.metadata = metadata
        self.offset = offset
        self.estimate = estimate
    }

    func run(
        request: URLRequest, configuration: URLSessionConfiguration,
        publish: @escaping @Sendable (Int64, Int64) async -> Void
    ) async throws -> Outcome {
        try Task.checkCancellation()
        let pump = Task {
            for await (received, total) in progress.stream { await publish(received, total) }
        }
        let result = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                self.continuation = continuation
                let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
                let transfer = session.dataTask(with: request)
                lock.withLock { self.task = transfer }
                if Task.isCancelled { transfer.cancel() } else { transfer.resume() }
            }
        } onCancel: {
            self.lock.withLock { self.task }?.cancel()
        }
        await pump.value
        try Task.checkCancellation()
        return try result.get()
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        do {
            guard let response = response as? HTTPURLResponse else {
                throw HelperError.download("the model download failed")
            }
            if offset > 0 && response.statusCode == 416 {
                restart = true
                completionHandler(.cancel)
                return
            }
            switch response.statusCode {
            case 200:
                written = 0 // The server ignored Range. Never append the full body.
            case 206:
                guard response.value(forHTTPHeaderField: "Content-Range")?.lowercased()
                    .hasPrefix("bytes \(offset)-") == true else {
                    throw HelperError.download("the server returned an unexpected model range")
                }
                written = offset
            default:
                throw HelperError.download("the model download failed")
            }
            if !FileManager.default.fileExists(atPath: archive.path) {
                FileManager.default.createFile(atPath: archive.path, contents: nil)
            }
            let file = try FileHandle(forWritingTo: archive)
            handle = file
            if written > 0 {
                guard try file.seekToEnd() == UInt64(written) else {
                    throw HelperError.download("the partial model changed during download")
                }
            } else {
                try file.truncate(atOffset: 0)
            }
            let validators = Metadata(
                etag: response.value(forHTTPHeaderField: "ETag"),
                lastModified: response.value(forHTTPHeaderField: "Last-Modified")
            )
            try JSONEncoder().encode(validators).write(to: metadata, options: .atomic)
            expected = max(estimate, written + min(Int64.max - written, max(0, response.expectedContentLength)))
            publishProgress()
            completionHandler(.allow)
        } catch {
            failure = error
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let handle, failure == nil, dataTask.state != .canceling else { return }
        do {
            try handle.write(contentsOf: data)
            written += Int64(data.count)
            if written - lastPublished >= 256 * 1024 { publishProgress() }
        } catch {
            failure = error
            dataTask.cancel()
        }
    }

    private func publishProgress() {
        progress.continuation.yield((written, expected))
        lastPublished = written
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        lock.withLock { self.task = nil }
        do { try handle?.close() } catch { failure = failure ?? error }
        let result: Result<Outcome, Error>
        if restart {
            result = .success(.restart)
        } else if let error = failure ?? error {
            result = .failure(error)
        } else if handle != nil {
            publishProgress()
            result = .success(.complete)
        } else {
            result = .failure(HelperError.download("the model download failed"))
        }
        handle = nil
        progress.continuation.finish()
        continuation?.resume(returning: result)
        continuation = nil
    }
}
