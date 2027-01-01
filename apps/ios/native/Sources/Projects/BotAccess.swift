import Foundation

struct BotAppGrant: Codable, Equatable, Sendable {
    let id: String
    let revision: UInt64
}

struct BotDatasetGrant: Codable, Equatable, Sendable {
    let id: String
    var write = false
    var reportReview = false

    func permits(_ action: String, access: String, mode: String) -> Bool {
        switch action {
        case "describe", "query": return ["pinned", "live", "edit"].contains(access)
        case "put", "patch", "openReportReview":
            return mode == "stored" && access == "edit" && write && (action != "openReportReview" || reportReview)
        default: return false
        }
    }
}

/// No token, URL, user document, bookmark or app launch proof belongs in the project.
struct BotAccess: Codable, Equatable, Sendable {
    var sandbox = true
    var domains: [String] = []
    var localApps: [BotAppGrant] = []
    var datasets: [BotDatasetGrant] = []
    var account: String?

    static func validDomain(_ text: String) -> Bool {
        guard (1...253).contains(text.utf8.count) else { return false }
        let name = text.hasPrefix("*.") ? text.dropFirst(2) : text[...]
        return name.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { label in
            (1...63).contains(label.utf8.count) && label.first != "-" && label.last != "-" &&
            label.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }
        }
    }

    var valid: Bool {
        func identifier(_ id: String, app: Bool = false) -> Bool {
            (1...(app ? 128 : 64)).contains(id.utf8.count) && id.utf8.allSatisfy {
                (97...122).contains($0) || (65...90).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 || (app && ($0 == 46 || $0 == 58))
            }
        }
        guard domains.count <= 64, Set(domains).count == domains.count, domains.allSatisfy(Self.validDomain),
              localApps.count <= 64, Set(localApps.map(\.id)).count == localApps.count,
              localApps.allSatisfy({ identifier($0.id, app: true) && $0.revision > 0 }),
              datasets.count <= 64, Set(datasets.map(\.id)).count == datasets.count,
              datasets.allSatisfy({ identifier($0.id) && (!$0.reportReview || $0.write) }) else { return false }
        if datasets.isEmpty { return account == nil }
        guard let account else { return false }
        return !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && account.utf16.count <= 256
    }

    func dataset(_ id: String, uid: String?) -> BotDatasetGrant? {
        guard let uid, !uid.isEmpty, account == uid else { return nil }
        return datasets.first { $0.id == id }
    }
}
