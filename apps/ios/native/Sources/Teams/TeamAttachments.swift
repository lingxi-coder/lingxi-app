import CryptoKit
import Foundation

/// A file as a Team message carries it (Desktop `packages/teams/attachments.ts`). `revoked`: its sender took
/// it back and its bytes are inaccessible. The service checks conversation access for each network read.
struct TeamMessageAttachment: Codable, Equatable, Sendable, Identifiable {
    let attachmentId: String
    let name: String
    let mime: String
    let byteLength: Int
    let sha256: String
    var revoked: Bool? = nil
    var presentation: TeamAttachmentPresentation? = nil
    var id: String { attachmentId }
    var isMedia: Bool { mime == "audio/wav" || mime == "video/mp4" }
    var isImage: Bool { mime == "image/png" || mime == "image/jpeg" }
}

struct TeamAttachmentPresentation: Codable, Equatable, Sendable {
    var width: Int? = nil
    var height: Int? = nil
    var durationMs: Int? = nil
    var waveform: [Int]? = nil

    nonisolated static func voice(_ data: Data) -> Self? {
        data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
            var offset = 12
            while offset + 8 <= buffer.count {
                let size = Int(UInt32(littleEndian: buffer.loadUnaligned(fromByteOffset: offset + 4, as: UInt32.self)))
                let start = offset + 8
                guard size <= buffer.count - start else { return nil }
                if UInt32(littleEndian: buffer.loadUnaligned(fromByteOffset: offset, as: UInt32.self)) == 0x61746164,
                   size >= 2, size.isMultiple(of: 2) {
                    let count = size / 2
                    let peaks = (0..<48).map { index in
                        let low = count * index / 48
                        let high = min(count, max(low + 1, count * (index + 1) / 48))
                        var peak = 0
                        for sample in low..<high {
                            let amplitude = Int16(littleEndian: buffer.loadUnaligned(fromByteOffset: start + 2 * sample, as: Int16.self))
                            peak = max(peak, abs(Int(amplitude)))
                        }
                        return peak
                    }
                    let reference = max(1024, peaks.max() ?? 0)
                    return Self(durationMs: Int((Double(count) / 16).rounded()),
                                waveform: peaks.map { Int((sqrt(Double($0) / Double(reference)) * 31).rounded()) })
                }
                offset = start + size + size % 2
            }
            return nil
        }
    }
}

struct TeamAttachmentMedia: Decodable, Sendable {
    let token: String
    let expiresAt: Double
    let poster: String?
    let presentation: TeamAttachmentPresentation?

    func url(relativeTo messages: URL) throws -> URL {
        guard token.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil,
              var components = URLComponents(url: messages.deletingLastPathComponent().appendingPathComponent("media"),
                                             resolvingAgainstBaseURL: false) else { throw TeamMessageFailure(code: "ATTACHMENT_UNREADABLE") }
        components.queryItems = [URLQueryItem(name: "ticket", value: token)]
        guard let url = components.url else { throw TeamMessageFailure(code: "ATTACHMENT_UNREADABLE") }
        return url
    }
}

/// On a Bot's reply: a file of the conversation its model was given, as the service checked it.
struct TeamReadFile: Codable, Equatable, Sendable {
    let attachmentId: String
    let name: String
}

/// A file in an unsent message. `sent` is how many of its bytes the service has.
struct TeamDraftFile: Equatable, Sendable, Identifiable {
    enum State: Equatable, Sendable { case uploading, ready, failed }
    let uploadId: String
    let name: String
    let mime: String
    let byteLength: Int
    var state: State = .uploading
    var sent = 0
    /// The service's code, or a local one, when `state` is `failed`.
    var error: String?
    var retryable = false
    var preview: Data? = nil
    var poster: String? = nil
    var id: String { uploadId }
}

/// A file the viewer chose, read into memory. `error`: it could not be read or made into a kind Teams takes.
struct TeamChosenFile: Sendable {
    let name: String
    let type: String
    let data: Data
    var error: String? = nil
    var sourceSize: Int? = nil
    var poster: String? = nil
}

/// A chosen file that did not go into the message, and why.
struct TeamFileRefusal: Equatable, Sendable, Identifiable {
    let name: String
    let code: String
    var byteLength: Int? = nil
    var id: String { name + "\u{0}" + code }
}

