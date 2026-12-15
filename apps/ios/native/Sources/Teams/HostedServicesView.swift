import SwiftUI

/// Bot services (Bots offered outside Teams) as a sheet of the Teams tab: the services the person uses, a service
/// looked up by its link with its terms, and an open service's sessions. Nothing is offered from a phone.
struct HostedServicesView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = HostedServicesModel()
    @State private var link = ""
    @State private var path: [String] = []
    @State private var openedInboxService = false
    @State private var openedInboxSession = false
    /// A link the person followed into the app; looked up once, never entered by itself.
    var initialLink: String?
    var inboxDestination: InboxRef?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    Text("services_intro").font(.footnote).foregroundStyle(.secondary)
                }
                Section("services_lookup_label") {
                    TextField(text: $link, prompt: Text(verbatim: "https://…/services/s_…")) { Text("services_lookup_label") }
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL).submitLabel(.search)
                        .onSubmit(lookup)
                        .accessibilityIdentifier("services.link")
                    Button("services_lookup_action", action: lookup)
                        .disabled(model.busy || link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("services.lookup")
                }
                if !model.error.isEmpty && model.open == nil {
                    Section { Text(LocalizedStringKey(HostedService.errorKey(model.error))).foregroundStyle(.red).accessibilityIdentifier("services.error") }
                }
                Section("services_used") {
                    if model.listed && model.entered.isEmpty { Text("services_none").foregroundStyle(.secondary) }
                    ForEach(model.entered) { service in
                        Button { model.show(service); path = [service.serviceId] } label: { HostedServiceRow(service: service) }
                            .accessibilityIdentifier("services.entered.\(service.serviceId)")
                    }
                }
            }
            .navigationTitle("services_title")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("common_done") { dismiss() } } }
            .refreshable { try? await model.refresh() }
            .navigationDestination(for: String.self) { serviceID in
                HostedServiceSessionView(model: model, topmost: path.last == serviceID && model.candidate == nil)
            }
            .sheet(item: $model.candidate) { service in
                HostedServiceTermsSheet(service: service, busy: model.busy) {
                    Task { await model.enter(); if model.open != nil { path = [service.serviceId] } }
                }
            }
        }
        .onAppear { model.start(link: initialLink) }
        .onChange(of: model.entered, initial: true) { _, services in
            guard !openedInboxService, path.isEmpty, let destination = inboxDestination,
                  let service = services.first(where: { $0.serviceId == destination.sourceId && $0.generation == destination.generation }) else { return }
            openedInboxService = true
            model.show(service)
            path = [service.serviceId]
        }
        .onChange(of: model.sessions, initial: true) { _, sessions in
            guard !openedInboxSession, let destination = inboxDestination, model.open?.serviceId == destination.sourceId,
                  sessions.contains(where: { $0.id == destination.conversationId }) else { return }
            openedInboxSession = true
            model.select(destination.conversationId)
        }
        .onDisappear { model.stop() }
        .onChange(of: scenePhase) { _, phase in if phase == .active { model.start() } else { model.pause() } }
        .onChange(of: path) { _, value in if value.isEmpty { model.closeService() } }
        .onChange(of: model.open?.serviceId) { _, id in if id == nil, !path.isEmpty { path = [] } }
    }

    private func lookup() {
        let value = link
        Task { await model.lookup(value); if model.open != nil, let id = model.open?.serviceId { path = [id] } }
    }
}

private struct HostedServiceRow: View {
    let service: HostedServiceView
    var body: some View {
        HStack(spacing: 12) {
            AgentAvatar(agentID: AvatarIdentity.teamBotAvatarId(service.sharedBotId), size: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(service.name).font(.body.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
                Text("services_offered_by \(service.publisherName)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Text(LocalizedStringKey(HostedService.availabilityKey(service.availability))).font(.caption2)
                    .foregroundStyle(service.available ? Color.green : Color.secondary)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary).accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }
}

/// What a person is told before they enter: who offers the Bot, who pays, who can read the session, what is kept, how
/// much they may ask. "Agree and open" is the acknowledgement the service records.
private struct HostedServiceTermsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let service: HostedServiceView
    let busy: Bool
    let onAgree: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 12) {
                        AgentAvatar(agentID: AvatarIdentity.teamBotAvatarId(service.sharedBotId), size: 56)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(service.name).font(.headline)
                            Text(LocalizedStringKey(HostedService.availabilityKey(service.availability))).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if !service.description.isEmpty { Text(service.description) }
                    Text("services_terms_scope \(service.publisherName)").font(.subheadline)
                }
                Section {
                    Label { Text("services_terms_readers \(service.publisherName)") } icon: { Image(systemName: "eye") }
                    Label { Text("services_terms_cost \(service.publisherName)") } icon: { Image(systemName: "creditcard") }
                    Label { VStack(alignment: .leading, spacing: 2) { Text("services_terms_retention").font(.caption).foregroundStyle(.secondary); Text(service.retention) } }
                        icon: { Image(systemName: "archivebox") }
                    Label {
                        if let daily = service.limits.userDaily { Text("services_terms_daily \(daily) \(service.limits.userConcurrent)") }
                        else { Text("services_terms_concurrent \(service.limits.userConcurrent)") }
                    } icon: { Image(systemName: "gauge.with.dots.needle.33percent") }
                    Label { Text("services_terms_reach") } icon: { Image(systemName: "flag") }
                }
                .font(.subheadline)
            }
            .navigationTitle(service.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("services_terms_decline") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("services_terms_agree") { dismiss(); onAgree() }
                        .disabled(busy || service.withdrawn)
                        .accessibilityIdentifier("services.agree")
                }
            }
        }
        .presentationDetents([.large])
    }
}

