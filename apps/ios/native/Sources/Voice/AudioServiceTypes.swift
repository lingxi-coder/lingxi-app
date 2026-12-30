import Foundation

/// Per-capture RMS samples for the composer and Flow. Audio callbacks write
/// one scalar, never PCM. Views sample at their own cadence without publishing
/// changes to the conversation or keeping the microphone open.
final class VoiceInputMeter: @unchecked Sendable {
    private let lock = NSLock()
    private var levels = [Double](repeating: 0, count: 160)
    private var cursor = 0
    private var lastSample: TimeInterval = 0

    func append(rms: Float, at time: TimeInterval = Date.timeIntervalSinceReferenceDate) {
        // Match Desktop's DictationWaveform noise floor and response curve.
        let level = rms.isFinite ? min(1, sqrt(Double(max(0, rms - 0.004)) / 0.12)) : 0
        // A display read must never delay a microphone tap.
        guard lock.try() else { return }
        levels[cursor] = level
        cursor = (cursor + 1) % levels.count
        lastSample = time
        lock.unlock()
    }

    func append(pcm16LE data: Data) {
        let count = data.count / 2
        guard count > 0 else { return }
        let sum = data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> Float in
            var sum: Float = 0
            for index in 0..<count {
                let raw = bytes.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)
                let sample = Float(Int16(littleEndian: raw)) / 32768
                sum += sample * sample
            }
            return sum
        }
        append(rms: sqrt(sum / Float(count)))
    }

    func history(count: Int) -> [Double] {
        lock.lock()
        defer { lock.unlock() }
        let length = max(0, min(levels.count, count))
        let start = cursor + levels.count - length
        return (0..<length).map { levels[(start + $0) % levels.count] }
    }

    func level(at time: TimeInterval) -> Double {
        lock.lock()
        defer { lock.unlock() }
        let latest = levels[(cursor + levels.count - 1) % levels.count]
        return latest * exp(-7 * max(0, time - lastSample))
    }
}

enum AudioServiceFailure: Error, LocalizedError {
    case permissionDenied
    case busy
    case cancelled
    case timeout
    case noSpeech
    case notRecording
    case unavailable
    case unsupported
    case modelMissing
    case voiceMissing
    case invalidRequest
    case synthesisFailed(String, operationStarted: Bool)
    case nativeFailure(String)
    case mediaTooLarge

    var errorDescription: String? {
        switch self {
        case .permissionDenied: "Audio permission was denied."
        case .busy: "Another audio operation is using the device."
        case .cancelled: "The audio operation was cancelled."
        case .timeout: "The audio operation timed out."
        case .noSpeech: "No speech was recognized."
        case .notRecording: "The recording is no longer active."
        case .unavailable: "The requested audio provider is unavailable."
        case .unsupported: "The requested audio operation or format is unsupported."
        case .modelMissing: "The selected offline audio model is unavailable."
        case .voiceMissing: "The selected voice is unavailable."
        case .invalidRequest: "The audio request is invalid."
        case let .synthesisFailed(message, _): "Speech synthesis failed: \(message)"
        case let .nativeFailure(message):
            AudioAccountIssue.displayedIssue(message) == nil ? "Native audio operation failed: \(message)" : message
        case .mediaTooLarge: "The audio payload exceeds the supported size."
        }
    }
}

struct AudioPcmOutput: Equatable, Sendable {
    let pcm: Data
    let sampleRateHz: UInt32
}

struct IOSAudioRecording: Sendable {
    let audioBytes: Data
    let mimeType: String
}

/// A recording could not be finalized after its exact native close was
/// confirmed. Ordinary errors must not be treated as evidence of closure.
struct AudioRecordingClosedError: Error {
    let underlying: any Error
}

protocol AudioRecordingDriving: AnyObject, Sendable {
    func installActivityChangeHandler(_ handler: (@Sendable () -> Void)?)
    func startRecordingOwned(
        operationID: String,
        ownerID: String,
        sampleRateHz: UInt32,
        format: String,
        maximumBytes: UInt64
    ) async throws -> String
    func stopRecordingOwned(handle: String, ownerID: String, maximumBytes: UInt64) async throws -> IOSAudioRecording
    func recordingLevel(handle: String, ownerID: String) -> Float?
    func isRecordingOwned(handle: String?, ownerID: String) -> Bool
    func cancel(startOperationID: String) async
    /// True only after the exact start has settled and its recorder and audio
    /// session have both closed. Absence of a recorder pointer is not proof.
    func cancelWithReceipt(startOperationID: String) async -> Bool
    /// The service has consumed the exact close receipt and no longer needs
    /// the driver to retain it for a cancellation retry.
    func retireCloseReceipt(startOperationID: String)
    func ownsRecordingLease(_ lease: VoiceAudioSessionCoordinator.Lease, startOperationID: String) -> Bool
    func end(ownerID: String) async
    func stopAll() async
}

extension AudioRecordingDriving {
    func recordingLevel(handle: String, ownerID: String) -> Float? { nil }
    func installActivityChangeHandler(_: (@Sendable () -> Void)?) {}
    func cancelWithReceipt(startOperationID: String) async -> Bool {
        await cancel(startOperationID: startOperationID)
        return false
    }
    func ownsRecordingLease(_: VoiceAudioSessionCoordinator.Lease, startOperationID _: String) -> Bool { false }
    func retireCloseReceipt(startOperationID _: String) {}
}

enum SpeechRecognitionError: Error {
    case PermissionDenied
    case NoSpeech
    case Unavailable
    case Busy
    case Retriable(message: String)
    case Other(message: String)
}
