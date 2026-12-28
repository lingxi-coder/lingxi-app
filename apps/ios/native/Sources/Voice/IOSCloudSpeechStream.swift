import Foundation

/// Bounded, segmented playback through an immutable Rust provider route.
/// It deliberately exposes no duplex or provider streaming capability.
@MainActor
final class IOSCloudSpeechStream: VoiceSpeechStreamingSession {
    private let cloud: IOSAudioProviderService.PinnedOperation
    private let provider: IOSAudioProviderService
    private let maximumBytes: UInt64
    private let playback: any IOSPcmPlaybackDriving
    private let onTerminal: () -> Void
    private var activeOperation: IOSAudioProviderService.PinnedOperation?
    private var segments: [String] = []
    private var textBytes = 0
    private var overflow = false
    private var stopped = false
    private var paused = false
    private var finished = false
    private var finishing = false

    init(cloud: IOSAudioProviderService.PinnedOperation, provider: IOSAudioProviderService, maximumBytes: UInt64, playback: any IOSPcmPlaybackDriving, onTerminal: @escaping () -> Void) {
        self.cloud = cloud
        self.provider = provider
        self.maximumBytes = maximumBytes
        self.playback = playback
        self.onTerminal = onTerminal
    }

    func enqueue(_ text: String) {
        guard !stopped, !finished else { return }
        let next = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty else { return }
        guard textBytes + next.utf8.count <= 128 * 1_024, segments.count < 256 else { overflow = true; return }
        textBytes += next.utf8.count
        segments.append(next)
    }

    func pause() { paused = true; playback.pause() }
    func resume() { paused = false; playback.resume() }

    func finish() async throws -> VoiceSpeechPlaybackOutcome {
        guard !finished else { return stopped ? .interrupted : .completed }
        guard !finishing else { throw AudioServiceFailure.busy }
        finishing = true
        defer { terminate() }
        var selected: IOSAudioSessionContext?
        for (index, text) in segments.enumerated() {
            guard !stopped else { return .interrupted }
            try Task.checkCancellation()
            if overflow { throw AudioServiceFailure.mediaTooLarge }
            while paused, !stopped { try await Task.sleep(for: .milliseconds(40)) }
            guard !stopped else { return .interrupted }
            let (operation, followsSession) = try provider.speechSegment(cloud, previous: selected, first: index == 0)
            activeOperation = operation
            let output: AudioPcmOutput
            let account: IOSAudioSessionContext?
            do {
                (output, account) = try await provider.synthesizeSegment(operation, text: text, maximumBytes: maximumBytes)
            } catch is CancellationError where !Task.isCancelled {
                // The native call settled after this operation lost its route.
                return .interrupted
            }
            activeOperation = nil
            guard !stopped else { return .interrupted }
            while paused, !stopped { try await Task.sleep(for: .milliseconds(40)) }
            guard !stopped else { return .interrupted }
            if var route = operation.route {
                if followsSession { route.context = account }
                do { try provider.checkRoute(route) }
                catch is CancellationError { return .interrupted }
            }
            if followsSession {
                guard let account, provider.sessionContext(for: operation.owner) == account,
                      index == 0 || account == selected else { return .interrupted }
                selected = account
            }
            _ = try await playback.play(pcm: output.pcm, sampleRateHz: output.sampleRateHz, maximumBytes: maximumBytes)
        }
        if overflow { throw AudioServiceFailure.mediaTooLarge }
        return stopped ? .interrupted : .completed
    }

    func stop() async {
        stopped = true
        playback.stop()
        if let activeOperation { try? await activeOperation.host.cancel(operationId: activeOperation.id) }
        terminate()
    }

    private func terminate() {
        guard !finished else { return }
        finished = true
        segments.removeAll()
        onTerminal()
    }
}
