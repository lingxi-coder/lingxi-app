import Foundation

#if canImport(harness_runtimeFFI)
/// A processing wake has no conversation. Use the same headless constructor as
/// Cron, with no project, transcript, private Bot identity, mounts or vision.
/// Its only inference entry point is the tool-free hosted Bot turn.
@MainActor
final class MobileTeamBotBackgroundEngine {
    private let mediaHost: IosNativeMediaHost
    private var handle: MobileEngineHandle?
    private var snapshot: ProviderLaunchSnapshot?
    private var selectedModel: String?

    init(mediaHost: IosNativeMediaHost) { self.mediaHost = mediaHost }

    static func configuration(model: String, snapshot: ProviderLaunchSnapshot, root: String,
                              runtime: TerminalRuntimeConfig?) throws -> NativeEngineFactory.Prepared {
        guard PersonalBotTeamDraft.validModel(model) else { throw CancellationError() }
        let scoped = ProviderLaunchSnapshot(
            profiles: snapshot.profiles, providerProfilesJSON: snapshot.providerProfilesJSON,
            routingJSON: snapshot.routingJSON, defaultModelID: model,
            enabledProfileIDs: snapshot.enabledProfileIDs, visionDelegationEnabled: false
        )
        return try NativeEngineFactory.prepare(.scheduled(
            appSandboxRoot: root, scope: .global(appSandboxRoot: root), task: nil, snapshot: scoped, runtime: runtime
        ))
    }

    private func permitted(model: String, snapshot: ProviderLaunchSnapshot) -> Bool {
        let route = AISharingRoute(model: model, profiles: snapshot.providerProfilesJSON, routing: snapshot.routingJSON,
                                   vision: false, apiBase: "https://api.anthropic.com", scheduled: true)
        return ProviderRepository.shared.makeLaunchSnapshot() == snapshot &&
            ProviderRepository.shared.pickerModels([model]).eligible.contains(model) &&
            SafetyConsent.shared.permits(route)
    }

    func prepare(model: String) async throws {
        try Task.checkCancellation()
        if available(model) { return }
        handle = nil
        let launch = ProviderRepository.shared.makeLaunchSnapshot()
        guard permitted(model: model, snapshot: launch),
              let runtime = TerminalRuntimeDescriptor.make(project: nil, linuxRuntime: LinuxRuntimeState()).config
        else { throw CancellationError() }
        let prepared = try Self.configuration(model: model, snapshot: launch,
                                              root: ConversationSourceFactory.appSandboxRoot(), runtime: runtime)
        let engine = try await NativeEngineFactory.build(prepared, mediaHost: mediaHost)
        try Task.checkCancellation()
        // The conversation's provider picker may not yet have been initialized
        // on a cold launch. Verify the headless engine's own account directory.
        let accounts = try await engine.providerAccountsSnapshot()
        try Task.checkCancellation()
        let directory = try JSONDecoder().decode(ProviderAccountSnapshot.self, from: Data(accounts.utf8))
        guard cronProjectModels(directory)?.contains(model) == true,
              permitted(model: model, snapshot: launch) else { throw CancellationError() }
        selectedModel = model
        snapshot = launch
        handle = engine
    }

    func available(_ model: String) -> Bool {
        guard selectedModel == model, handle != nil, let snapshot else { return false }
        return permitted(model: model, snapshot: snapshot)
    }

    func infer(_ model: String, _ role: String, _ prompt: String, _ offers: String) async throws -> String {
        guard available(model), let engine = handle else { throw CancellationError() }
        let result = try await Self.turn(engine: engine, model: model, role: role, prompt: prompt, offers: offers)
        guard handle === engine, available(model) else { throw CancellationError() }
        return result
    }

    /// UniFFI's Swift future bridge does not propagate Swift cancellation to
    /// the Rust future. Cancel the individual model turn, never the user's chat.
    static func turn(engine: MobileEngineHandle, model: String, role: String, prompt: String, offers: String) async throws -> String {
        let token = HostedBotCancellation()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            let output = try await runCancellableHostedBotTurn(engine: engine, model: model, instructions: role,
                                                               prompt: prompt, offersJson: offers, cancellation: token)
            try Task.checkCancellation()
            return output
        } onCancel: {
            token.cancel()
        }
    }
}
#endif
