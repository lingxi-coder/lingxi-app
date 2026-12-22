import AVFoundation
import CoreTransferable
import ImageIO
import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

// Files in a Team message (M3-4): choosing them, the unsent files above the message box, and the files of a
// message in the stream. The rules are in `TeamAttachments`; the uploads belong to `TeamsWorkspace`.

// MARK: - Reading what was chosen

/// Reads chosen documents and pictures into memory, off the main actor. Nothing is written to disk.
enum TeamFileReader {
    /// What the document picker offers. A file of another kind that gets through is refused with the reason.
    static let documentTypes: [UTType] = [.png, .jpeg, .pdf, .plainText, .commaSeparatedText, .log] + ["md", "markdown"].compactMap { UTType(filenameExtension: $0) }

    nonisolated static func documents(_ urls: [URL], media: Bool, draft: [Int]) async -> [TeamChosenFile] {
        var prepared = TeamAttachments.Preparation(draft: draft)
        for url in urls {
            guard !Task.isCancelled else { break }
            let name = url.lastPathComponent
            if prepared.full {
                prepared.append(.init(name: name, type: "", data: Data(), error: "ATTACHMENT_COUNT"))
                continue
            }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? ""
            if media && (type.hasPrefix("video/") || ["mov", "mp4"].contains(url.pathExtension.lowercased())) {
                prepared.append(await TeamVideo.chosen(url, name: name))
                continue
            }
            if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size > TeamAttachments.fileBytes {
                prepared.append(.init(name: name, type: type, data: Data(), error: "ATTACHMENT_TOO_LARGE", sourceSize: size))
                continue
            }
            do {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                let data = try handle.read(upToCount: TeamAttachments.fileBytes + 1) ?? Data()
                prepared.append(.init(name: name, type: type, data: data, sourceSize: data.count))
            } catch {
                prepared.append(.init(name: name, type: type, data: Data(), error: "ATTACHMENT_UNREADABLE"))
            }
        }
        return prepared.files
    }

    /// Keep the original PNG or JPEG when it fits, or make a smaller JPEG for the draft.
    nonisolated static func pictures(_ items: [PhotosPickerItem], draft: [Int], now: Date = Date()) async -> [TeamChosenFile] {
        let stamp = now.formatted(.iso8601.year().month().day().dateSeparator(.dash)) + " " + now.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits).second(.twoDigits)).replacingOccurrences(of: ":", with: ".")
        var prepared = TeamAttachments.Preparation(draft: draft)
        for (index, item) in items.enumerated() {
            guard !Task.isCancelled else { break }
            let base = "Photo \(stamp)" + (items.count > 1 ? " \(index + 1)" : "")
            if prepared.full {
                prepared.append(.init(name: base + ".jpg", type: "image/jpeg", data: Data(), error: "ATTACHMENT_COUNT"))
            } else if let picture = try? await item.loadTransferable(type: TeamPickedPicture.self) {
                prepared.append(picture.chosen(name: base))
            } else {
                prepared.append(.init(name: base + ".jpg", type: "image/jpeg", data: Data(), error: "ATTACHMENT_UNREADABLE"))
            }
        }
        return prepared.files
    }

    nonisolated static func videos(_ items: [PhotosPickerItem], draft: [Int]) async -> [TeamChosenFile] {
        var prepared = TeamAttachments.Preparation(draft: draft)
        for (index, item) in items.enumerated() {
            guard !Task.isCancelled else { break }
            let name = "Video \(index + 1).mp4"
            if prepared.full {
                prepared.append(.init(name: name, type: "video/mp4", data: Data(), error: "ATTACHMENT_COUNT"))
            } else if let picked = try? await item.loadTransferable(type: TeamPickedVideo.self) {
                prepared.append(await picked.chosen())
            } else {
                prepared.append(.init(name: name, type: "video/mp4", data: Data(), error: "ATTACHMENT_UNREADABLE"))
            }
        }
        return prepared.files
    }
}

