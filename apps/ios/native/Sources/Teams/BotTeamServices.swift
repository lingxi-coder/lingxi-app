import CryptoKit
import Foundation

struct BotDecisionRoute: Codable, Equatable, Sendable {
    let provider: String
    let model: String
    let id: String
    static let service = "bot-decision-v1"

    var valid: Bool {
        ["openai", "jev"].contains(provider) && (1...256).contains(model.utf8.count) &&
            model.range(of: "[^A-Za-z0-9._:/-]", options: .regularExpression) == nil && !model.contains("://") &&
            UUID(uuidString: id)?.uuidString.lowercased() == id
    }

    func account(uid: String, team: String, generation: Int, bot: String) throws -> String {
        let input = try JSONEncoder().encode([uid, team, String(generation), bot, provider, id])
        return SHA256.hash(data: input).map { String(format: "%02x", $0) }.joined()
    }
}

extension BotVoice {
    var teamEligible: Bool { valid && ["system", "offline"].contains(source) && reply != "text" }
    func acceptsTeamInput(_ input: String?) -> Bool {
        guard let input, input == "voice_message" || input == "text" else { return false }
        return BotVoiceDelivery.resolve(version: version, reply: reply, input: input,
                                        state: "approved", available: teamEligible) == .voice
    }
    var teamSnapshot: BotVoice {
        var copy = self
        copy.rate = rate ?? 1
        return copy
    }
}

extension PersonalBotTeamBinding {
    var voicePreference: [String: String]? {
        guard friendUID == nil, !teamID.hasPrefix("f_"), let voice = replyVoice, voice.teamEligible else { return nil }
        let fields = ["team-voice-v1", deploymentID, String(revision), String(profileRevision), voice.source,
                      voice.model, voice.profile, voice.voice, voice.reply, String(voice.rate ?? 1)]
        guard let data = try? JSONEncoder().encode(fields) else { return nil }
        return ["mode": voice.reply, "preset": SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()]
    }
}

struct BotVoiceJob: Decodable {
    let taskId, deploymentId, preset: String
    func matches(_ binding: PersonalBotTeamBinding) -> Bool {
        deploymentId == binding.deploymentID && !taskId.isEmpty && binding.voicePreference?["preset"] == preset
    }
}

struct BotVoiceReceipt: Decodable {
    let taskId, text, version: String
    let remainingMs: Int
    func valid(for job: BotVoiceJob) -> Bool {
        taskId == job.taskId && (1...90000).contains(remainingMs) &&
            version.utf8.count == 64 && version.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

@MainActor
enum BotTeamServices {
    static func decide(_ route: BotDecisionRoute, binding: PersonalBotTeamBinding, kind: String, text: String,
                       revision: Int, check: () throws -> Void) async throws -> Double {
        guard route.valid, let rules = binding.autoReply, route == rules.decision else { throw Failure.unavailable }
        let account = try route.account(uid: binding.uid, team: binding.teamID, generation: binding.generation, bot: binding.projectID)
        guard let data = try await SecureStorageImpl().retrieve(service: BotDecisionRoute.service, account: account),
              let key = String(data: data, encoding: .utf8) else { throw Failure.unavailable }
        try check()
        let token = HostedBotCancellation()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await evaluateBotReply(provider: route.provider, model: route.model, credential: key,
                policy: rules.decisionInstructions, kind: kind, message: text, revision: Int64(revision), cancellation: token)
        } onCancel: { token.cancel() }
    }

    enum Failure: Error { case unavailable }

    static func render(_ voice: BotVoice, text: String, budget: Int) async throws -> Data {
        guard budget > 0, voice.teamEligible, !text.isEmpty, text.utf8.count <= 8192 else { throw Failure.unavailable }
        try Task.checkCancellation()
        let service = IOSAudioService.shared
        let id = UUID().uuidString.lowercased()
        let snapshot = voice.resolved(AudioConfigurationStore.shared.snapshot)
        let identity = IOSAudioOperationIdentity(id: id, generation: 1, serviceEpoch: service.serviceEpoch)
        let request = IOSAudioOperationRequest(identity: identity, owner: .ui(instanceID: "team-reply-" + id),
            initiator: nil, timeoutBudgetMs: UInt64(budget), maxPayloadBytes: service.maximumPayloadBytes ?? maxAudioPayloadBytes(),
            operation: .synthesize(text: text, language: nil, rate: nil, voice: nil), routePolicy: .hostConfiguredLocalOnly)
        let output = await service.execute(request, configurationSnapshot: snapshot)
        try Task.checkCancellation()
        guard case let .synthesized(pcm, hz) = output else { throw Failure.unavailable }
        return try await Task.detached { try teamBotReplyWav(pcm: pcm, sampleRate: hz) }.value
    }
}
