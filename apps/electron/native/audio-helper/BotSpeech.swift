@preconcurrency import AVFoundation
@preconcurrency import Speech
import Foundation

/// One bounded PCM segment. Never open a microphone, request permission,
/// write a file, upload audio or publish partial results to the event bus.
@MainActor
final class BotSegmentRecognizer {
    private var task: SFSpeechRecognitionTask?
    private var timeout: Task<Void, Never>?
    private var continuation: CheckedContinuation<String, Error>?

    func recognize(_ samples: [Float], language: String) async throws -> String {
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)),
              recognizer.isAvailable, recognizer.supportsOnDeviceRecognition,
              let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let output = buffer.floatChannelData?[0] else { throw HelperError.unavailable("local recognition unavailable") }
        buffer.frameLength = buffer.frameCapacity
        samples.withUnsafeBufferPointer { output.update(from: $0.baseAddress!, count: $0.count) }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                task = recognizer.recognitionTask(with: request) { [weak self] result, error in
                    let text = result?.isFinal == true ? result?.bestTranscription.formattedString : nil
                    guard text != nil || error != nil else { return }
                    Task { @MainActor in self?.finish(text) }
                }
                timeout = Task { [weak self] in
                    do { try await Task.sleep(nanoseconds: 40_000_000_000) } catch { return }
                    self?.finish(nil)
                }
                request.append(buffer)
                request.endAudio()
            }
        } onCancel: {
            Task { @MainActor in self.finish(nil) }
        }
    }

    private func finish(_ text: String?) {
        guard let completion = continuation else { return }
        continuation = nil
        timeout?.cancel()
        timeout = nil
        task?.cancel()
        task = nil
        if let text, !text.isEmpty { completion.resume(returning: text) }
        else { completion.resume(throwing: HelperError.noSpeech("local recognition did not finish")) }
    }
}
