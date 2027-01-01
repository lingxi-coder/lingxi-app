import Foundation
import SwiftUI

extension PersonalBotDelegation {
    /// Public names and descriptions only. A tie leaves the choice to the owner.
    static func recommend(sourceID: String, task: String, records: [ProjectRecord]) -> String? {
        let text = task.lowercased()
        func hits(_ value: String) -> Int {
            let terms = Set(value.lowercased().split { !$0.isLetter && !$0.isNumber }.map { String($0) }.filter { $0.count > 1 })
            return terms.reduce(0) { score, term in
                if text.contains(term) { return score + 8 + min(16, term.count) }
                guard term.unicodeScalars.contains(where: { $0.value >= 0x3000 }) else { return score }
                let pairs = Set(zip(term, term.dropFirst()).map { String([$0.0, $0.1]) })
                return score + pairs.filter { text.contains($0) }.count
            }
        }
        let ranked: [(String, Int)] = records.compactMap { record in
            guard record.id != sourceID, let profile = record.personalBot, profile.permitsDelegation(from: sourceID),
                  (try? Participant(record)) != nil else { return nil }
            return (record.id, hits(record.name) * 3 + hits(profile.description))
        }.sorted { $0.1 > $1.1 }
        guard let best = ranked.first, ranked.count == 1 || best.1 > ranked[1].1 else { return nil }
        return best.0
    }
}

/// Independent of the prompt's Encodable Exchange. Summaries stay in this
/// local snapshot and never appear in the receiving Bot's follow-up context.
struct BotDelegationArchive: Codable {
    struct Turn: Codable {
        let task: String
        let reply: String
        let summary: String?
    }
    let version: Int
    let sourceId: String
    let sourceRevision: Int
    let targetId: String
    let targetRevision: Int
    let targetName: String
    let turns: [Turn]

    init(_ request: PersonalBotDelegation, reply: String, summary: String?) {
        version = 1
        sourceId = request.source.id
        sourceRevision = request.source.revision
        targetId = request.target.id
        targetRevision = request.target.revision
        targetName = request.target.name
        turns = request.history.map { Turn(task: $0.task, reply: $0.reply, summary: $0.summary) } +
            [Turn(task: request.task, reply: reply, summary: summary)]
    }

    func encode() throws -> String { String(decoding: try JSONEncoder().encode(self), as: UTF8.self) }

    func resume(sourceID: String, records: [ProjectRecord]) throws -> PersonalBotDelegation {
        guard version == 1, sourceID == sourceId, let first = turns.first,
              turns.count <= PersonalBotDelegation.maxFollowUps + 1,
              let source = records.first(where: { $0.id == sourceId }), source.personalBot?.revision == sourceRevision,
              let target = records.first(where: { $0.id == targetId }), target.personalBot?.revision == targetRevision
        else { throw PersonalBotDelegation.Failure.changed }
        var request = try PersonalBotDelegation(source: source, target: target, task: first.task)
        try request.check(records)
        for (index, turn) in turns.enumerated() {
            try request.validate(turn.reply)
            if let summary = turn.summary { try request.validate(summary) }
            if index + 1 < turns.count {
                request = try request.followUp(turns[index + 1].task, reply: turn.reply, summary: turn.summary)
            }
        }
        return request
    }
}

struct BotArchiveList: View {
    let library: PersonalBotLibrary
    let records: [ProjectRecord]
    let resume: (PersonalBotDelegation, BotDelegationArchive.Turn) -> Void
    @State private var files: [BotLibraryEntry] = []
    @State private var open: BotLibraryEntry?
    @State private var raw: String?
    @State private var archive: BotDelegationArchive?
    @State private var deleting = false
    @State private var busy = false
    @State private var failed = false

    var body: some View {
        Form {
            if busy { ProgressView() }
            if failed { Text("local_bot_library_error").foregroundStyle(.red) }
            if let open, let raw {
                if let archive {
                    Section { Text(verbatim: archive.targetName) }
                    ForEach(archive.turns.indices, id: \.self) { index in
                        let turn = archive.turns[index]
                        Section {
                            Text(verbatim: turn.task).bold()
                            Text(verbatim: turn.reply)
                            if let summary = turn.summary { Text(verbatim: summary).foregroundStyle(.secondary) }
                        }.textSelection(.enabled)
                    }
                    if let last = archive.turns.last,
                       let next = try? archive.resume(sourceID: library.projectID, records: records) {
                        Button("local_bot_archive_resume") { resume(next, last) }
                            .accessibilityIdentifier("bots.delegate.resume")
                    } else { Text("local_bot_delegate_changed") }
                } else { Text("local_bot_library_error") }
                Button("remote_back") { close() }
                Button("common_delete", role: .destructive) { deleting = true }
                    .confirmationDialog("local_bot_archive_delete", isPresented: $deleting, titleVisibility: .visible) {
                        Button("common_delete", role: .destructive) {
                            perform {
                                try await library.save(.delegation, open.name, expected: raw, text: nil)
                                files.removeAll { $0.name == open.name }
                                close()
                            }
                        }
                    }
            } else {
                if files.isEmpty && !busy && !failed { Text("local_bot_archive_empty") }
                ForEach(files, id: \.name) { item in
                    Button {
                        perform {
                            let data = try await library.read(.delegation, item.name)
                            archive = try? JSONDecoder().decode(BotDelegationArchive.self, from: Data(data.utf8))
                            raw = data
                            open = item
                        }
                    } label: {
                        HStack {
                            Text(Date(timeIntervalSince1970: Double(item.modifiedMs) / 1000), format: .dateTime)
                            Spacer()
                            Text(ByteCountFormatter.string(fromByteCount: item.size, countStyle: .file)).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .disabled(busy)
        .navigationTitle("local_bot_archives")
        .onAppear { perform { files = try await library.entries(.delegation) } }
    }

    private func close() { open = nil; raw = nil; archive = nil; failed = false }

    private func perform(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        failed = false
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do { try await work() } catch { failed = true }
        }
    }
}
