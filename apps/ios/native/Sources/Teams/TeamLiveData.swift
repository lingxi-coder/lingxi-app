import Foundation
import Observation

extension DatasetResourceRef {
    static func pageURL(origin: URL?, page: String, version: String) -> URL? {
        guard DistributionFeatures.datasetManagement, let origin, origin.scheme == "https", origin.host != nil, origin.user == nil, origin.password == nil,
              origin.query == nil, origin.fragment == nil, origin.path.isEmpty || origin.path == "/",
              var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = "/chat"
        parts.queryItems = [URLQueryItem(name: "datasetPage", value: page), URLQueryItem(name: "datasetVersion", value: version)]
        return parts.url
    }
}

// What a phone knows of a live dataset and of the account's data providers (Data API protocol 5): the plane a provider runs on, the
// table a cloud live dataset reads, the `queryLive` request for one page of it, and the reply. Pure logic; the views are
// `TeamLiveRecordsView` and `TeamProvidersView`.

/// Where a provider runs. A desktop provider is read through its owner's Mac, which a phone cannot do; a cloud provider is read by the service.
enum DatasetProviderPlane: Equatable, Sendable {
    case desktop, cloud

    init(wire: Any?) throws {
        switch wire as? String {
        case "desktop": self = .desktop
        case "cloud": self = .cloud
        default: throw TeamMessageFailure(code: "INVALID_DATA")
        }
    }
}

/// What a provider reads from: the kinds of `providers.kinds` in the contract.
enum DatasetProviderKind: Equatable, Sendable {
    case postgres, mysql, sqlite, mongodb, redis, files, objects

    init(wire: Any?) throws {
        switch wire as? String {
        case "postgres": self = .postgres
        case "mysql": self = .mysql
        case "sqlite": self = .sqlite
        case "mongodb": self = .mongodb
        case "redis": self = .redis
        case "files": self = .files
        case "objects": self = .objects
        default: throw TeamMessageFailure(code: "INVALID_DATA")
        }
    }
}

/// One row of the owner's `listProviders` reply. The credential is never in it; a cloud provider shows only a hint of where it points.
struct DatasetProvider: Equatable, Identifiable, Sendable {
    let id: String
    let kind: DatasetProviderKind
    let name: String
    let plane: DatasetProviderPlane
    /// The machine of a desktop provider.
    let device: String?
    /// The host and user, or the bucket, of a cloud provider.
    let hint: String?
    let enabled: Bool

    static func parse(_ json: [String: Any]) throws -> DatasetProvider {
        let plane = try DatasetProviderPlane(wire: json["plane"])
        guard let id = json["provider"] as? String, let name = json["name"] as? String, let enabled = json["enabled"] as? Bool else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        let device = json["device"] as? String
        if plane == .desktop && (device ?? "").isEmpty { throw TeamMessageFailure(code: "INVALID_DATA") }
        return DatasetProvider(id: id, kind: try DatasetProviderKind(wire: json["kind"]), name: name, plane: plane, device: device,
                               hint: (json["hint"] as? String).flatMap { $0.isEmpty ? nil : $0 }, enabled: enabled)
    }

    static func parseList(_ json: [String: Any]) throws -> [DatasetProvider] {
        guard let rows = json["providers"] as? [[String: Any]] else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return try rows.map(parse)
    }
}

/// A column a person can sort by or filter on, with what a typed filter value has to be for it.
struct LiveColumn: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case text, integer, number, boolean }
    let name: String
    let kind: Kind
}

/// The table a live dataset reads, as `describe` tells a reader: its columns (already cut to what the reader may see) and its key.
struct LiveTable: Equatable, Sendable {
    let title: String
    let columns: [LiveColumn]
    let key: [String]

    /// Keyset paging needs `orderBy` to end with the whole key, so it is on only when the reader sees every key column.
    var pageable: Bool { !key.isEmpty && key.allSatisfy { name in columns.contains { $0.name == name } } }

