import CoreGraphics
import Foundation

/// Automatic previews share the original-file budget from before allocation through ImageIO
/// decoding. FIFO admission lets a large picture make progress even during continuous scrolling.
@MainActor
final class TeamThumbnailBudget {
    private struct Waiter {
        let id: UUID
        let bytes: Int
        let ready: CheckedContinuation<Void, Error>
    }

    private let byteLimit = 12 * 1024 * 1024
    private let countLimit = 3
    private var bytesInUse = 0
    private var running = 0
    private var waiting: [Waiter] = []

    func withCapacity<T>(bytes: Int, _ operation: @MainActor () async throws -> T) async throws -> T {
        try Task.checkCancellation()
        guard (1...byteLimit).contains(bytes) else { throw TeamMessageFailure(code: "ATTACHMENT_DAMAGED") }
        if waiting.isEmpty, canStart(bytes) {
            reserve(bytes)
        } else {
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (ready: CheckedContinuation<Void, Error>) in
                    if Task.isCancelled { ready.resume(throwing: CancellationError()); return }
                    waiting.append(Waiter(id: id, bytes: bytes, ready: ready))
                    admitWaiting()
                }
            } onCancel: {
                Task { @MainActor in
                    guard let index = self.waiting.firstIndex(where: { $0.id == id }) else { return }
                    self.waiting.remove(at: index).ready.resume(throwing: CancellationError())
                    self.admitWaiting()
                }
            }
        }
        defer {
            running -= 1
            bytesInUse -= bytes
            admitWaiting()
        }
        try Task.checkCancellation()
        return try await operation()
    }

    private func canStart(_ bytes: Int) -> Bool {
        running < countLimit && bytes <= byteLimit - bytesInUse
    }

    private func reserve(_ bytes: Int) {
        running += 1
        bytesInUse += bytes
    }

    private func admitWaiting() {
        while let next = waiting.first, canStart(next.bytes) {
            reserve(next.bytes)
            waiting.removeFirst().ready.resume()
        }
    }
}

/// The system may discard pictures under pressure. Account for their decoded size
/// separately because NSCache's count and cost limits are advisory.
@MainActor
final class TeamThumbnailCache {
    private let pictures = NSCache<NSString, CGImage>()
    private let byteLimit: Int
    private var recency: [(id: String, bytes: Int)] = []

    init(byteLimit: Int = 16 * 1024 * 1024) {
        self.byteLimit = byteLimit
    }

    func image(for id: String) -> CGImage? {
        guard let image = pictures.object(forKey: id as NSString),
              let index = recency.firstIndex(where: { $0.id == id }) else { return nil }
        let entry = recency.remove(at: index)
        recency.append(entry)
        return image
    }

    func store(_ image: CGImage, for id: String) {
        let cost = image.bytesPerRow * image.height
        recency.removeAll { $0.id == id }
        pictures.removeObject(forKey: id as NSString)
        guard cost > 0, cost <= byteLimit else { return }
        var total = recency.reduce(cost) { $0 + $1.bytes }
        while recency.count >= 40 || total > byteLimit {
            let oldest = recency.removeFirst()
            pictures.removeObject(forKey: oldest.id as NSString)
            total -= oldest.bytes
        }
        pictures.setObject(image, forKey: id as NSString, cost: cost)
        recency.append((id, cost))
    }

    func removeAll() {
        pictures.removeAllObjects()
        recency.removeAll()
    }
}
