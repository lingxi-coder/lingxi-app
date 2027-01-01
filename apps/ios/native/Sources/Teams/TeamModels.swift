import Foundation

// The value types of the Teams HTTP API (`GET /v1/teams`, `GET /v1/teams/{id}`). Foundation only, so the
// pure Teams logic (labels, previews) and its macOS tests can use them without the Firebase-bound workspace.

/// Keeps an ambiguous submission bound to the account and exact normalized input that started it.
struct TeamSubmissionAttempt {
    private var account: Data?
    private var payload: Data?
    private var id = UUID()

    mutating func identifier(uid: String, value: String) -> String {
        let owner = Data(uid.utf8), input = Data(value.utf8)
        if account != owner || payload != input {
            account = owner
            payload = input
            id = UUID()
        }
        return id.uuidString
    }

    mutating func completed(_ request: String, success: Bool, error: String) {
        if request == id.uuidString, success || (!error.isEmpty && error != "SERVICE_UNAVAILABLE") {
            self = Self()
        }
    }
}

struct TeamSummary: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let memberCount: Int
    let role: String
    let generation: Int
    var duties: [String]? = nil
    var kind: String? = nil
}

struct TeamMember: Decodable, Identifiable, Equatable, Sendable {
    var uidBytes: Data { Data(uid.utf8) }
    let uid: String
    let displayName: String
    let role: String
    let generation: Int
    var duties: [String]? = nil
    var dutyRevision: Int? = nil
    var id: String { uid }
}

struct TeamInvite: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let role: String
    let expiresAt: String
    let uses: Int
    let maxUses: Int
    let revoked: Bool
    var name: String? = nil
    var code: String? = nil
}

struct TeamDetail: Decodable, Equatable, Sendable {
    let team: TeamSummary
    let members: [TeamMember]
    let invites: [TeamInvite]
    var profile: TeamProfile? = nil
    var nextInviteId: String? = nil
    var rosterRevision: String? = nil
    var inviteRevision: String? = nil
}

struct TeamInvitePage: Decodable, Sendable {
    let invites: [TeamInvite]
    let nextInviteId: String?
}

struct TeamProfile: Decodable, Equatable, Sendable {
    var version: Int = 0
    var description: String = ""
    var avatar: String? = nil
}

extension TeamSummary {
    func hasDuty(_ duty: String) -> Bool { role == "owner" || (role == "admin" && duties?.contains(duty) == true) }
    var canManage: Bool { role == "owner" || (role == "admin" && duties?.isEmpty == false) }
}

/// The one team of a friend chat (docs/FRIENDS-CLIENTS.md D9): the summary synthesized from a friend's card and the two
/// people it is made of, so a `TeamsWorkspace` pinned to it needs no `GET /v1/teams` and no team-detail call.
struct PairTeam: Equatable, Sendable {
    let team: TeamSummary
    /// The friend, then the viewer once their profile name is known.
    let members: [TeamMember]
    let friendUID: String
    /// The friend's `@username`, when they have one.
    let handle: String?
}

/// What a role may do in a team (Desktop `TeamDetailsDrawer`: `drawerTabs`, `canManageMember`). The server
/// decides; these rules only decide what is offered.
enum TeamRoles {
    /// Owners manage everyone but themselves and other owners; admins manage plain members.
    static func canManage(viewerRole: String, viewerUID: String, memberUID: String, memberRole: String) -> Bool {
        memberUID != viewerUID && memberRole != "owner" && (viewerRole == "owner" || (viewerRole == "admin" && memberRole == "member"))
    }

    /// Plain members cannot create or revoke invitations, so they have no Invites tab.
    static func canInvite(role: String) -> Bool { role != "member" }

    /// Only an owner revokes an invitation for admins.
    static func canRevoke(viewerRole: String, inviteRole: String) -> Bool { viewerRole == "owner" || inviteRole != "admin" }
}
