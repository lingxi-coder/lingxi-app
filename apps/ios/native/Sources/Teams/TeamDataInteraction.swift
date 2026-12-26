import CryptoKit
import Foundation

struct ConversationData {
    struct Grant: Identifiable {
        let id: String
        let dataset: String
        let title: String
        let mode: String
        let canManage: Bool
        let canChangeMode: Bool
        let renewal: String?

        func request(mode: String) throws -> [String: Any] {
            let permitted = canChangeMode && ["edit", "live"].contains(mode) && (mode != self.mode || renewal != nil)
            guard canManage, mode == "revoke" || permitted else { throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED") }
            var request: [String: Any] = ["action": "access", "dataset": dataset, "grant": id, "mode": mode, "operation": UUID().uuidString]
            if mode != "revoke" { request["renewal"] = renewal }
            return request
        }
    }

    struct PendingAccess: Identifiable {
        let id: String
        let dataset: String
        let grant: String
        let title: String
        let mode: String

        var stopGrant: Grant {
            Grant(id: grant, dataset: dataset, title: title, mode: mode, canManage: true, canChangeMode: false, renewal: nil)
        }

        var request: [String: Any] {
            ["action": "access", "grant": grant, "dataset": dataset, "mode": mode, "operation": id]
        }
    }

    struct Proposal: Identifiable {
        let id: String
        let title: String
        let action: String
        let requester: String
        let bot: String?
        let dataset: String?
        let record: String?
        let fields: [[String: String]]
        let value: [String: Any]
        let previous: [String: Any]
        let teamOwned: Bool
        let canDecide: Bool
        let expiresAt: Date
        let saving: Bool
        let savingMode: String?

        var choosesMode: Bool { action == "create" && teamOwned }
        func decision(approve: Bool, edit: Bool) throws -> [String: Any] {
            guard canDecide, expiresAt > Date(), !saving || approve else {
                throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED")
            }
            var request: [String: Any] = ["action": "decide", "id": id, "decision": approve ? "approve" : "deny"]
            if approve && action == "create" {
                let mode = !teamOwned || edit ? "edit" : "live"
                guard !saving || savingMode == mode else { throw TeamMessageFailure(code: "DATA_CONFLICT") }
                request["mode"] = mode
            }
            return request
        }
    }

    let grants: [Grant]
    let proposals: [Proposal]
    let pendingAccess: [PendingAccess]

    init(_ bytes: Data) throws {
        let invalid = TeamMessageFailure(code: "INVALID_DATA")
        guard let root = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let access = root["grants"] as? [[String: Any]], let pending = root["proposals"] as? [[String: Any]] else { throw invalid }
        grants = try access.map { row in
            guard let id = row["grant"] as? String, !id.isEmpty,
                  let dataset = row["dataset"] as? String, !dataset.isEmpty,
                  let mode = row["mode"] as? String, ["live", "edit"].contains(mode) else { throw invalid }
            let renewal = row["renewal"] as? String
            if row["renewal"] != nil, renewal?.range(of: #"\A[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) == nil {
                throw invalid
            }
            return Grant(id: id, dataset: dataset, title: row["title"] as? String ?? dataset,
                         mode: mode, canManage: row["canManage"] as? Bool == true,
                         canChangeMode: row["canChangeMode"] as? Bool == true,
                         renewal: renewal)
        }
        pendingAccess = try (root["pendingAccess"] as? [[String: Any]] ?? []).map { row in
            guard let grant = row["grant"] as? String, !grant.isEmpty, let dataset = row["dataset"] as? String,
                  let operation = row["operation"] as? String, !operation.isEmpty,
                  let mode = row["mode"] as? String, ["live", "edit", "revoke"].contains(mode) else { throw invalid }
            return PendingAccess(id: operation, dataset: dataset, grant: grant,
                                 title: row["title"] as? String ?? dataset, mode: mode)
        }
        proposals = try pending.map { row in
            guard let id = row["id"] as? String, !id.isEmpty, let title = row["title"] as? String,
                  let action = row["action"] as? String, ["create", "insert", "patch"].contains(action),
                  let requester = row["requester"] as? String, let teamOwned = row["teamOwned"] as? Bool,
                  let expiry = row["expiresAt"] as? Double else { throw invalid }
            let fields = try (row["fields"] as? [[String: Any]] ?? []).map { field -> [String: String] in
                guard let name = field["id"] as? String, let type = field["type"] as? String else { throw invalid }
                return ["id": name, "label": field["label"] as? String ?? name, "type": type]
            }
            let value = row["value"] as? [String: Any] ?? [:]
            guard action == "create" ? !fields.isEmpty : !value.isEmpty else { throw invalid }
            return Proposal(id: id, title: title, action: action, requester: requester,
                            bot: row["botName"] as? String ?? row["sharedBotId"] as? String,
                            dataset: row["dataset"] as? String, record: row["record"] as? String,
                            fields: fields, value: value, previous: row["previous"] as? [String: Any] ?? [:],
                            teamOwned: teamOwned, canDecide: row["canDecide"] as? Bool == true,
                            expiresAt: Date(timeIntervalSince1970: expiry / 1000),
                            saving: row["saving"] as? Bool == true, savingMode: row["savingMode"] as? String)
        }
    }
}

/// A guest can only propose fields. Access, revision, partition and operation
/// identity are determined by the native host for the current mount.
struct VisualizationDraft {
    let record: String?
    let partition: String?
    let expectedRevision: Int?
    let updates: [String: Any]
    let opensForm: Bool

