import CryptoKit
import Foundation
import SwiftUI

/// Store only the reference, never a bookmark. Regranting the same folder rotates its token.
struct BotChatFolder: Equatable, Sendable {
    let id, owner: String
    let token: UUID

    init(_ folder: BotFolder) {
        id = folder.id
        owner = folder.owner
        token = folder.token
    }

    func matches(_ folder: BotFolder) -> Bool { self == BotChatFolder(folder) }

    static func key(_ owner: String, _ session: String) throws -> String {
        guard let id = UUID(uuidString: session) else { throw BotWorkspace.Failure.invalid }
        return "personal-bot-workspaces.\(owner).\(id.uuidString)"
    }

    @MainActor
    func bind(_ session: String, defaults: UserDefaults = .standard) throws {
        let key = try Self.key(owner, session)
        guard defaults.object(forKey: key) == nil else { throw BotWorkspace.Failure.invalid }
        defaults.set([id, token.uuidString], forKey: key)
    }

    @MainActor
    static func resolve(_ session: String, owner: String, defaults: UserDefaults = .standard,
                        folders: () async throws -> [BotFolder]) async throws -> BotFolder? {
        let key = try key(owner, session)
        guard let ref = defaults.stringArray(forKey: key) else { return nil }
        return try await folders().first { $0.owner == owner && [$0.id, $0.token.uuidString] == ref }
    }
}

@MainActor @Observable
final class BotResourceHost {
    static let shared = BotResourceHost()
    @ObservationIgnored weak var store: ProjectStore?
    private var installed = false
    struct Review: Identifiable {
        let id = UUID()
        let detail: String
    }
    var review: Review?
    private var answer: CheckedContinuation<Bool, Never>?

    func attach(_ store: ProjectStore) {
        self.store = store
        #if canImport(harness_runtimeFFI)
        if !installed {
            installed = true
            installPersonalBotResourceHost(host: self)
        }
        #endif
    }

    func respond(_ id: UUID, approved: Bool) {
        guard review?.id == id else { return }
        let result = answer
        answer = nil
        review = nil
        result?.resume(returning: approved)
    }

