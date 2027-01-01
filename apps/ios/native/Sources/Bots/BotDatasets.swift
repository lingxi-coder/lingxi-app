import FirebaseAuth
import Foundation

struct BotTable: Identifiable, Sendable {
    let id: String
    let title: String
    let writable: Bool
}

@MainActor
enum BotDatasets {
    typealias Object = [String: Any]
    private static let session = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)

    static func send(_ uid: String, id: String, command: Object, mutation: Bool = false,
                     validate: () throws -> Void = {}) async throws -> Object {
        guard DistributionFeatures.datasetManagement, let user = Auth.auth().currentUser, user.uid == uid
        else { throw BotWorkspace.Failure.invalid }
        let token = try await user.getIDToken()
        var body: Object = ["protocol": DatasetResourceRef.protocolVersion, "dataset": id, "command": command]
        if mutation { body["operation"] = UUID().uuidString.replacingOccurrences(of: "-", with: "") }
        var request = URLRequest(url: TeamsApiOrigin.endpoint("v1/teams/datasets"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        try validate()
        try Task.checkCancellation()
        guard Auth.auth().currentUser === user else { throw BotWorkspace.Failure.invalid }
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { throw BotWorkspace.Failure.invalid }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 256 * 1024 else { throw BotWorkspace.Failure.invalid }
            data.append(byte)
        }
        guard Auth.auth().currentUser === user, let object = try JSONSerialization.jsonObject(with: data) as? Object
        else { throw BotWorkspace.Failure.invalid }
        return object
    }

    static func discover(_ uid: String) async throws -> [BotTable] {
        var result = [String: BotTable]()
        var cursor: String?
        var seen = Set<String>()
        repeat {
            var command: Object = ["action": "discover", "scope": ["kind": "mine"]]
            command["after"] = cursor
            let response = try await send(uid, id: "", command: command)
            guard let rows = response["resources"] as? [Object] else { throw BotWorkspace.Failure.invalid }
            for row in rows {
                guard row["via"] == nil || row["via"] is NSNull, let ref = row["reference"] as? Object,
                      ref["kind"] as? String == "dataset", let id = ref["dataset"] as? String else { continue }
                result[id] = BotTable(id: id, title: row["title"] as? String ?? id,
                    writable: row["access"] as? String == "edit" && (row["mode"] as? String ?? "stored") == "stored")
            }
            cursor = response["cursor"] as? String
            guard let cursor, seen.insert(cursor).inserted else { break }
        } while seen.count < 64
        return result.values.sorted { $0.title < $1.title }
    }

    /// The model cannot supply an identity, a share grant, an operation ID or a replacement server command.
    static func command(_ action: String, args: Object, description: Object) throws -> Object {
        if action == "query", args.count == 1, let query = args["query"] as? Object {
            return ["action": description["mode"] as? String == "live" ? "queryLive" : "query", "query": query]
        }
        func number(_ raw: Any?) -> Int? {
            guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
                  let value = Int(n.stringValue), (0...9_007_199_254_740_991).contains(value) else { return nil }
            return value
        }
        let key = action == "put" ? "value" : "changes"
        guard ["put", "patch"].contains(action), args.count == 4,
              let record = args["record"] as? String, let partition = args["partition"] as? String,
              let revision = number(args["expectedRevision"]),
              let schema = number(description["schemaVersion"]), schema > 0,
              let data = args[key] as? Object else { throw BotWorkspace.Failure.invalid }
        return ["action": action, "record": record, "partition": partition, "expectedRevision": revision,
                "schemaVersion": schema, key: data]
    }
}