/// An open service: its sessions, the open one's messages and requests, and the box to ask or answer.
private struct HostedServiceSessionView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(InboxStore.self) private var inbox
    /// The scale of the avatars, so that the lines under the messages stay under their text.
    @ScaledMetric(relativeTo: .body) private var percent: CGFloat = 100
    @Bindable var model: HostedServicesModel
    let topmost: Bool
    @State private var discarding: HostedServiceDraft.Pending?
    @State private var reporting = false
    @State private var leaving = false
    @State private var visibleMessages: Set<String> = []
    @State private var visibleTaskMarkers: Set<String> = []
    @State private var observedNotifications: Set<String> = []
    @State private var seen = InboxReadVisibility()
    @FocusState private var focused: Bool

    var body: some View {
        if let service = model.open {
            VStack(spacing: 0) {
                if let notice = inbox.inlineNotice, notice.ref == activeRef {
                    Button("inbox_notice", systemImage: "bell") { Task { await inbox.open(notice) } }
                        .font(.caption).padding(5)
                }
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("services_note \(service.publisherName)")
                                if let left = service.limits.userDailyLeft { Text("services_left_today \(left)") }
                            }
                            .font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 16).padding(.vertical, 8)
                            if model.messages.isEmpty && model.tasks.isEmpty {
                                // Nothing here yet: the box below is the action (U9).
                                TeamsStateView(systemImage: "bubble.left.and.bubble.right", title: "teams_preview_none", message: "services_empty")
                                    .frame(maxWidth: .infinity).padding(.vertical, 24)
                            }
                            if model.hasOlder {
                                Button("remote_load_older") { Task { await model.loadOlder() } }
                                    .disabled(model.loadingOlder).padding()
                            }
                            ForEach(model.messages) { message in
                                let messageID = message.notificationObservationID(viewer: model.viewer)
                                HostedServiceMessageCell(message: message, service: service, canReadArtifact: !model.busy) { artifactId in
                                    Task { await model.openArtifact(artifactId) }
                                }
                                    .onInboxExposure { exposed in
                                        if exposed { visibleMessages.insert(message.id) }
                                        else { visibleMessages.remove(message.id) }
                                    }
                                    .onDisappear { visibleMessages.remove(message.id) }
                                    .task(id: notificationExposure(visibleMessages.contains(message.id) ? messageID : nil)) {
                                        await acknowledgeExposure(messageID, isVisible: { visibleMessages.contains(message.id) })
                                    }
                                    .id(message.seq)
                            }
                            ForEach(model.tasks.filter { $0.state != "completed" }) { task in
                                if let messageID = task.wait?.messageId ?? task.replyId {
                                    taskLine(task)
                                        .onInboxExposure { exposed in
                                            if exposed { visibleTaskMarkers.insert(messageID) }
                                            else { visibleTaskMarkers.remove(messageID) }
                                        }
                                        .onDisappear { visibleTaskMarkers.remove(messageID) }
                                        .task(id: notificationExposure(visibleTaskMarkers.contains(messageID) ? messageID : nil)) {
                                            await acknowledgeExposure(messageID, isVisible: { visibleTaskMarkers.contains(messageID) })
                                        }
                                        .id(messageID)
                                } else { taskLine(task) }
                            }
                            Color.clear.frame(height: 1).id("end")
                        }
                        .scrollTargetLayout()
                    }
                    .onChange(of: model.messages.last?.seq) { _, _ in
                        withAnimation(.lxMotion(reduceMotion)) { proxy.scrollTo("end", anchor: .bottom) }
                    }
                }
                if !model.error.isEmpty {
                    Text(LocalizedStringKey(HostedService.errorKey(model.error))).font(.footnote).foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.top, 6)
                        .accessibilityIdentifier("services.session.error")
                }
                composer(service)
            }
            .navigationTitle(service.name)
            .navigationBarTitleDisplayMode(.inline)
            .onChange(of: activeRef, initial: true) { previous, next in
                if let next { inbox.setCurrent(next) }
                else if let previous { inbox.setCurrent(nil, replacing: previous) }
                seen = InboxReadVisibility()
            }
            .onChange(of: ref) { _, _ in observedNotifications.removeAll() }
            .onDisappear { if let ref { inbox.setCurrent(nil, replacing: ref) } }
            .task(id: Exposure(ref: exposedRef, ids: visibleMessages, readThrough: inbox.activeRow?.readThrough)) {
                guard let ref = exposedRef, let row = inbox.row(ref), !visibleMessages.isEmpty else { return }
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                guard !Task.isCancelled, exposedRef == ref else { return }
                let sequences = model.messages.filter { visibleMessages.contains($0.id) }.map(\.seq)
                inbox.sawContent(row, through: seen.observe(sequences, after: row.readThrough))
            }
            .confirmationDialog("teams_doc_unsaved", isPresented: Binding(
                get: { discarding != nil }, set: { if !$0 { discarding = nil } }
            ), presenting: discarding) { pending in
                Button("teams_message_discard", role: .destructive) { Task { await model.discard(pending) } }
                Button("common_cancel", role: .cancel) {}
            }
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Text(LocalizedStringKey(HostedService.availabilityKey(service.availability)))
                        if !service.available && !service.withdrawn { Text("services_cannot_answer") }
                        Divider()
                        if !model.sessions.isEmpty {
                            Picker("services_sessions", selection: Binding(get: { model.session ?? "" }, set: { model.select($0) })) {
                                ForEach(model.sessions) { Text($0.title).tag($0.id) }
                            }
                        }
                        Button("services_new_session", systemImage: "plus") {
                            Task { _ = await model.newSession(title: Date().formatted(date: .abbreviated, time: .shortened)) }
                        }
                        .disabled(model.busy)
                        Divider()
                        Button("services_report", systemImage: "flag") { reporting = true }
                        Button("services_leave", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { leaving = true }
                    } label: { Image(systemName: service.available ? "ellipsis.circle" : "wifi.slash") }
                    .accessibilityLabel(Text("services_menu"))
                    .accessibilityValue(Text(LocalizedStringKey(HostedService.availabilityKey(service.availability))))
                    .accessibilityIdentifier("services.menu")
                }
            }
            .sheet(isPresented: $reporting) { HostedServiceReportSheet(model: model) }
            .sheet(item: $model.artifact) { artifact in
                TeamArtifactViewer(artifact: artifact, model: nil, members: []) { model.artifact = nil }
            }
            .alert(Text("services_leave_title \(service.name)"), isPresented: $leaving) {
                Button("common_cancel", role: .cancel) {}
                Button("services_leave", role: .destructive) { Task { _ = await model.leave() } }
            } message: { Text("services_leave_body") }
        }
    }

    private struct Exposure: Equatable {
        let ref: InboxRef?
        let ids: Set<String>
        let readThrough: Int?
    }

    private var ref: InboxRef? {
        guard inbox.uid == model.viewer, let service = model.open, let generation = service.generation,
              let session = model.session else { return nil }
        return InboxRef(kind: .service, sourceId: service.serviceId, conversationId: session, generation: generation)
    }

    private var activeRef: InboxRef? {
        guard topmost, scenePhase == .active, !reporting, !leaving, let ref,
              model.authorizesNotificationSource(ref) else { return nil }
        return ref
    }

    private var exposedRef: InboxRef? { activeRef.flatMap { inbox.canObserveSource($0) ? $0 : nil } }

    private struct NotificationExposure: Equatable {
        let ref: InboxRef
        let messageID: String
    }

    private func notificationExposure(_ messageID: String?) -> NotificationExposure? {
        guard let ref = exposedRef, let messageID else { return nil }
        return NotificationExposure(ref: ref, messageID: messageID)
    }

    private func acknowledgeExposure(_ messageID: String?, isVisible: () -> Bool) async {
        guard let messageID, let ref = exposedRef, isVisible(), !observedNotifications.contains(messageID) else { return }
        do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
        guard !Task.isCancelled, exposedRef == ref, isVisible() else { return }
        if await inbox.observeSourceNotification(ref, messageID: messageID), self.ref == ref {
            observedNotifications.insert(messageID)
        }
    }

    @ViewBuilder
    private func taskLine(_ task: TeamTask) -> some View {
        if let key = HostedService.taskKey(task) {
            let approving = model.approval?.taskId == task.taskId
            VStack(alignment: .leading, spacing: 6) {
                Label { Text(LocalizedStringKey(key)) } icon: {
                    // The glyph is decorative: the words are the state. Processing is a spinner, and a still glyph under Reduce Motion (U4, U10).
                    Group {
                        if task.busy && !reduceMotion { ProgressView().controlSize(.mini) }
                        else { Image(systemName: task.busy ? "ellipsis.circle" : task.terminal ? "exclamationmark.circle" : "questionmark.bubble") }
                    }
                    .accessibilityHidden(true)
                }
                .font(.footnote).foregroundStyle(.secondary)
                if approving || !task.terminal {
                    // Up to three buttons at 44 pt stack under a large text size (U6).
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 10) { taskActions(task, approving: approving) }
                        VStack(alignment: .leading, spacing: 0) { taskActions(task, approving: approving) }
                    }
                    .disabled(model.busy)
                }
            }
            .padding(.leading, 16 + AvatarScale.side(32, percent: percent) + 10).padding(.trailing, 16).padding(.vertical, 6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("services.task.\(task.taskId)")
        }
    }

    @ViewBuilder
    private func taskActions(_ task: TeamTask, approving: Bool) -> some View {
        if approving {
            Button { Task { await model.decide(approve: true) } } label: { Text("teams_approval_approve").minimumHitTarget(minWidth: 0) }
                .buttonStyle(.borderedProminent)
            Button { Task { await model.decide(approve: false) } } label: { Text("teams_approval_decline").minimumHitTarget(minWidth: 0) }
                .buttonStyle(.bordered)
        }
        if !task.terminal {
            Button { Task { await model.cancel(task.taskId) } } label: { Text("services_task_cancel").minimumHitTarget(minWidth: 0) }
                .buttonStyle(.borderless).disabled(task.cancelling)
        }
    }

    @ViewBuilder
    private func composer(_ service: HostedServiceView) -> some View {
        if let scope = model.draftScope, let draft = model.draft(scope) {
            let answering = draft.question != nil || (draft.text.isEmpty && scope.question(in: model.tasks) != nil)
            ComposerInputSurface(focused: focused) {
                TextField(text: Binding(get: { model.draft(scope)?.text ?? "" }, set: { model.edit($0, in: scope) }),
                          prompt: answering ? Text("services_answer_hint") : Text("services_ask_hint \(service.name)"),
                          axis: .vertical) { Text("services_ask_hint \(service.name)") }
                    .lineLimit(1...6)
                    .focused($focused)
                    .padding(.horizontal, 6)
                    .frame(minHeight: 36)
                    .disabled(service.withdrawn || !model.canType)
                    .accessibilityIdentifier("services.composer")
                HStack {
                    if let pending = draft.pending {
                        Text(verbatim: TeamsComposeLogic.snippet(pending.text)).lineLimit(1).font(.caption)
                        Button("teams_message_discard", role: .destructive) { discarding = pending }.disabled(model.busy)
                        Spacer()
                        Button("common_retry") { Task { await model.send(draft) } }
                            .disabled(model.busy || service.withdrawn)
                            .accessibilityIdentifier("services.retry")
                    } else {
                        Spacer()
                        Button { Task { await model.send(draft) } } label: {
                            Image(systemName: "arrow.up.circle.fill").font(.title).minimumHitTarget()
                        }
                        .disabled(model.busy || !model.canType || service.withdrawn || !TeamsComposeLogic.canSendText(draft.text))
                        .accessibilityLabel(Text("teams_message_send"))
                        .accessibilityIdentifier("services.send")
                    }
                }
            }
            .id(scope.key)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(.bar)
        }
    }
}

