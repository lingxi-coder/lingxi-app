import AVKit
import Combine
import SwiftUI

func teamMediaRatio(_ presentation: TeamAttachmentPresentation?, video: Bool) -> CGFloat {
    if let width = presentation?.width, let height = presentation?.height, width > 0, height > 0 {
        return min(2.4, max(0.75, CGFloat(width) / CGFloat(height)))
    }
    return video ? 16.0 / 9 : 4.0 / 3
}

private func mediaTime(_ milliseconds: Double) -> String {
    let seconds = Int(max(0, milliseconds) / 1000)
    return "\(seconds / 60):" + (seconds % 60).formatted(.number.precision(.integerLength(2)))
}

struct TeamPictureSlot: View {
    let image: CGImage?
    let presentation: TeamAttachmentPresentation?
    let failed: Bool

    var body: some View {
        let ratio = teamMediaRatio(presentation, video: false)
        Color(uiColor: .secondarySystemBackground)
            .aspectRatio(ratio, contentMode: .fit)
            .frame(maxWidth: min(320, (240 * ratio).rounded()))
            .overlay {
                if let image { Image(decorative: image, scale: 1).resizable().scaledToFit() }
                else if failed { Image(systemName: "photo").foregroundStyle(.tertiary) }
                else { ProgressView().controlSize(.small) }
            }
            .clipShape(.rect(cornerRadius: 10))
    }
}

struct TeamReceivedMedia: View {
    let file: TeamMessageAttachment
    let model: TeamMessagingModel
    let onRevoke: (() -> Void)?
    @State private var poster: CGImage?
    @State private var voice: TeamAttachmentPresentation?

    private var video: Bool { file.mime == "video/mp4" }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            TeamPlaybackCard(name: file.name, video: video, presentation: file.presentation ?? voice, poster: poster) { fresh in
                let (ticket, url) = try await model.attachmentMedia(file, fresh: fresh)
                if !video { voice = ticket.presentation }
                return url
            }
            Text(verbatim: TeamAttachments.size(file.byteLength)).font(.caption2).foregroundStyle(.secondary)
        }
        .contextMenu {
            if let onRevoke { Button("teams_file_take_back", systemImage: "arrow.uturn.backward", role: .destructive, action: onRevoke) }
        }
        .task(id: file.attachmentId) {
            if video, let known = model.videoPosters.object(forKey: file.attachmentId as NSString) {
                poster = known; return
            }
            guard video || file.presentation?.waveform == nil,
                  let (media, url) = try? await model.attachmentMedia(file) else { return }
            if video {
                let image: CGImage?
                if let encoded = media.poster, encoded.utf8.count <= 32 * 1024,
                   let data = Data(base64Encoded: encoded), let still = TeamPictures.small(data, side: 320) { image = still }
                else { image = await TeamVideo.frame(url) }
                guard !Task.isCancelled, let image else { return }
                model.videoPosters.setObject(image, forKey: file.attachmentId as NSString, cost: image.bytesPerRow * image.height)
                poster = image
            } else if !Task.isCancelled { voice = media.presentation }
        }
    }
}

struct TeamDraftMedia: View {
    let file: TeamDraftFile
    let data: Data
    @State private var url: URL?
    @State private var image: CGImage?
    @State private var info: TeamAttachmentPresentation?

    var body: some View {
        let video = file.mime == "video/mp4"
        Group {
            if video || file.mime == "audio/wav" {
                TeamPlaybackCard(name: file.name, video: video, presentation: info, poster: image) { _ in
                    if let url { return url }
                    let local = try await TeamFileStore.write(data, name: file.name)
                    if Task.isCancelled { TeamFileStore.remove(local); throw CancellationError() }
                    url = local
                    return local
                }
            } else {
                TeamPictureSlot(image: image, presentation: nil, failed: false)
                    .accessibilityLabel(Text(verbatim: file.name))
            }
        }
        .task(id: file.uploadId) {
            if file.mime == "audio/wav" {
                let source = data
                info = await Task.detached(priority: .utility) { TeamAttachmentPresentation.voice(source) }.value
            } else if let poster = file.poster, let jpeg = Data(base64Encoded: poster) {
                image = TeamPictures.small(jpeg, side: 320)
            } else if !video {
                let source = data
                image = await Task.detached(priority: .utility) { TeamPictures.small(source, side: 320) }.value
            }
        }
        .onDisappear { if let url { TeamFileStore.remove(url) }; url = nil }
    }
}

private struct TeamMediaPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.76 : 1)
    }
}

struct TeamPlaybackCard: View {
    @Environment(\.scenePhase) private var scene
    let name: String
    let video: Bool
    let presentation: TeamAttachmentPresentation?
    let poster: CGImage?
    let load: (Bool) async throws -> URL