private struct TeamPickedPicture: Transferable {
    let type: String
    let data: Data
    var error: String? = nil

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { file in
            // The picker owns the URL. Finish reading or downsampling before the import completes.
            try Task.checkCancellation()
            let url = file.file
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
            if (size ?? 0) <= TeamAttachments.fileBytes {
                let source = try FileHandle(forReadingFrom: url)
                defer { try? source.close() }
                if let head = try source.read(upToCount: 8), let type = TeamAttachments.pictureType(head) {
                    try source.seek(toOffset: 0)
                    let data = try source.read(upToCount: TeamAttachments.fileBytes + 1) ?? Data()
                    if data.count <= TeamAttachments.fileBytes { return Self(type: type, data: data) }
                }
            }
            try Task.checkCancellation()
            if let jpeg = TeamPictures.jpeg(url, side: 4096) { return Self(type: "image/jpeg", data: jpeg) }
            return Self(type: "image/jpeg", data: Data(), error: "ATTACHMENT_TYPE")
        }
    }

    func chosen(name: String) -> TeamChosenFile {
        TeamChosenFile(name: name + (type == "image/png" ? ".png" : ".jpg"), type: type, data: data, error: error)
    }
}

/// Picture work with ImageIO, which never holds a whole large photo decoded.
enum TeamPictures {
    /// The picture no larger than `side` pixels a side, upright.
    static func small(_ data: Data, side: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return small(source, side: side)
    }

    private static func small(_ source: CGImageSource, side: Int) -> CGImage? {
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary)
    }

    static func jpeg(_ url: URL, side: Int) -> Data? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = small(source, side: side) else { return nil }
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? out as Data : nil
    }
}

/// A file being looked at is written under the app's temporary directory for the preview and deleted when the
/// preview closes; whatever is left there is deleted when Teams starts or the account changes.
enum TeamFileStore {
    private static var root: URL { FileManager.default.temporaryDirectory.appendingPathComponent("TeamFiles", isDirectory: true) }

    nonisolated static func write(_ data: Data, name: String) async throws -> URL {
        try Task.checkCancellation()
        let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let url = directory.appendingPathComponent(TeamAttachments.name(name))
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            try Task.checkCancellation()
            return url
        } catch {
            remove(url)
            throw error
        }
    }

    static func remove(_ url: URL) { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    static func purge() { try? FileManager.default.removeItem(at: root) }
}

// MARK: - The unsent files above the message box

/// The "add files" button of the message box: pictures from the photo library or documents from Files.
struct TeamAttachButton: View {
    @Environment(\.scenePhase) private var scene
    let disabled: Bool
    let canAttach: Bool
    let draftSizes: [Int]
    @Binding var preparing: Bool
    var media = false
    var onDictate: (() -> Void)? = nil
    let onChosen: (([TeamChosenFile]) -> Void)?
    let onMention: (() -> Void)?
    let onFormat: (TeamTextStyle) -> Void
    var onAddData: (() -> Void)?
    var onAddVisualization: (() -> Void)?

    @State private var showPhotos = false
    @State private var showDocuments = false
    @State private var showVideos = false
    @State private var camera = false
    @State private var cameraProblem = false
    @State private var cameraPermission: Task<Void, Never>?
    @State private var videos: [PhotosPickerItem] = []
    @State private var readingTask: Task<Void, Never>?
    @State private var photos: [PhotosPickerItem] = []