private struct HostedServiceMessageCell: View {
    @Environment(\.locale) private var locale
    let message: TeamMessage
    let service: HostedServiceView
    let canReadArtifact: Bool
    let onArtifact: (String) -> Void

    var body: some View {
        let bot = message.author.kind != "user", recalled = message.recalled == true
        let clock = TeamsStreamLogic.formatClock(atMs: message.createdAt.flatMap(Self.milliseconds), locale: locale)
        let name = bot ? service.name : TeamsText.you
        let question = bot && message.waitId != nil
        HStack(alignment: .top, spacing: 10) {
            if bot { AgentAvatar(agentID: AvatarIdentity.teamBotAvatarId(service.sharedBotId), size: 32) }
            else { Spacer(minLength: 32) }
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: name).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if question {
                        Text("services_question").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            .padding(.horizontal, 5).padding(.vertical, 1).background(Color(uiColor: .tertiarySystemFill), in: Capsule())
                    }
                    if !clock.isEmpty { Text(clock).font(.caption).foregroundStyle(.secondary) }
                }
                if recalled {
                    Text("teams_message_recalled").italic().foregroundStyle(.secondary)
                } else if TeamsBotText.rendersMarkdown(authorKind: message.author.kind, recalled: recalled) {
                    // The Bot writes Markdown: the chat's renderer, web links only.
                    AIText(markdown: message.text).teamBotLinkPolicy()
                } else {
                    Text(message.text).textSelection(.enabled)
                }
                if bot, !recalled, let artifactId = message.artifactId {
                    Button { onArtifact(artifactId) } label: {
                        Label("teams_artifact_open", systemImage: "doc.text").font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
                    }
                    .disabled(!canReadArtifact)
                    .accessibilityIdentifier("services.artifact.open.\(message.id)")
                }
            }
            .padding(.horizontal, bot ? 0 : 12).padding(.vertical, bot ? 0 : 8)
            .background {
                if !bot { RoundedRectangle(cornerRadius: 16).fill(Color.accentColor.opacity(0.06)) }
            }
            .frame(maxWidth: bot ? .infinity : 360, alignment: bot ? .leading : .trailing)
            // One element for VoiceOver, as in a Team's stream: author, tag, time and text, with Copy among its actions.
            .accessibilityElement(children: .combine)
            .accessibilityLabel(Text(verbatim: spokenLabel(name: name, question: question, clock: clock, recalled: recalled)))
            .accessibilityActions {
                if !recalled && !message.text.isEmpty { Button("chat_message_copy") { UIPasteboard.general.string = message.text } }
            }
        }
        .padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 1)
        .contentShape(Rectangle())
        .contextMenu { if !recalled && !message.text.isEmpty { Button("chat_message_copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text } } }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("services.message.\(message.id)")
    }

    /// "Ann, Question, 10:32, Hello there": author, tag, time, text.
    private func spokenLabel(name: String, question: Bool, clock: String, recalled: Bool) -> String {
        let text = recalled ? TeamsText.localized("teams_message_recalled")
            : TeamsBotText.rendersMarkdown(authorKind: message.author.kind, recalled: recalled) ? TeamsBotText.plainText(message.text) : message.text
        return TeamsStreamLogic.spokenLine([name, question ? TeamsText.localized("services_question") : nil, clock, text])
    }

    private static func milliseconds(_ iso: String) -> Int64? {
        let parser = ISO8601DateFormatter(); parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return (parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)).map { Int64($0.timeIntervalSince1970 * 1000) }
    }
}

