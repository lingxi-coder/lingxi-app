import Foundation
import Observation

struct TeamDirectoryReadState: Decodable, Equatable, Sendable {
    let id: String
    let shard: String
    let lastReadSeq: Int
    let unreadCount: Int
    let personalMissing: Bool?
    let manualUnread: Bool?
    let manualUnreadRevision: Int?
    let unreadSourceCursor: Int?
    let unreadSourceRevision: Int?
    let unreadStateRevision: Int?
    let pendingActionRevision: Int?
    let failureRevision: Int?

    func inboxRow(for ref: InboxRef, title: String, lastSeq: Int) -> InboxRow {
        let cursor = min(lastSeq, unreadSourceCursor ?? 0)
        let read = min(cursor, lastReadSeq)
        return InboxRow(key: ref.key, ref: ref, category: .team, title: title, sourceCursor: cursor,
                        sourceRevision: unreadSourceRevision ?? 0, readThrough: read,
                        unreadCount: min(100, max(0, unreadCount)),
                        pendingActionRevision: pendingActionRevision, failureRevision: failureRevision,
                        manualUnread: manualUnread ?? false, manualUnreadRevision: manualUnreadRevision ?? 0,
                        stateRevision: unreadStateRevision ?? 0)
    }
}

/// Refresh only the conversations whose account inbox shard changed. Newly listed conversations
/// acquire their shard from their first authorized response.
@MainActor @Observable
final class TeamDirectoryReadCache {
    struct Request {
        let ids: [String]
        fileprivate let revisions: [String: Int]
        fileprivate let admissions: [String: Int]
    }

    private(set) var states: [String: TeamDirectoryReadState] = [:]
    private(set) var denied: Set<String> = []
    @ObservationIgnored private var directory: [String: Int] = [:]
    @ObservationIgnored private var admission = 0
    @ObservationIgnored private var pending: Set<String> = []
    @ObservationIgnored private var revisions: [String: Int] = [:]
    var hasPending: Bool { !pending.isEmpty }

    func updateDirectory(_ ids: Set<String>) {
        let previous = Set(directory.keys)
        guard ids != previous else { return }
        let added = ids.subtracting(previous)
        admission += 1
        directory = directory.filter { ids.contains($0.key) }
        for id in added { directory[id] = admission }
        pending.formIntersection(ids)
        pending.formUnion(added)
        denied.formIntersection(ids)
        states = states.filter { ids.contains($0.key) }
    }

    func updateSignals(_ next: [String: Int]) {
        let changed = Set(revisions.keys).union(next.keys).filter { revisions[$0] != next[$0] }
        revisions = next
        pending.formUnion(states.values.lazy.filter { changed.contains($0.shard) }.map(\.id))
    }

    func takeRequest() -> Request? {
        guard hasPending else { return nil }
        let ids = Array(pending.prefix(51))
        pending.subtract(ids)
        return Request(ids: ids, revisions: revisions, admissions: Dictionary(uniqueKeysWithValues: ids.compactMap { id in
            directory[id].map { (id, $0) }
        }))
    }

    func receive(_ reply: [TeamDirectoryReadState], for request: Request) {
        let returned = Dictionary(reply.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        var next = states
        for id in request.ids where directory[id] == request.admissions[id] && directory[id] != nil {
            let state = returned[id]
            let shard = state?.shard ?? states[id]?.shard
            let dirty = shard.map { revisions[$0] != request.revisions[$0] } ?? (revisions != request.revisions)
            if dirty {
                pending.insert(id)
                // A busy shard can change during every request. A versioned response still
                // advances the confirmed badge while another coalesced refresh is pending.
                guard state?.unreadSourceRevision != nil, state?.unreadStateRevision != nil else { continue }
            }
            guard let state else {
                next.removeValue(forKey: id)
                denied.insert(id)
                continue
            }
            // Absence is not a receipt. Access loss is represented by omission above.
            if state.personalMissing == true, let old = next[id], old.personalMissing != true { continue }
            if let old = next[id], let source = state.unreadSourceRevision, let personal = state.unreadStateRevision,
               source < (old.unreadSourceRevision ?? 0) || personal < (old.unreadStateRevision ?? 0) { continue }
            next[id] = state
            denied.remove(id)
        }
        states = next
    }

    func retry(_ request: Request) {
        pending.formUnion(request.ids.filter { directory[$0] != nil && directory[$0] == request.admissions[$0] })
    }
}

// When the app marks a conversation read by itself (decision D12; spec §6.3 and §8.6). Pure: Foundation
// only. Runs in the macOS XCTest harness against `mobile-team-bot-vectors.json` › `mobile.autoMarkRead`.
// Android has the identical contract in `teams/TeamsReadLogic.kt`.
enum TeamsReadLogic {
    /// The newest message must stay in the viewport this long. `nil` disables automatic mark-read.
    static let autoMarkReadMs: Int64? = 1000

    /// The `seq` to send as `lastReadSeq`, or `nil` for "do nothing". Never offline, never from the cache,
    /// never in the background, and only when the newest *rendered* message is ahead of the watermark and has
    /// been at the bottom of the viewport for at least `thresholdMs` (`atBottomMs` = how long it has been
    /// there, `nil` = not at the bottom).
    static func autoMarkReadSeq(
        online: Bool,
        fromCache: Bool,
        foreground: Bool,
        atBottomMs: Int64?,
        newestRenderedSeq: Int,
        lastReadSeq: Int,
        thresholdMs: Int64? = TeamsReadLogic.autoMarkReadMs
    ) -> Int? {
        guard let thresholdMs, online, !fromCache, foreground else { return nil }
        guard let atBottomMs, atBottomMs >= thresholdMs else { return nil }
        return newestRenderedSeq > lastReadSeq ? newestRenderedSeq : nil
    }
}
