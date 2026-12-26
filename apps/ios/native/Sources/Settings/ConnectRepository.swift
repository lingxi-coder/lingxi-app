import Foundation

// Persistent configurations follow the UID. Deferred work belongs to just
// one login, including when the same user signs out and back in.
struct ConnectOwner: Equatable, Sendable {
    let uid: String?
    let generation: UUID

    func owns<Value>(_ item: ConnectPending<Value>) -> Bool { item.owner == self }

    static func isLocalSettings(route: String, params: [String: String]) -> Bool {
        route == "settings/im-channels" && params.isEmpty
    }
}

struct ConnectPending<Value: Equatable>: Equatable {
    let owner: ConnectOwner
    let value: Value
}

struct ConnectChannel: Decodable, Identifiable, Sendable {
    let id: String
    let label: String
    let fields: [String]
    let senderHint: String?

    static func catalog() throws -> [Self] {
        guard let url = Bundle.main.url(forResource: "channels", withExtension: "json") else {
            throw CocoaError(.fileNoSuchFile)
        }
        return try JSONDecoder().decode([Self].self, from: Data(contentsOf: url))
    }

    static func secret(_ key: String) -> Bool {
        key.hasSuffix("TOKEN") || key.hasSuffix("SECRET") || key == "API_KEY"
    }

    static let numericSenderChannels: Set<String> = ["telegram", "discord", "zulip"]

    private static func canonicalHost(_ text: String) -> Bool {
        let authority = text.dropFirst("https://".count)
        if authority.first == "[" { return true }
        let host = String(authority.prefix { $0 != ":" && $0 != "/" })
        guard let last = host.split(separator: ".").last,
              last.range(of: #"^(?:[0-9]+|0[xX][0-9A-Fa-f]*)$"#, options: .regularExpression) != nil else { return true }
        let octets = host.components(separatedBy: ".")
        return octets.count == 4 && octets.allSatisfy { part in
            guard let number = UInt8(part) else { return false }
            return String(number) == part
        }
    }

    static func valid(_ key: String, _ value: String, channel: String = "") -> Bool {
        let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.utf16.count <= 8192,
              text.rangeOfCharacter(from: CharacterSet(charactersIn: "\u{0}\r\n")) == nil else { return false }
        switch key {
        case "PORT":
            return text.allSatisfy { $0.isASCII && $0.isNumber } && (1024...65535).contains(Int(text) ?? 0)
        case "ALLOW", "ROOMS":
            return text.components(separatedBy: ",").allSatisfy {
                let id = $0.trimmingCharacters(in: .whitespacesAndNewlines)
                return !id.isEmpty && id.utf16.count <= 2048 && id != "*" &&
                    (key != "ALLOW" || !numericSenderChannels.contains(channel) || id.allSatisfy { $0.isASCII && $0.isNumber })
            }
        case "GRAPH_VERSION": return text.range(of: #"^v[0-9]+\.[0-9]+$"#, options: .regularExpression) != nil
        case "APP_ID" where channel == "feishu" || channel == "lark":
            return text.range(of: #"^cli_[0-9a-fA-F]{16}$"#, options: .regularExpression) != nil
        case "PAGE_ID", "PHONE_ID", "ACCOUNT_ID": return text.allSatisfy { $0.isASCII && $0.isNumber }
        case "SERVER":
            let origin = #"^https://(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?::[1-9][0-9]{0,4})?/?$"#
            guard text.range(of: origin, options: .regularExpression) != nil, canonicalHost(text),
                  let url = URLComponents(string: text), let host = url.host, !host.isEmpty,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                  (url.port ?? 0) <= 65535 else { return false }
            return url.path.isEmpty || url.path == "/"
        default: return true
        }
    }
}

struct ConnectRecord {
    var fields: [String: String]
    var saved: Set<String>

    func hasChanges(_ draft: [String: String]) -> Bool {
        fields.contains { key, value in value != (draft[key] ?? "") } ||
            draft.contains { key, value in fields[key] == nil && !value.isEmpty }
    }

    func canKeep(_ key: String, draft: [String: String]) -> Bool {
        saved.contains(key) && fields["SERVER"] == draft["SERVER"]?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// One device-only Keychain item per channel, isolated by signed-in account.
struct ConnectRepository {
    let storage: any IosSecureStorage
    private let service: String
    private let isCurrent: @MainActor @Sendable () -> Bool

    init(storage: any IosSecureStorage, uid: String?, isCurrent: @escaping @MainActor @Sendable () -> Bool = { true }) {
        self.storage = storage
        self.isCurrent = isCurrent
        service = "connect.v1." + (uid.map { "user." + $0 } ?? "guest")
    }

    func checkOwner() async throws {
        guard await isCurrent() else { throw CancellationError() }
        try Task.checkCancellation()
    }

    func list() async throws -> Set<String> {
        Set(try await storage.list(service: service))
    }

    private func read(_ id: String) async throws -> [String: String]? {
        guard var data = try await storage.retrieve(service: service, account: id) else { return nil }
        defer { data.resetBytes(in: 0..<data.count) }
        return try JSONDecoder().decode([String: String].self, from: data)
    }

    func load(_ channel: ConnectChannel) async throws -> ConnectRecord {
        guard let values = try await read(channel.id) else { throw CocoaError(.fileNoSuchFile) }
        let visible = values.filter { channel.fields.contains($0.key) && !ConnectChannel.secret($0.key) }
        let saved = channel.fields.filter { ConnectChannel.secret($0) && values[$0]?.isEmpty == false }
        return ConnectRecord(fields: visible, saved: Set(saved))
    }

    func save(_ channel: ConnectChannel, draft: [String: String], creating: Bool) async throws {
        let previous = try await read(channel.id)
        guard creating == (previous == nil) else { throw CocoaError(.fileWriteUnknown) }
        var values: [String: String] = [:]
        for key in channel.fields {
            var value = draft[key]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if value.isEmpty, ConnectChannel.secret(key),
               previous?["SERVER"] == draft["SERVER"]?.trimmingCharacters(in: .whitespacesAndNewlines) {
                value = previous?[key] ?? ""
            }
            guard ConnectChannel.valid(key, value, channel: channel.id) else { throw CocoaError(.fileWriteInvalidFileName) }
            values[key] = value
        }
        var data = try JSONEncoder().encode(values)
        defer { data.resetBytes(in: 0..<data.count) }
        try await checkOwner()
        try await storage.store(service: service, account: channel.id, blob: data)
    }

    func remove(_ id: String) async throws {
        try await checkOwner()
        try await storage.delete(service: service, account: id)
    }
}
