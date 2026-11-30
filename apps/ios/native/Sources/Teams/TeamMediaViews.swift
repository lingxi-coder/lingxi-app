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

struct TeamVoiceButton: View {
    @Environment(\.scenePhase) private var scene
    @Environment(\.theme) private var theme
    let disabled: Bool
    let onBusy: (Bool) -> Void
    let onFile: (TeamChosenFile) -> Void
    @State private var owner: IOSAudioOwner?
    @State private var operation: Task<Void, Never>?
    @State private var handle: String?
    @State private var began: Date?
    @State private var problem: String?

    var body: some View {
        HStack(spacing: 4) {
            if owner != nil {
                Button(action: cancel) { Image(systemName: "xmark") }
                    .buttonStyle(ComposerActionButtonStyle()).accessibilityLabel(Text("common_cancel"))
            }
            if let began {
                TimelineView(.periodic(from: began, by: 1)) { timeline in
                    let seconds = Int(max(0, min(60, timeline.date.timeIntervalSince(began))))
                    Text(verbatim: String(format: "%d:%02d", seconds / 60, seconds % 60)).monospacedDigit().font(.caption)
                }
            }
            Button(action: toggle) {
                Image(systemName: handle == nil ? "mic" : "stop.fill").font(.system(size: 19))
                    .foregroundStyle(handle == nil ? theme.text2 : theme.accent)
            }
            .buttonStyle(ComposerActionButtonStyle())
            .disabled((disabled && owner == nil) || (owner != nil && handle == nil))
            .accessibilityLabel(Text(LocalizedStringKey(handle == nil ? "teams_media_record" : "teams_media_stop")))
            .accessibilityIdentifier("teams.composer.voice-message")
            if let problem { Text(LocalizedStringKey(problem)).font(.caption2).foregroundStyle(.orange) }
        }
        .onDisappear(perform: cancel)
        .onChange(of: scene) { _, phase in if phase == .background { cancel() } }
    }

    private func toggle() {
        if handle != nil { finish(); return }
        guard owner == nil else { return }
        problem = nil
        let selected = IOSAudioOwner.ui(instanceID: "team-voice-\(UUID().uuidString)")
        owner = selected
        onBusy(true)
        operation = Task {
            let result = await perform(.startRecording(sampleRateHz: 16_000, format: "m4a"), owner: selected)
            guard owner == selected else { _ = await IOSAudioService.shared.endOwner(selected); return }
            switch result {
            case let .recordingStarted(id):
                handle = id
                began = Date()
                operation = Task {
                    do { try await Task.sleep(for: .seconds(60)) } catch { return }
                    finish()
                }
            case let .failed(error):
                problem = error.kind == .permissionDenied ? "teams_media_mic_denied" : "teams_media_record_failed"
                cancel()
            default:
                problem = "teams_media_record_failed"
                cancel()
            }
        }
    }

    private func finish() {
        guard let owner, let handle else { return }
        operation?.cancel()
        self.handle = nil
        operation = Task {
            let result = await perform(.stopRecording(handle: handle), owner: owner)
            guard self.owner == owner else { return }
            if case let .recording(data, _) = result,
               let wav = try? await Task.detached(operation: { try Self.wav(data) }).value,
               self.owner == owner, !Task.isCancelled {
                onFile(TeamChosenFile(name: String(localized: "teams_media_voice") + " \(UUID().uuidString.prefix(8)).wav", type: "audio/wav", data: wav))
            } else if self.owner == owner {
                problem = "teams_media_record_failed"
            }
            if self.owner == owner { cancel() }
        }
    }

    private func cancel() {
        guard let owner else { return }
        self.owner = nil
        operation?.cancel()
        operation = nil; handle = nil; began = nil
        onBusy(false)
        Task { _ = await IOSAudioService.shared.endOwner(owner) }
    }

    private func perform(_ operation: IOSAudioOperation, owner: IOSAudioOwner) async -> IOSAudioOperationResult {
        let service = IOSAudioService.shared
        return await service.execute(.init(identity: .init(id: UUID().uuidString.lowercased(), generation: 1, serviceEpoch: service.serviceEpoch),
            owner: owner, initiator: nil, timeoutBudgetMs: 15_000, maxPayloadBytes: 1024 * 1024, operation: operation))
    }