    func confirm(_ detail: String) async throws {
        try Task.checkCancellation()
        guard review == nil else { throw BotWorkspace.Failure.invalid }
        let next = Review(detail: detail)
        let timeout = Task {
            try await Task.sleep(for: .seconds(120))
            respond(next.id, approved: false)
        }
        defer { timeout.cancel() }
        let allowed = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                answer = continuation
                review = next
            }
        } onCancel: {
            Task { @MainActor in self.respond(next.id, approved: false) }
        }
        try Task.checkCancellation()
        guard allowed else { throw BotWorkspace.Failure.invalid }
    }

    func perform(project: String, revision: Int64, session: String, request: String) async -> String {
        do {
            guard let request = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any] else { return "" }
            let result = try await execute(project, revision, session, request)
            let data = try JSONSerialization.data(withJSONObject: result, options: [.fragmentsAllowed])
            return String(decoding: data, as: UTF8.self)
        } catch { return "" }
    }

    private func execute(_ project: String, _ revision: Int64, _ session: String, _ request: [String: Any]) async throws -> Any {
        let account = FirebaseAccount.shared.connectOwner
        let uid = FirebaseAccount.shared.user?.uid
        let invalid = BotWorkspace.Failure.invalid
        func current() throws -> ProjectRecord {
            try Task.checkCancellation()
            guard account == FirebaseAccount.shared.connectOwner,
                  let record = try store?.projectsForOwnerAdmission().first(where: { $0.record.id == project })?.record,
                  record.storageKind == .internal, let profile = record.personalBot, profile.revision == revision
            else { throw invalid }
            return record
        }
        let record = try current()
        let access = record.personalBot?.botAccess ?? BotAccess()
        guard access.valid, let action = request["action"] as? String else { throw invalid }
        let id = request["id"] as? String ?? ""
        let owner = BotFolder.owner(uid: uid, bot: project, createdAt: record.createdAt)
        let workspace = BotWorkspace.shared
        func folder() async throws -> BotFolder? {
            try await BotChatFolder.resolve(session, owner: owner) { try await workspace.list(owner) }
        }
        func validate() throws {
            let now = try current()
            guard now.createdAt == record.createdAt, now.personalBot == record.personalBot else { throw invalid }
        }
        func approve(_ text: String) async throws {
            try await confirm(record.name + "\n\n" + text)
            try validate()
        }

        let result: Any
        switch action {
        case "fetch": result = true
        case "list":
            var list: [String: Any] = ["sandbox": access.sandbox, "domains": access.domains]
            let apps = DistributionFeatures.localApps ? access.localApps : []
            let tables = DistributionFeatures.datasetManagement && uid != nil && uid == access.account ? access.datasets : []
            list["localApps"] = apps.map { ["id": $0.id, "revision": $0.revision] as [String: Any] }
            list["datasets"] = tables.map { ["id": $0.id, "write": $0.write, "reportReview": $0.reportReview] as [String: Any] }
            if let item = try await folder() {
                list["folder"] = ["name": item.label ?? item.name, "writable": item.writable] as [String: Any]
            }
            result = list
        case "files", "read", "write":
            guard let selected = try await folder() else { throw invalid }
            if action == "files" {
                result = try await workspace.files(selected, owner: owner)
                break
            }
            guard let path = request["path"] as? String else { throw invalid }
            let text = try await workspace.read(selected, owner: owner, path: path)
            func digest(_ value: String) -> String {
                SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
            }
            if action == "read" {
                result = ["path": path, "text": text, "sha256": digest(text)]
            } else {
                guard selected.writable, let output = request["text"] as? String,
                      request["expected"] as? String == digest(text) else { throw invalid }
                try await approve("\(action) · \(selected.label ?? selected.name) / \(path)\n\n\(text)\n\n→\n\n\(output)")
                guard selected == (try await folder()) else { throw invalid }
                try validate()
                try await workspace.write(selected, owner: owner, path: path, original: text, output: output)
                result = ["path": path, "sha256": digest(output)]
            }
        case "appStatus", "appStart", "appStop":
            guard DistributionFeatures.localApps, let grant = access.localApps.first(where: { $0.id == id }) else { throw invalid }
            let library = LocalApps.library
            func summary() async throws -> LocalAppServiceClient.Summary {
                guard let value = try await library.client.summaries().first(where: { $0.record.appId == id }),
                      value.record.currentRevision == grant.revision,
                      value.current == nil || value.current?.revision == grant.revision else { throw invalid }
                try validate()
                return value
            }
            var app = try await summary()
            if action != "appStatus" {
                try await approve("\(action) · \(app.record.name) · \(id) · v\(grant.revision)")
                _ = try await summary()
                if action == "appStart" { _ = try await library.launch(id, revision: grant.revision) }
                else { try await library.stop(id) }
                app = try await summary()
            }
            result = ["name": app.record.name, "phase": app.current?.phase ?? "stopped"]
        default:
            guard let uid, let grant = access.dataset(id, uid: uid) else { throw invalid }
            let desc = try await BotDatasets.send(uid, id: id, command: ["action": "describe"], validate: validate)
            guard let ref = desc["reference"] as? [String: Any], ref["kind"] as? String == "dataset",
                  ref["dataset"] as? String == id, let role = desc["access"] as? String,
                  grant.permits(action, access: role, mode: desc["mode"] as? String ?? "stored") else { throw invalid }
            if action == "describe" { result = desc; break }
            guard let args = request["arguments"] as? [String: Any] else { throw invalid }
            if action == "openReportReview" {
                guard let report = args["report"] as? String, args.count == 1, report.utf16.count <= 65_536,
                      !report.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw invalid }
                try await approve("\(action) · \(id)\n\n\(report)")
                result = ["reviewed": true, "published": false]
            } else {
                let command = try BotDatasets.command(action, args: args, description: desc)
                if action != "query" {
                    let data = try JSONSerialization.data(withJSONObject: command, options: [.prettyPrinted, .sortedKeys])
                    try await approve(id + "\n\n" + String(decoding: data, as: UTF8.self))
                }
                result = try await BotDatasets.send(uid, id: id, command: command, mutation: action != "query", validate: validate)
            }
        }
        try validate()
        return result
    }
}

#if canImport(harness_runtimeFFI)
extension BotResourceHost: PersonalBotResourceHost {}
#endif

struct BotResourcePresentation: ViewModifier {
    let store: ProjectStore
    private let host = BotResourceHost.shared
    func body(content: Content) -> some View {
        content.onAppear { host.attach(store) }
            .sheet(item: Binding(get: { host.review }, set: { _ in })) { review in
                NavigationStack {
                    ScrollView { Text(review.detail).frame(maxWidth: .infinity, alignment: .leading).padding() }
                        .navigationTitle("bot_scope_review")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("common_cancel") { host.respond(review.id, approved: false) }
                            }
                            ToolbarItem(placement: .confirmationAction) {
                                Button("common_ok") { host.respond(review.id, approved: true) }
                            }
                        }
                }
                .onDisappear { host.respond(review.id, approved: false) }
            }
    }
}