/// What the service answers about an upload.
struct TeamUploadView: Decodable, Sendable {
    let uploadId: String
    let state: String
    let parts: Int
    let partBytes: Int
    let received: [Int]?
    var code: String? = nil

    func uploadPlan(byteLength: Int) throws -> (sent: Int, pending: [(indices: Range<Int>, newBytes: Int)]) {
        guard state == "uploading", (1...TeamAttachments.fileBytes).contains(byteLength),
              partBytes == TeamAttachments.partBytes, parts == TeamAttachments.partCount(byteLength) else {
            throw TeamMessageFailure(code: code ?? "UPLOAD_FAILED")
        }
        let present = Set(received ?? [])
        guard present.allSatisfy((0..<parts).contains) else { throw TeamMessageFailure(code: "UPLOAD_FAILED") }
        func bytes(in indices: some Sequence<Int>) -> Int {
            indices.reduce(0) { $0 + TeamAttachments.partRange($1, byteLength: byteLength).count }
        }
        let pending = stride(from: 0, to: parts, by: TeamAttachments.writeParts).compactMap { start -> (Range<Int>, Int)? in
            let indices = start..<min(start + TeamAttachments.writeParts, parts)
            let missing = bytes(in: indices.filter { !present.contains($0) })
            return missing > 0 ? (indices, missing) : nil
        }
        return (bytes(in: present), pending)
    }
}

/// The rules for files in a Team message. Foundation and CryptoKit only, so they are tested on macOS;
/// Android has the same in `teams/TeamAttachments.kt`.
enum TeamAttachments {
    static let partBytes = 700 * 1024, fileBytes = 10 * 1024 * 1024, messageFiles = 5, messageBytes = 20 * 1024 * 1024
    static let writeParts = 3, readParts = 5
    static let maxParts = (fileBytes + partBytes - 1) / partBytes
    static func partCount(_ byteLength: Int) -> Int { byteLength > 0 ? (byteLength - 1) / partBytes + 1 : 0 }
    static func partRange(_ index: Int, byteLength: Int) -> Range<Int> {
        let start = index * partBytes
        return start..<min(start + partBytes, byteLength)
    }
    static let types = ["image/png", "image/jpeg", "application/pdf", "text/plain", "audio/wav", "video/mp4"]
    static func supportsMedia(_ kind: String) -> Bool { ["channel", "dm", "bot_dm"].contains(kind) }
    private static let textEndings = ["txt", "md", "markdown", "csv", "log"]

    /// The type a file is sent as, from what the system says about it and from its name; `nil` for a kind of
    /// file Teams does not take.
    static func type(name: String, declared: String) -> String? {
        let given = declared.lowercased().split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
        switch given {
        case "image/png", "image/jpeg", "application/pdf", "audio/wav", "video/mp4": return given
        case "audio/x-wav", "audio/wave", "audio/vnd.wave": return "audio/wav"
        case "image/jpg": return "image/jpeg"
        case "text/plain", "text/markdown", "text/csv": return "text/plain"
        case "", "application/octet-stream": break
        default: return nil
        }
        let ending = name.split(separator: ".").count > 1 ? name.split(separator: ".").last.map { $0.lowercased() } ?? "" : ""
        switch ending {
        case "mp4": return "video/mp4"
        case "wav": return "audio/wav"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "pdf": return "application/pdf"
        default: return textEndings.contains(ending) ? "text/plain" : nil
        }
    }

    /// A file's own name as the service takes it: no path, no control characters, at most 120 UTF-16 units
    /// with its ending kept.
    static func name(_ name: String) -> String {
        let last = name.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let base = String(last.unicodeScalars.filter { $0.value > 0x1f && $0.value != 0x7f }).trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base == "." || base == ".." { return "file" }
        if base.utf16.count <= 120 { return base }
        var ending = ""
        if let dot = base.lastIndex(of: "."), dot != base.startIndex, base[dot...].utf16.count <= 10 { ending = String(base[dot...]) }
        var stem = ""
        for character in base.dropLast(ending.count) {
            if stem.utf16.count + String(character).utf16.count > 120 - ending.utf16.count { break }
            stem.append(character)
        }
        return stem.trimmingCharacters(in: .whitespacesAndNewlines) + ending
    }

