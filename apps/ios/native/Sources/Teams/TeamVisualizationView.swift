import SwiftUI
import WebKit

struct TeamVisualizationReference: Decodable, Equatable, Sendable {
    struct Binding: Decodable, Equatable, Sendable {
        let alias: String
        let mode: String
        var reference: DatasetResourceRef? = nil
    }

    let reference: DatasetResourceRef
    let title: String
    let bindings: [Binding]

    var page: (id: String, version: String)? {
        guard case let .pageVersion(id, version) = reference, id.hasPrefix("viz_"),
              !title.isEmpty, title.count <= 80, bindings.count <= 4,
              Set(bindings.map(\.alias)).count == bindings.count else { return nil }
        return (id, version)
    }
}

extension View {
    fileprivate func visualizationPanel() -> some View {
        padding(10).background(.background, in: RoundedRectangle(cornerRadius: 10))
    }
}

// Retiring a mount cancels its read and confirmation only. A submitted write
// still owns the edit slot until it settles, even across a background transition.
@MainActor
final class VisualizationEditGate {
    private(set) var owner: UUID?
    private var read: Task<[String: Any], Error>?
    private var writing = false

    func begin(_ mount: UUID) throws {
        guard owner == nil else { throw TeamMessageFailure(code: "DATA_BUSY") }
        owner = mount
    }

    func startRead(_ job: Task<[String: Any], Error>) {
        writing = false
        read = job
    }

    func confirm() { read = nil; writing = true }

    func finish(_ mount: UUID) {
        guard owner == mount else { return }
        owner = nil
        read = nil
        writing = false
    }

    func retire(_ mount: UUID) {
        guard owner == mount, !writing else { return }
        read?.cancel()
        finish(mount)
    }
}

@MainActor
struct TeamVisualizationView: View {
    let reference: TeamVisualizationReference
    let conversation: String
    let model: TeamMessagingModel
    let cacheKey: TeamVisualizationTransfer.CacheKey
    var destinations: [TeamMessageConversation] = []
    var person: (String) -> String = { $0 }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @State private var payload: [String: Any]?
    @State private var height: CGFloat = 44
    @State private var expanded = false
    @State private var forward = false
    @State private var permissions = false
    @State private var error: String?
    @State private var attempt = 0
    @State private var reconnect: UUID?
    @State private var lastAuthorized: TeamVisualizationTransfer.CacheKey?
    @State private var mountID = UUID()
    @State private var ship: (([String: Any]) -> Void)?
    @State private var detachObserver: (() -> Void)?
    @State private var watchSubscriptions: [String: WatchSubscription] = [:]
    @State private var edit: Edit?
    @State private var edits = VisualizationEditGate()

    private struct Edit: Identifiable {
        let id = UUID()
        let alias: String
        let target: VisualizationWriteTarget
        let changes: [String: Any]
        let confirmed: ([String: Any]?) -> Void
        let conflict: Bool
    }