    @State private var owner = UUID()
    @State private var player: AVPlayer?
    @State private var source: URL?
    @State private var request = 0
    @State private var expanded = false
    @State private var busy = false
    @State private var playing = false
    @State private var problem: String?
    @State private var elapsed = 0.0
    @State private var duration = 0.0
    @State private var nativeResume: Task<Void, Never>?

    private var length: Double { duration > 0 ? duration : Double(max(0, presentation?.durationMs ?? 0)) }
    private var playLabel: String {
        let key: LocalizedStringResource = problem != nil ? "common_retry" : playing ? "teams_media_pause" : "teams_media_play"
        return String(localized: key) + " · " + name
    }

    var body: some View {
        Group {
            if video { videoPreview } else { voiceControls }
        }
        .background {
            if let player, let item = player.currentItem {
                TeamPlaybackObservation(player: player, item: item) { time, total in
                    guard self.player === player else { return }
                    if !video, time.isFinite { elapsed = max(0, time) * 1000 }
                    if total.isFinite { duration = max(0, total) * 1000 }
                }
                .onReceive(player.publisher(for: \.timeControlStatus).receive(on: DispatchQueue.main)) { status in
                    updatePlayback(player, status: status)
                }
                .onReceive(item.publisher(for: \.status).receive(on: DispatchQueue.main)) { status in
                    if status == .failed, self.player === player { failPlayback() }
                }
                .onReceive(NotificationCenter.default.publisher(for: .AVPlayerItemDidPlayToEndTime, object: item)) { _ in
                    guard self.player === player else { return }
                    MediaPlaybackFocus.shared.release(owner)
                    elapsed = 0
                    player.seek(to: .zero)
                }
                .id(ObjectIdentifier(player))
            }
        }
        .sheet(isPresented: $expanded, onDismiss: pause) {
            if let player {
                TeamVideoPresentation(player: player, name: name) { expanded = false }
            }
        }
        .inboxReadCovered(expanded)
        .task(id: request) { if request != 0 { await open() } }
        .onChange(of: scene) { _, phase in if phase != .active { pause() } }
        .onDisappear(perform: pause)
    }

    private var videoPreview: some View {
        let ratio = teamMediaRatio(presentation, video: true)
        return Button(action: activate) {
            Color(red: 0.13, green: 0.15, blue: 0.17)
                .aspectRatio(ratio, contentMode: .fit)
                .frame(maxWidth: min(320, (240 * ratio).rounded()))
                .overlay { if let poster { Image(decorative: poster, scale: 1).resizable().scaledToFit() } }
                .overlay {
                    Circle().fill(.black.opacity(0.68)).frame(width: 48, height: 48)
                        .overlay { playIcon }.foregroundStyle(.white)
                }
                .overlay(alignment: .topLeading) {
                    if length > 0 {
                        Text(verbatim: mediaTime(length)).font(.caption2.monospacedDigit())
                            .padding(.horizontal, 6).padding(.vertical, 3)
                            .background(.black.opacity(0.72), in: .rect(cornerRadius: 6))
                            .foregroundStyle(.white).padding(8)
                    }
                }
                .overlay(alignment: .bottom) { problemLabel }
                .clipShape(.rect(cornerRadius: 10))
                .contentShape(.rect(cornerRadius: 10))
        }
        .buttonStyle(TeamMediaPressStyle())
        .disabled(busy)
        .accessibilityLabel(Text(verbatim: playLabel))
    }

    private var voiceControls: some View {
        HStack(spacing: 8) {
            Button(action: activate) {
                playIcon.frame(width: 44, height: 44).contentShape(.rect)
            }
            .foregroundStyle(Color.accentColor)
            .buttonStyle(TeamMediaPressStyle())
            .disabled(busy)
            .accessibilityLabel(Text(verbatim: playLabel))
            VStack(alignment: .leading, spacing: 0) {
                waveform
                Text(verbatim: mediaTime(elapsed > 0 ? elapsed : length)).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
            }
            .overlay {
                Slider(value: Binding(get: { min(elapsed, length) }, set: seek), in: 0...max(1, length))
                    .disabled(length == 0)
                    .opacity(0.02)
                    .accessibilityLabel(Text("teams_media_progress"))
                    .accessibilityValue(Text(verbatim: mediaTime(elapsed)))
            }
        }
        .padding(.leading, 4).padding(.trailing, 10)
        .frame(minHeight: 58)
        .frame(maxWidth: 264)
        .background(.quaternary, in: .rect(cornerRadius: 10))
        .overlay(alignment: .bottom) { problemLabel }
    }

    private var waveform: some View {
        let samples = presentation?.waveform.flatMap { $0.count == 48 ? $0 : nil } ?? Array(repeating: 0, count: 48)
        let progress = length > 0 ? elapsed / length : 0
        return Canvas { context, size in
            let step = size.width / CGFloat(samples.count)
            for (index, sample) in samples.enumerated() {
                let x = (CGFloat(index) + 0.5) * step
                let bar = 2 + 20 * CGFloat(min(31, max(0, sample))) / 31
                let width = min(2, step * 0.58)
                let rect = CGRect(x: x - width / 2, y: (size.height - bar) / 2, width: width, height: bar)
                let color: Color = Double(index + 1) / Double(samples.count) <= progress ? .accentColor : .secondary.opacity(0.55)
                context.fill(Path(roundedRect: rect, cornerRadius: 1), with: .color(color))
            }
        }
        .frame(height: 27)
        .accessibilityHidden(true)
    }

