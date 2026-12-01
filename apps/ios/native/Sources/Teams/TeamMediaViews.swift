import AVKit
import Combine
import CoreTransferable
import ImageIO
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
                return try await read(url, name: outputName)
            }
            let destination = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
            defer { try? FileManager.default.removeItem(at: destination) }
            guard let exporter = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset640x480) else {
                throw TeamMessageFailure(code: "ATTACHMENT_TYPE")
            }
            exporter.shouldOptimizeForNetworkUse = true
            try await exporter.export(to: destination, as: .mp4)
            return try await read(destination, name: outputName)
        } catch {
            return TeamChosenFile(name: name, type: "video/mp4", data: Data(), error: (error as? TeamMessageFailure)?.code ?? "ATTACHMENT_UNREADABLE")
        }
    }

    nonisolated static func frame(_ url: URL) async -> CGImage? {
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 320, height: 320)
        return try? await generator.image(at: .zero).image
    }

    nonisolated private static func poster(_ url: URL) async -> String? {
        guard let frame = await frame(url) else { return nil }
        for quality in [0.78, 0.55, 0.35] {
            let data = NSMutableData()
            guard let writer = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
            CGImageDestinationAddImage(writer, frame, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            if CGImageDestinationFinalize(writer), data.length <= 24 * 1024 { return data.base64EncodedString() }
        }
        return nil
    }

    nonisolated private static func read(_ url: URL, name: String) async throws -> TeamChosenFile {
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
        return TeamChosenFile(name: name, type: "video/mp4", data: data, poster: await poster(url))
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
    private static let sampleRate: UInt32 = 16_000
    private let device = IOSRealtimeAudioDevice()

    func record(onStart: () -> Void) async throws -> Data {
        await MediaPlaybackFocus.shared.yieldToRecording()
        try Task.checkCancellation()
        let invalidations = await VoiceAudioSessionCoordinator.shared.invalidationEvents()
        do {
            let frames = try await device.startTimestamped(
                inputSampleRateHz: Self.sampleRate, audioSessionPurpose: .recognition
            )
            try Task.checkCancellation()
            onStart()
            let deadline = Task {
                do { try await Task.sleep(for: .seconds(Self.durationLimit)) }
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

            let maximumBytes = Int(Self.sampleRate) * Self.durationLimit * 2
            var pcm = Data()
            for try await frame in frames {
                try Task.checkCancellation()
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
    @Environment(\.scenePhase) private var scene
    @Environment(\.theme) private var theme
    let disabled: Bool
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
            if let began {
                TimelineView(.periodic(from: began, by: 1)) { timeline in
                    let seconds = Int(max(0, min(Double(TeamVoiceCapture.durationLimit), timeline.date.timeIntervalSince(began))))
                    Text(verbatim: String(format: "%d:%02d", seconds / 60, seconds % 60)).monospacedDigit().font(.caption)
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
        .onDisappear(perform: cancel)
        .onChange(of: scene) { _, phase in if phase == .background { cancel() } }
    }

    private func toggle() {
        if let capture, began != nil {
            began = nil
            Task { await capture.stop() }
            return
        }
        guard capture == nil else { return }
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
                let wav = try await selected.record { began = Date() }
                guard capture === selected, !Task.isCancelled else { return }
                onFile(TeamChosenFile(name: String(localized: "teams_media_voice") + " \(UUID().uuidString.prefix(8)).wav", type: "audio/wav", data: wav))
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