    var body: some View {
        Menu {
            if onChosen != nil {
                Button("teams_file_add_photos", systemImage: "photo.on.rectangle") { showPhotos = true }
                    .disabled(!canAttach || preparing)
                if media {
                    Button("teams_media_add_video", systemImage: "play.rectangle") { showVideos = true }.disabled(!canAttach || preparing)
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button("teams_media_shoot", systemImage: "video") { requestCamera() }.disabled(!canAttach || preparing)
                    }
                }
                Button("teams_file_add_documents", systemImage: "folder") { showDocuments = true }
                    .disabled(!canAttach || preparing)
            }
            if let onDictate { Button("composer_record", systemImage: "mic", action: onDictate) }
            if let onMention {
                Button("teams_composer_mention", systemImage: "at", action: onMention)
                    .accessibilityIdentifier("teams.composer.ask")
            }
            if let onAddData { Button("teams_dataset_title", systemImage: "cylinder", action: onAddData) }
            if let onAddVisualization { Button("teams_visualization_add", systemImage: "chart.bar", action: onAddVisualization) }
            Menu("teams_composer_format", systemImage: "textformat") {
                ForEach(TeamTextStyle.allCases, id: \.rawValue) { style in
                    Button(LocalizedStringKey(style.title), systemImage: style.symbol) { onFormat(style) }
                }
            }
            .menuOrder(.fixed)
        } label: {
            Group {
                if preparing { ProgressView() } else { Image(systemName: "plus").font(.title3.weight(.medium)) }
            }
            .minimumHitTarget()
        }
        .menuOrder(.fixed)
        .disabled(disabled)
        .accessibilityLabel(Text("teams_composer_add"))
        .accessibilityIdentifier("teams.composer.attach")
        .photosPicker(isPresented: $showPhotos, selection: $photos, maxSelectionCount: TeamAttachments.messageFiles,
                      matching: .images, preferredItemEncoding: .current)
        .onChange(of: photos) { _, items in
            guard !items.isEmpty else { return }
            photos = []
            let sizes = draftSizes
            read { await TeamFileReader.pictures(items, draft: sizes) }
        }
        .photosPicker(isPresented: $showVideos, selection: $videos, maxSelectionCount: TeamAttachments.messageFiles, matching: .videos)
        .onChange(of: videos) { _, items in
            guard !items.isEmpty else { return }
            videos = []
            let sizes = draftSizes
            read { await TeamFileReader.videos(items, draft: sizes) }
        }
        .fullScreenCover(isPresented: $camera) {
            TeamVideoCamera { url in
                camera = false
                if let url {
                    read {
                        defer { try? FileManager.default.removeItem(at: url) }
                        return [await TeamVideo.chosen(url, name: String(localized: "teams_media_shoot") + " \(UUID().uuidString.prefix(8)).mp4")]
                    }
                }
            }.ignoresSafeArea()
        }
        .inboxReadCovered(showPhotos || showVideos || showDocuments || camera || cameraProblem)
        .alert("teams_media_camera_denied", isPresented: $cameraProblem) { Button("common_close", role: .cancel) {} }
        .onChange(of: scene) { _, phase in
            if phase == .background {
                cameraPermission?.cancel()
                camera = false
            }
        }
        .onDisappear {
            readingTask?.cancel()
            cameraPermission?.cancel()
            preparing = false
        }
        .fileImporter(isPresented: $showDocuments, allowedContentTypes: TeamFileReader.documentTypes + (media ? [.mpeg4Movie, .quickTimeMovie, .wav] : []), allowsMultipleSelection: true) { result in
            guard case let .success(urls) = result, !urls.isEmpty else { return }
            let allowMedia = media, sizes = draftSizes
            read { await TeamFileReader.documents(urls, media: allowMedia, draft: sizes) }
        }
    }

    private func requestCamera() {
        cameraPermission?.cancel()
        cameraPermission = Task {
            guard UIImagePickerController.isSourceTypeAvailable(.camera) else { return }
            let allowed = await AVCaptureDevice.requestAccess(for: .video)
            guard !Task.isCancelled else { return }
            if allowed {
                _ = await AVAudioApplication.requestRecordPermission()
                if !Task.isCancelled { camera = true }
            } else { cameraProblem = true }
        }
    }

    private func read(_ load: @escaping @Sendable () async -> [TeamChosenFile]) {
        guard !preparing else { return }
        preparing = true
        readingTask = Task {
            let files = await load()
            guard !Task.isCancelled else { return }
            onChosen?(files)
            preparing = false
        }
    }
}

/// The files of the unsent message, each with where its upload stands and a button to take it out, and under
/// them the chosen files that were not taken, each with the reason.
struct TeamDraftFilesView: View {
    @ScaledMetric(relativeTo: .footnote) private var iconWidth: CGFloat = 20
    let files: [TeamDraftFile]
    let refusals: [TeamFileRefusal]
    let onRemove: (String) -> Void
    let onRetry: (String) -> Void
    let onDismissRefusals: () -> Void

