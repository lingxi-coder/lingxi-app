import Foundation

struct PushInstallationIdentity: Codable, Equatable {
    let id: String
    let secret: String
    var revision: Int64 = 0
    var mayBeBound = false

    static func create() -> Self {
        var generator = SystemRandomNumberGenerator()
        let secret = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max, using: &generator)) }.joined()
        return Self(id: UUID().uuidString.lowercased(), secret: secret)
    }
}

enum PushMessagePolicy {
    /// Remote Control and Friends requests have independent routes.
    static func remoteControlAction(_ info: [AnyHashable: Any], uid: String?, enabled: Bool, now: Date = Date()) -> LingxiAppAction? {
        guard accepts(info, uid: uid, enabled: enabled, now: now),
              let route = info["route"] as? String,
              let target = link(forRoute: route) else { return nil }
        return .canonical(target)
    }

    static func link(forRoute route: String) -> CanonicalDeepLink? {
        let remote = "^remote/[A-Za-z0-9_-]{22}/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$"
        guard route == "friend/requests"
                || route.range(of: remote, options: .regularExpression) != nil else { return nil }
        return CanonicalDeepLink.parse("lingxi://" + route)
    }

    static func isRemote(_ info: [AnyHashable: Any]) -> Bool {
        info["gcm.message_id"] != nil || info["recipientUid"] != nil
    }
    static func removeDelivered(_ info: [AnyHashable: Any], uid: String?) -> Bool {
        guard isRemote(info) else { return false }
        guard let uid else { return true }
        return info["recipientUid"] as? String != uid
    }

    static func accepts(_ info: [AnyHashable: Any], uid: String?, enabled: Bool, now: Date = Date()) -> Bool {
        guard enabled, let uid, info["recipientUid"] as? String == uid,
              let raw = info["expiresAt"] as? String, let expires = Double(raw), expires.isFinite else { return false }
        return expires > now.timeIntervalSince1970 * 1000
    }
}