    static func parse(describe json: [String: Any], dataset: String) throws -> LiveTable {
        guard let schema = json["schema"] as? [String: Any], let properties = schema["properties"] as? [String: [String: Any]],
              let backing = json["backing"] as? [String: Any], let key = backing["key"] as? [String],
              key.allSatisfy({ !$0.isEmpty }) else { throw TeamMessageFailure(code: "INVALID_DATA") }
        let columns = properties.map { name, shape in LiveColumn(name: name, kind: kind(of: shape)) }
        let ordered = columns.sorted {
            let (a, b) = (key.firstIndex(of: $0.name), key.firstIndex(of: $1.name))
            switch (a, b) {
            case let (a?, b?): return a < b
            case (.some, nil): return true
            case (nil, .some): return false
            case (nil, nil): return $0.name < $1.name
            }
        }
        let title = (schema["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? dataset
        return LiveTable(title: title, columns: ordered, key: key)
    }

    private static func kind(of shape: [String: Any]) -> LiveColumn.Kind {
        let names: [String]
        if let single = shape["type"] as? String { names = [single] } else { names = (shape["type"] as? [String]) ?? [] }
        switch names.first(where: { $0 != "null" }) {
        case "integer": return .integer
        case "number": return .number
        case "boolean": return .boolean
        default: return .text
        }
    }
}

/// What a person asked of the rows: one column to sort by and one "equals" filter on one column. Nothing here picks the columns that come
/// back; the service answers with the ones the reader's projection allows.
struct LiveQuery: Equatable, Sendable {
    var sort: String?
    var descending = false
    var filterColumn: String?
    var filterText = ""

    /// The typed value of the filter, or nil when there is no filter or the text does not fit the column.
    func filterValue(in table: LiveTable) -> Any? {
        guard let name = filterColumn, let column = table.columns.first(where: { $0.name == name }) else { return nil }
        let text = filterText
        switch column.kind {
        case .text: return text.isEmpty ? nil : text
        case .integer: return Int64(text.trimmingCharacters(in: .whitespaces)).map { $0 as Any }
        case .number:
            guard let value = Double(text.trimmingCharacters(in: .whitespaces)), value.isFinite else { return nil }
            return value
        case .boolean:
            switch text.trimmingCharacters(in: .whitespaces).lowercased() {
            case "true": return true
            case "false": return false
            default: return nil
            }
        }
    }

    /// Whether the filter is off or well formed.
    func valid(in table: LiveTable) -> Bool { filterColumn == nil || filterValue(in: table) != nil }

    /// The `query` of a `queryLive` command: no `select` (the service gives every column the reader may have), the filter, the order with the
    /// key last, and the cursor of the page before when there is one.
    func command(in table: LiveTable, after: [Any]? = nil) -> [String: Any] {
        var query: [String: Any] = [:]
        if let value = filterValue(in: table), let column = filterColumn {
            query["where"] = ["field": column, "op": "eq", "value": value] as [String: Any]
        }
        let direction = descending ? "desc" : "asc"
        let primary = sort ?? (table.pageable ? table.key.first : nil)
        var order: [[String: String]] = []
        if table.pageable {
            // The key ends the order. A key column sorted on keeps its place in the key, so a composite key is sorted from its first column.
            order = table.key.map { ["field": $0, "dir": $0 == primary ? direction : "asc"] }
            if let primary, !table.key.contains(primary) { order.insert(["field": primary, "dir": direction], at: 0) }
        } else if let primary {
            order = [["field": primary, "dir": direction]]
        }
        if !order.isEmpty { query["orderBy"] = order }
        if table.pageable, let after { query["after"] = after }
        return query
    }
}

struct LiveRow: Identifiable, Equatable, Sendable {
    struct Cell: Equatable, Sendable {
        let column: String
        /// Nil for a null.
        let value: String?
    }
    let id: Int
    let cells: [Cell]
}

/// The rows read so far and where the next page starts.
struct LiveRecords {
    private(set) var rows: [LiveRow] = []
    private(set) var after: [Any]?

    var hasMore: Bool { after != nil }

    /// Adds one `queryLive` reply. Only the columns the reply carries are shown, the table's columns first.
    mutating func append(_ reply: [String: Any], table: LiveTable) throws {
        guard let objects = reply["rows"] as? [[String: Any]], let truncated = reply["truncated"] as? Bool else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        let cursor = reply["after"] as? [Any]
        if truncated && table.pageable && (cursor ?? []).isEmpty { throw TeamMessageFailure(code: "INVALID_DATA") }
        let known = table.columns.map(\.name)
        let knownNames = Set(known)
        for object in objects {
            let names = known.filter { object[$0] != nil } + object.keys.filter { !knownNames.contains($0) }.sorted()
            rows.append(LiveRow(id: rows.count, cells: names.map { LiveRow.Cell(column: $0, value: Self.text(object[$0])) }))
        }
        after = truncated && table.pageable ? cursor : nil
    }

    static func text(_ value: Any?) -> String? {
        switch value {
        case nil, is NSNull: return nil
        case let string as String: return string
        case let number as NSNumber:
            return CFGetTypeID(number) == CFBooleanGetTypeID() ? (number.boolValue ? "true" : "false") : number.stringValue
        case let other?:
            guard JSONSerialization.isValidJSONObject(other), let data = try? JSONSerialization.data(withJSONObject: other, options: [.sortedKeys]) else {
                return String(describing: other)
            }
            return String(decoding: data, as: UTF8.self)
        }
    }
}

/// A filter change invalidates every outstanding page, including user-initiated pagination.
@MainActor @Observable
final class LivePages {
    typealias Read = @MainActor ([String: Any]) async throws -> [String: Any]
    private(set) var records = LiveRecords()
    private(set) var loading = false
    private(set) var failure: LiveFailure?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var active: Task<Void, Never>?
    @ObservationIgnored private var base: (LiveTable, LiveQuery)?

    func cancel() {
        revision &+= 1
        active?.cancel()
        active = nil
        loading = false
    }

    @discardableResult
    func load(table: LiveTable, query: LiveQuery, more: Bool = false, read: @escaping Read) -> Task<Void, Never>? {
        if more {
            guard !loading, records.hasMore, base?.0 == table, base?.1 == query else { return nil }
        } else {
            cancel()
            records = LiveRecords()
            base = (table, query)
        }
        revision &+= 1
        let request = revision
        let command = query.command(in: table, after: more ? records.after : nil)
        loading = true
        failure = nil
        let work = Task { @MainActor [weak self] in
            defer {
                if self?.revision == request { self?.active = nil; self?.loading = false }
            }
            do {
                try Task.checkCancellation()
                let reply = try await read(command)
                guard let self, self.revision == request, !Task.isCancelled else { return }
                try self.records.append(reply, table: table)
            } catch is CancellationError {
                return
            } catch {
                guard let self, self.revision == request, !Task.isCancelled else { return }
                let failure = LiveFailure(error)
                if failure == .access {
                    self.records = LiveRecords()
                    self.base = nil
                }
                self.failure = failure
            }
        }
        active = work
        return work
    }
}

/// What a failed read or removal tells a person. The service's codes are the contract's `providers.errors`, `live.errors` and `query.errors`.
enum LiveFailure: Equatable, Sendable {
    /// `PROVIDER_BUSY`: at the provider's limit, so try again shortly.
    case busy
    /// `PROVIDER_DISABLED`: its owner turned the provider off.
    case disabled
    /// `PROVIDER_CREDENTIAL`: the provider refused the stored credential.
    case credential
    /// `DATA_ACCESS_REQUIRED` and `LIVE_GRANT_CHANGED`: the share is gone or was changed.
    case access
    /// A query code (lowercase) or an address the provider may no longer be reached on: this table cannot be read.
    case unreadable
    /// `PROVIDER_IN_USE`: a live dataset still reads through the provider.
    case inUse
    case unavailable

    private static let queryCodes: Set<String> = [
        "invalid_query", "limit_exceeded", "projection_exceeds_grant", "unsupported_by_provider", "partition_empty",
        "scan_budget_exceeded", "provider_unavailable",
    ]

    init(code: String?) {
        switch code {
        case "PROVIDER_BUSY": self = .busy
        case "PROVIDER_DISABLED": self = .disabled
        case "PROVIDER_CREDENTIAL": self = .credential
        case "DATA_ACCESS_REQUIRED", "LIVE_GRANT_CHANGED", "STALE_MEMBERSHIP", "STALE_CHANNEL_MEMBERSHIP", "MEMBERSHIP_REQUIRED", "INVALID_SESSION", "SIGN_IN_REQUIRED", "CONVERSATION_REQUIRED", "DATA_NOT_FOUND": self = .access
        case "PROVIDER_ADDRESS": self = .unreadable
        case "PROVIDER_IN_USE": self = .inUse
        case let code? where Self.queryCodes.contains(code): self = .unreadable
        default: self = .unavailable
        }
    }

    init(_ error: Error) { self.init(code: (error as? TeamMessageFailure)?.code) }

    /// The catalog key of the message.
    var messageKey: String {
        switch self {
        case .busy: "teams_live_busy"
        case .disabled: "teams_live_disabled"
        case .credential: "teams_live_credential"
        case .access: "teams_live_access"
        case .unreadable: "teams_live_unreadable"
        case .inUse: "teams_providers_in_use"
        case .unavailable: "teams_providers_failed"
        }
    }
}
