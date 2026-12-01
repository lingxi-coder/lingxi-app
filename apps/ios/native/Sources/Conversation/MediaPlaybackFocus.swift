import AVFoundation

/// Reserves playback as soon as a media control is activated and shares the session with dictation and Agent audio.
@MainActor
final class MediaPlaybackFocus {
    static let shared = MediaPlaybackFocus()

    private var owner: UUID?
    private weak var player: AVPlayer?
    private var lease: VoiceAudioSessionCoordinator.Lease?
    private var releasing: Task<Void, Never>?

    private init() {
        Task { [weak self] in
            let events = await VoiceAudioSessionCoordinator.shared.invalidationEvents()
            for await event in events {
                if self?.lease == event.lease { self?.pause() }
            }
        }
    }

    func owns(_ candidate: UUID) -> Bool { owner == candidate }

    func claim(_ candidate: UUID) {
        guard owner != candidate else { return }
        pause()
        owner = candidate
    }

    func start(_ player: AVPlayer, owner candidate: UUID) async throws {
        await releasing?.value
        guard owns(candidate), !Task.isCancelled else { return }
        if lease == nil {
            let acquired = try await VoiceAudioSessionCoordinator.shared.acquire(.playback)
            guard owns(candidate), !Task.isCancelled else {
                await VoiceAudioSessionCoordinator.shared.release(acquired)
                return
            }
            lease = acquired
        }
        self.player = player
        player.play()
    }

    func release(_ candidate: UUID) { if owns(candidate) { pause() } }

    func yieldToRecording() async {
        pause()
        await releasing?.value
    }

    func pause() {
        owner = nil
        player?.pause()
        player = nil
        if let lease {
            self.lease = nil
            releasing = Task { await VoiceAudioSessionCoordinator.shared.release(lease) }
        }
    }
}
