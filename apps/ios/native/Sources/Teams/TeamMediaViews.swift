import AVKit
import Combine
import CoreTransferable
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

enum TeamVideo {
    static let captureSeconds: TimeInterval = 15

    nonisolated static func chosen(_ url: URL, name: String, knownSize: Int? = nil) async -> TeamChosenFile {
        let outputName = (name as NSString).deletingPathExtension + ".mp4"
        let size = knownSize ?? (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        if size > TeamAttachments.fileBytes { return TeamChosenFile(name: name, type: "video/mp4", data: Data(), error: "ATTACHMENT_TOO_LARGE", sourceSize: size) }
        let asset = AVURLAsset(url: url)
        do {
            let tracks = try await asset.loadTracks(withMediaType: .video)
            guard let video = tracks.first else { throw TeamMessageFailure(code: "ATTACHMENT_TYPE") }
            let formats = try await video.load(.formatDescriptions)
            let audioTracks = try await asset.loadTracks(withMediaType: .audio)
            var aac = true
            for track in audioTracks {
                let descriptions = try await track.load(.formatDescriptions)
                aac = aac && descriptions.allSatisfy { CMFormatDescriptionGetMediaSubType($0) == kAudioFormatMPEG4AAC }
            }
            if url.pathExtension.lowercased() == "mp4", aac, !formats.isEmpty,
               formats.allSatisfy({ CMFormatDescriptionGetMediaSubType($0) == kCMVideoCodecType_H264 }) {
                return try read(url, name: outputName)
            }
            let destination = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
            defer { try? FileManager.default.removeItem(at: destination) }
            guard let exporter = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset640x480) else {
                throw TeamMessageFailure(code: "ATTACHMENT_TYPE")
            }
            exporter.shouldOptimizeForNetworkUse = true
            try await exporter.export(to: destination, as: .mp4)
            return try read(destination, name: outputName)
        } catch {
            return TeamChosenFile(name: name, type: "video/mp4", data: Data(), error: (error as? TeamMessageFailure)?.code ?? "ATTACHMENT_UNREADABLE")
        }
    }

    nonisolated private static func read(_ url: URL, name: String) throws -> TeamChosenFile {
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize
        if let size, size > TeamAttachments.fileBytes {
            return TeamChosenFile(name: name, type: "video/mp4", data: Data(), error: "ATTACHMENT_TOO_LARGE", sourceSize: size)
        }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let data = try file.read(upToCount: TeamAttachments.fileBytes + 1) ?? Data()
        if data.count > TeamAttachments.fileBytes {
            return TeamChosenFile(name: name, type: "video/mp4", data: Data(), error: "ATTACHMENT_TOO_LARGE", sourceSize: data.count)
        }
        return TeamChosenFile(name: name, type: "video/mp4", data: data)
    }
}

struct TeamPickedVideo: Transferable {
    let url: URL?
    let name: String
    let size: Int

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { input in
            let source = input.file
            let size = try source.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            let name = source.lastPathComponent
            if size > TeamAttachments.fileBytes { return Self(url: nil, name: name, size: size) }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(source.pathExtension)
            try FileManager.default.copyItem(at: source, to: url)
            return Self(url: url, name: name, size: size)
        }
    }

    func chosen() async -> TeamChosenFile {
        guard let url else { return TeamChosenFile(name: name, type: "video/mp4", data: Data(), error: "ATTACHMENT_TOO_LARGE", sourceSize: size) }
        defer { try? FileManager.default.removeItem(at: url) }
        return await TeamVideo.chosen(url, name: name, knownSize: size)
    }
}

struct TeamVideoCamera: UIViewControllerRepresentable {
    let finish: (URL?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(finish: finish) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.mediaTypes = [UTType.movie.identifier]
        picker.cameraCaptureMode = .video
        picker.videoMaximumDuration = TeamVideo.captureSeconds
        picker.videoQuality = .typeMedium
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let finish: (URL?) -> Void
        init(finish: @escaping (URL?) -> Void) { self.finish = finish }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { finish(nil) }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            guard let source = info[.mediaURL] as? URL else { finish(nil); return }
            let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(source.pathExtension)
            do { try FileManager.default.moveItem(at: source, to: copy); finish(copy) }
            catch { finish(nil) }
        }
    }
}

@MainActor
final class TeamVoiceCapture {
    static let durationLimit = 60
    let inputMeter = VoiceInputMeter()
    private static let sampleRate: UInt32 = 16_000
    private let device = IOSRealtimeAudioDevice()

