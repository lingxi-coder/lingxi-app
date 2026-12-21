import Foundation

/// Sender-side parsing only. The limits and window boundaries match packages/teams/voice-input.
struct BotWave {
    static let maxBytes = 64 * 1024 * 1024
    private let source: Data
    private let hz: Int, channels: Int, offset: Int, frames: Int
    let durationMs: Int
    var count: Int { (durationMs + 24999) / 25000 }

    init?(_ bytes: Data) {
        guard (46...Self.maxBytes).contains(bytes.count), bytes.startIndex == 0 else { return nil }
        func word(_ p: Int) -> Int { Int(bytes[p]) + Int(bytes[p + 1]) * 256 }
        func uint(_ p: Int) -> Int { word(p) + word(p + 2) * 65536 }
        guard uint(0) == 0x46464952, uint(4) == bytes.count - 8, uint(8) == 0x45564157 else { return nil }
        var pos = 12, chunks = 0, hz = 0, offset = 0, frames = 0, channels = 0
        while pos < bytes.count {
            chunks += 1
            guard chunks <= 256, pos + 8 <= bytes.count else { return nil }
            let size = uint(pos + 4), start = pos + 8
            guard start + size + size % 2 <= bytes.count else { return nil }
            switch uint(pos) {
            case 0x20746d66:
                guard hz == 0, size >= 16, word(start) == 1, word(start + 14) == 16 else { return nil }
                channels = word(start + 2)
                hz = uint(start + 4)
                guard (1...2).contains(channels), (8000...48000).contains(hz),
                      word(start + 12) == channels * 2, uint(start + 8) == hz * channels * 2 else { return nil }
            case 0x61746164:
                guard offset == 0, hz > 0, size > 0, size % (channels * 2) == 0 else { return nil }
                offset = start
                frames = size / (channels * 2)
            default: break
            }
            pos = start + size + size % 2
        }
        guard hz > 0, frames * 10 >= hz, frames <= 1800 * hz else { return nil }
        source = bytes
        self.offset = offset
        self.frames = frames
        self.hz = hz
        self.channels = channels
        durationMs = (frames * 1000 + hz - 1) / hz
    }

    func decode(_ index: Int) -> Data {
        precondition((0..<count).contains(index))
        let first = max(0, index * 25000 - 650) * hz / 1000
        let end = min(frames, (index + 1) * 25 * hz)
        var samples = [Int16](repeating: 0, count: ((end - first) * 16000 + hz - 1) / hz)
        source.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            func sample(_ frame: Int) -> Double {
                let p = offset + min(frame, frames - 1) * channels * 2
                let left = Double(bytes.loadUnaligned(fromByteOffset: p, as: Int16.self))
                if channels == 1 { return left }
                return (left + Double(bytes.loadUnaligned(fromByteOffset: p + 2, as: Int16.self))) / 2
            }
            for i in samples.indices {
                let at = Double(first) + Double(i * hz) / 16000
                let n = Int(at), fraction = at - Double(Int(at))
                samples[i] = Int16(floor(sample(n) * (1 - fraction) + sample(n + 1) * fraction + 0.5))
            }
        }
        return samples.withUnsafeBytes { Data($0) }
    }
}

struct SpeechParts {
    private var rows: [String?]
    private var tries: [Int]
    init(count: Int) {
        rows = Array(repeating: nil, count: count)
        tries = Array(repeating: 0, count: count)
    }
    var done: Int { rows.compactMap { $0 }.count }
    func next(_ pass: Int) -> Int? {
        rows.indices.first { rows[$0] == nil && tries[$0] == pass && pass < 3 }
    }
    mutating func finish(_ index: Int, _ text: String?) {
        precondition(rows[index] == nil && tries[index] < 3)
        tries[index] += 1
        if let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), (1...8192).contains(text.utf16.count) { rows[index] = text }
    }
    func joined() -> String? {
        guard done == rows.count else { return nil }
        var result = [String](), prior = ""
        for row in rows.compactMap({ $0 }) {
            var value = row
            for n in stride(from: min(36, prior.count, row.count), through: 3, by: -1) {
                let prefix = row.prefix(n)
                guard prior.hasSuffix(prefix) else { continue }
                let cjk = prefix.unicodeScalars.allSatisfy { (0x3400...0x9fff).contains($0.value) || (0x3041...0x30ff).contains($0.value) }
                let words = n >= 6 && prefix.trimmingCharacters(in: .whitespacesAndNewlines).contains(where: \.isWhitespace)
                    && (prior.dropLast(n).last?.isWhitespace ?? true)
                    && (row.dropFirst(n).first.map { $0.isWhitespace || ".,!?".contains($0) } ?? true)
                if cjk || words { value = String(row.dropFirst(n).drop(while: \.isWhitespace)); break }
            }
            if !value.isEmpty { result.append(value) }
            prior = row
        }
        return result.joined(separator: "\n")
    }
}

func validCallText(_ text: String) -> Bool {
    let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return !body.isEmpty && !body.hasPrefix("/") && body.utf8.count <= 8192
}

/// Keep incomplete frames across callback boundaries. No ASR or task submission here.
struct CallDetector {
    private var partial = [UInt8](), window = [UInt8]()
    private var loud = 0, quiet = 0
    private(set) var capturing = false
    mutating func reset() { self = Self() }
    mutating func finish() -> Data? {
        defer { reset() }
        return capturing && window.count >= 3200 ? Data(window) : nil
    }
    mutating func accept(_ bytes: Data, onStart: () -> Void) -> Data? {
        for byte in bytes {
            partial.append(byte)
            if partial.count < 640 { continue }
            var energy = 0
            for i in stride(from: 0, to: 640, by: 2) {
                let sample = Int(partial[i]) + Int(Int8(bitPattern: partial[i + 1])) * 256
                energy += sample * sample
            }
            if energy > 320 * 650 * 650 { loud += 1; quiet = 0 } else { loud = 0; quiet += 1 }
            if !capturing && window.count == 12 * 640 { window.removeFirst(640) }
            window.append(contentsOf: partial)
            partial.removeAll(keepingCapacity: true)
            if !capturing && loud >= 4 { capturing = true; onStart() }
            if capturing && (window.count == 800000 || quiet >= 33) { return finish() }
        }
        return nil
    }
}
