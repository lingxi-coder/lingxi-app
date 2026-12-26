import Foundation

/// The native adapter for packages/deep-links. Parsing only describes a destination.
struct CanonicalDeepLink: Codable, Equatable, Sendable, Identifiable {
    let route: String
    let params: [String: String]
    let payloadJSON: String?
    var id: String { route + params.sorted { $0.key < $1.key }.description + (payloadJSON ?? "") }
    var parts: [String] { route.split(separator: "/").map(String.init) }
    var payload: [String: Any] {
        guard let payloadJSON, let data = payloadJSON.data(using: .utf8) else { return [:] }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    func newConversationMode(defaultMode: SessionMode) -> SessionMode {
        params["mode"].flatMap(SessionMode.init(rawValue:)) ?? defaultMode
    }

    func needsContextRebind(workspace: String, mode: String) -> Bool {
        guard !["session", "new", "project", "market", "apps", "remote", "team"].contains(parts[0]) else { return false }
        return params["workspace"].map { $0 != workspace } == true
            || params["mode"].map { $0 != mode } == true
    }

    static func parse(_ raw: String) -> Self? {
        guard raw.range(of: "%(?![0-9a-fA-F]{2})", options: .regularExpression) == nil,
              !raw.unicodeScalars.contains(where: { $0.value <= 32 || $0.value == 127 }),
              let url = URL(string: raw) else { return nil }
        return parse(url)
    }

    static func parse(_ url: URL) -> Self? {
        parse(url, teamOrigin: TeamsApiOrigin.url, teamScheme: TeamInvitation.nativeScheme)
    }

    static func parse(_ url: URL, teamOrigin: URL, teamScheme: String) -> Self? {
        let raw = url.absoluteString
        guard raw.utf8.count <= 32768,
              !raw.unicodeScalars.contains(where: { $0.value <= 32 || $0.value == 127 }),
              raw.range(of: "%(?![0-9a-fA-F]{2})", options: .regularExpression) == nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil else { return nil }
        let scheme = components.scheme?.lowercased(), encoded: String
        if scheme == "https", components.percentEncodedPath.hasPrefix("/open/") {
            encoded = String(components.percentEncodedPath.dropFirst(6))
        } else if components.port == nil, scheme == "lingxi" || scheme == teamScheme {
            encoded = (components.host ?? "") + components.percentEncodedPath
        } else { return nil }
        let segments = encoded.split(separator: "/", omittingEmptySubsequences: false).map { String($0).removingPercentEncoding }
        guard segments.allSatisfy({ value in
            guard let value else { return false }
            return !value.isEmpty && value != "." && value != ".." && !value.contains("/") && !value.contains("\\") && !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 })
        }) else { return nil }
        let parts = segments.compactMap { $0 }
        let teamInvite = parts == ["team", "join"] || parts == ["team", "join-channel"]
        if scheme == "https" {
            if teamInvite {
                guard TeamInvitation.matches(components, origin: teamOrigin) else { return nil }
            } else {
                guard components.host?.lowercased() == "lingxios.net", components.port == nil else { return nil }
            }
        } else if scheme != (teamInvite ? teamScheme : "lingxi") { return nil }
        let simple: Set<String> = ["session", "project", "settings", "provider", "terminal", "apps", "market"]
        if !DistributionFeatures.localApps {
            if parts.first == "apps" || (parts.first == "market" && parts.count == 2) { return nil }
            if parts.first == "extensions", let name = parts.last?.split(separator: "@").first,
               ["local-app", "local-app-builder"].contains(String(name)) { return nil }
        }
        let friendRoute = parts.count == 2 && parts[0] == "friend" && ["add", "requests", "chat"].contains(parts[1])
        let valid = (parts.count == 3 && parts[0] == "market" && parts[1] == "bot") || parts == ["new"] || parts == ["team", "join"] || parts == ["team", "join-channel"] || parts == ["team", "inbox"] || parts == ["team", "chat"] || parts == ["team", "bot"] || friendRoute || (parts.count == 2 && simple.contains(parts[0]))
            || (parts.count == 3 && parts[0] == "extensions" && ["mcp", "skill", "plugin"].contains(parts[1]))
            || (parts.count == 3 && parts[0] == "cron" && ["job", "run"].contains(parts[1]))
            || (parts.count == 3 && parts[0] == "runtime" && ["agent", "task", "plan", "review", "activity"].contains(parts[1]))
            || (parts.count == 2 && parts[0] == "import" && ["mcp", "plugin", "skill", "provider"].contains(parts[1]))
        guard valid || (parts.count == 3 && parts[0] == "remote") else { return nil }
        var params: [String: String] = [:]
        for item in components.queryItems ?? [] {
            guard ["workspace", "message", "mode", "scope", "review", "runId", "revision", "code", "uid", "versionId", "intentId", "team", "conversation", "bot"].contains(item.name), params[item.name] == nil,
                  let value = item.value, !value.isEmpty, value.count <= 512,
                  !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { return nil }
            params[item.name] = value
        }
        if let review = params["review"] {
            guard parts[0] == "apps", review == "agent" else { return nil }
        }
        if let runID = params["runId"] {
            guard parts[0] == "apps", params["review"] == "agent",
                  !runID.isEmpty, runID.utf8.count <= 128,
                  !runID.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
                  let revision = params["revision"], let value = UInt64(revision), value > 0,
                  String(value) == revision else { return nil }
        } else if params["revision"] != nil {
            return nil
        }
        guard params["mode"].map({ ["chat", "code"].contains($0) }) ?? true else { return nil }
        if parts[0] == "session", params["mode"] == nil { return nil }
        if let message = params["message"] {
            guard parts[0] == "session", message.range(of: "^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$", options: .regularExpression) != nil else { return nil }
        }
        if let message = params["message"] { params["message"] = message.lowercased() }
        if parts.first == "remote", !params.isEmpty { return nil }
        if parts == ["team", "inbox"] || parts == ["friend", "requests"], !params.isEmpty { return nil }
        // A team invitation and a friend link each carry exactly one 32-character code, which no other route accepts.
        if parts == ["team", "join"] || parts == ["friend", "add"] {
            guard params.count == 1, let code = params["code"], code.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil else { return nil }
        } else if parts == ["team", "join-channel"] {
            guard Set(params.keys) == ["team", "conversation", "code"],
                  params["code"]?.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil,
                  ["team", "conversation"].allSatisfy({ params[$0]?.range(of: "^[A-Za-z0-9_-]{8,64}$", options: .regularExpression) != nil }) else { return nil }
        } else if params["code"] != nil { return nil }
        if parts == ["friend", "chat"] {
            guard params.count == 1, let uid = params["uid"], uid.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else { return nil }
        } else if params["uid"] != nil { return nil }
        // A shared team chat names its team and conversation; a shared Bot names its team and the Bot.
        let conversationKeys: Set<String>? = parts == ["team", "chat"] ? ["team", "conversation"] : parts == ["team", "bot"] ? ["team", "bot"] : nil
        if let conversationKeys {
            guard Set(params.keys) == conversationKeys, conversationKeys.allSatisfy({ params[$0]?.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil }) else { return nil }
        } else if parts != ["team", "join-channel"], params["team"] != nil || params["conversation"] != nil || params["bot"] != nil { return nil }
        if let intentID = params["intentId"] { guard parts.count == 3, parts[0] == "market", parts[1] == "bot", intentID.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else { return nil } }
        if let versionID = params["versionId"] { guard parts.count == 3, parts[0] == "market", parts[1] == "bot", versionID.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else { return nil } }
        if parts.count == 3, parts[0] == "market", parts[1] == "bot" { guard parts[2].range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil, params.keys.allSatisfy({ $0 == "versionId" || $0 == "intentId" }) else { return nil } }
        var payloadJSON: String?
        if let fragment = components.percentEncodedFragment, !fragment.isEmpty {
            guard ["new", "terminal", "import"].contains(parts[0]),
                  let fields = URLComponents(string: "?" + fragment.replacingOccurrences(of: "+", with: "%20"))?.queryItems,
                  fields.count == 1, fields[0].name == "payload", let text = fields[0].value,
                  let data = text.data(using: .utf8),
                  let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
            if parts[0] == "import" {
                guard safeImportValue(payload) else { return nil }
            } else {
                guard payload.keys.allSatisfy({ $0 == (parts[0] == "new" ? "prompt" : "command") }), payload.values.allSatisfy({ $0 is String }) else { return nil }
            }
            payloadJSON = String(data: (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])) ?? data, encoding: .utf8)
        }
        return Self(route: parts.joined(separator: "/"), params: params, payloadJSON: payloadJSON)
    }

    private static func safeImportValue(_ value: Any, depth: Int = 0) -> Bool {
        guard depth <= 16 else { return false }
        if let object = value as? [String: Any] {
            for (key, child) in object {
                if key.range(of: "^(api[-_]?key|token|access[-_]?token|refresh[-_]?token|authorization|password|secret|headers|env)$", options: [.regularExpression, .caseInsensitive]) != nil { return false }
                if !safeImportValue(child, depth: depth + 1) { return false }
            }
        } else if let array = value as? [Any] {
            return array.allSatisfy { safeImportValue($0, depth: depth + 1) }
        } else if let string = value as? String, string.lowercased().hasPrefix("http://") || string.lowercased().hasPrefix("https://") {
            guard let url = URLComponents(string: string), url.user == nil, url.password == nil, url.query == nil else { return false }
        }
        return true
    }
}