    init(action: String, input: [String: Any]) throws {
        let invalid = TeamMessageFailure(code: "INVALID_DATA_REQUEST")
        opensForm = action == "form"
        if opensForm {
            updates = [:]
            if Set(input.keys) == ["partition"], input["partition"] as? String == "default" {
                record = nil
                partition = "default"
                expectedRevision = nil
            } else {
                guard Set(input.keys) == ["record", "expectedRevision"],
                      let id = input["record"] as? String,
                      id.range(of: #"\A[A-Za-z0-9_-]{1,64}\z"#, options: .regularExpression) != nil,
                      let revision = input["expectedRevision"] as? NSNumber,
                      CFGetTypeID(revision) != CFBooleanGetTypeID(),
                      let number = revision as? Int, (1...9_007_199_254_740_991).contains(number) else { throw invalid }
                record = id
                partition = nil
                expectedRevision = number
            }
            return
        }
        guard let changes = input["changes"] as? [String: Any], !changes.isEmpty,
              changes.keys.allSatisfy({ $0.range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil }),
              JSONSerialization.isValidJSONObject(changes) else { throw invalid }
        updates = changes
        switch action {
        case "patch":
            guard let id = input["record"] as? String,
                  id.range(of: #"\A[A-Za-z0-9_-]{1,64}\z"#, options: .regularExpression) != nil,
                  let revision = input["expectedRevision"] as? NSNumber,
                  CFGetTypeID(revision) != CFBooleanGetTypeID(),
                  let number = revision as? Int, (1...9_007_199_254_740_991).contains(number) else { throw invalid }
            expectedRevision = number
            record = id
            partition = nil
        case "insert":
            guard input["partition"] == nil || input["partition"] is String else { throw invalid }
            record = nil
            expectedRevision = nil
            partition = input["partition"] as? String
        default: throw invalid
        }
    }

    func prepare(_ snapshot: [String: Any]) throws -> VisualizationWriteTarget {
        let denied = TeamMessageFailure(code: "DATA_ACCESS_REQUIRED")
        guard snapshot["access"] as? String == "edit", let schema = snapshot["schemaVersion"] as? Int, schema > 0,
              let data = snapshot["data"] as? [String: Any],
              (!opensForm && DistributionFeatures.localApps) || snapshot["requiresLocalApp"] as? Bool != true else { throw denied }
        let form = opensForm ? try VisualizationFormField.decode(snapshot["formFields"]) : nil
        if let record {
            guard let row = (data["records"] as? [[String: Any]])?.first, row["archived"] as? Bool != true,
                  let reference = row["reference"] as? [String: Any], reference["record"] as? String == record,
                  let revision = reference["revision"] as? Int, revision > 0, let partition = row["partition"] as? String,
                  let before = row["value"] as? [String: Any] else { throw denied }
            return .init(fields: ["record": record, "schemaVersion": schema, "expectedRevision": revision,
                                  "partition": partition], before: before, form: form)
        }
        guard snapshot["canInsert"] as? Bool == true else { throw denied }
        let allowed = snapshot["partitions"] as? [String]
        if partition == nil, let allowed, allowed.count > 1 {
            throw TeamMessageFailure(code: "INVALID_DATA_REQUEST")
        }
        let target = partition ?? allowed?.first ?? "default"
        guard !target.isEmpty, target.count <= 160, allowed?.contains(target) ?? true else {
            throw TeamMessageFailure(code: "INVALID_DATA_REQUEST")
        }
        return .init(fields: ["schemaVersion": schema, "partition": target], before: [:], form: form)
    }

    static func page(_ snapshot: [String: Any]) throws -> [String: Any] {
        guard var page = snapshot["data"] as? [String: Any] else { throw TeamMessageFailure(code: "DATA_UNAVAILABLE") }
        let managed = snapshot["requiresLocalApp"] as? Bool == true && !DistributionFeatures.localApps
        let access = managed ? "live" : (snapshot["access"] as? String ?? "live")
        page["access"] = access
        page["canInsert"] = access == "edit" && snapshot["canInsert"] as? Bool == true
        return page
    }
}

/// Only the authenticated binding read can declare the inputs. The guest
/// supplies a record locator, never labels, defaults, types or write values.
struct VisualizationFormField: Identifiable {
    enum Kind: String { case string, integer, number, boolean }
    let id: String
    let label: String
    let kind: Kind

    static func decode(_ source: Any?) throws -> [Self] {
        let invalid = TeamMessageFailure(code: "INVALID_DATA_REQUEST")
        guard let rows = source as? [[String: Any]], (1...32).contains(rows.count) else { throw invalid }
        var seen: Set<String> = []
        return try rows.map { row in
            guard let id = row["id"] as? String,
                  id.range(of: #"\A[A-Za-z_][A-Za-z0-9_]{0,63}\z"#, options: .regularExpression) != nil,
                  seen.insert(id).inserted, let label = row["label"] as? String,
                  !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  label.count <= 120, label.rangeOfCharacter(from: .controlCharacters) == nil,
                  let type = row["type"] as? String, let kind = Kind(rawValue: type) else { throw invalid }
            return Self(id: id, label: label, kind: kind)
        }
    }

    func parse(_ text: String) -> Any? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        switch kind {
        case .string: return text
        case .integer:
            guard let number = Int(trimmed), (-9_007_199_254_740_991...9_007_199_254_740_991).contains(number) else { return nil }
            return number
        case .number:
            guard let number = Double(trimmed), number.isFinite else { return nil }
            return number
        case .boolean: return Bool(trimmed)
        }
    }
}

struct VisualizationWriteTarget {
    let fields: [String: Any]
    let before: [String: Any]
    let form: [VisualizationFormField]?

    func text(_ field: VisualizationFormField, proposed: [String: Any], draft: [String: String]) -> String {
        if let typed = draft[field.id] { return typed }
        guard let initial = proposed[field.id] ?? before[field.id], !(initial is NSNull) else { return "" }
        return TeamDataValue.display(initial)
    }

    /// Rebase only the user's changed fields after a revision conflict. Values
    /// untouched in the previous form come from the newly authorized read.
    func formUpdates(proposed: [String: Any], draft: [String: String]) -> [String: Any]? {
        guard let form else { return nil }
        var updates: [String: Any] = [:]
        for field in form {
            let text = text(field, proposed: proposed, draft: draft)
            guard let parsed = field.parse(text) else { return nil }
            if let current = before[field.id] as? NSObject, current.isEqual(parsed) { continue }
            updates[field.id] = parsed
        }
        return updates.isEmpty ? nil : updates
    }

    func request(_ updates: [String: Any]) -> [String: Any] {
        var request = fields
        request[fields["record"] == nil ? "value" : "changes"] = updates
        return request
    }
}

/// Persist only a digest and a random operation ID, never record contents.
/// A lost response (including app suspension) reuses the original idempotency key.
@MainActor
struct VisualizationSubmission {
    private let key: String
    private let defaults: UserDefaults
    let operation: String

    init(card: TeamVisualizationTransfer.CacheKey, alias: String, request: [String: Any],
         defaults: UserDefaults = .standard) throws {
        let identity: [Any] = [card.uid, card.teamID, card.generation, card.channelGeneration ?? -1,
                               card.conversation, card.message, card.version, alias, request]
        let bytes = try JSONSerialization.data(withJSONObject: identity, options: [.sortedKeys])
        let digest = Data(SHA256.hash(data: bytes)).base64EncodedString()
        key = "lingxi.pending-visualization." + digest
        self.defaults = defaults
        operation = defaults.string(forKey: key) ?? UUID().uuidString
        defaults.set(operation, forKey: key)
    }

    func finish() {
        if defaults.string(forKey: key) == operation { defaults.removeObject(forKey: key) }
    }
}

enum TeamDataValue {
    static func display(_ value: Any?) -> String {
        guard let value else { return "—" }
        if let text = value as? String { return text }
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]) else { return "—" }
        return String(decoding: data, as: UTF8.self)
    }

    static func parse(_ text: String, like original: Any) -> Any? {
        if original is String { return text }
        guard let value = try? JSONSerialization.jsonObject(with: Data(text.utf8), options: [.fragmentsAllowed]) else { return nil }
        if let number = original as? NSNumber, let result = value as? NSNumber {
            return CFGetTypeID(number) == CFGetTypeID(result) ? result : nil
        }
        if original is NSNull && value is NSNull || original is NSArray && value is NSArray
            || original is NSDictionary && value is NSDictionary { return value }
        return nil
    }
}