    func record(limitSeconds: Int = 60, onStart: () -> Void) async throws -> Data {
        try Task.checkCancellation()
        guard await VoicePreviewPlayback.shared.stop() else { throw AudioServiceFailure.busy }
        try Task.checkCancellation()
        let claim = try VoiceInteractionOwnership.shared.acquireMedia()
        defer { VoiceInteractionOwnership.shared.releaseMedia(claim) }
        let invalidations = await VoiceAudioSessionCoordinator.shared.invalidationEvents()
        try Task.checkCancellation()
        do {
            let frames = try await device.startTimestamped(
                inputSampleRateHz: Self.sampleRate, audioSessionPurpose: .recognition
            )
            try Task.checkCancellation()
            onStart()
            let deadline = Task {
                do { try await Task.sleep(for: .seconds(limitSeconds)) }
                catch { return }
                await stop()
            }
            let interruption = Task {
                for await event in invalidations where await device.owns(event) {
                    await stop()
                    return true
                }
                return false
            }
            defer { deadline.cancel(); interruption.cancel() }

            let maximumBytes = Int(Self.sampleRate) * limitSeconds * 2
            var pcm = Data()
            for try await frame in frames {
                try Task.checkCancellation()
                inputMeter.append(pcm16LE: frame.pcm16le)
                pcm.append(contentsOf: frame.pcm16le.prefix(maximumBytes - pcm.count))
                if pcm.count == maximumBytes { break }
            }
            let closed = await device.stop()
            interruption.cancel()
            let wasInterrupted = await interruption.value
            try Task.checkCancellation()
            guard closed, !wasInterrupted else { throw AudioServiceFailure.unavailable }
            return try IOSPcmPlayback.wave(pcm: pcm, sampleRateHz: Self.sampleRate, maximumBytes: UInt64(maximumBytes))
        } catch {
            await stop()
            throw error
        }
    }

    func stop() async { await device.stop() }
}

struct TeamVoiceButton: View {
    @Environment(\.mainSectionIsActive) private var sectionActive
    @Environment(\.scenePhase) private var scene
    @Environment(\.theme) private var theme
    let disabled: Bool
    var limitSeconds = TeamVoiceCapture.durationLimit
    let onBusy: (Bool) -> Void
    let onFile: (TeamChosenFile) -> Void
    @State private var capture: TeamVoiceCapture?
    @State private var operation: Task<Void, Never>?
    @State private var began: Date?
    @State private var problem: String?

    var body: some View {
        HStack(spacing: 4) {
            if capture != nil {
                Button(action: cancel) { Image(systemName: "xmark") }
                    .buttonStyle(ComposerActionButtonStyle()).accessibilityLabel(Text("common_cancel"))
            }
            if let capture {
                VStack(spacing: 0) {
                    VoiceInputWaveform(meter: capture.inputMeter).frame(width: 56)
                    if let began {
                        TimelineView(.periodic(from: began, by: 1)) { timeline in
                            let seconds = Int(max(0, min(Double(limitSeconds), timeline.date.timeIntervalSince(began))))
                            Text(verbatim: String(format: "%d:%02d", seconds / 60, seconds % 60)).monospacedDigit().font(.caption)
                        }
                    }
                }
            }
            Button(action: toggle) {
                Image(systemName: began == nil ? "mic" : "stop.fill").font(.system(size: 19))
                    .foregroundStyle(began == nil ? theme.text2 : theme.accent)
            }
            .buttonStyle(ComposerActionButtonStyle())
            .disabled(began == nil && (disabled || capture != nil))
            .accessibilityLabel(Text(LocalizedStringKey(began == nil ? "teams_media_record" : "teams_media_stop")))
            .accessibilityIdentifier("teams.composer.voice-message")
            if let problem { Text(LocalizedStringKey(problem)).font(.caption2).foregroundStyle(.orange) }
        }
        .onMainSectionHidden(perform: cancel)
        .onDisappear(perform: cancel)
        .onChange(of: scene) { _, phase in if phase == .background { cancel() } }
    }

    private func toggle() {
        if let capture, began != nil {
            began = nil
            Task { await capture.stop() }
            return
        }
        guard sectionActive, capture == nil else { return }
        problem = nil
        let selected = TeamVoiceCapture()
        capture = selected
        onBusy(true)
        operation = Task {
            defer {
                if capture === selected {
                    capture = nil
                    operation = nil
                    began = nil
                    onBusy(false)
                }
            }
            do {
                let wav = try await selected.record(limitSeconds: limitSeconds) { if capture === selected { began = Date() } }
                guard capture === selected, !Task.isCancelled else { return }
                onFile(TeamChosenFile(name: String(localized: "teams_media_voice") + " \(UUID().uuidString.prefix(8)).wav", type: "audio/wav", data: wav, voiceMessage: true))
            } catch AudioServiceFailure.busy {
                if capture === selected { problem = "voice_session_busy_retry" }
            } catch AudioServiceFailure.permissionDenied {
                if capture === selected { problem = "teams_media_mic_denied" }
            } catch {
                if capture === selected, !Task.isCancelled { problem = "teams_media_record_failed" }
            }
        }
    }

