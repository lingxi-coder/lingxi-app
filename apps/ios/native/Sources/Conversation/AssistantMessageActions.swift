import FirebaseAuth
import FirebaseCore
import SwiftUI

/// The wire value intentionally has no reference to the transcript or account.
struct AssistantResponseReaction: Encodable, Equatable {
    enum Rating: String, Encodable { case good, bad, unrated = "none" }
    let responseID: UUID
    let revision: Int
    let rating: Rating
    let platform = "ios"

    enum CodingKeys: String, CodingKey {
        case responseID = "response_id"
        case revision, rating, platform
    }

    init(selecting choice: Rating, after previous: Self?) {
        rating = previous?.rating == choice ? .unrated : choice
        if let previous, previous.revision < Int32.max {
            responseID = previous.responseID
            revision = previous.revision + 1
        } else {
            responseID = UUID()
            revision = 1
        }
    }

    func request(token: String) throws -> URLRequest {
        let endpoint = URL(string: "https://us-central1-lingxi-5e4b2.cloudfunctions.net/telemetryApi/v1/telemetry/reaction")!
        var request = URLRequest(url: endpoint, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(self)
        return request
    }
}

@MainActor
private enum AssistantReactionTelemetry {
    static let session = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)

    static func send(_ event: AssistantResponseReaction, owner: ConnectOwner) async {
        guard !IsolatedSimulatorTesting.enabled,
              ["com.lingxi.code", "com.lingxi.code.full"].contains(Bundle.main.bundleIdentifier),
              FirebaseApp.app()?.options.projectID == "lingxi-5e4b2",
              let uid = owner.uid, owner == FirebaseAccount.shared.connectOwner,
              let user = Auth.auth().currentUser, !user.isAnonymous, uid == user.uid,
              let token = try? await user.getIDToken(),
              owner == FirebaseAccount.shared.connectOwner,
              let current = Auth.auth().currentUser, !current.isAnonymous, uid == current.uid,
              let request = try? event.request(token: token) else { return }
        _ = try? await session.data(for: request)
    }
}

private struct ResponseAudioOwnerKey: EnvironmentKey {
    static let defaultValue: IOSAudioOwner? = nil
}

extension EnvironmentValues {
    var responseAudioOwner: IOSAudioOwner? {
        get { self[ResponseAudioOwnerKey.self] }
        set { self[ResponseAudioOwnerKey.self] = newValue }
    }
}

/// Owned by the timeline so recycling a lazy row doesn't discard its feedback.
@Observable @MainActor
final class AssistantResponseStore {
    private var generation: UUID?
    private var reactions: [UUID: AssistantResponseReaction] = [:]
    private(set) var reading: UUID?
    private var requestID: UUID?
    private var playback: Task<Void, Never>?
    var readFailed = false

    func rating(for id: UUID) -> AssistantResponseReaction.Rating {
        guard let generation, generation == FirebaseAccount.shared.connectOwner.generation else { return .unrated }
        return reactions[id]?.rating ?? .unrated
    }

    func select(_ choice: AssistantResponseReaction.Rating, for id: UUID) {
        let owner = FirebaseAccount.shared.connectOwner
        if generation != owner.generation {
            reactions.removeAll()
            generation = owner.generation
        }
        let event = AssistantResponseReaction(selecting: choice, after: reactions[id])
        reactions[id] = event
        guard owner.uid != nil else { return }
        Task { await AssistantReactionTelemetry.send(event, owner: owner) }
    }

    func toggleReading(_ message: Message, owner: IOSAudioOwner?, botVoice: BotVoice? = nil) {
        if reading == message.id {
            stopReading()
            return
        }
        let text = VoiceInteractionController.spokenText(from: message.text)
        guard !text.isEmpty else { readFailed = true; return }
        let global = AudioConfigurationStore.shared.snapshot
        let request = VoiceSpeechRequest.assistantReply(text, snapshot: botVoice?.resolved(global) ?? global, owner: owner)
        let id = UUID()
        playback?.cancel()
        requestID = id
        reading = message.id
        playback = Task { [weak self] in
            do {
                _ = try await VoicePreviewPlayback.shared.play(request, requestID: id)
            } catch is CancellationError {
                // Another reply or a voice interaction took over.
            } catch {
                if self?.requestID == id { self?.readFailed = true }
            }
            guard self?.requestID == id else { return }
            self?.reading = nil
            self?.requestID = nil
            self?.playback = nil
        }
    }

    func stopReading() {
        guard let id = requestID else { return }
        playback?.cancel()
        playback = nil
        requestID = nil
        reading = nil
        Task { await VoicePreviewPlayback.shared.stop(requestID: id) }
    }
}

extension EnvironmentValues {
    @Entry var branchReply: ((UUID) -> Void)? = nil
}

