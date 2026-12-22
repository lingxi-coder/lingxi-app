import Foundation

enum BotVoiceReply: Equatable {
    case thinking, approval, finished
    case personal(String)
    case team(TeamMessage, TeamMessageAttachment?)
}

/// Account, audience and current version are checked again after media reads.
@MainActor
struct BotVoicePort {
    enum Revision: Equatable {
        case remote(Int)
        case team([TeamTask], [TeamMessage])
    }
    let current: () -> Bool
    let busy: Bool
    let revision: Revision
    let submit: (String) async throws -> String
    let cancel: (String) async throws -> Void
    let read: (String) throws -> BotVoiceReply
    var audio: (TeamMessage, TeamMessageAttachment) async throws -> Data = { _, _ in throw CancellationError() }

    var raw: ((String) async throws -> String)? = nil
    var retainUntilStopped: (() -> () -> Void)? = nil

    static func team(_ model: TeamMessagingModel, id: String, bot: String, busy: Bool) -> Self {
        let owner = model.cache?.uid, generation = model.cache?.generation, team = model.cache?.teamId
        let valid = {
            guard let cache = model.cache, cache.uid == owner, cache.generation == generation, cache.teamId == team,
                  !model.offline, !model.revoked, model.selected == id,
                  model.bots.contains(where: { $0.sharedBotId == bot && $0.ready && $0.selectable }),
                  let conversation = cache.conversations.first(where: { $0.id == id && $0.kind == "bot_dm" }) else { return false }
            return conversation.participants.contains("user:" + cache.uid) &&
                conversation.participants.filter { $0.hasPrefix("shared_bot:") } == ["shared_bot:" + bot]
        }
        return Self(current: valid, busy: busy, revision: .team(model.tasks, model.cache?.threads[id]?.messages ?? []),
            submit: { try await model.submitVoice(id, bot: bot, text: $0) },
            cancel: { try await model.cancelVoice(id, task: $0) },
            read: { key in
                guard valid() else { throw CancellationError() }
                let task = model.tasks.first(where: { $0.taskId == key })
                if let task {
                    guard task.conversationId == id, task.sharedBotId == bot, task.requester.uid == owner,
                          task.requester.generation == generation else { return .finished }
                    if ["waiting", "awaiting_approval", "authorization_required"].contains(task.state) { return .approval }
                    if !["queued", "running", "completed"].contains(task.state) { return .finished }
                }
                guard let message = model.cache?.threads[id]?.messages.first(where: {
                    $0.taskId == key && $0.waitId == nil && $0.author.kind == "shared_bot" && $0.author.sharedBotId == bot &&
                        (task?.replyId == nil || $0.id == task?.replyId)
                }) else { return .thinking }
                if message.recalled == true || message.restrictedReply == true { return .finished }
                let file = message.visibleVoice?.state == "ready" ? message.files.first { $0.revoked != true && $0.mime == "audio/wav" } : nil
                return .team(message, file)
            }, audio: { message, file in
                guard valid() else { throw CancellationError() }
                let data = try await model.download(file)
                try Task.checkCancellation()
                try await model.authorizeVoicePlayback(file, messageId: message.id)
                guard valid() else { throw CancellationError() }
                return data
            })
    }
}