    nonisolated private static func wav(_ data: Data) throws -> Data {
        let input = try TeamFileStore.write(data, name: "recording.m4a")
        defer { TeamFileStore.remove(input) }
        let file = try AVAudioFile(forReading: input, commonFormat: .pcmFormatInt16, interleaved: true)
        let format = file.processingFormat
        guard format.sampleRate == 16_000, format.channelCount == 1, file.length > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(min(960_000, file.length))) else {
            throw TeamMessageFailure(code: "ATTACHMENT_UNREADABLE")
        }
        try file.read(into: buffer)
        guard let samples = buffer.int16ChannelData?.pointee, buffer.frameLength > 0 else { throw TeamMessageFailure(code: "ATTACHMENT_EMPTY") }
        let count = Int(buffer.frameLength) * 2
        var wav = Data()
        func u32(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        func u16(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        wav.append(contentsOf: "RIFF".utf8); u32(UInt32(count + 36)); wav.append(contentsOf: "WAVEfmt ".utf8)
        u32(16); u16(1); u16(1); u32(16_000); u32(32_000); u16(2); u16(16)
        wav.append(contentsOf: "data".utf8); u32(UInt32(count)); wav.append(Data(bytes: samples, count: count))
        return wav
    }
}

struct TeamAudioControls: View {
    let player: AVPlayer
    @State private var observer: Any?
    @State private var elapsed = 0.0
    @State private var duration = 0.0
    @State private var playing = false

    var body: some View {
        HStack(spacing: 8) {
            Button {
                if playing { player.pause() }
                else {
                    if duration > 0, elapsed >= duration - 0.1 { player.seek(to: .zero) }
                    player.play()
                }
                playing.toggle()
            } label: {
                Image(systemName: playing ? "pause.circle.fill" : "play.circle.fill").font(.title2).frame(minWidth: 44, minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(LocalizedStringKey(playing ? "teams_media_pause" : "teams_media_play")))
            Slider(value: Binding(get: { elapsed }, set: { time in
                elapsed = time
                player.seek(to: CMTime(seconds: time, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            }), in: 0...max(0.01, duration))
            .accessibilityLabel(Text("teams_media_progress"))
        }
        .frame(maxWidth: 240)
        .onAppear {
            observer = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.15, preferredTimescale: 600), queue: .main) { time in
                MainActor.assumeIsolated {
                    duration = player.currentItem?.duration.seconds.finiteOrZero ?? 0
                    elapsed = min(duration, time.seconds.finiteOrZero)
                    playing = player.rate > 0
                }
            }
        }
        .onDisappear {
            player.pause()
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
                    } else { TeamAudioControls(player: player) }
                }
                .onReceive(item.publisher(for: \.status).receive(on: DispatchQueue.main)) { status in
                    if status == .failed { failed = true; expanded = false }
                }
            }
        }
        .onAppear { player = AVPlayer(url: url) }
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
        .onAppear { url = try? TeamFileStore.write(data, name: "voice.wav") }
        .onDisappear { if let url { TeamFileStore.remove(url) }; url = nil }
    }
}

struct TeamReceivedMedia: View {
    let file: TeamMessageAttachment
    let model: TeamMessagingModel
    let onRevoke: (() -> Void)?
    @State private var request = 0
    @State private var url: URL?
    @State private var loading = false
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let url {
                TeamMediaPlayback(url: url, video: file.mime == "video/mp4")
            } else {
                Button { request += 1 } label: {
                    HStack(spacing: 8) {
                        if loading { ProgressView() }
                        else { Image(systemName: file.mime == "video/mp4" ? "play.circle" : "waveform").font(.title3) }
                        Text(file.name).font(.footnote.weight(.semibold)).lineLimit(2)
                    }
                    .padding(8)
                    .frame(minHeight: 44)
                    .frame(maxWidth: 320, maxHeight: 180)
                    .background(.quaternary, in: .rect(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .accessibilityLabel(Text("teams_file_open \(file.name)"))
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
                try Task.checkCancellation()
                url = try TeamFileStore.write(data, name: file.name)
            } catch where Task.isCancelled {
            } catch {
                problem = (error as? TeamMessageFailure)?.code ?? "ATTACHMENT_UNREADABLE"
            }
        }
        .onDisappear { if let url { TeamFileStore.remove(url) }; url = nil }
    }
}
