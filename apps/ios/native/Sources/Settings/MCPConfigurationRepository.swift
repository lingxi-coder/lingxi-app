import Foundation

@MainActor
final class MCPCatalogCache {
    struct Catalog {
        let snapshot: [String: Any]
        let row: [String: Any]
        let servers: [String: Any]
        let names: [String]
    }
    private var last: (Int, String?, String, Catalog)?

    func read(generation: Int, document: String?, scope: String) -> Catalog {
        if let last, last.0 == generation, last.1 == document, last.2 == scope { return last.3 }
        let snapshot = DesktopSettingsRepository.object(document ?? "{}") ?? [:]
        let row = (snapshot["scopes"] as? [[String: Any]] ?? []).first { $0["scope"] as? String == scope } ?? [:]
        let root = DesktopSettingsRepository.object(row["raw_json"] as? String ?? "{}") ?? [:]
        let servers = root["mcpServers"] as? [String: Any] ?? [:]
        let value = Catalog(snapshot: snapshot, row: row, servers: servers, names: servers.keys.sorted())
        last = (generation, document, scope, value)
        return value
    }
}

struct MCPTemplateReview {
    let generation: Int
    let scope: String
    let revision: String
    let name: String
    let replacing: Bool

    func stillMatches(generation: Int, scope: String, revision: String?, name: String, match: PublicMCPTemplateMatch?) -> Bool {
        self.generation == generation && self.scope == scope && self.revision == revision && self.name == name &&
            match == (replacing ? .nameConflict : .notConfigured)
    }
}

struct MCPProjectAccess {
    let revision: String
    let allowed: Bool
    let automatic: Bool
    let collision: Bool

    // Keep the same scalar comparison as mcp::server_gate::mcp_names_match.
    static func approvalName(_ name: String) -> String {
        if name.hasPrefix("plugin:") { return name }
        let normalized = String(name.unicodeScalars.map { scalar -> Character in
            switch scalar.value {
            case 48...57, 65...90, 97...122, 45, 95: Character(scalar)
            default: "_"
            }
        })
        return name.hasPrefix("claude.ai ") ? normalized.split(separator: "_").joined(separator: "_") : normalized
    }

    func permits(_ decision: String) -> Bool {
        guard !collision else { return false }
        switch decision {
        case "approve", "reject": return true
        case "clear", "approve_all": return !automatic
        default: return false
        }
    }

    init?(snapshot: [String: Any], name: String, names: [String] = []) {
        guard let approval = snapshot["approval"] as? [String: Any],
              let revision = approval["revision_sha256"] as? String,
              !revision.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        self.revision = revision
        let rejected = (approval["disabled_servers"] as? [String] ?? []).contains(name)
        let approved = (approval["enabled_servers"] as? [String] ?? []).contains(name)
        automatic = approval["enable_all_project_servers"] as? Bool == true
        allowed = !rejected && (approved || automatic)
        let normalized = Self.approvalName(name)
        collision = names.contains { $0 != name && Self.approvalName($0) == normalized }
    }
}

enum MCPServerEdit {
    static func payload(scope: String, name: String, selected: String?, config: [String: Any]) -> [String: Any] {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return ["scope": scope, "name": trimmed, "config": config, "create_only": selected != trimmed]
    }
}