    /// 1.4 MB, 320 KB, 12 B.
    static func size(_ bytes: Int) -> String {
        if bytes >= 1024 * 1024 {
            let value = (Double(bytes) / (1024 * 1024) * 10).rounded() / 10
            return (value == value.rounded() ? String(Int(value)) : String(value)) + " MB"
        }
        if bytes >= 1024 { return "\(Int((Double(bytes) / 1024).rounded())) KB" }
        return "\(bytes) B"
    }

    struct Picked: Equatable, Sendable { let name: String; let type: String; let size: Int }
    struct Admission: Equatable, Sendable {
        /// Indices into the chosen files, with the name and type each is sent as.
        var accepted: [(index: Int, name: String, mime: String)] = []
        var refused: [TeamFileRefusal] = []
        static func == (a: Admission, b: Admission) -> Bool {
            a.accepted.map { [String($0.index), $0.name, $0.mime] } == b.accepted.map { [String($0.index), $0.name, $0.mime] }
                && a.refused == b.refused
        }
    }

    /// Which of the chosen files go into a draft that already holds files of `draft` bytes each, in the order
    /// they were chosen, and why each of the others does not: not a kind Teams takes, empty, over 10 MiB, a
    /// sixth file, or more than 20 MiB together.
    static func admit(draft: [Int], files: [Picked]) -> Admission {
        var result = Admission(), count = draft.count, total = draft.reduce(0, +)
        for (index, file) in files.enumerated() {
            let mime = type(name: file.name, declared: file.type), sendName = name(file.name)
            let code: String? = mime == nil ? "ATTACHMENT_TYPE" : file.size == 0 ? "ATTACHMENT_EMPTY" : file.size > fileBytes ? "ATTACHMENT_TOO_LARGE"
                : count >= messageFiles ? "ATTACHMENT_COUNT" : total + file.size > messageBytes ? "ATTACHMENT_TOTAL" : nil
            if let code {
                let size = code == "ATTACHMENT_TOTAL" ? total + file.size : code == "ATTACHMENT_TOO_LARGE" ? file.size : nil
                result.refused.append(TeamFileRefusal(name: sendName, code: code, byteLength: size))
                continue
            }
            result.accepted.append((index, sendName, mime!)); count += 1; total += file.size
        }
        return result
    }

    struct Preparation {
        private var sizes: [Int]
        private(set) var files: [TeamChosenFile] = []
        var full: Bool { sizes.count >= messageFiles }

        init(draft: [Int]) { sizes = draft }

        mutating func append(_ file: TeamChosenFile) {
            if file.error != nil {
                files.append(file)
                return
            }
            let admission = admit(draft: sizes, files: [.init(name: file.name, type: file.type, size: file.data.count)])
            if let refusal = admission.refused.first {
                files.append(.init(name: file.name, type: file.type, data: Data(), error: refusal.code, sourceSize: refusal.byteLength))
            } else if admission.accepted.first?.mime == "audio/wav", !isVoiceWav(file.data) {
                files.append(.init(name: file.name, type: file.type, data: Data(), error: "ATTACHMENT_VOICE_FORMAT"))
            } else {
                sizes.append(file.data.count)
                files.append(file)
            }
        }
    }

