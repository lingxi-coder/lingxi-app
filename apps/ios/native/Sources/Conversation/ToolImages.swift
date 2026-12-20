import Foundation

/// Computer returns a file or batch live, and model image blocks on replay.
enum ToolImages {
    private static let maxBase64Length = ((20 * 1024 * 1024 + 2) / 3) * 4

    static func parse(tool: String, json: String) -> [MessageImage] {
        guard tool.range(of: "^(computer|read|(.*[_./:])?(view_?image|read_?image|screenshot))$", options: [.regularExpression, .caseInsensitive]) != nil,
              let value = try? JSONSerialization.jsonObject(with: Data(json.utf8)) else { return [] }
        if let batch = (value as? [String: Any])?["results"] as? [[String: Any]] {
            return batch.compactMap { image($0["result"]) }
        }
        return ((value as? [Any]) ?? [value]).compactMap(image)
    }

    private static func image(_ value: Any?) -> MessageImage? {
        guard let block = value as? [String: Any], block["type"] as? String == "image" else { return nil }
        let file = block["file"] as? [String: Any]
        let source = block["source"] as? [String: Any]
        guard let mime = (file?["type"] ?? source?["media_type"] ?? block["mimeType"]) as? String,
              ["image/png", "image/jpeg", "image/gif", "image/webp"].contains(mime) else { return nil }
        if source?["type"] as? String == "remote",
           let ref = source?["ref"] as? String,
           ref.range(of: "^[0-9a-fA-F-]{36}:[em]:[0-9]{1,16}:[0-9]{1,4}$", options: .regularExpression) != nil {
            return MessageImage(mediaType: mime, url: ref)
        }
        guard source == nil || source?["type"] as? String == "base64",
              let data = (file?["base64"] ?? source?["data"] ?? block["data"]) as? String,
              (16...maxBase64Length).contains(data.utf8.count), data.utf8.count.isMultiple(of: 4) else { return nil }
        return MessageImage(mediaType: mime, url: "data:\(mime);base64,\(data)")
    }
}