struct AssistantMessageActions: View {
    @Environment(\.botVoice) private var botVoice
    @Environment(\.branchReply) private var branchReply
    @Environment(\.theme) private var t
    @Environment(\.responseAudioOwner) private var audioOwner
    @Environment(AssistantResponseStore.self) private var responses
    @ScaledMetric(relativeTo: .footnote) private var timeSize: CGFloat = 14
    @State private var selecting = false
    @State private var report: SafetyReportSubject?
    let message: Message

    private var rating: AssistantResponseReaction.Rating { responses.rating(for: message.id) }
    private var reading: Bool { responses.reading == message.id }
    private var muted: Color { DesignTokens.tone(0x909193, 0xA7A7AA, native: .secondaryLabel) }

    var body: some View {
        HStack(spacing: 0) {
            MessageCopyButton(text: message.text) { copied in
                icon(copied ? Image(systemName: "checkmark") : Image("ResponseCopy"))
            }
            .accessibilityIdentifier("conversation.message.assistant.copy")
            feedback
            Button {
                responses.toggleReading(message, owner: audioOwner, botVoice: botVoice)
            } label: {
                icon(reading ? Image(systemName: "stop.fill") : Image("ResponseRead"), active: reading)
            }
            .accessibilityLabel(Text(String(localized: reading ? "chat_response_stop" : "audio_settings_output")))
            .accessibilityIdentifier("conversation.message.assistant.read")
            Menu {
                if let branchReply, let uuid = message.transcriptUUID {
                    Button("chat_response_branch", systemImage: "arrow.triangle.branch") { branchReply(uuid) }
                        .accessibilityIdentifier("conversation.message.assistant.branch")
                }
                ShareLink(item: message.text) {
                    Label("chat_share_reply", systemImage: "square.and.arrow.up")
                }
                Button(SafetyText.value("report.ai"), systemImage: "flag") {
                    report = SafetyReportSubject(kind: .ai, reference: (message.transcriptUUID ?? message.id).uuidString)
                }
                .accessibilityIdentifier("safety.report.ai")
            } label: {
                icon(Image("ResponseMore"))
            }
            .accessibilityLabel(Text("composer_more"))
            .accessibilityIdentifier("conversation.message.assistant.more")
            if let clock = message.displayTime {
                Text(clock)
                    .font(.system(size: timeSize))
                    .monospacedDigit()
                    .padding(.leading, 8)
                    .accessibilityIdentifier("conversation.message.assistant.time")
            }
        }
        .foregroundStyle(muted)
        .buttonStyle(.plain)
        .padding(.leading, -8)
        .sheet(item: $report) { SafetyReportPage(subject: $0) }
    }

    private var feedback: some View {
        Button {
            selecting = true
        } label: {
            if rating == .unrated {
                icon(Image("ResponseRating"), size: 18, active: selecting)
            } else {
                icon(Image("ResponseThumb"), active: selecting)
                    .rotationEffect(.degrees(rating == .bad ? 180 : 0))
                    .foregroundStyle(t.text2)
            }
        }
        .accessibilityLabel(Text("chat_response_feedback"))
        .accessibilityValue(Text(verbatim: selectedLabel))
        .accessibilityIdentifier("conversation.message.assistant.feedback")
        .popover(isPresented: $selecting) {
            VStack(alignment: .leading, spacing: 0) {
                choice(.good, title: "chat_response_good")
                choice(.bad, title: "chat_response_bad")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .fixedSize(horizontal: true, vertical: true)
            .foregroundStyle(t.text)
            .presentationCompactAdaptation(.popover)
        }
    }

    private var selectedLabel: String {
        switch rating {
        case .good: String(localized: "chat_response_good")
        case .bad: String(localized: "chat_response_bad")
        case .unrated: ""
        }
    }

    private func choice(_ value: AssistantResponseReaction.Rating, title: LocalizedStringKey) -> some View {
        Button {
            selecting = false
            responses.select(value, for: message.id)
        } label: {
            HStack(spacing: 10) {
                Image("ResponseThumb")
                    .resizable()
                    .frame(width: 18, height: 18)
                    .rotationEffect(.degrees(value == .bad ? 180 : 0))
                    .accessibilityHidden(true)
                Text(title)
                if rating == value {
                    Spacer()
                    Image(systemName: "checkmark").font(.footnote).accessibilityHidden(true)
                }
            }
            .font(.body)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(rating == value ? .isSelected : [])
        .accessibilityIdentifier("conversation.message.assistant.feedback." + value.rawValue)
    }

    private func icon(_ image: Image, size: CGFloat = 16, active: Bool = false) -> some View {
        image.resizable().scaledToFit()
            .frame(width: size, height: size)
            .frame(width: 32, height: 32)
            .background(active ? t.surfaceHover : .clear, in: Circle())
            .frame(width: 36, height: 44)
            .contentShape(.rect)
    }
}
