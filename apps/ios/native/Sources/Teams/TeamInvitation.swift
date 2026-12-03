import Foundation

enum TeamInvitation {
    static var nativeScheme: String {
        let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]]
        return types?.compactMap { $0["CFBundleURLSchemes"] as? [String] }.joined()
            .first { $0 == "lingxi" || $0 == "lingxi-datasetqa" } ?? "lingxi"
    }

    static func code(_ input: String) -> String? {
        code(input, origin: TeamsApiOrigin.url, scheme: nativeScheme)
    }

    static func code(_ input: String, origin: URL, scheme: String) -> String? {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if validCode(value) { return value }
        guard let url = URLComponents(string: value), url.user == nil, url.password == nil, url.fragment == nil,
              (url.scheme == scheme && url.host == "team" && url.port == nil && url.path == "/join") ||
                (matches(url, origin: origin) && ["/open/team/join", "/teams/join"].contains(url.path)),
              let items = url.queryItems, items.count == 1, items[0].name == "code",
              let code = items[0].value, validCode(code) else { return nil }
        return code
    }

    static func matches(_ url: URLComponents, origin: URL) -> Bool {
        url.scheme?.lowercased() == "https" && origin.scheme == "https" &&
            url.host?.lowercased() == origin.host?.lowercased() && url.port == origin.port
    }

    static func validCode(_ value: String) -> Bool { value.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil }

    static func link(_ code: String) -> String { link(code, origin: TeamsApiOrigin.url) }

    static func link(_ code: String, origin: URL) -> String {
        origin.appendingPathComponent("open/team/join").absoluteString + "?code=" + code
    }
}