/// A report goes to LingXi, not to the publisher.
private struct HostedServiceReportSheet: View {
    @Environment(\.dismiss) private var dismiss
    let model: HostedServicesModel
    @State private var reason = "harmful"
    @State private var text = ""
    @State private var withSession = false
    @State private var sent = false
    /// One id per report, so a report sent again after a lost answer is the same report.
    @State private var reportId = UUID().uuidString

    var body: some View {
        NavigationStack {
            Form {
                if sent {
                    Text("services_report_sent").accessibilityIdentifier("services.report.sent")
                } else {
                    Section { Text("services_report_hint").font(.footnote).foregroundStyle(.secondary) }
                    Picker("services_report_reason", selection: $reason) {
                        ForEach(HostedService.reportReasons, id: \.self) { Text(LocalizedStringKey("services_report_\($0)")).tag($0) }
                    }
                    Section("services_report_text") {
                        TextField(text: $text, axis: .vertical) { Text("services_report_text") }.lineLimit(3...8)
                            .onChange(of: text) { _, value in if value.count > 1000 { text = String(value.prefix(1000)) } }
                    }
                    if model.session != nil { Toggle("services_report_session", isOn: $withSession) }
                    if !model.error.isEmpty { Text(LocalizedStringKey(HostedService.errorKey(model.error))).foregroundStyle(.red) }
                }
            }
            .navigationTitle("services_report_title")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if sent {
                    ToolbarItem(placement: .confirmationAction) { Button("common_close") { dismiss() } }
                } else {
                    ToolbarItem(placement: .cancellationAction) { Button("common_cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("services_report_send") { Task { sent = await model.report(reason: reason, text: text, withSession: withSession, reportId: reportId) } }
                            .disabled(model.busy)
                            .accessibilityIdentifier("services.report.send")
                    }
                }
            }
        }
    }
}