    var body: some View {
        if !files.isEmpty || !refusals.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(files) { file in
                    row(file)
                    if let voice = file.voicePreview { TeamDraftVoicePreview(data: voice) }
                }
                if !refusals.isEmpty {
                    HStack(alignment: .top, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(refusals) { refusal in
                                Text("\(Text(verbatim: refusal.name + ": ").fontWeight(.semibold))\(Text(LocalizedStringKey(TeamsErrors.key(refusal.code))))").font(.caption)
                                if let size = refusal.byteLength, let limit = sizeLimit(refusal.code) {
                                    Text(verbatim: "\(TeamAttachments.size(size)) / \(TeamAttachments.size(limit))").font(.caption)
                                }
                            }
                        }
                        .foregroundStyle(.orange)
                        Spacer(minLength: 8)
                        Button(action: onDismissRefusals) {
                            // The strip stays as small as it was; the hit area of the button is 44 x 44 and overlaps the strip's free space (U6).
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                                .minimumHitTarget()
                                .padding(.horizontal, -14).padding(.vertical, -14)
                        }
                        .accessibilityLabel(Text("common_close"))
                    }
                    .accessibilityIdentifier("teams.composer.files.refused")
                }
            }
            .accessibilityIdentifier("teams.composer.files")
        }
    }

    private func sizeLimit(_ code: String) -> Int? {
        switch code {
        case "ATTACHMENT_TOO_LARGE": TeamAttachments.fileBytes
        case "ATTACHMENT_TOTAL": TeamAttachments.messageBytes
        default: nil
        }
    }

    private func row(_ file: TeamDraftFile) -> some View {
        HStack(spacing: 8) {
            Image(systemName: TeamFileIcon.name(file.mime)).foregroundStyle(.secondary).frame(width: iconWidth).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(file.name).font(.footnote.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                switch file.state {
                case .uploading:
                    ProgressView(value: Double(file.sent), total: Double(max(file.byteLength, 1)))
                        .accessibilityLabel(Text("teams_file_uploading"))
                case .ready:
                    Text(verbatim: TeamAttachments.size(file.byteLength)).font(.caption2).foregroundStyle(.secondary)
                case .failed:
                    Text(LocalizedStringKey(TeamsErrors.key(file.error ?? "UPLOAD_FAILED"))).font(.caption2).foregroundStyle(.orange)
                }
            }
            Spacer(minLength: 8)
            if file.retryable {
                Button("common_retry") { onRetry(file.uploadId) }
                    .font(.caption)
                    .minimumHitTarget()
            }
            Button { onRemove(file.uploadId) } label: {
                // The row keeps its height; the button's 44 x 44 hit area overlaps the row's padding (U6).
                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    .minimumHitTarget()
                    .padding(.horizontal, -14).padding(.vertical, -14)
            }
            .accessibilityLabel(Text("teams_file_remove \(file.name)"))
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("teams.composer.file.\(file.uploadId)")
    }
}

enum TeamFileIcon {
    static func name(_ mime: String) -> String {
        switch mime {
        case "image/png", "image/jpeg": "photo"
        case "audio/wav": "waveform"
        case "video/mp4": "play.rectangle"
        case "application/pdf": "doc.richtext"
        default: "doc.text"
        }
    }
}

// MARK: - The files of a message

