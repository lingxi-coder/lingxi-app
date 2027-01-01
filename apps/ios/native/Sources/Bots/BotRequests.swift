import Foundation
import SwiftUI
import UniformTypeIdentifiers

/// The model may suggest a purpose and a short label, never a file handle,
/// account, project identity, model or approval.
struct BotSuggestion: Equatable, Sendable {
    let action, label, text: String
    var delegate: Bool { action == "delegate" }
    var title: LocalizedStringKey {
        if delegate { return "local_bot_delegate_action" }
        return action == "write" ? "bot_access_write" : "bot_access_read"
    }

    static func parse(_ raw: String) -> Self? {
        guard raw.utf16.count <= 8500, !raw.utf8.contains(0) else { return nil }
        let parts = raw.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", maxSplits: 2,
                                                                           omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let action = String(parts[0]), label = String(parts[1])
        let text = parts[2].trimmingCharacters(in: .whitespacesAndNewlines)
        guard ["read", "write", "delegate"].contains(action), BotWorkspaceText.name(label), !text.isEmpty,
              text.utf16.count <= (action == "delegate" ? 8000 : 300),
              !text.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) && $0 != "\n" && $0 != "\t" })
        else { return nil }
        return Self(action: action, label: label, text: text)
    }
}

@MainActor @Observable
final class BotRequestInbox {
    struct Entry: Identifiable, Equatable {
        let id = UUID()
        let owner: String
        let revision: Int
        let suggestion: BotSuggestion
        let created: Date
    }
    static let shared = BotRequestInbox()
    private var pending = [Entry]()
    private var refused = [Entry]()
    private let clock: () -> Date

    init(clock: @escaping () -> Date = Date.init) { self.clock = clock }

    func list(_ owner: String, revision: Int) -> [Entry] {
        let now = clock()
        return pending.filter {
            $0.owner == owner && $0.revision == revision && (0..<86400).contains(now.timeIntervalSince($0.created))
        }
    }

    func offer(_ suggestion: BotSuggestion, owner: String, revision: Int) -> Bool {
        let now = clock()
        pending.removeAll { !(0..<86400).contains(now.timeIntervalSince($0.created)) || $0.owner == owner && $0.revision != revision }
        refused.removeAll { !(0..<600).contains(now.timeIntervalSince($0.created)) }
        guard !refused.contains(where: {
            guard $0.owner == owner else { return false }
            if suggestion.delegate || $0.suggestion.delegate { return $0.suggestion == suggestion }
            return $0.suggestion.label.caseInsensitiveCompare(suggestion.label) == .orderedSame
        }) else { return false }
        let current = list(owner, revision: revision)
        if current.contains(where: { $0.suggestion == suggestion }) { return true }
        guard current.count < 8, pending.count < 64 else { return false }
        pending.append(Entry(owner: owner, revision: revision, suggestion: suggestion, created: now))
        return true
    }

    @discardableResult func resolve(_ entry: Entry, deny: Bool = false) -> Bool {
        guard list(entry.owner, revision: entry.revision).contains(entry) else { return false }
        pending.removeAll { $0.id == entry.id }
        if deny {
            if refused.count == 64 { refused.removeFirst() }
            refused.append(Entry(owner: entry.owner, revision: entry.revision, suggestion: entry.suggestion, created: clock()))
        }
        return true
    }
}

typealias BotSuggestionReview = @MainActor (BotSuggestion) -> Bool
extension EnvironmentValues {
    @Entry var botSuggestionReview: BotSuggestionReview? = nil
}

@MainActor
func botSuggestionRoute(_ id: String?, store: ProjectStore, open: @escaping @MainActor (String) -> Void) -> BotSuggestionReview? {
    guard let id, let record = store.projects.first(where: { $0.record.id == id })?.record,
          let profile = record.personalBot else { return nil }
    let uid = FirebaseAccount.shared.user?.uid
    return { value in
        guard uid == FirebaseAccount.shared.user?.uid,
              let current = try? store.projectsForOwnerAdmission().first(where: { $0.record.id == id })?.record,
              current.createdAt == record.createdAt, current.personalBot == profile else { return false }
        let owner = BotFolder.owner(uid: uid, bot: id, createdAt: record.createdAt)
        guard BotRequestInbox.shared.offer(value, owner: owner, revision: profile.revision) else { return false }
        open(id)
        return true
    }
}

