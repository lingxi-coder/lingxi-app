import Darwin
import Foundation

struct InboxLocalSession: Equatable, Sendable {
    let session: ProjectSessionSummary
    let scope: ConversationScope
    let context: String?
    var ref: InboxRef?

    var sessionID: String { canonicalSessionID(session.sessionId) }

    struct Projection: Sendable {
        var account: String?
        var sourceID: String?
        var rows: [InboxRow] = []
        var activity: [String: InboxAssistantActivity] = [:]
        var sessions: [String: InboxLocalSession] = [:]
        fileprivate var pending: [Int] = []
        var needsActionRetry: Bool { !pending.isEmpty }
    }

    private static var activityDirectory: URL {
        URL(fileURLWithPath: MobileUserStorage.directories().configHome, isDirectory: true)
            .appending(path: "inbox-activity", directoryHint: .isDirectory)
    }

    static func readActivity(_ ref: InboxRef, after: Int, through: Int) -> [InboxAssistantReadEntry] {
        let root = activityDirectory
        guard ref.kind == .assistant, after >= 0, through > after,
              let id = UUID(uuidString: ref.conversationId)?.uuidString.lowercased(),
              let currentSource = try? String(contentsOf: root.appending(path: "source-id"), encoding: .utf8),
              currentSource.trimmingCharacters(in: .whitespacesAndNewlines) == ref.sourceId else { return [] }
        let directory = root.appending(path: id + "/entries", directoryHint: .isDirectory)
        let decoder = JSONDecoder()
        var page: [InboxAssistantReadEntry] = []
        for cursor in (after + 1)...(after + min(50, through - after)) {
            let path = directory.appending(path: "\(cursor).json")
            guard !Task.isCancelled,
                  let info = try? path.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  info.isRegularFile == true, let bytes = info.fileSize, (1...4_096).contains(bytes),
                  let data = try? Data(contentsOf: path),
                  let entry = try? decoder.decode(InboxAssistantReadEntry.self, from: data),
                  entry.cursor == cursor else { break }
            page.append(entry)
        }
        return page
    }

    private static func pendingActions(at directory: URL, activity: InboxAssistantActivity) -> InboxAssistantPendingActions? {
        guard activity.pendingActionCount > 0, activity.pendingActionCount <= InboxAssistantPendingActions.limit,
              let info = try? directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
              info.isDirectory == true, info.isSymbolicLink != true else { return nil }
        let path = directory.appending(path: "actions.json")
        let limit = InboxAssistantPendingActions.byteLimit
        guard let file = try? path.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
              file.isRegularFile == true, file.isSymbolicLink != true, let bytes = file.fileSize,
              (1...limit).contains(bytes) else { return nil }
        let descriptor = Darwin.open(path.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { return nil }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        guard let data = try? handle.read(upToCount: limit + 1) else { return nil }
        return InboxAssistantPendingActions.decode(data, for: activity)
    }

    static func load(_ catalog: [InboxLocalSession], account: String? = nil,
                     previous: Projection? = nil, refreshing sessionID: String? = nil,
                     retryPendingOnly: Bool = false, from directory: URL? = nil,
                     readSummary: (URL) throws -> Data = { try Data(contentsOf: $0) }) -> Projection {
        let root = directory ?? activityDirectory
        guard let raw = try? String(contentsOf: root.appending(path: "source-id"), encoding: .utf8),
              let sourceID = UUID(uuidString: raw.trimmingCharacters(in: .whitespacesAndNewlines))?.uuidString.lowercased() else {
            return Projection()
        }

        let decoder = JSONDecoder()
        let cached = previous?.account == account && previous?.sourceID == sourceID ? previous : nil
        let activeID = sessionID.map(canonicalSessionID)
        // Retries use the same catalog as the initial load. Refresh only
        // the rows whose sidecar was missing, including their summary version.
        let retry = retryPendingOnly ? cached : nil
        var result = retry ?? Projection(account: account, sourceID: sourceID)
        result.pending = []
        func project(_ source: InboxLocalSession, replacing index: Int? = nil) {
            var entry = source
            guard let id = UUID(uuidString: entry.sessionID)?.uuidString.lowercased() else { return }
            let ref = InboxRef(kind: .assistant, sourceId: sourceID, conversationId: id, generation: 1)
            entry.ref = ref
            var row = InboxRow(key: ref.key, ref: ref, category: .assistant,
                               title: entry.session.title, context: entry.context,
                               lastActivityAt: Int64(entry.session.updatedAt.timeIntervalSince1970 * 1_000),
                               archived: entry.session.isArchived)
            let activity: InboxAssistantActivity?
            // Entries carry their catalog metadata and source. Recheck the active
            // session and delayed sidecars, reusing only unchanged owners.
            if let cached, cached.sessions[ref.key] == entry, activeID != id,
               let prior = cached.activity[ref.key], prior.notificationActions != nil {
                activity = prior
            } else {
                let directory = root.appending(path: id, directoryHint: .isDirectory)
                if let data = try? readSummary(directory.appending(path: "summary.json")), data.count <= 4_096,
                   var decoded = try? decoder.decode(InboxAssistantActivity.self, from: data),
                   decoded.sourceId == sourceID, decoded.cursor >= 0, decoded.sourceRevision >= 0,
                   decoded.pendingActionCount >= 0, (0...decoded.cursor).contains(decoded.baselineCursor) {
                    decoded.exactPendingActions = pendingActions(at: directory, activity: decoded)
                    activity = decoded
                } else { activity = nil }
            }
            result.activity[ref.key] = activity
            if let activity {
                if activity.notificationActions == nil { result.pending.append(index ?? result.rows.count) }
                row = InboxAssistantSummary(activity: activity).updating(row)
                switch activity.previewKind {
                case "reply": row.preview = String(localized: "inbox_preview_reply")
                case "taskResult": row.preview = String(localized: "inbox_preview_task_completed")
                case "failure": row.preview = String(localized: "inbox_preview_task_failed")
                default: break
                }
            }
            if let index { result.rows[index] = row }
            else {
                result.rows.append(row)
                result.sessions[ref.key] = entry
            }
        }
        if let retry {
            for index in retry.pending {
                if Task.isCancelled { return result }
                if let entry = retry.sessions[retry.rows[index].key] { project(entry, replacing: index) }
            }
        } else {
            for entry in catalog {
                if Task.isCancelled { return result }
                project(entry)
            }
        }
        return result
    }
}