/// The files a message carries. A picture is shown in the stream; any file opens in a preview, from where it
/// can be shared or saved. The bytes are asked of the service each time the file is opened and the preview's
/// copy is deleted when it closes, so someone who can no longer read the conversation cannot open them here.
/// The sender can take a file back; everyone then sees that it was taken back.
struct TeamMessageFilesView: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @ScaledMetric(relativeTo: .footnote) private var iconWidth: CGFloat = 20
    let message: TeamMessage
    let context: TeamConversationContext

    @State private var opening: String?
    @State private var openingTask: Task<Void, Never>?
    @State private var preview: URL?
    /// Why a file could not be opened, by attachment id.
    @State private var failures: [String: String] = [:]
    private struct Revocation {
        let file: TeamMessageAttachment
        let conversation: String
        let generation: Int?
    }
    @State private var takingBack: Revocation?
    private func confirmRevocation(_ file: TeamMessageAttachment) {
        takingBack = Revocation(file: file, conversation: context.conversation.id, generation: context.channelAdmission)
    }

    private var mine: Bool {
        if message.author.kind == "shared_bot", message.visibleVoice?.state == "ready" {
            return context.card(forKey: message.author.sharedBotId)?.maintainer == context.viewer
        }
        return context.isMine(message) && context.participant
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(message.files) { file in
                if file.revoked == true { takenBack(file) }
                else if file.isMedia {
                    TeamReceivedMedia(file: file, model: context.model, onRevoke: mine ? { confirmRevocation(file) } : nil,
                                      voiceMessageId: message.visibleVoice?.state == "ready" && file.mime == "audio/wav" ? message.id : nil)
                        .id(file.sha256)
                } else { row(file) }
            }
        }
        .quickLookPreview($preview)
        .onDisappear { closePreview() }
        .onChange(of: context.model.mayDisplayConversation(context.conversation.id)) { _, allowed in
            if !allowed { closePreview() }
        }
        .inboxReadCovered(preview != nil || takingBack != nil)
        .onChange(of: preview) { old, new in if new == nil, let old { TeamFileStore.remove(old) } }
        .confirmationDialog(Text("teams_file_take_back_confirm \(takingBack?.file.name ?? "")"), isPresented: Binding(get: { takingBack != nil }, set: { if !$0 { takingBack = nil } }),
                            titleVisibility: .visible, presenting: takingBack) { intent in
            Button("teams_file_take_back", role: .destructive) {
                Task { await workspace.run {
                    try await context.model.revokeAttachment(intent.file.attachmentId, conversationId: intent.conversation,
                                                             expectedChannelGeneration: intent.generation)
                } }
            }
            Button("common_cancel", role: .cancel) {}
        } message: { _ in
            Text("teams_file_take_back_detail")
        }
    }

    private func closePreview() {
        openingTask?.cancel()
        if let preview { TeamFileStore.remove(preview) }
        preview = nil
        takingBack = nil
    }

    private func takenBack(_ file: TeamMessageAttachment) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "doc").foregroundStyle(.tertiary).frame(width: iconWidth).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(file.name).font(.footnote.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                Text("teams_file_taken_back").font(.caption2).italic().foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("teams.message.file.\(file.attachmentId).revoked")
    }

    private func row(_ file: TeamMessageAttachment) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { open(file) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    if file.isImage { TeamInlinePicture(file: file, model: context.model) }
                    HStack(spacing: 8) {
                        if opening == file.attachmentId { ProgressView().frame(width: iconWidth) }
                        else { Image(systemName: TeamFileIcon.name(file.mime)).foregroundStyle(.secondary).frame(width: iconWidth).accessibilityHidden(true) }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(file.name).font(.footnote.weight(.semibold)).foregroundStyle(.primary).lineLimit(1).truncationMode(.middle)
                            Text(verbatim: TeamAttachments.size(file.byteLength)).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                    // The padding keeps the look; the row is at least 44 pt high at every text size (U6).
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .frame(minHeight: 44)
                    .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .buttonStyle(.plain)
            .disabled(opening != nil)
            .accessibilityLabel(Text("teams_file_open \(file.name)"))
            // The label replaces what the row shows, so the size is said as the value.
            .accessibilityValue(Text(verbatim: TeamAttachments.size(file.byteLength)))
            .accessibilityIdentifier("teams.message.file.\(file.attachmentId)")
            .contextMenu {
                Button("common_open", systemImage: "eye") { open(file) }
                if mine { Button("teams_file_take_back", systemImage: "arrow.uturn.backward", role: .destructive) { confirmRevocation(file) } }
            }
            .accessibilityActions {
                if mine { Button("teams_file_take_back") { confirmRevocation(file) } }
            }
            if let code = failures[file.attachmentId] {
                Text(LocalizedStringKey(TeamsErrors.key(code))).font(.caption2).foregroundStyle(.orange)
            }
        }
    }

    private func open(_ file: TeamMessageAttachment) {
        guard opening == nil else { return }
        opening = file.attachmentId; failures[file.attachmentId] = nil
        let model = context.model
        openingTask = Task {
            defer { opening = nil; openingTask = nil }
            do {
                let data = try await model.download(file)
                let url = try await TeamFileStore.write(data, name: file.name)
                if Task.isCancelled { TeamFileStore.remove(url); return }
                preview = url
            } catch where Task.isCancelled {
            } catch {
                failures[file.attachmentId] = (error as? TeamMessageFailure)?.code ?? "ATTACHMENT_UNREADABLE"
            }
        }
    }
}

/// A picture of a message in the stream, small. It is read through the service when the message comes into
/// view; the small copy is kept in memory by the team's model only, until the team is closed.
private struct TeamInlinePicture: View {
    let file: TeamMessageAttachment
    let model: TeamMessagingModel

    @State private var image: CGImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 1)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 240, maxHeight: 240, alignment: .leading)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            } else {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color(uiColor: .secondarySystemBackground))
                    .frame(width: 160, height: 110)
                    .overlay { if failed { Image(systemName: "photo").foregroundStyle(.tertiary) } else { ProgressView() } }
            }
        }
        .accessibilityHidden(true)
        .task(id: file.attachmentId) {
            if let known = model.pictures.image(for: file.attachmentId) { image = known; return }
            guard let data = try? await model.download(file) else {
                failed = !Task.isCancelled; return
            }
            let thumbnail = await withTaskGroup(of: CGImage?.self) { group in
                _ = group.addTaskUnlessCancelled(priority: .utility) {
                    guard !Task.isCancelled else { return nil }
                    return TeamPictures.small(data, side: 720)
                }
                return await group.next() ?? nil
            }
            guard !Task.isCancelled else { return }
            guard let small = thumbnail else { failed = true; return }
            model.pictures.store(small, for: file.attachmentId)
            image = small
        }
    }
}
