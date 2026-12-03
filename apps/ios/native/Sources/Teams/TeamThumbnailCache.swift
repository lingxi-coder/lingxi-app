import CoreGraphics
import Foundation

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
