import SwiftUI
import UIKit
import PhotosUI
import CoreTransferable
import ImageIO
import UniformTypeIdentifiers

/// The selected team's details (spec §6.4; Desktop `TeamDetailsDrawer`): its members, invitations and Bots, and
/// leaving or deleting it. Pushed from the team switcher on phones and a side pane on wide layouts.
struct TeamDetailsPage: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(FriendsWorkspace.self) private var friends
    @Environment(TabCoordinator.self) private var tabs
    @Environment(\.locale) private var locale
    /// Opens a conversation (a Bot's DM) in the Teams tab.
    let onOpenConversation: (String) -> Void
    /// The team was left, deleted or lost: there is nothing left to show.
    let onClose: () -> Void
    var onBack: (() -> Void)?
    var onManage: (() -> Void)?
    /// A Close button in the navigation bar (the side pane has no back button).
    var showsClose = false
    var managing = false
    var selectedBotID: String?
    var navigationRevision: () -> Int = { 0 }

    private enum Segment: String, Identifiable {
        case members, invites, bots
        var id: String { rawValue }
        var title: LocalizedStringKey {
            switch self {
            case .members: "teams_members"
            case .invites: "teams_invites"
            case .bots: "teams_bots_title"
            }
        }
    }

    private struct Confirmation: Identifiable {
        enum Kind { case owner, remove, leave, delete, revoke }
        let id = UUID()
        let kind: Kind
        /// Who or what it is about: the name in the question (the invite has none).
        let subject: String
        let input: [String: Any]
    }

    private struct InviteDraft: Equatable {
        let teamID: String
        let uid: String?
        let generation: Int
        let name: String
        let role: String
        let maxUses: Int
        let ttl: Int
    }

    @State private var segment = Segment.members
    @State private var editingDuties: TeamMember?
    @State private var inviteName = ""
    @State private var maxUses = 10
    @State private var ttl = 86400
    @State private var inviteRole = "member"
    @State private var inviteAttempt: (draft: InviteDraft, id: UUID)?
    @State private var invitePages: (revision: String?, first: [TeamInvite], rows: [TeamInvite], next: String?)?
    @State private var invitePageRequest: UUID?
    @State private var invitePageError: String?
    @State private var confirmation: Confirmation?
    @State private var stopping: TeamBotCard?
    @State private var handoverAttempt = TeamSubmissionAttempt()
    @State private var listOf: TeamBotCard?
    /// The Bot whose auto-reply log is open, and the Bots the service said this person does not maintain after all: their entry is not offered again.
    @State private var triageOf: TeamBotCard?
    @State private var triageDenied: Set<String> = []
    @State private var copied = false
    @State private var inviteShared: InviteShareItem?
    @State private var reviewOwnedBots = false
    /// The member whose "Add friend" sheet is open (docs/FRIENDS-CLIENTS.md D15).
    @State private var befriending: TeamMember?
    /// The Invite friends sheet is open (D26).
    @State private var inviting = false
    /// The friends the closed sheet invited, said once under the button (`friends_invite_sent_to`, D26).
    @State private var invitedNames: [String] = []

    private var pageTitle: LocalizedStringKey {
        if managing { return "teams_settings_manage_team" }
        return selectedBotID == nil ? "teams_team_details" : "teams_bots_title"
    }

    var body: some View {
        Group {
            if let team = workspace.team {
                content(team)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(pageTitle)
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(onBack != nil)
        .sheet(item: $editingDuties) { member in
            if let team = workspace.team { TeamDutyEditor(team: team, member: member) }
        }
        .sheet(item: $befriending) { member in
            FriendMemberSheet(teamID: workspace.selectedTeamID, memberUID: member.uid) { uid in
                tabs.friendsRequest = .chat(uid: uid)
                tabs.select(.friends)
            }
        }
        .sheet(item: $listOf) { bot in
            if let model = workspace.messaging { TeamSharedListSheet(bot: bot, model: model, members: workspace.directory) { listOf = nil } }
        }
        .sheet(item: $triageOf) { bot in
            if let model = workspace.messaging { TeamTriageLogSheet(bot: bot, model: model, onDenied: { triageDenied.insert($0) }) { triageOf = nil } }
        }
        .sheet(item: $inviteShared) { item in
            WorkspaceShareSheet(url: item.url).task {
                if await item.waitUntilExpired(), inviteShared?.id == item.id { inviteShared = nil }
            }
        }
        .sheet(isPresented: $inviting) {
            if let team = workspace.team {
                InviteFriendsSheet(teamID: team.id, teamName: team.name) { invitedNames = $0 }
            }
        }
        // The one-shot goes by itself.
        .task(id: invitedNames) {
            guard !invitedNames.isEmpty else { return }
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            invitedNames = []
        }
        .toolbar {
            if let onBack {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 4) {
                        Button(action: onBack) {
                            Image(systemName: "chevron.backward")
                                .font(.body.weight(.semibold))
                                .minimumHitTarget()
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text("remote_back"))
                        .accessibilityIdentifier("teams.details.back")
                        Text(pageTitle).font(.headline).lineLimit(1)
                    }
                }
            }
            if showsClose {
                ToolbarItem(placement: .cancellationAction) { Button("common_close", action: onClose) }
            }
        }

        // A change of account or membership invalidates what the person was about to confirm.
        .onChange(of: workspace.authority) { _, _ in
            confirmation = nil; stopping = nil; listOf = nil; triageOf = nil; triageDenied = []
            resetInvitePages()
        }
        .onChange(of: workspace.uid) { _, _ in editingDuties = nil }
        .onChange(of: workspace.selectedTeamID) { _, _ in editingDuties = nil }
        .onChange(of: workspace.team?.role) { _, role in if role != "owner" { editingDuties = nil } }
        .onChange(of: workspace.invitationLink) { _, _ in copied = false }
        .onChange(of: workspace.detail?.inviteRevision) { _, _ in resetInvitePages(); inviteShared = nil }
        .onChange(of: workspace.confirmedInviteRevision) { _, _ in inviteShared = nil }
        // Leaving, deleting or losing the team leaves nothing to show.
        .onChange(of: workspace.team == nil) { _, gone in if gone { onClose() } }
        .accessibilityIdentifier("teams.details")
    }

    // MARK: Content

    private func segments(for team: TeamSummary) -> [Segment] {
        team.hasDuty("manageInvites") ? [.members, .invites, .bots] : [.members, .bots]
    }

    private func content(_ team: TeamSummary) -> some View {
        let available = segments(for: team)
        let current = available.contains(segment) ? segment : .members
        let detail = workspace.detail
        let gateShowsError = current != .bots && detail == nil && !workspace.loadError.isEmpty && !workspace.detailLoading
        return List {
            if selectedBotID != nil || reviewOwnedBots {
                if reviewOwnedBots {
                    Button("teams_team_details", systemImage: "chevron.backward") { reviewOwnedBots = false }
                    Text("teams_leave_team_bots").font(.footnote).foregroundStyle(.secondary)
                }
                botSections(team, onlyMaintained: reviewOwnedBots)
            } else {
            header(team)
            if !workspace.error.isEmpty && !gateShowsError {
                Section {
                    Text(LocalizedStringKey(TeamsErrors.key(workspace.error))).foregroundStyle(.red).accessibilityIdentifier("teams.error")
                }
            }
            if !managing {
                if let description = detail?.profile?.description, !description.isEmpty {
                    Section { Text(description) }
                }
                if team.canManage {
                    Section {
                        if let onManage {
                            Button("teams_settings_manage_team", action: onManage)
                        } else {
                            NavigationLink("teams_settings_manage_team") {
                                TeamDetailsPage(onOpenConversation: onOpenConversation, onClose: onClose, managing: true)
                            }
                        }
                    }
                }
                TeamChannelDirectorySection(team: team, open: onOpenConversation, navigationRevision: navigationRevision)
                if let detail { memberSection(team, detail) }
                botSections(team)
            } else {
                if team.hasDuty("editProfile"), let detail {
                    Section { NavigationLink("teams_settings_duty_profile") { TeamNativeProfileEditor(team: team, profile: detail.profile ?? TeamProfile()) } }
                }
                if team.hasDuty("assignChannelDuties") {
                    Section { NavigationLink("teams_settings_duty_assign_channel") { TeamChannelAssignment(team: team) } }
                }
                Section {
                    Picker("teams_team_details", selection: Binding(get: { current }, set: { segment = $0 })) {
                        ForEach(available) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .accessibilityIdentifier("teams.details.segments")
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                switch current {
                case .bots:
                    botSections(team)
                case .members, .invites:
                    if let detail {
                        if current == .members { memberSection(team, detail) } else { inviteSections(team, detail) }
                    } else {
                        Section { loadingOrFailed(gateShowsError) }
                    }
                }
            }
            Section {
                TeamsNote(text: "teams_disclosure", systemImage: "lock.shield")
            }
            dangerSection(team)
            }
        }
        .listStyle(.insetGrouped)
        .disabled(workspace.busy)
        .confirmationDialog(
            confirmation.map(question) ?? Text(verbatim: ""),
            isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
            titleVisibility: .visible, presenting: confirmation
        ) { pending in
            // Making someone an admin or a member is a change, not a loss: only the others are destructive (docs/TEAMS-UI-POLISH.md U8).
            Button(confirmKey(pending), role: pending.kind == .owner ? nil : .destructive) { confirmNow(pending) }
            Button("common_cancel", role: .cancel) {}
        } message: { pending in
            if let sentence = body(pending) { Text(sentence) } else { Text(verbatim: pending.subject) }
        }
        .confirmationDialog(
            stopping.map { Text("teams_bot_stop_title \($0.name)") } ?? Text(verbatim: ""),
            isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
            titleVisibility: .visible, presenting: stopping
        ) { bot in
            Button("friends_share_bot_stop", role: .destructive) { stopSharing(bot) }
                .disabled(workspace.messaging?.offline ?? true)
            Button("common_cancel", role: .cancel) {}
        } message: { _ in
            Text("teams_bot_stop_detail")
        }
    }

    private func header(_ team: TeamSummary) -> some View {
        Section {
            HStack(spacing: 14) {
                if let avatar = workspace.detail?.profile?.avatar, let data = Data(base64Encoded: avatar), let image = UIImage(data: data) {
                    Image(uiImage: image).resizable().scaledToFill().frame(width: 56, height: 56).clipShape(RoundedRectangle(cornerRadius: 14))
                } else {
                    TeamAvatar(teamID: team.id, name: team.name, size: 56)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(team.name).font(.title3.weight(.semibold))
                    Text(verbatim: TeamsStreamLogic.joinedLine([TeamsText.roleName(team.role), TeamsText.membersCount(team.memberCount)]))
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder
    private func loadingOrFailed(_ failed: Bool) -> some View {
        if failed {
            VStack(alignment: .leading, spacing: 8) {
                Text(LocalizedStringKey(TeamsErrors.key(workspace.loadError))).foregroundStyle(.red)
                Button("common_retry") { workspace.scheduleRefresh() }
            }
            .accessibilityIdentifier("teams.details.failed")
        } else {
            HStack(spacing: 10) {
                ProgressView()
                Text("teams_loading").foregroundStyle(.secondary)
            }
        }
    }

    // MARK: Members

    private func memberSection(_ team: TeamSummary, _ detail: TeamDetail) -> some View {
        Section {
            ForEach(detail.members) { member in
                HStack(spacing: 12) {
                    PersonAvatar(id: member.uid, name: member.displayName, size: 40)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(member.displayName).font(.body.weight(.semibold)).lineLimit(1)
                        Text(verbatim: TeamsStreamLogic.joinedLine([member.uid == workspace.uid ? String(localized: "teams_preview_you") : nil, TeamsText.roleName(member.role)]))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 8)
                    if member.uid != workspace.uid, friends.uid != nil {
                        if friends.friend(member.uid) != nil {
                            Button("friends_open_chat") {
                                tabs.friendsRequest = .chat(uid: member.uid)
                                tabs.select(.friends)
                            }.buttonStyle(.bordered)
                        } else {
                            Button { befriending = member } label: { Text("friends_add").minimumHitTarget(minWidth: 0) }
                                .buttonStyle(.bordered)
                                .accessibilityIdentifier("teams.member.addfriend.\(member.uid)")
                        }
                    }
                    if managing, team.hasDuty("manageMembers"), TeamRoles.canManage(viewerRole: team.role, viewerUID: workspace.uid ?? "", memberUID: member.uid, memberRole: member.role) {
                        Menu {
                            if team.role == "owner" {
                                Button("teams_settings_edit_duties") { editingDuties = member }
                                // Owning the team is given on its own: Bots stay with their maintainers and chats with their readers.
                                if let uid = workspace.uid, let owner = detail.members.first(where: {
                                    $0.uidBytes == Data(uid.utf8) && $0.role == "owner" && $0.generation == team.generation
                                }), let revision = owner.dutyRevision {
                                    Button("teams_make_owner") {
                                        let key = [team.id, String(owner.generation), String(revision), member.uid, String(member.generation)].joined(separator: "\0")
                                        let requestId = handoverAttempt.identifier(uid: uid, value: key)
                                        confirmation = Confirmation(kind: .owner, subject: member.displayName, input: [
                                            "action": "handOver", "teamId": team.id, "uid": member.uid, "generation": member.generation,
                                            "expectedDutyRevision": revision, "requestId": requestId,
                                        ])
                                    }
                                }
                            }
                            Button("teams_remove", role: .destructive) {
                                confirmation = Confirmation(kind: .remove, subject: member.displayName, input: [
                                    "action": "remove", "teamId": team.id, "uid": member.uid, "generation": member.generation,
                                ])
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle").font(.title3).minimumHitTarget()
                        }
                        .accessibilityLabel(Text(verbatim: member.displayName))
                        .accessibilityIdentifier("teams.member.actions.\(member.uid)")
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("teams.member.\(member.uid)")
            }
        } header: {
            Text("teams_members")
        }
    }

    // MARK: Invites

    @ViewBuilder
    private func inviteSections(_ team: TeamSummary, _ detail: TeamDetail) -> some View {
        let matchingPages = invitePages?.revision == detail.inviteRevision && invitePages?.first == detail.invites ? invitePages : nil
        let invites = detail.invites + (matchingPages?.rows ?? [])
        let next = matchingPages == nil ? detail.nextInviteId : matchingPages?.next
        Section {
            // An owner or an admin invites a friend without a link, whatever the member count (D26); the server answers `MEMBER_LIMIT`.
            if team.hasDuty("manageInvites"), friends.uid != nil {
                Button { inviting = true } label: { Label("friends_invite_action", systemImage: "person.badge.plus") }
                    .accessibilityIdentifier("teams.invite.friends")
                ForEach(Array(invitedNames.enumerated()), id: \.offset) { _, name in
                    Label { Text(verbatim: String(localized: "friends_invite_sent_to \(name)")).font(.footnote) } icon: { Image(systemName: "paperplane") }
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("teams.invite.friends.sent")
                }
            }
            if team.role == "owner" {
                Picker("teams_invite_role", selection: $inviteRole) {
                    Text("teams_member").tag("member")
                    Text("teams_admin").tag("admin")
                }
            }
            NativeInviteOptions(name: $inviteName, uses: $maxUses, ttl: $ttl)
            Button("teams_invite_create") {
                createInvite(team)
            }
            .disabled(workspace.busy || inviteName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityIdentifier("teams.invite.create")
        } header: {
            Text("teams_invites")
        }
        if !workspace.invitationLink.isEmpty, let current = invites.first(where: {
            !$0.revoked && $0.uses < $0.maxUses && $0.code.map(TeamInvitation.link) == workspace.invitationLink
        }) {
            let link = workspace.invitationLink
            Section {
                ExpiringInviteControls(expiresAt: current.expiresAt) {
                    Text(link).font(.footnote.monospaced()).privacySensitive()
                    HStack(spacing: 20) {
                        Button {
                            guard canShare(current, revision: detail.inviteRevision) else { return }
                            UIPasteboard.general.string = link
                            copied = true
                        } label: {
                            Label("teams_copy", systemImage: "doc.on.doc").minimumHitTarget(minWidth: 0)
                        }
                        .disabled(workspace.confirmedInviteRevision != detail.inviteRevision)
                        Button {
                            share(current, revision: detail.inviteRevision)
                        } label: {
                            Label("teams_invite_share", systemImage: "square.and.arrow.up").minimumHitTarget(minWidth: 0)
                        }
                        .disabled(workspace.confirmedInviteRevision != detail.inviteRevision)
                    }
                    .buttonStyle(.borderless)
                    if copied { Text("teams_link_copied").font(.footnote).foregroundStyle(.secondary) }
                }
            } header: {
                Text("teams_invite_share")
            }
        }
        Section {
            ForEach(invites) { invite in
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(invite.name ?? TeamsText.roleName(invite.role))
                        Text(inviteSummary(invite)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 8)
                    if invite.revoked {
                        Text("teams_revoked").font(.caption).foregroundStyle(.secondary)
                    } else {
                        ExpiringInviteControls(expiresAt: invite.expiresAt) {
                        if invite.code != nil, invite.uses < invite.maxUses {
                            Button("teams_invite_share", systemImage: "square.and.arrow.up") { share(invite, revision: detail.inviteRevision) }
                                .buttonStyle(.borderless)
                                .disabled(workspace.confirmedInviteRevision != detail.inviteRevision)
                                .accessibilityLabel(Text("teams_invite_share") + Text(" ") + Text(invite.name ?? ""))
                        }
                        Button(role: .destructive) {
                            confirmation = Confirmation(kind: .revoke, subject: "", input: ["action": "revokeInvite", "teamId": team.id, "inviteId": invite.id])
                        } label: {
                            Text("teams_revoke").minimumHitTarget(minWidth: 0)
                        }
                        .buttonStyle(.borderless)
                        .disabled(workspace.busy || !TeamRoles.canRevoke(viewerRole: team.role, inviteRole: invite.role))
                        .accessibilityLabel(Text("teams_revoke") + Text(" ") + Text(invite.name ?? ""))
                        }
                    }
                }
                .accessibilityElement(children: .contain)
            }
            if invites.isEmpty {
                Text("teams_invite_none").font(.footnote).foregroundStyle(.secondary)
            }
            if let next {
                Button("teams_live_load_more") { loadInvites(team, detail.invites, after: next) }
                    .disabled(invitePageRequest != nil)
            }
            if let invitePageError {
                Text(LocalizedStringKey(TeamsErrors.key(invitePageError))).foregroundStyle(.red)
            }
        }
    }

    private func canShare(_ invite: TeamInvite, revision: String?) -> Bool {
        guard !inviteExpired(invite.expiresAt), !invite.revoked, invite.uses < invite.maxUses,
              let detail = workspace.detail, detail.inviteRevision == revision, workspace.confirmedInviteRevision == revision,
              detail.team.hasDuty("manageInvites") else { return false }
        let paged = invitePages?.revision == revision ? invitePages?.rows ?? [] : []
        return (detail.invites + paged).contains(invite)
    }

    private func share(_ invite: TeamInvite, revision: String?) {
        guard canShare(invite, revision: revision), let code = invite.code, let url = URL(string: TeamInvitation.link(code)) else { return }
        inviteShared = InviteShareItem(url: url, expiresAt: invite.expiresAt)
    }

    private func createInvite(_ team: TeamSummary) {
        let draft = InviteDraft(teamID: team.id, uid: workspace.uid, generation: team.generation,
                                name: inviteName.trimmingCharacters(in: .whitespacesAndNewlines),
                                role: team.role == "owner" ? inviteRole : "member", maxUses: maxUses, ttl: ttl)
        let request = inviteAttempt.flatMap { $0.draft == draft ? $0.id : nil } ?? UUID()
        inviteAttempt = (draft, request)
        Task {
            guard await workspace.execute(["action": "invite", "teamId": team.id, "requestId": request.uuidString,
                 "role": draft.role, "name": draft.name, "maxUses": draft.maxUses, "ttlSeconds": draft.ttl]),
                 inviteAttempt?.id == request, workspace.uid == draft.uid,
                 workspace.team?.id == team.id, workspace.team?.generation == draft.generation else { return }
            inviteAttempt = nil
            if inviteName.trimmingCharacters(in: .whitespacesAndNewlines) == draft.name { inviteName = "" }
            resetInvitePages()
        }
    }

    private func resetInvitePages() {
        invitePages = nil
        invitePageRequest = nil
        invitePageError = nil
    }

    private func loadInvites(_ team: TeamSummary, _ first: [TeamInvite], after cursor: String) {
        guard invitePageRequest == nil, team.hasDuty("manageInvites") else { return }
        let request = UUID()
        let authority = workspace.authority
        let inviteRevision = workspace.detail?.inviteRevision
        invitePageRequest = request
        invitePageError = nil
        Task {
            defer { if invitePageRequest == request { invitePageRequest = nil } }
            do {
                let page = try await workspace.olderInvites(for: team, after: cursor)
                guard invitePageRequest == request, workspace.authority == authority,
                      workspace.team?.id == team.id, workspace.team?.hasDuty("manageInvites") == true,
                      workspace.detail?.inviteRevision == inviteRevision,
                      workspace.detail?.invites == first else { return }
                let older = invitePages?.revision == inviteRevision && invitePages?.first == first ? invitePages?.rows ?? [] : []
                var known = Set((first + older).map(\.id))
                let fresh = page.invites.filter { known.insert($0.id).inserted }
                invitePages = (inviteRevision, first, older + fresh, page.nextInviteId)
            } catch {
                guard invitePageRequest == request, workspace.authority == authority else { return }
                invitePageError = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
            }
        }
    }

    /// `uses/maxUses · <expiry>`; the expiry as the device formats it, or as sent when it is not a date.
    private func inviteSummary(_ invite: TeamInvite) -> String {
        let expiry: String
        if let ms = TeamsStreamLogic.parseInstant(invite.expiresAt) {
            expiry = Date(timeIntervalSince1970: Double(ms) / 1000).formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(locale))
        } else {
            expiry = invite.expiresAt
        }
        return TeamsStreamLogic.joinedLine(["\(invite.uses)/\(invite.maxUses)", expiry])
    }

    // MARK: Bots

    @ViewBuilder
    private func botSections(_ team: TeamSummary, onlyMaintained: Bool = false) -> some View {
        let model = workspace.messaging
        let bots = model?.bots ?? []
        let visible = bots.filter { bot in
            (selectedBotID == nil || bot.sharedBotId == selectedBotID) &&
                (!onlyMaintained || bot.maintainer == TeamMemberRef(uid: workspace.uid ?? "", generation: team.generation) && bot.state == "published")
        }
        let status: LocalizedStringKey? = model?.botsUnverified == true ? "teams_bots_unverified" : model?.botsLoaded == true ? nil : "teams_bots_loading"
        let offline = model?.offline ?? true
        let empty = visible.isEmpty && status == nil
        Section {
            TeamsNote(text: "teams_bots_note", systemImage: "info.circle")
            if let status { TeamsNote(text: status, systemImage: "exclamationmark.triangle") }
        }
        Section {
            ForEach(visible) { bot in
                let existing = workspace.uid.flatMap { TeamsListLogic.findBotDm(model?.cache?.conversations ?? [], uid: $0, sharedBotId: bot.sharedBotId, bots: bots) }
                TeamBotCardView(
                    bot: bot, cards: bots, ownerName: userName(bot.maintainer.uid), isOwner: bot.maintainer == TeamMemberRef(uid: workspace.uid ?? "", generation: team.generation),
                    busy: workspace.messageBusy || (offline && existing == nil),
                    onMessage: {
                        Task { if let id = await workspace.openBotDM(bot) { onOpenConversation(id) } }
                    },
                    onStopSharing: { stopping = bot },
                    onList: TeamSharedListRules.canOpen(bot, viewer: TeamMemberRef(uid: workspace.uid ?? "", generation: team.generation)) && !offline ? { listOf = bot } : nil,
                    onTriageLog: TeamTriageRules.maintains(bot, viewer: TeamMemberRef(uid: workspace.uid ?? "", generation: team.generation)) && bot.autoReply != nil && !triageDenied.contains(bot.sharedBotId) && !offline ? { triageOf = bot } : nil,
                    heldModel: TeamTriageRules.maintains(bot, viewer: TeamMemberRef(uid: workspace.uid ?? "", generation: team.generation)) && !offline ? model : nil,
                    onHeldChat: { onOpenConversation($0) },
                    onExample: { example in
                        Task { if let id = await workspace.openBotDM(bot, example: example) { onOpenConversation(id) } }
                    }, unverified: model?.botsUnverified == true)
            }
            if empty {
                // What is empty, and what to do about it (U9): the hint is the body here, so the footer leaves it out.
                TeamsStateView(systemImage: "cpu", title: "teams_bots_none", message: "teams_bots_share_hint")
                    .listRowSeparator(.hidden).listRowBackground(Color.clear)
            }
        } header: {
            Text("teams_bots_title")
        } footer: {
            if !empty { Text("teams_bots_share_hint") }
        }
        if !workspace.actionError.isEmpty {
            Section {
                Text(LocalizedStringKey(TeamsErrors.key(workspace.actionError))).foregroundStyle(.red).accessibilityIdentifier("teams.error")
            }
        }
    }

    private func userName(_ id: String) -> String {
        let name = workspace.directory.first { $0.uid == id }?.displayName ?? ""
        if !name.isEmpty { return name }
        let strings = TeamsListStrings.current
        return id == workspace.uid ? strings.you : strings.member
    }

    private func stopSharing(_ bot: TeamBotCard) {
        Task { await workspace.run { try await workspace.messaging?.pause(bot) } }
    }

    // MARK: Leave and delete

    private func dangerSection(_ team: TeamSummary) -> some View {
        Section {
            Button(role: .destructive) {
                if team.role == "owner" {
                    confirmation = Confirmation(kind: .delete, subject: team.name, input: ["action": "delete", "teamId": team.id])
                } else {
                    confirmation = Confirmation(kind: .leave, subject: team.name, input: ["action": "leave", "teamId": team.id, "generation": team.generation])
                }
            } label: {
                Text(LocalizedStringKey(team.role == "owner" ? "teams_delete" : "teams_leave"))
            }
            .accessibilityIdentifier("teams.details.leave")
        }
    }

    /// The title names the thing (U8): the team, the person, or for an invite, what is being revoked.
    private func question(_ pending: Confirmation) -> Text {
        switch pending.kind {
        case .owner: Text("teams_confirm_make_owner_title \(pending.subject)")
        case .remove: Text("teams_confirm_remove_title \(pending.subject)")
        case .leave: Text("teams_confirm_leave_title \(pending.subject)")
        case .delete: Text("teams_confirm_delete_title \(pending.subject)")
        case .revoke: Text("teams_confirm_revoke_title")
        }
    }

    /// What the action does, in a sentence. Make owner's says what stays (the asker stays an admin, Bots and chats stay where they are).
    private func body(_ pending: Confirmation) -> LocalizedStringKey? {
        switch pending.kind {
        case .owner: "teams_confirm_make_owner"
        case .remove: "teams_confirm_remove_body"
        case .leave: "teams_confirm_leave_body"
        case .delete: "teams_confirm_delete_body"
        case .revoke: "teams_confirm_revoke_body"
        }
    }

    /// The verb of the button.
    private func confirmKey(_ pending: Confirmation) -> LocalizedStringKey {
        switch pending.kind {
        case .owner: "teams_make_owner"
        case .remove: "teams_confirm_remove_button"
        case .leave: "teams_confirm_leave_button"
        case .delete: "teams_confirm_delete_button"
        case .revoke: "teams_confirm_revoke_button"
        }
    }

    private func confirmNow(_ pending: Confirmation) {
        Task {
            let applied = await workspace.execute(pending.input)
            if pending.kind == .owner, let requestId = pending.input["requestId"] as? String {
                handoverAttempt.completed(requestId, success: applied, error: workspace.error)
            }
            if applied, pending.kind == .revoke { resetInvitePages() }
            if !applied, pending.kind == .leave, workspace.error == "TEAM_MEMBER_HAS_BOTS" { reviewOwnedBots = true }
            // The workspace moves on to another team once this one is left or deleted; the page was about the old one.
            if applied, pending.kind == .leave || pending.kind == .delete { onClose() }
        }
    }
}

private struct TeamDutyEditor: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    let team: TeamSummary
    let member: TeamMember
    @State private var duties: [String] = []
    @State private var baseline: TeamMember?
    @State private var feedback: String?
    @State private var reloading = false

    private func reload() async {
        guard !reloading else { return }
        reloading = true
        defer { reloading = false }
        do {
            let current = try await workspace.currentDutyMember(in: team, member: member)
            try Task.checkCancellation()
            baseline = current
            duties = current.duties ?? []
            feedback = "DUTIES_CHANGED"
        } catch is CancellationError {} catch {
            feedback = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let feedback { Text(LocalizedStringKey(TeamsErrors.key(feedback))).foregroundStyle(.red) }
                if let baseline {
                    Section("teams_settings_edit_duties") { NativeDutyChoices(options: NativeDuties.team, duties: $duties) }
                    Button("common_save") {
                        Task {
                            if await workspace.execute(["action": "role", "teamId": team.id, "uid": member.uid,
                                "generation": baseline.generation, "expectedDutyRevision": baseline.dutyRevision ?? 0,
                                "role": duties.isEmpty ? "member" : "admin", "duties": duties]) { dismiss() }
                            else if workspace.error == "DUTIES_CHANGED" {
                                self.baseline = nil
                                await reload()
                            } else { feedback = workspace.error }
                        }
                    }.disabled(workspace.busy || Set(duties) == Set(baseline.duties ?? []))
                } else if reloading { ProgressView() }
                else { Button("common_retry") { Task { await reload() } } }
            }.navigationTitle(member.displayName)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("common_cancel") { dismiss() } } }
        }.onAppear {
            if baseline == nil, feedback == nil { baseline = member; duties = member.duties ?? []; workspace.clearError() }
        }
    }
}

private struct TeamNativeProfileEditor: View {
    private struct Draft {
        let team: TeamSummary
        let base: TeamProfile
        var name: String
        var description: String
        var avatar: String?

        var changes: [String: Any] {
            var result: [String: Any] = [:]
            let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let introduction = description.trimmingCharacters(in: .whitespacesAndNewlines)
            if title != team.name { result["name"] = title }
            if introduction != base.description { result["description"] = introduction }
            if avatar != base.avatar { result["avatar"] = avatar.map { $0 as Any } ?? NSNull() }
            return result
        }
    }

    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    @State private var draft: Draft
    @State private var photo: PhotosPickerItem?
    @State private var invalidImage = false
    @State private var loadingImage = false

    init(team: TeamSummary, profile: TeamProfile) {
        _draft = State(initialValue: Draft(team: team, base: profile, name: team.name, description: profile.description, avatar: profile.avatar))
    }

    var body: some View {
        Form {
            if !workspace.error.isEmpty { Text(LocalizedStringKey(TeamsErrors.key(workspace.error))).foregroundStyle(.red) }
            TextField("teams_name", text: $draft.name)
            TextField("teams_settings_channel_description", text: $draft.description, axis: .vertical)
            if let avatar = draft.avatar, let bytes = Data(base64Encoded: avatar), let image = UIImage(data: bytes) {
                Image(uiImage: image).resizable().scaledToFill().frame(width: 64, height: 64).clipShape(RoundedRectangle(cornerRadius: 12))
                Button("teams_remove", role: .destructive) { photo = nil; draft.avatar = nil }
            }
            PhotosPicker(selection: $photo, matching: .images) { Label("teams_settings_team_avatar_choose", systemImage: "photo") }
            if invalidImage { Text("teams_settings_team_avatar_invalid").foregroundStyle(.red) }
            Button("common_save") {
                let submission = draft
                Task {
                    if await workspace.execute(["action": "updateProfile", "teamId": submission.team.id,
                        "generation": submission.team.generation, "version": submission.base.version,
                        "changes": submission.changes]) { dismiss() }
                }
            }.disabled(workspace.busy || loadingImage || draft.changes.isEmpty || draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .navigationTitle("teams_settings_duty_profile")
        .onAppear { workspace.clearError() }
        .task(id: photo) {
            invalidImage = false
            loadingImage = photo != nil
            guard let photo else { return }
            defer { if self.photo == photo { loadingImage = false } }
            let thumbnail = try? await photo.loadTransferable(type: TeamAvatarPhoto.self)
            guard !Task.isCancelled, self.photo == photo else { return }
            if let thumbnail { draft.avatar = thumbnail.data.base64EncodedString() }
            else { invalidImage = true }
        }
    }
}

private struct TeamAvatarPhoto: Transferable {
    let data: Data

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { file in
            try Task.checkCancellation()
            let limit = 20 * 1024 * 1024
            let handle = try FileHandle(forReadingFrom: file.file)
            defer { try? handle.close() }
            guard let bytes = try handle.read(upToCount: limit + 1), bytes.count <= limit,
                  let image = TeamPictures.small(bytes, side: 512), let png = thumbnail(image) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            return Self(data: png)
        }
    }

    private static func thumbnail(_ image: CGImage) -> Data? {
        let side = min(image.width, image.height)
        let rect = CGRect(x: (image.width - side) / 2, y: (image.height - side) / 2, width: side, height: side)
        let output = NSMutableData()
        guard let square = image.cropping(to: rect),
              let context = CGContext(data: nil, width: 96, height: 96, bitsPerComponent: 8, bytesPerRow: 0,
                                     space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let destination = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil) else { return nil }
        context.interpolationQuality = .high
        context.draw(square, in: CGRect(x: 0, y: 0, width: 96, height: 96))
        guard let avatar = context.makeImage() else { return nil }
        CGImageDestinationAddImage(destination, avatar, nil)
        return CGImageDestinationFinalize(destination) ? output as Data : nil
    }
}