    private func cancel() {
        guard let capture else { return }
        self.capture = nil
        operation?.cancel()
        operation = nil
        began = nil
        onBusy(false)
        Task { await capture.stop() }
    }
}

struct TeamAudioControls: View {
    @Environment(\.scenePhase) private var scene
    let player: AVPlayer
    var authorizeReplay: (@MainActor () async -> Bool)? = nil
    @State private var checking = false
    @State private var observer: Any?
    @State private var elapsed = 0.0
    @State private var duration = 0.0
    @State private var playing = false

    @State private var claim: UUID?
    @State private var blocked = false
    var startOnAppear = false

    private func releasePlayback() {
        if let claim {
            VoiceInteractionOwnership.shared.releaseMedia(claim)
            self.claim = nil
        }
        playing = false
    }

    private func play() {
        if claim == nil { claim = try? VoiceInteractionOwnership.shared.acquireMedia() }
        blocked = claim == nil
        guard !blocked else { return }
        if duration > 0, elapsed >= duration - 0.1 { player.seek(to: .zero) }
        player.play()
        playing = true
    }

    var body: some View {
        HStack(spacing: 8) {
            Button {
                if player.rate > 0 || playing {
                    player.pause()
                    releasePlayback()
                } else if authorizeReplay != nil {
                    checking = true
                } else {
                    play()
                }
            } label: {
                Image(systemName: playing ? "pause.circle.fill" : "play.circle.fill").font(.title2).frame(minWidth: 44, minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(LocalizedStringKey(playing ? "teams_media_pause" : "teams_media_play")))
            .disabled(checking)
            .task(id: checking) {
                guard checking, let authorizeReplay, scene == .active else { return }
                let authorized = await authorizeReplay()
                guard !Task.isCancelled, checking else { return }
                checking = false
                if authorized && scene == .active { play() }
            }
            .onChange(of: scene) { _, phase in
                if phase != .active { checking = false; player.pause(); releasePlayback() }
            }
            if blocked { Text("voice_session_busy_retry").font(.caption) }
            Slider(value: Binding(get: { elapsed }, set: { time in
                elapsed = time
                player.seek(to: CMTime(seconds: time, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            }), in: 0...max(0.01, duration))
            .accessibilityLabel(Text("teams_media_progress"))
        }
        .frame(maxWidth: 240)
        .onAppear {
            if startOnAppear && scene == .active { play() }
            observer = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.15, preferredTimescale: 600), queue: .main) { time in
                MainActor.assumeIsolated {
                    duration = player.currentItem?.duration.seconds.finiteOrZero ?? 0
                    elapsed = min(duration, time.seconds.finiteOrZero)
                }
            }
        }
        .onReceive(player.publisher(for: \.timeControlStatus).receive(on: DispatchQueue.main)) { status in
            if status == .paused && player.timeControlStatus == .paused { releasePlayback() }
        }
        .onDisappear {
            player.pause()
            releasePlayback()
            if let observer { player.removeTimeObserver(observer); self.observer = nil }
        }
    }
}

private extension Double {
    var finiteOrZero: Double { isFinite ? self : 0 }
}

struct TeamMediaPlayback: View {
    @Environment(\.scenePhase) private var scene
    let url: URL
    let video: Bool
    var authorizeReplay: (@MainActor () async -> Bool)? = nil
    @State private var firstOpen = true
    @State private var startAudio = false
    @State private var player: AVPlayer?
    @State private var expanded = false
    @State private var failed = false