struct BotSuggestionCard: View {
    let suggestion: BotSuggestion
    let review: BotSuggestionReview
    @State private var unavailable = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(suggestion.title).font(.subheadline)
            Text(verbatim: suggestion.label).font(.headline)
            Text(verbatim: suggestion.text).lineLimit(5)
            if unavailable { Text("bot_request_unavailable").foregroundStyle(.red) }
            Button("bot_request_review") { unavailable = !review(suggestion) }
                .accessibilityIdentifier("bots.request.review").buttonStyle(.bordered)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.thinMaterial, in: .rect(cornerRadius: 12))
    }
}

struct BotPendingRequests: View {
    let botID: String
    let delegate: (BotSuggestion) -> Void
    @Environment(ProjectStore.self) private var store
    @State private var selected: BotRequestInbox.Entry?
    @State private var writing = false
    @State private var choosing = false
    @State private var attaching = false
    @State private var failed = false
    private let inbox = BotRequestInbox.shared

    var body: some View {
        if let record = store.projects.first(where: { $0.record.id == botID })?.record, let profile = record.personalBot {
            let uid = FirebaseAccount.shared.user?.uid
            let owner = BotFolder.owner(uid: uid, bot: botID, createdAt: record.createdAt)
            let requests = inbox.list(owner, revision: profile.revision)
            if !requests.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text("bot_request_title").font(.headline)
                    if failed { Text("bot_access_error").foregroundStyle(.red) }
                    ForEach(requests) { entry in
                        let proposal = entry.suggestion
                        Text(proposal.title).font(.subheadline)
                        Text(verbatim: proposal.label).font(.headline)
                        Text(verbatim: proposal.text)
                        if proposal.delegate {
                            Button("local_bot_delegate_review") {
                                if live(entry), inbox.resolve(entry) { delegate(proposal) } else { failed = true }
                            }
                        } else {
                            Text("bot_request_hint").font(.footnote).foregroundStyle(.secondary)
                            Button("bot_access_read") { choose(entry, write: false) }
                            if proposal.action == "write" { Button("bot_access_write") { choose(entry, write: true) } }
                        }
                        Button("bot_request_deny", role: .destructive) { inbox.resolve(entry, deny: true) }
                        Divider()
                    }
                }
                .disabled(choosing || attaching)
                .buttonStyle(.borderless)
                .fileImporter(isPresented: $choosing, allowedContentTypes: [.folder]) { result in
                    guard case .success(let url) = result, let entry = selected else { return }
                    let write = writing
                    attaching = true
                    Task { @MainActor in
                        defer { selected = nil; attaching = false }
                        do {
                            guard live(entry), !entry.suggestion.delegate, !write || entry.suggestion.action == "write"
                            else { throw BotWorkspace.Failure.invalid }
                            try await BotWorkspace.shared.attach(url, owner: entry.owner, writable: write)
                            inbox.resolve(entry)
                        } catch { failed = true }
                    }
                }
            }
        }
    }

    private func choose(_ entry: BotRequestInbox.Entry, write: Bool) {
        failed = false
        selected = entry
        writing = write
        choosing = true
    }

    private func live(_ entry: BotRequestInbox.Entry) -> Bool {
        guard let record = try? store.projectsForOwnerAdmission().first(where: { $0.record.id == botID })?.record,
              let profile = record.personalBot else { return false }
        let owner = BotFolder.owner(uid: FirebaseAccount.shared.user?.uid, bot: botID, createdAt: record.createdAt)
        return inbox.list(owner, revision: profile.revision).contains(entry)
    }
}