    /// The PCM format shared by the recorder and the upload validator.
    static func isVoiceWav(_ data: Data) -> Bool {
        guard data.count >= 46 else { return false }
        return data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            func u16(_ i: Int) -> Int { Int(bytes[i]) | Int(bytes[i + 1]) << 8 }
            func u32(_ i: Int) -> Int { u16(i) | u16(i + 2) << 16 }
            func tag(_ i: Int, _ name: String) -> Bool { bytes[i ..< i + 4].elementsEqual(name.utf8) }
            guard tag(0, "RIFF"), tag(8, "WAVE"), u32(4) == bytes.count - 8 else { return false }
            var at = 12, format = false, samples = false
            while at < bytes.count {
                guard at + 8 <= bytes.count else { return false }
                let size = u32(at + 4), start = at + 8
                guard size + size % 2 <= bytes.count - start else { return false }
                if tag(at, "fmt ") {
                    guard !format, size >= 16, u16(start) == 1, u16(start + 2) == 1, u32(start + 4) == 16_000,
                          u32(start + 8) == 32_000, u16(start + 12) == 2, u16(start + 14) == 16 else { return false }
                    format = true
                } else if tag(at, "data") {
                    guard !samples, format, size > 0, size % 2 == 0, size <= 60 * 32_000 else { return false }
                    samples = true
                }
                at = start + size + size % 2
            }
            return format && samples
        }
    }

    static func sha256Hex(_ data: Data) -> String {
        hex(SHA256.hash(data: data))
    }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Whether an answer will not change by asking again. Anything else (no connection, a busy service) is tried again.
    static func isFinal(_ code: String) -> Bool {
        code.hasPrefix("UPLOAD_") || code.hasPrefix("ATTACHMENT_") || code.hasPrefix("INVALID_")
            || ["CONVERSATION_REQUIRED", "MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "SIGN_IN_REQUIRED", "INVALID_SESSION", "REQUEST_TOO_LARGE", "COMMAND_ID_CONFLICT"].contains(code)
    }

    /// Owns the file's assembly buffer and consumes one response at a time off the main actor.
    actor Download {
        private struct Batch: Decodable {
            let attachmentId: String
            let index: Int
            let parts: Int
            let data: [String]
        }

        private let file: TeamMessageAttachment
        private let partCount: Int
        private var data = Data()
        private var digest = SHA256()
        private var nextIndex = 0

        init(file: TeamMessageAttachment) throws {
            guard (1...TeamAttachments.fileBytes).contains(file.byteLength) else { throw TeamMessageFailure(code: "ATTACHMENT_DAMAGED") }
            self.file = file
            partCount = TeamAttachments.partCount(file.byteLength)
            data.reserveCapacity(file.byteLength)
        }

        func append(_ response: Data) throws -> Int? {
            try Task.checkCancellation()
            guard nextIndex < partCount, let batch = try? JSONDecoder().decode(Batch.self, from: response),
                  batch.attachmentId == file.attachmentId, batch.index == nextIndex, batch.parts == partCount,
                  (1...min(TeamAttachments.readParts, partCount - nextIndex)).contains(batch.data.count) else {
                throw TeamMessageFailure(code: "ATTACHMENT_DAMAGED")
            }
            for part in batch.data {
                try Task.checkCancellation()
                let count = TeamAttachments.partRange(nextIndex, byteLength: file.byteLength).count
                guard part.utf8.count == 4 * ((count + 2) / 3),
                      let bytes = Data(base64Encoded: part), bytes.count == count else {
                    throw TeamMessageFailure(code: "ATTACHMENT_DAMAGED")
                }
                data.append(bytes)
                digest.update(data: bytes)
                nextIndex += 1
            }
            return nextIndex < partCount ? nextIndex : nil
        }

        func finish() throws -> Data {
            try Task.checkCancellation()
            guard nextIndex == partCount, data.count == file.byteLength,
                  TeamAttachments.hex(digest.finalize()) == file.sha256 else {
                throw TeamMessageFailure(code: "ATTACHMENT_DAMAGED")
            }
            return data
        }
    }

    /// What a picture's bytes are: `image/png` or `image/jpeg` by their first bytes, `nil` for anything else (which is
    /// made into a JPEG before it is sent).
    static func pictureType(_ data: Data) -> String? {
        let head = [UInt8](data.prefix(8))
        if head == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] { return "image/png" }
        if head.count >= 3, head[0] == 0xff, head[1] == 0xd8, head[2] == 0xff { return "image/jpeg" }
        return nil
    }

    /// Whether the unsent message can be sent: every file is checked, and there is text or a file.
    static func canSend(text: String, files: [TeamDraftFile]) -> Bool {
        guard files.allSatisfy({ $0.state == .ready }) else { return false }
        return files.isEmpty ? TeamsComposeLogic.canSendText(text) : TeamsComposeLogic.byteLength(text) <= TeamsComposeLogic.messageBytes
    }

    /// What a pending bubble or a preview says for a message of files alone.
    static func said(text: String, names: [String]) -> String {
        text.isEmpty ? names.joined(separator: ", ") : text
    }
}