    var body: some View {
        Group {
            if failed {
                Text("teams_media_play_failed").font(.caption).foregroundStyle(.secondary)
            } else if let player, let item = player.currentItem {
                Group {
                    if video {
                        VStack(alignment: .trailing, spacing: 0) {
                            if !expanded {
                                VideoPlayer(player: player)
                                    .aspectRatio(16.0 / 9, contentMode: .fit)
                                    .frame(maxWidth: 320, maxHeight: 180)
                                    .clipShape(.rect(cornerRadius: 10))
                            }
                            Button { player.pause(); expanded = true } label: {
                                Image(systemName: "arrow.up.left.and.arrow.down.right").frame(minWidth: 44, minHeight: 44)
                            }
                            .accessibilityLabel(Text("common_open"))
                        }
                        .sheet(isPresented: $expanded) {
                            VStack {
                                HStack { Spacer(); Button("common_close") { player.pause(); expanded = false }.padding() }
                                VideoPlayer(player: player)
                            }
                            .onDisappear { player.pause() }
                        }
                    } else { TeamAudioControls(player: player, authorizeReplay: authorizeReplay, startOnAppear: startAudio) }
                }
                .onReceive(item.publisher(for: \.status).receive(on: DispatchQueue.main)) { status in
                    if status == .failed { failed = true; expanded = false }
                }
            }
        }
        .inboxReadCovered(expanded)
        .onAppear {
            let opened = AVPlayer(url: url)
            player = opened
            // This file was just fetched by an explicit tap and verified by the model.
            startAudio = firstOpen && authorizeReplay != nil && scene == .active && !video
            if firstOpen && authorizeReplay != nil && scene == .active && video { opened.play() }
            firstOpen = false
        }
        .onDisappear { player?.pause(); player = nil }
        .onChange(of: scene) { _, phase in if phase != .active { player?.pause() } }
    }
}

struct TeamDraftVoicePreview: View {
    let data: Data
    @State private var url: URL?

    var body: some View {
        Group {
            if let url { TeamMediaPlayback(url: url, video: false) }
        }
        .task {
            guard let preview = try? await TeamFileStore.write(data, name: "voice.wav") else { return }
            if Task.isCancelled { TeamFileStore.remove(preview); return }
            url = preview
        }
        .onDisappear { if let url { TeamFileStore.remove(url) }; url = nil }
    }
}

struct TeamReceivedMedia: View {
    @Environment(\.scenePhase) private var scene
    let file: TeamMessageAttachment
    let model: TeamMessagingModel
    let onRevoke: (() -> Void)?
    var voiceMessageId: String? = nil
    @State private var request = 0
    @State private var url: URL?
    @State private var loading = false
    @State private var problem: String?

    private func discard() {
        request = 0
        if let url { TeamFileStore.remove(url) }
        url = nil
    }

    private var authorizeReplay: (@MainActor () async -> Bool)? {
        guard let voiceMessageId else { return nil }
        return {
            do {
                try await model.authorizeVoicePlayback(file, messageId: voiceMessageId)
                return !Task.isCancelled
            } catch {
                if !Task.isCancelled {
                    problem = (error as? TeamMessageFailure)?.code ?? "ATTACHMENT_UNREADABLE"
                    discard()
                }
                return false
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let url {
                TeamMediaPlayback(url: url, video: file.mime == "video/mp4", authorizeReplay: authorizeReplay)
            } else {
                Button { request += 1 } label: {
                    HStack(spacing: 8) {
                        if loading { ProgressView() }
                        else { Image(systemName: file.mime == "video/mp4" ? "play.circle" : "waveform").font(.title3) }
                        Group {
                            if voiceMessageId != nil { Text("teams_bot_voice_reply") }
                            else { Text(file.name) }
                        }.font(.footnote.weight(.semibold)).lineLimit(2)
                    }
                    .padding(8)
                    .frame(minHeight: 44)
                    .frame(maxWidth: 320, maxHeight: 180)
                    .background(.quaternary, in: .rect(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .accessibilityLabel(voiceMessageId == nil ? Text("teams_file_open \(file.name)") : Text("teams_bot_voice_reply"))
            }
            Text(verbatim: TeamAttachments.size(file.byteLength)).font(.caption2).foregroundStyle(.secondary)
            if let problem { Text(LocalizedStringKey(TeamsErrors.key(problem))).font(.caption2).foregroundStyle(.orange) }
        }
        .contextMenu {
            if let onRevoke { Button("teams_file_take_back", systemImage: "arrow.uturn.backward", role: .destructive, action: onRevoke) }
        }
        .task(id: request) {
            guard request > 0, url == nil else { return }
            loading = true; problem = nil
            defer { loading = false }
            do {
                let data = try await model.download(file)
                let preview = try await TeamFileStore.write(data, name: file.name)
                if Task.isCancelled { TeamFileStore.remove(preview); return }
                url = preview
            } catch where Task.isCancelled {
            } catch {
                problem = (error as? TeamMessageFailure)?.code ?? "ATTACHMENT_UNREADABLE"
            }
        }
        .onChange(of: scene) { _, phase in if voiceMessageId != nil && phase != .active { discard() } }
        .onDisappear { discard() }
    }
}
