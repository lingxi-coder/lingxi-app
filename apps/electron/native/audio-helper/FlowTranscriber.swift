import Foundation
import SherpaOnnx

/// One recognizer for the lifetime of an offline Agent listen. Only the
/// decoder state advances at an endpoint. The audio tap stays installed.
actor FlowTranscriber {
    struct Update: Sendable, Equatable {
        let sequence: Int
        let text: String
        let isFinal: Bool
    }

    private let recognizer: SherpaOnnxRecognizer
    private var committed: [String] = []
    private var hasPartial = false
    private var finished = false

    init(directory: URL) {
        recognizer = SherpaRuntime.makeTransducer(directory: directory, sampleRate: 16_000, endpoints: true)
    }

    func accept(_ samples: [Float]) -> [Update] {
        guard !finished, !samples.isEmpty else { return [] }
        recognizer.acceptWaveform(samples: samples, sampleRate: 16_000)
        return decode()
    }

    private func decode() -> [Update] {
        var updates: [Update] = []
        while recognizer.isReady() {
            recognizer.decode()
            let endpoint = recognizer.isEndpoint()
            if endpoint || !hasPartial {
                let text = recognizer.getResult().text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    // A single onset notification prevents playback cutting
                    // into the next sentence. Only endpoint text is sent.
                    updates.append(Update(sequence: committed.count, text: text, isFinal: endpoint))
                    if endpoint { committed.append(text) }
                    hasPartial = !endpoint
                }
            }
            if endpoint {
                recognizer.reset()
                hasPartial = false
            }
        }
        return updates
    }

    /// Include the last uncommitted phrase on an explicit finish. The final
    /// result also covers committed phrases if an IPC notification was late.
    func finish() -> String {
        if !finished {
            finished = true
            recognizer.acceptWaveform(samples: [Float](repeating: 0, count: 8_000), sampleRate: 16_000)
            recognizer.inputFinished()
            _ = decode()
            let tail = recognizer.getResult().text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !tail.isEmpty { committed.append(tail) }
        }
        return committed.joined(separator: "\n")
    }
}
