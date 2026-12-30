import CryptoKit
import Foundation

enum SafetyText {
    static func value(_ key: String) -> String {
        String(localized: String.LocalizationValue(key), table: "Safety")
    }
    static let terms = URL(string: "https://lingxios.net/terms")!
    static let deletion = URL(string: "https://lingxios.net/data-deletion")!
}

/// Scope each choice to a version, account and complete native launch route.
/// Store digests only. Endpoint paths and query parameters may contain secrets.
struct AISharingRoute: Equatable {
    let recipients: [String]
    let scheduled: Bool
    let digest: String

    static func hash(_ fields: [String]) -> String {
        let bytes = fields.flatMap { Array("\($0.utf8.count):\($0)".utf8) }
        return SHA256.hash(data: Data(bytes)).map { String(format: "%02x", $0) }.joined()
    }

    init(model: String, profiles: String?, routing: String?, vision: Bool, apiBase: String, scheduled: Bool = false) {
        self.scheduled = scheduled
        let profiles = profiles ?? "{}"
        let routing = routing ?? "{}"
        let settings = (try? JSONSerialization.jsonObject(with: Data(profiles.utf8))) as? [String: [String: Any]] ?? [:]
        let policy = (try? JSONSerialization.jsonObject(with: Data(routing.utf8))) as? [String: Any] ?? [:]
        var names = Set(policy["mobileEnabledProfiles"] as? [String] ?? [])
        let fallback = policy["fallback"] as? [String: [String]] ?? [:]
        for target in [model] + fallback.values.flatMap({ $0 }) {
            if let profile = target.split(separator: "/").first, target.contains("/") { names.insert(String(profile)) }
        }
        var labels = Set<String>()
        if !model.isEmpty { labels.insert(model) }
        for name in names {
            let profile = settings[name]
            let connections = profile?["connections"] as? [[String: Any]] ?? []
            let urls = connections.compactMap { $0["baseUrl"] as? String } + [profile?["baseUrl"] as? String].compactMap { $0 }
            let hosts = Set(urls.compactMap { URLComponents(string: $0)?.host })
            labels.insert(([name] + hosts.sorted()).joined(separator: " · "))
        }
        if names.isEmpty, let host = URLComponents(string: apiBase)?.host { labels.insert(host) }
        recipients = labels.sorted()
        digest = Self.hash([scheduled ? "scheduled" : "conversation", model, profiles, routing, String(vision), apiBase])
    }

    init(audioKind: String, profile: String, model: String?, provider: String, endpoints: [String],
         region: String, account: String) {
        scheduled = false
        let hosts = Set(endpoints.compactMap { URLComponents(string: $0)?.host })
        let labels = [SafetyText.value("audio." + audioKind), provider, profile, model ?? ""] + hosts.sorted()
        recipients = labels.filter { !$0.isEmpty }
        digest = Self.hash(["audio", audioKind, profile, model ?? "", provider, region, account] + endpoints.sorted())
    }

    /// Removing a Bot or reducing an existing automatic reply policy never
    /// requires a new grant, even if the last grant has already been revoked.
    static func expandsAutoReply(previous: [String], next: [String], moreReplies: Bool, newMentions: Bool) -> Bool {
        !next.isEmpty && (!Set(next).isSubset(of: Set(previous)) || moreReplies || newMentions)
    }

    init(bots: [String], scope: String, purpose: String = "bots", scheduled: Bool = false) {
        self.scheduled = scheduled
        recipients = [SafetyText.value(purpose)] + bots.sorted()
        digest = Self.hash([scheduled ? "scheduledBot" : "bot", purpose, scope] + bots.sorted())
    }

    init(remoteHost: String, model: String, approvalScope: String? = nil) {
        scheduled = false
        recipients = [SafetyText.value("remote"), model].filter { !$0.isEmpty }
        digest = Self.hash(["remote", remoteHost, model] + (approvalScope.map { [$0] } ?? []))
    }
}

struct SafetyReport: Encodable {
    enum Kind: String, Encodable { case ai, message, user, bot }
    enum Reason: String, CaseIterable, Encodable { case harmful, abuse, privacy, other }
    let reportId: UUID
    let kind: Kind
    let reason: Reason
    let details: String
    let anonymous: Bool?

    init?(id: UUID, kind: Kind, reason: Reason, details: String, anonymous: Bool) {
        let text = details.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...2000).contains(text.utf16.count),
              text.range(of: #"[^\p{C}\s]"#, options: .regularExpression) != nil else { return nil }
        self.reportId = id
        self.kind = kind
        self.reason = reason
        self.details = text
        self.anonymous = anonymous ? true : nil
    }

    static let endpoint = URL(string: "https://lingxios.net/v1/safety/reports")!

    func request(token: String?) throws -> URLRequest {
        guard anonymous == true ? token == nil : token?.isEmpty == false else { throw URLError(.userAuthenticationRequired) }
        var request = URLRequest(url: Self.endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONEncoder().encode(self)
        return request
    }

    func validate(_ data: Data, _ response: URLResponse) throws {
        struct Receipt: Decodable { let ok: Bool; let reportId: UUID }
        guard (response as? HTTPURLResponse)?.statusCode == 200, response.url == Self.endpoint,
              let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
              receipt.ok, receipt.reportId == reportId else { throw URLError(.badServerResponse) }
    }
}
