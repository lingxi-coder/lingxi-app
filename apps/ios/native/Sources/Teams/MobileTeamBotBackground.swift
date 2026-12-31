import BackgroundTasks
import SwiftUI
import UIKit

#if canImport(harness_runtimeFFI)
/// App-level ownership keeps a processing launch independent of whether SwiftUI
/// created a window. Foreground, finite extension and scheduled work share one
/// ordered host. Only an explicit, per-deployment grant may cross into background.
@MainActor
final class MobileTeamBotBackground {
    struct Session: Equatable {
        let owner: ConnectOwner
        let source: UUID
        let ready: Bool
        let revocation: UUID
    }

    static let shared = MobileTeamBotBackground()
    static let identifier = "com.lingxi.code.team-bots.process"
    private let host = MobileTeamBotHost.shared
    private let finite = MobileTeamBotWindow<UIBackgroundTaskIdentifier>()
    private var mediaHost: IosNativeMediaHost?
    private var registered = false
    private var requested = false
    private var session: Session?
    private var polling: Task<Void, Never>?
    private let wake = MobileTeamBotWindow<Task<Void, Never>>()
    private var wakeOwner: (owner: ConnectOwner, revocation: UUID)?

    private init() {}

    /// Register before application launch finishes, even on a cold system wake.
    func register(mediaHost: IosNativeMediaHost?) {
        guard !registered, !IsolatedSimulatorTesting.enabled else { return }
        self.mediaHost = mediaHost
        registered = true
        LiveCronBackgroundTaskRegistrar().register(identifier: Self.identifier) {
            await MobileTeamBotBackground.shared.process()
        }
    }

    /// No fixed cadence is promised. iOS decides whether and when to run this.
    func requestWake() throws {
        guard registered, mediaHost != nil, UIApplication.shared.backgroundRefreshStatus == .available else {
            throw CancellationError()
        }
        guard !requested else { return }
        let request = BGProcessingTaskRequest(identifier: Self.identifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        request.earliestBeginDate = Date().addingTimeInterval(15 * 60)
        try BGTaskScheduler.shared.submit(request)
        requested = true
    }

    func updateSchedule(projects: [ProjectSnapshot]? = nil) {
        guard registered, UIApplication.shared.isProtectedDataAvailable else { return }
        guard let uid = FirebaseAccount.shared.user?.uid, UserDefaults.standard.bool(forKey: "setupDone"),
              (try? PersonalBotTeamBindings.needsWake(uid: uid, projects: projects)) == true else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifier)
            requested = false
            wake.close()
            return
        }
        try? requestWake()
    }

    func synchronize(_ next: Session, phase: ScenePhase, projects: ProjectStore, teams: TeamsWorkspace,
                     engine: EngineConversationSource?) {
        guard registered else { return }
        if wake.isOpen, wakeOwner?.owner != next.owner || wakeOwner?.revocation != next.revocation || phase == .active || !next.ready {
            wake.close()
        }
        if let session, session != next { stopPolling() }
        updateSchedule(projects: projects.projects)
        guard next.ready, next.owner.uid != nil, let engine else { return }
        if phase == .background {
            // A processing launch that never visited the foreground may not
            // manufacture a UIKit extension or start a continuous poller.
            guard session == next, !finite.isOpen else { return }
            let app = UIApplication.shared
            guard host.limitToBackground(), finite.begin(duration: .seconds(20), acquire: { expired in
                let task = app.beginBackgroundTask(withName: "TeamBotTurn", expirationHandler: expired)
                return task == .invalid ? nil : task
            }, end: { app.endBackgroundTask($0) }, expired: { [weak self] in self?.stopPolling() })
            else { stopPolling(); return }
            return
        }
        guard phase == .active else { return }
        finite.close()
        host.resumeForeground()
        guard session != next else { return }
        session = next
        polling = Task { [weak self, weak engine] in
            guard let self, !Task.isCancelled, session == next else { return }
            await host.run(projects: projects, teams: teams, owner: next.owner, available: { [weak engine] model in
                engine?.canRunHostedBot(model: model) == true
            }) { [weak engine] model, role, prompt, offers in
                guard let engine, FirebaseAccount.shared.connectOwner == next.owner else { throw CancellationError() }
                return try await engine.runHostedBot(model: model, instructions: role, prompt: prompt, offersJSON: offers)
            }
        }
    }

    func detach(_ old: Session) {
        if session == old { stopPolling() }
    }

    private func stopPolling() {
        session = nil
        polling?.cancel()
        polling = nil
        host.stop()
        finite.close()
    }

    private func process() async {
        requested = false
        guard !Task.isCancelled else { return }
        // Protected credentials stay protected. If the phone is locked, defer
        // to another opportunity without opening the account or the project.
        guard UIApplication.shared.isProtectedDataAvailable else {
            try? requestWake()
            return
        }
        updateSchedule()
        let owner = FirebaseAccount.shared.connectOwner
        guard UIApplication.shared.applicationState == .background, session == nil, !wake.isOpen,
              let uid = owner.uid, let mediaHost, UserDefaults.standard.bool(forKey: "setupDone"),
              (try? PersonalBotTeamBindings.needsWake(uid: uid)) == true else { return }
        wakeOwner = (owner, SafetyConsent.shared.revocation)
        await wake.process(duration: .seconds(90), stopped: { [self] in
            wakeOwner = nil
            host.stop()
        }) { [self] in
            do {
                try Task.checkCancellation()
                let projects = ProjectStore.forRuntime(managedRoot: LXISHDefaultWorkspace.managedRootPath())
                guard try PersonalBotTeamBindings.needsWake(uid: uid, projects: projects.projects) else {
                    updateSchedule(projects: projects.projects)
                    return
                }
                let teams = try await TeamsWorkspace.personalBotBackgroundWorkspace(owner: owner)
                try Task.checkCancellation()
                guard FirebaseAccount.shared.connectOwner == owner else { return }
                try await host.runOnce(projects: projects, teams: teams, owner: owner,
                                       engine: MobileTeamBotBackgroundEngine(mediaHost: mediaHost))
            } catch {
                // The next granted window rechecks authorization and re-reads
                // the server queue. Never replay a partially completed turn.
            }
        }
    }
}
#endif
