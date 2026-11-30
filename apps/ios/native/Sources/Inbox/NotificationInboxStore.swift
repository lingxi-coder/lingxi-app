import Foundation
import Observation
import UserNotifications

struct NotificationRow: Codable, Sendable, Identifiable, Equatable {
    let id: String
    let key: String
    let generation: Int
    let through: Int
    let kind: String
    let title: String
    let sourceLabel: String
    let lastActivityAt: Int64
    var seenAt: Int64?
    var result: String?
    var offerId: String?
    var messageId: String?
    var taskId: String?
    var deliverable: Bool?

    var target: InboxNoticeTarget { .init(through: through, messageId: messageId, taskId: taskId) }
    var ref: InboxRef? { InboxRef(key: key, generation: generation) }

    static func validID(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

struct NotificationPage: Codable {
    let items: [NotificationRow]
    let next: InboxCursor?
}

@MainActor
@Observable
final class NotificationInboxStore {
    private(set) var items: [NotificationRow] = []
    private(set) var count = 0
    private(set) var loading = false
    private(set) var offline = false
    private(set) var hasMore = false

    private struct Change: Codable, Equatable {
        var ids: [String] = []
        var key: String?
        var generation: Int?
        var messageIds: [String] = []

        var command: [String: Any] {
            if let key, let generation {
                return ["action": "notificationObserved", "key": key, "generation": generation, "messageIds": messageIds]
            }
            return ["action": "notificationSeen", "ids": ids]
        }
    }
    private struct State: Codable {
        var queue: [Change] = []
        var local: [NotificationRow] = []
        var page: NotificationPage?
        var verifiedAt: Int64 = 0
        var count: Int = 0
    }
    private struct Count: Decodable { let count: Int }
    private struct Item: Decodable { let item: NotificationRow }

    @ObservationIgnored private var uid: String?
    @ObservationIgnored private var file: URL?
    @ObservationIgnored private var state = State()
    @ObservationIgnored private var version = 0
    @ObservationIgnored private var isShown = false
    @ObservationIgnored private var readTask: Task<Void, Never>?
    @ObservationIgnored private var writeTask: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    @ObservationIgnored private var next: InboxCursor?
    @ObservationIgnored private var cloud: [NotificationRow] = []

    var startAt: Int64 {
        let defaults = UserDefaults.standard, key = "notificationCenter.startedAt"
        if let saved = defaults.object(forKey: key) as? NSNumber { return saved.int64Value }
        let at = InboxPush.now
        defaults.set(at, forKey: key)
        return at
    }

    func configure(_ uid: String?) {
        _ = startAt
        self.uid = uid
        version += 1
        readTask?.cancel(); writeTask?.cancel(); retry?.cancel(); expiry?.cancel()
        readTask = nil; writeTask = nil
        let scope = uid.map { "account:" + $0 } ?? "guest"
        let path = URL.applicationSupportDirectory.appending(path: "NotificationCenter/" + InboxFiles.accountKey(scope) + "/state.json")
        file = path
        state = (try? JSONDecoder().decode(State.self, from: Data(contentsOf: path))) ?? State()
        state.local = state.local.filter { $0.lastActivityAt >= InboxPush.now - 2_592_000_000 }
        cloud = cacheValid ? state.page?.items ?? [] : []
        next = cacheValid ? state.page?.next : nil
        offline = uid != nil
        loading = false
        publish()
        if !IsolatedSimulatorTesting.enabled { changed() }
    }

    func show(_ shown: Bool) {
        isShown = shown
        if shown { changed() }
    }

    func changed() {
        refresh(loadRows: isShown)
        drain()
    }

    func more() {
        guard let next, !loading else { return }
        refresh(loadRows: true, after: next)
    }

    private var cacheValid: Bool { state.verifiedAt + 300_000 > InboxPush.now }

    private func refresh(loadRows: Bool, after: InboxCursor? = nil) {
        guard let uid, !IsolatedSimulatorTesting.enabled else { return }
        let life = version
        readTask?.cancel()
        readTask = Task { [weak self] in
            guard let self else { return }
            loading = loadRows
            let transport = InboxTransport(uid: uid)
            do {
                let tally: Count = try await transport.request(["action": "notificationCount"])
                var cursor = after
                var loaded: [NotificationRow] = []
                if loadRows {
                    repeat {
                        var query: [String: Any] = ["action": "notices"]
                        if let cursor { query["after"] = ["lastActivityAt": cursor.lastActivityAt, "key": cursor.key] }
                        let page: NotificationPage = try await transport.request(query)
                        loaded += page.items
                        cursor = page.next
                    } while after == nil && cursor != nil && loaded.count < cloud.count
                }
                guard life == version, !Task.isCancelled else { return }
                state.count = tally.count
                if loadRows {
                    var seen = Set<String>()
                    cloud = ((after == nil ? [] : cloud) + loaded).filter { seen.insert($0.id).inserted }
                    next = cursor
                    state.page = NotificationPage(items: cloud, next: cursor)
                    state.verifiedAt = InboxPush.now
                }
                save()
                loading = false
                offline = false
                publish()
            } catch is CancellationError { return }
            catch {
                guard life == version, !Task.isCancelled else { return }
                loading = false
                offline = true
                if case let InboxTransportError.response(failure) = error, failure.status == 401 || failure.status == 403 {
                    next = nil; cloud = []; state.page = nil; state.count = 0; state.verifiedAt = 0
                    save()
                }
                publish()
                expiry?.cancel()
                expiry = Task { [weak self] in
                    guard let self else { return }
                    try? await Task.sleep(for: .milliseconds(max(0, state.verifiedAt + 300_000 - InboxPush.now)))
                    if offline && !Task.isCancelled { publish() }
                }
            }
        }
    }

    func open(_ id: String) async -> NotificationRow? {
        guard NotificationRow.validID(id) else { return nil }
        if let index = state.local.firstIndex(where: { $0.id == id }) {
            let item = state.local[index]
            if item.seenAt == nil {
                state.local[index].seenAt = InboxPush.now
                save(); publish()
            }
            return item
        }
        guard let uid else { return nil }
        let life = version
        var item = cacheValid ? cloud.first { $0.id == id } : nil
        if !offline || item == nil {
            do {
                let response: Item = try await InboxTransport(uid: uid).request(["action": "notice", "id": id])
                item = response.item
            } catch is CancellationError { return nil }
            catch let InboxTransportError.response(failure) {
                if (400..<500).contains(failure.status) && failure.status != 429 { return nil }
            } catch {}
        }
        guard life == version, let item, item.id == id else { return nil }
        if item.seenAt == nil {
            enqueue(Change(ids: [id]))
            drain()
        }
        return item
    }

    func observe(_ ref: InboxRef, messageID: String) {
        guard uid != nil, ref.generation > 0 else { return }
        enqueue(Change(key: ref.key, generation: ref.generation, messageIds: [messageID]))
        drain()
    }

    func insertLocal(_ row: NotificationRow) {
        guard row.lastActivityAt >= startAt, !state.local.contains(where: { $0.id == row.id }) else { return }
        state.local.insert(row, at: 0)
        state.local = Array(state.local.prefix(1_000))
        save(); publish()
    }

    func resolveLocal(_ key: String) {
        var changed = false
        for index in state.local.indices where state.local[index].key == key && state.local[index].result == "pending" {
            state.local[index].result = "processed"
            state.local[index].seenAt = state.local[index].seenAt ?? InboxPush.now
            changed = true
        }
        if changed { save(); publish() }
    }

    private func enqueue(_ change: Change) {
        guard !state.queue.contains(change) else { return }
        state.queue.append(change)
        save()
        publish()
    }

    private func drain() {
        guard let uid, writeTask == nil, !IsolatedSimulatorTesting.enabled else { return }
        retry?.cancel()
        let life = version
        writeTask = Task { [weak self] in
            guard let self else { return }
            var sent = false
            defer {
                if life == version {
                    writeTask = nil
                    if sent { refresh(loadRows: isShown) }
                }
            }
            while let head = state.queue.first, life == version && !Task.isCancelled {
                do {
                    let _: InboxTransport.Ack = try await InboxTransport(uid: uid).request(head.command)
                } catch is CancellationError { return }
                catch {
                    if case let InboxTransportError.response(failure) = error,
                       [400, 403, 404, 409].contains(failure.status) {
                        // The original source was removed or its access changed.
                    } else {
                        retry = Task { [weak self] in
                            do { try await Task.sleep(for: .seconds(5)) } catch { return }
                            self?.drain()
                        }
                        return
                    }
                }
                guard life == version, !Task.isCancelled else { return }
                state.queue.removeFirst()
                save()
                sent = true
            }
        }
    }

    private func save() {
        guard let file, let bytes = try? JSONEncoder().encode(state) else { return }
        try? InboxFiles.write(bytes, to: file)
    }

    private func publish() {
        let ids = Set(state.queue.flatMap(\.ids))
        let observed = Set(state.queue.flatMap { change in
            change.messageIds.map { "\(change.key ?? "")/\(change.generation ?? 0)/\($0)" }
        })
        var pending = 0
        let page = offline && !cacheValid ? [] : cloud
        items = (page.map { row in
            guard row.seenAt == nil, ids.contains(row.id) ||
                row.messageId.map({ observed.contains("\(row.key)/\(row.generation)/\($0)") }) == true else { return row }
            var value = row
            value.seenAt = 0
            pending += 1
            return value
        } + state.local).sorted {
            $0.lastActivityAt == $1.lastActivityAt ? $0.id < $1.id : $0.lastActivityAt > $1.lastActivityAt
        }
        let updated = max(0, state.count - pending) + state.local.filter { $0.seenAt == nil }.count
        if count != updated {
            count = updated
            if !IsolatedSimulatorTesting.enabled { Task { try? await UNUserNotificationCenter.current().setBadgeCount(updated) } }
        }
        hasMore = next != nil && !offline
    }
}

func notificationGroups(_ rows: [NotificationRow]) -> [[NotificationRow]] {
    var groups: [[NotificationRow]] = []
    for row in rows {
        if let first = groups.last?.first, row.kind == "message", first.kind == "message",
           row.key.hasPrefix("team:"), row.key == first.key, row.generation == first.generation {
            groups[groups.count - 1].append(row)
        } else { groups.append([row]) }
    }
    return groups
}