    private var theme: [String: Any] { ["mode": colorScheme == .dark ? "dark" : "light", "tokens": [String: String]()] }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(reference.title).font(.subheadline.weight(.semibold))
                Spacer()
                if !reference.bindings.isEmpty {
                    Menu {
                        Button("teams_data_permissions") { permissions = true }
                    } label: { Image(systemName: "ellipsis") }
                    .accessibilityLabel("teams_conversation_menu")
                    .accessibilityIdentifier("teams.visualization.more")
                }
                if payload != nil {
                    if !destinations.isEmpty {
                        Button("teams_visualization_forward") { forward = true }.font(.footnote)
                    }
                    Button(expanded ? "teams_visualization_collapse" : "teams_visualization_expand") { expanded.toggle() }
                        .font(.footnote)
                }
            }
            if let payload, error == nil {
                let viewer = mountID
                TeamVisualizationWebSurface(load: payload, receive: { if viewer == mountID { handle($0) } },
                                            connected: { if viewer == mountID { ship = $0 } })
                    .id(viewer)
                    .frame(height: min(height, expanded ? 880 : 520))
            }
            if let error {
                Text(error).font(.footnote).foregroundStyle(.secondary)
                Button("teams_visualization_retry") { attempt += 1 }
            }
        }
        .visualizationPanel()
        .accessibilityIdentifier("teams.visualization." + (reference.page?.id ?? "unavailable"))
        .task(id: TaskKey(reference: reference, cacheKey: cacheKey, offline: model.offline, admitted: !model.offline || model.canRecoverCard(cacheKey), attempt: attempt, access: model.conversationDataRevision,
                          foreground: scenePhase == .active)) { await mount() }
        .task(id: reconnect) {
            guard let ticket = reconnect else { return }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard !Task.isCancelled, ticket == reconnect, scenePhase == .active,
                  !model.offline || (lastAuthorized == cacheKey && model.canRecoverCard(cacheKey)) else { return }
            attempt += 1
        }
        .onChange(of: expanded) { _, value in ship?(["type": "layout", "value": ["expanded": value]]) }
        .onChange(of: colorScheme) { _, _ in ship?(["type": "layout", "value": ["theme": theme]]) }
        .onDisappear { retire() }
        .inboxReadCovered(forward || edit != nil || permissions)
        .sheet(isPresented: $permissions) {
            NavigationStack {
                TeamDataPermissions(model: model, conversation: conversation, person: person, messageID: reference.page?.id)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("common_done") { permissions = false } } }
            }
        }
        .sheet(isPresented: $forward) {
            if let source = payload?["bundle"] as? [String: Any] {
                TeamVisualizationComposer(conversation: conversation, model: model, person: person, source: source, destinations: destinations)
            }
        }
        .sheet(item: $edit) { proposal in
            TeamVisualizationForm(table: tableName(proposal.alias), target: proposal.target, proposed: proposal.changes,
                                  conflict: proposal.conflict) { values in
                guard edit?.id == proposal.id else { return }
                edit = nil
                proposal.confirmed(values)
            }.interactiveDismissDisabled()
        }
    }

    private struct TaskKey: Equatable {
        let reference: TeamVisualizationReference
        let cacheKey: TeamVisualizationTransfer.CacheKey
        let offline: Bool
        let admitted: Bool
        let attempt: Int
        let access: Int
        let foreground: Bool
    }

    @MainActor
    private final class WatchSubscription {
        let guestID: Int
        var snapshot: [String: Any]?
        var bootstrap: Task<Void, Error>?
        var task: Task<Void, Never>?

        init(guestID: Int) { self.guestID = guestID }

        func cancel() {
            bootstrap?.cancel()
            bootstrap = nil
            task?.cancel()
            task = nil
        }
    }

    private static let authorizationFailures: Set<String> = [
        "DATA_ACCESS_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED",
        "DATA_NOT_FOUND", "CONVERSATION_REQUIRED", "LIVE_GRANT_CHANGED", "STALE_CHANNEL_MEMBERSHIP", "MEMBERSHIP_REQUIRED",
    ]

    private func retire() {
        edits.retire(mountID)
        mountID = UUID()
        detachObserver?()
        detachObserver = nil
        ship?(["type": "suspend"])
        ship = nil
        payload = nil
        for subscription in watchSubscriptions.values { subscription.cancel() }
        watchSubscriptions.removeAll()
        cancelEdit()
    }

    private func fail(preservingBundle: Bool = false) {
        reconnect = preservingBundle ? UUID() : nil
        if !preservingBundle { lastAuthorized = nil; model.visualizationBundles.forget(cacheKey) }
        retire()
        error = String(localized: "teams_data_unavailable")
    }

    private func cancelEdit() {
        edit?.confirmed(nil)
        edit = nil
    }

    private func request(_ action: String, fields: [String: Any] = [:]) async throws -> [String: Any] {
        guard let page = reference.page else { throw TeamMessageFailure(code: "INVALID_DATA") }
        var body = fields
        body["action"] = action; body["message"] = page.id; body["version"] = page.version
        return try await model.visualization(conversationId: conversation, body: body)
    }

    private func data(_ alias: String, _ action: String, fields: [String: Any] = [:], operation: String? = nil) async throws -> [String: Any] {
        var input = fields
        input["action"] = action
        var body: [String: Any] = ["alias": alias, "request": input]
        body["operation"] = operation
        return try await request("data", fields: body)
    }

    private func mount() async {
        let retrying = reconnect != nil
        reconnect = nil
        retire()
        guard scenePhase == .active, let page = reference.page else { return }
        // A previously mounted card can reauthorize over HTTP while the directory
        // listener backs off. Never display cached rows or mark the team online.
        if model.offline {
            guard lastAuthorized == cacheKey, model.canRecoverCard(cacheKey) else { return }
            if !retrying {
                reconnect = UUID()
                return
            }
        }
        let mounted = mountID
        defer { if mountID == mounted { retire() } }
        error = nil
        do {
            let opened = try await TeamVisualizationTransfer.open(cached: (model.visualizationBundles, cacheKey)) { input in
                var body = input
                body["message"] = page.id; body["version"] = page.version
                return try await model.visualization(conversationId: conversation, body: body)
            }
            try Task.checkCancellation()
            guard mountID == mounted else { return }
            guard let bundle = opened["bundle"], let state = opened["state"] else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            guard !model.offline || model.canRecoverCard(cacheKey) else { return }
            lastAuthorized = cacheKey
            detachObserver = model.observeVisualization(conversation: conversation, message: page.id, version: page.version)
            payload = ["bundle": bundle, "aliases": reference.bindings.map(\.alias),
                       "state": state, "theme": theme, "locale": locale.identifier(.bcp47), "expanded": expanded]
            while !Task.isCancelled && mountID == mounted {
                try await Task.sleep(for: .seconds(3))
                guard mountID == mounted else { break }
                do {
                    try await model.checkVisualization(conversation: conversation, message: page.id, version: page.version)
                } catch let failure as TeamMessageFailure where !Self.authorizationFailures.contains(failure.code) {
                    // The individual binding requests also check access and retry transport failures.
                } catch let error as URLError {
                    try Task.checkCancellation()
                    if TeamVisualizationTransfer.transientNetworkFailure(error) { throw error }
                }
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, mountID == mounted else { return }
            fail(preservingBundle: TeamVisualizationTransfer.transientNetworkFailure(error))
        }
    }

    private func watchEnded(_ error: Error) -> Bool {
        guard let code = (error as? TeamMessageFailure)?.code else { return false }
        return Self.authorizationFailures.contains(code) || ["INVALID_DATA_REQUEST", "LIVE_DATASET", "NOT_LIVE_DATASET"].contains(code)
    }

    private func startWatch(alias: String, subscription: WatchSubscription, mounted: UUID) async throws {
        var retryMs = 250
        while mountID == mounted, watchSubscriptions[alias] === subscription {
            try Task.checkCancellation()
            do {
                let snapshot = try await data(alias, "read", fields: ["watch": true])
                try Task.checkCancellation()
                guard mountID == mounted, watchSubscriptions[alias] === subscription else {
                    throw CancellationError()
                }
                guard snapshot["data"] is NSDictionary else { throw TeamMessageFailure(code: "DATA_UNAVAILABLE") }
                subscription.snapshot = snapshot
                subscription.task = Task { await poll(alias: alias, subscription: subscription, mounted: mounted) }
                return
            } catch {
                try Task.checkCancellation()
                guard mountID == mounted, watchSubscriptions[alias] === subscription else { throw CancellationError() }
                if watchEnded(error) { throw error }
                try await Task.sleep(for: .milliseconds(Int.random(in: (retryMs * 4 / 5)...retryMs)))
                retryMs = min(2 * retryMs, 2_000)
            }
        }
        throw CancellationError()
    }

    private func poll(alias: String, subscription: WatchSubscription, mounted: UUID) async {
        let clock = ContinuousClock()
        var retryMs = 250
        var waitBeforeRead = true
        while !Task.isCancelled, mountID == mounted, watchSubscriptions[alias] === subscription,
              var previous = subscription.snapshot {
            do {
                let cursors = previous["cursors"] as? [String]
                if cursors == nil, waitBeforeRead {
                    waitBeforeRead = false
                    try await Task.sleep(for: .seconds(30))
                }
                let started = clock.now
                var response: [String: Any]?
                if let cursors, let schemaVersion = previous["schemaVersion"] as? Int {
                    do {
                        response = try await data(alias, "changes", fields: [
                            "cursors": cursors, "schemaVersion": schemaVersion, "wait": true,
                        ])
                    } catch let failure as TeamMessageFailure
                        where failure.code == "DATA_BACKFILL_REQUIRED" || failure.code == "INVALID_DATA_REQUEST" {
                        // The cursors no longer open (for example the grant changed): read again under
                        // the current grant, and end only if that read is refused too.
                    }
                }
                if let changes = response, changes["changed"] as? Bool == false,
                   changes["schemaVersion"] as? Int != previous["schemaVersion"] as? Int {
                    response = nil  // A new schema version falls through to a fresh read.
                }
                try Task.checkCancellation()
                guard mountID == mounted, watchSubscriptions[alias] === subscription else { return }
                if let response, response["changed"] as? Bool == false {
                    guard let next = response["cursors"] as? [String] else {
                        throw TeamMessageFailure(code: "DATA_UNAVAILABLE")
                    }
                    previous["cursors"] = next
                    subscription.snapshot = previous
                    retryMs = 250
                    if response["hasMore"] as? Bool != true, started.duration(to: clock.now) < .milliseconds(200) {
                        try await Task.sleep(for: .milliseconds(200))
                    }
                    continue
                }
                let fresh: [String: Any]
                if let response { fresh = response }
                else { fresh = try await data(alias, "read", fields: ["watch": true]) }
                try Task.checkCancellation()
                guard mountID == mounted, watchSubscriptions[alias] === subscription else { return }
                guard let values = fresh["data"] as? NSDictionary else { throw TeamMessageFailure(code: "DATA_UNAVAILABLE") }
                subscription.snapshot = fresh
                let pageChanged: Bool
                if let oldVersion = previous["pageVersion"] as? String, let newVersion = fresh["pageVersion"] as? String {
                    pageChanged = oldVersion != newVersion
                } else {
                    pageChanged = !values.isEqual(previous["data"])
                }
                if fresh["access"] as? String != "edit", edit?.alias == alias { cancelEdit() }
                if pageChanged || fresh["canInsert"] as? Bool != previous["canInsert"] as? Bool
                    || fresh["access"] as? String != previous["access"] as? String
                    || fresh["schemaVersion"] as? Int != previous["schemaVersion"] as? Int {
                    ship?(["type": "data", "value": ["alias": alias, "subscription": subscription.guestID, "value": try VisualizationDraft.page(fresh)]])
                }
                retryMs = 250
                waitBeforeRead = true
            } catch {
                guard !Task.isCancelled, mountID == mounted, watchSubscriptions[alias] === subscription else { return }
                // Firestore can remain online after the data connection has dropped.
                // Remove records and pending edits until a fresh read is authorized.
                if TeamVisualizationTransfer.transientNetworkFailure(error) {
                    fail(preservingBundle: true)
                    return
                }
                if watchEnded(error) {
                    fail()
                    return
                }
                do { try await Task.sleep(for: .milliseconds(Int.random(in: (retryMs * 4 / 5)...retryMs))) }
                catch { return }
                retryMs = min(2 * retryMs, 2_000)
            }
        }
    }

    private func handle(_ packet: [String: Any]) {
        switch packet["type"] as? String {
        case "height":
            if let value = packet["height"] as? Double, value.isFinite { height = CGFloat(min(4096, max(32, value))) }
        case "error":
            fail()
        case "request":
            guard let id = packet["id"] as? Int else { return }
            let receiver = mountID
            Task { @MainActor in
                guard mountID == receiver else { return }
                do {
                    let result = try await respond(packet)
                    guard mountID == receiver else { return }
                    ship?(["type": "result", "value": ["id": id, "value": result]])
                } catch {
                    guard mountID == receiver else { return }
                    let code = (error as? TeamMessageFailure)?.code ?? "DATA_UNAVAILABLE"
                    let action = packet["action"] as? String
                    // A guest read or patch of a missing record is the guest's error, not lost access.
                    if (Self.authorizationFailures.contains(code) && (code != "DATA_NOT_FOUND" || action == "watch"))
                        || (action == "watch" && watchEnded(error)) {
                        fail()
                        return
                    }
                    ship?(["type": "result", "value": ["id": id, "error": code]])
                }
            }
        default: break
        }
    }

    private func respond(_ packet: [String: Any]) async throws -> Any {
        guard payload != nil, let action = packet["action"] as? String else { throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED") }
        if action == "expand" { expanded = true; return NSNull() }
        if action == "viewerState" {
            let opened = try await request("open")
            guard let state = opened["state"] else { throw TeamMessageFailure(code: "DATA_UNAVAILABLE") }
            return state
        }
        if action == "state", let state = packet["state"], let expected = packet["expected"] as? Int {
            return try await request("state", fields: ["state": state, "expected": expected])
        }
        guard let alias = packet["alias"] as? String, reference.bindings.contains(where: { $0.alias == alias }) else {
            throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED")
        }
        if (action == "watch" || action == "unwatch"), let guestID = packet["subscription"] as? Int {
            if action == "unwatch" {
                if watchSubscriptions[alias]?.guestID == guestID {
                    watchSubscriptions.removeValue(forKey: alias)?.cancel()
                }
                return NSNull()
            }
            let mounted = mountID
            let existing = watchSubscriptions[alias]
            let subscription: WatchSubscription
            if let existing, existing.guestID == guestID {
                subscription = existing
            } else {
                existing?.cancel()
                subscription = WatchSubscription(guestID: guestID)
                watchSubscriptions[alias] = subscription
                subscription.bootstrap = Task { try await startWatch(alias: alias, subscription: subscription, mounted: mounted) }
            }
            do {
                try await subscription.bootstrap?.value
                guard mountID == mounted, watchSubscriptions[alias] === subscription else {
                    throw TeamMessageFailure(code: "DATA_CANCELLED")
                }
                guard let snapshot = subscription.snapshot else { throw TeamMessageFailure(code: "DATA_UNAVAILABLE") }
                subscription.bootstrap = nil
                return try VisualizationDraft.page(snapshot)
            } catch {
                guard watchSubscriptions[alias] === subscription else { throw TeamMessageFailure(code: "DATA_CANCELLED") }
                watchSubscriptions.removeValue(forKey: alias)?.cancel()
                throw error
            }
        }
        if action == "read" {
            let fields = packet.filter { ["after", "block"].contains($0.key) && !($0.value is NSNull) }
            return try VisualizationDraft.page(await data(alias, "read", fields: fields))
        }
        guard action == "patch" || action == "insert" || action == "form",
              reference.bindings.contains(where: { $0.alias == alias && $0.mode == "edit" }),
              let input = packet["changes"] as? [String: Any] else {
            throw TeamMessageFailure(code: "INVALID_DATA_REQUEST")
        }
        let draft = try VisualizationDraft(action: action, input: input)
        let mount = mountID
        try edits.begin(mount)
        defer { edits.finish(mount) }
        return try await editRecord(alias: alias, draft: draft, receiver: mount)
    }

    private func tableName(_ alias: String) -> String {
        if case let .dataset(dataset)? = reference.bindings.first(where: { $0.alias == alias })?.reference {
            return reference.title + " · " + dataset
        }
        return reference.title + " · " + alias
    }

    private func editRecord(alias: String, draft: VisualizationDraft, receiver: UUID) async throws -> [String: Any] {
        var updates = draft.updates
        var conflict = false
        while mountID == receiver {
            let read = Task { @MainActor in
                try Task.checkCancellation()
                return try await data(alias, "read", fields: draft.record.map { ["record": $0] } ?? [:])
            }
            edits.startRead(read)
            let snapshot = try await read.value
            guard mountID == receiver, payload != nil else { throw CancellationError() }
            let target = try draft.prepare(snapshot)
            if let form = target.form, !Set(updates.keys).isSubset(of: Set(form.map(\.id))) {
                throw TeamMessageFailure(code: "DATA_CONFLICT")
            }
            if let revision = draft.expectedRevision, revision != target.fields["expectedRevision"] as? Int { conflict = true }
            let accepted: [String: Any]? = await withCheckedContinuation { continuation in
                edit = Edit(alias: alias, target: target, changes: updates,
                            confirmed: { continuation.resume(returning: $0) }, conflict: conflict)
            }
            guard let accepted, mountID == receiver, payload != nil, scenePhase == .active else {
                throw TeamMessageFailure(code: "DATA_CANCELLED")
            }
            edits.confirm()
            updates = accepted
            let fields = target.request(accepted)
            let submission = try VisualizationSubmission(card: cacheKey, alias: alias, request: fields)
            let action = draft.record == nil ? "insert" : "patch"
            do {
                let result: [String: Any]
                do {
                    result = try await data(alias, action, fields: fields, operation: submission.operation)
                } catch where TeamVisualizationTransfer.transientNetworkFailure(error) && mountID == receiver {
                    // Repeat the exact intent. The service reconciles the original operation first.
                    result = try await data(alias, action, fields: fields, operation: submission.operation)
                }
                submission.finish()
                return result
            } catch let failure as TeamMessageFailure where failure.code == "DATA_CONFLICT" && draft.record != nil {
                submission.finish()
                conflict = true
            }
        }
        throw CancellationError()
    }
}

struct TeamVisualizationWebSurface: UIViewRepresentable {
    let load: [String: Any]
    let receive: ([String: Any]) -> Void
    let connected: (@escaping ([String: Any]) -> Void) -> Void

    static let name = "teamVisualization"

    // Each installed bundle has one immutable shell. The page and message handler remain per viewer.
    private static let template = Task.detached(priority: .userInitiated) { () -> String? in
        guard let url = Bundle.main.url(forResource: "team-visualization", withExtension: "html") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(context.coordinator, name: Self.name)
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        context.coordinator.webView = view
        context.coordinator.load = load
        context.coordinator.receive = receive
        context.coordinator.connected = connected
        context.coordinator.awaitFirstFrame(for: Self.firstFrameTimeout(load))
        context.coordinator.templateLoad = Task { @MainActor [weak view, weak coordinator = context.coordinator] in
            let markup = await Self.template.value
            guard !Task.isCancelled, let view, let coordinator, coordinator.webView === view else { return }
            guard let markup else {
                coordinator.fail()
                return
            }
            view.loadHTMLString(markup, baseURL: nil)
        }
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        guard context.coordinator.webView === view else { return }
        context.coordinator.receive = receive
    }

    static func firstFrameTimeout(_ load: [String: Any]) -> Duration {
        let bundle = load["bundle"] as? [String: Any]
        let html = (bundle?["html"] as? String)?.utf8.count ?? 0
        let assets = bundle?["assets"] as? [String: [String: String]] ?? [:]
        let bytes = assets.values.reduce(html) { $0 + ($1["data"]?.utf8.count ?? 0) }
        return bytes > TeamVisualizationTransfer.partBytes ? .seconds(50) : .seconds(10)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.invalidate()
        view.stopLoading()
        view.configuration.userContentController.removeScriptMessageHandler(forName: name)
    }

    @MainActor final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var webView: WKWebView?
        var templateLoad: Task<Void, Never>?
        private var initialization: Task<Void, Never>?
        private var firstFrame: Task<Void, Never>?
        var load: [String: Any] = [:]
        var receive: (([String: Any]) -> Void)?
        var connected: ((@escaping ([String: Any]) -> Void) -> Void)?
        private var didStart = false
        private var beganNavigation = false

        func awaitFirstFrame(for timeout: Duration) {
            firstFrame?.cancel()
            firstFrame = Task { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                guard !Task.isCancelled else { return }
                self?.fail()
            }
        }

        func didRender() {
            firstFrame?.cancel()
            firstFrame = nil
        }

        func invalidate() {
            didRender()
            templateLoad?.cancel()
            templateLoad = nil
            initialization?.cancel()
            initialization = nil
            webView?.navigationDelegate = nil
            webView = nil
            load = [:]
            connected = nil
            receive = nil
        }

        func fail() {
            guard let receive else { return }
            invalidate()
            receive(["type": "error", "code": "VISUALIZATION_SCRIPT_FAILED"])
        }

        func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
            if view === webView { fail() }
        }

        func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if view === webView { fail() }
        }

        func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if view === webView { fail() }
        }

        func webView(_ view: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard !beganNavigation, navigationAction.targetFrame?.isMainFrame == true,
                  navigationAction.request.url?.absoluteString == "about:blank" else { return .cancel }
            beganNavigation = true
            return .allow
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let webView, message.frameInfo.isMainFrame, message.webView === webView, message.name == TeamVisualizationWebSurface.name,
                  let input = message.body as? String, input.utf8.count <= 131_072,
                  let value = try? JSONSerialization.jsonObject(with: Data(input.utf8)) as? [String: Any] else { return }
            let type = value["type"] as? String
            if type == "error" { fail(); return }
            if type == "ready", !didStart {
                didStart = true
                initialization = Task { [weak self] in await self?.initialize() }
            } else if didStart {
                if type == "rendered" { didRender() }
                receive?(value)
            }
        }

        private func initialize() async {
            guard let webView, var bundle = load["bundle"] as? [String: Any],
                  let html = bundle.removeValue(forKey: "html") as? String else { fail(); return }
            let assets = bundle["assets"] as? [String: [String: String]] ?? [:]
            bundle["assets"] = assets.mapValues { ["mime": $0["mime"] ?? ""] }
            var metadata = load
            metadata["bundle"] = bundle
            load = [:]
            do {
                try await deliver(["type": "initializeStart", "value": metadata], to: webView)
                try await sendText(html, asset: nil, to: webView)
                for (name, asset) in assets {
                    try await sendText(asset["data"] ?? "", asset: name, to: webView)
                }
                try Task.checkCancellation()
                connected? { [weak self] packet in self?.send(packet) }
                try await deliver(["type": "initializeEnd"], to: webView)
            } catch {
                if !Task.isCancelled, self.webView === webView { fail() }
            }
        }

        private func sendText(_ text: String, asset: String?, to view: WKWebView) async throws {
            try await TeamVisualizationTransfer.streamText(text, asset: asset) { packet in
                try await self.deliver(packet, to: view)
            }
        }

        private func deliver(_ value: [String: Any], to view: WKWebView) async throws {
            let data = try JSONSerialization.data(withJSONObject: value)
            try await deliver(String(decoding: data, as: UTF8.self), to: view)
        }

        private func deliver(_ payload: String, to view: WKWebView) async throws {
            try Task.checkCancellation()
            guard webView === view else { throw CancellationError() }
            _ = try await view.callAsyncJavaScript("receiveTeamVisualization(payload)",
                arguments: ["payload": payload], in: nil, contentWorld: .page)
        }

        private func send(_ value: [String: Any]) {
            guard let webView, let data = try? JSONSerialization.data(withJSONObject: value),
                  let string = String(data: data, encoding: .utf8) else { return }
            Task { [weak webView] in
                _ = try? await webView?.callAsyncJavaScript("receiveTeamVisualization(payload)", arguments: ["payload": string], in: nil, contentWorld: .page)
            }
        }
    }
}