    @ViewBuilder private var playIcon: some View {
        if busy { ProgressView().controlSize(.small).tint(video ? .white : .accentColor) }
        else { Image(systemName: playing && !video ? "pause.fill" : "play.fill").font(.body.weight(.semibold)) }
    }

    @ViewBuilder private var problemLabel: some View {
        if let problem {
            Text(LocalizedStringKey(problem)).lineLimit(1).font(.caption2).padding(.horizontal, 6).padding(.vertical, 3)
                .background(.black.opacity(0.78), in: .rect(cornerRadius: 6)).foregroundStyle(.white).padding(4)
        }
    }

    private func activate() {
        if !video, playing { pause(); return }
        MediaPlaybackFocus.shared.claim(owner)
        busy = true
        request += 1
    }

    private func open() async {
        defer { busy = false }
        do {
            let next = try await load(problem != nil)
            try Task.checkCancellation()
            let focus = MediaPlaybackFocus.shared
            guard focus.owns(owner) else { return }
            if player == nil || source != next || problem != nil {
                if video, let seconds = player?.currentTime().seconds, seconds.isFinite { elapsed = max(0, seconds) * 1000 }
                player?.pause()
                player = AVPlayer(url: next)
                source = next
                if elapsed > 0 { seek(elapsed) }
            }
            problem = nil
            guard let player else { return }
            if video { expanded = true }
            try await focus.start(player, owner: owner)
        } catch is CancellationError {
            pause()
        } catch let error as TeamMessageFailure {
            pause()
            problem = TeamsErrors.key(error.code)
        } catch { failPlayback() }
    }

    private func updatePlayback(_ player: AVPlayer, status: AVPlayer.TimeControlStatus) {
        guard self.player === player, player.timeControlStatus == status else { return }
        playing = status != .paused
        let focus = MediaPlaybackFocus.shared
        // AVKit's built-in play button can resume the same item after an interruption.
        if playing, video, !focus.owns(owner), nativeResume == nil {
            player.pause()
            focus.claim(owner)
            nativeResume = Task {
                defer { nativeResume = nil }
                do { try await focus.start(player, owner: owner) }
                catch { failPlayback() }
            }
        } else if !playing, nativeResume == nil, !busy { focus.release(owner) }
    }

    private func seek(_ value: Double) {
        elapsed = value
        player?.seek(to: CMTime(seconds: value / 1000, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private func failPlayback() {
        pause()
        expanded = false
        problem = "teams_media_play_failed"
    }

    private func pause() {
        nativeResume?.cancel()
        MediaPlaybackFocus.shared.release(owner)
        player?.pause()
        playing = false
    }
}

private struct TeamVideoPresentation: View {
    let player: AVPlayer
    let name: String
    let close: () -> Void
    @State private var fullscreen = false

    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Button { fullscreen = true } label: {
                    Label("teams_media_enter_fullscreen", systemImage: "arrow.up.left.and.arrow.down.right")
                        .labelStyle(.iconOnly).frame(width: 44, height: 44)
                }
                .accessibilityIdentifier("teams.media.fullscreen.enter")
                Spacer()
                Button("common_close", action: close)
            }
            .padding(.horizontal)
            .padding(.top)
            if fullscreen { Color.black } else { video }
        }
        .fullScreenCover(isPresented: $fullscreen) {
            VStack(spacing: 0) {
                HStack {
                    Spacer()
                    Button { fullscreen = false } label: {
                        Label("teams_media_exit_fullscreen", systemImage: "arrow.down.right.and.arrow.up.left")
                            .labelStyle(.iconOnly).frame(width: 44, height: 44)
                    }
                    .accessibilityIdentifier("teams.media.fullscreen.exit")
                }
                .padding(.horizontal)
                video
            }
            .background(.black)
            .preferredColorScheme(.dark)
        }
    }

    private var video: some View {
        VideoPlayer(player: player).accessibilityLabel(Text(verbatim: name))
    }
}

private struct TeamPlaybackObservation: View {
    let player: AVPlayer
    let item: AVPlayerItem
    let update: (Double, Double) -> Void
    @State private var token: Any?

    var body: some View {
        Color.clear
            .onAppear {
                token = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.12, preferredTimescale: 600), queue: .main) { time in
                    MainActor.assumeIsolated { update(time.seconds, item.duration.seconds) }
                }
            }
            .onDisappear {
                if let token { player.removeTimeObserver(token); self.token = nil }
            }
    }
}
