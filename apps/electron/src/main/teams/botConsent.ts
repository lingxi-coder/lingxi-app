import { isMemberExecutionCommand } from '../../../../../packages/teams/execution-validation.js';
import type { TeamConversation } from '../../../../../packages/teams/messages.js';
import type { AiRoute } from '../desktopSafety.js';

type BotScope = { teamId?: string; serviceId?: string; generation: number; action: string };

/** Only the recipient host knows its private model account. Bind the caller's
 * permission to the public destination, never to a local model or to message text. */
export function senderBotRoute(command: BotScope, directory?: ReadonlyMap<string, readonly string[]>): AiRoute | undefined {
  const hosted = command.serviceId !== undefined;
  if (hosted && 'teamId' in command) throw new Error('INVALID_INPUT');
  const scope = command.serviceId ?? command.teamId;
  if (typeof scope !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(scope)) throw new Error('INVALID_INPUT');
  const route = (conversationId: string, targets: readonly string[], operation?: string): AiRoute => {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(conversationId) || targets.some(id => !/^[A-Za-z0-9_-]{8,64}$/.test(id))) throw new Error('INVALID_INPUT');
    return { service: 'Bot', remote: { kind: hosted ? 'Service' : 'Team', scope, generation: command.generation,
      conversationId, targets: [...targets].sort(), operation } };
  };
  if (command.action === 'mutate' && 'conversationId' in command && 'operation' in command &&
      command.operation === 'create' && typeof command.conversationId === 'string') {
    const bots = directory?.get(command.conversationId);
    return bots?.length ? route(command.conversationId, bots) : undefined;
  }
  if (!['submit', 'answerWait', 'decideWait', 'retryReplyVoice', 'changeChatSchedule', 'setConversationAutoReply'].includes(command.action)) return;
  const { serviceId: _, ...rest } = command;
  const input = { ...rest, teamId: scope };
  if (!isMemberExecutionCommand(input)) throw new Error('INVALID_INPUT');
  switch (input.action) {
    case 'submit': {
      const { targets, conversationId } = input.payload;
      // A human-to-human file also uses submit, with no Bot targets.
      const bots = targets.length ? targets : directory?.get(conversationId);
      return bots?.length ? route(conversationId, bots) : hosted ? route(conversationId, []) : undefined;
    }
    case 'decideWait':
    case 'answerWait':
      if (input.action === 'decideWait' && input.payload.decision === 'deny') return;
      // Waits are issued by the server for one Bot task. The wire has no Bot ID.
      return route(input.payload.conversationId, [], input.payload.waitId);
    case 'retryReplyVoice':
      return route(input.payload.taskId, [], 'voice');
    case 'changeChatSchedule':
      if (input.payload.action === 'update' || input.payload.action === 'resume')
        return route(input.payload.conversationId, [], input.payload.scheduleId);
      return;
    case 'setConversationAutoReply':
      if (input.payload.targets.length) return route(input.payload.conversationId, input.payload.targets);
  }
}

/** Observe the account-owned Firestore directory, never a renderer hint. */
export function automaticBots(conversations: TeamConversation[]) {
  const directory = new Map<string, string[]>();
  for (const conversation of conversations) {
    const targets = conversation.kind === 'bot_dm'
      ? conversation.participants.filter(id => id.startsWith('shared_bot:')).map(id => id.slice(11))
      : conversation.autoReply?.targets;
    if (targets?.length) directory.set(conversation.id, targets);
  }
  return directory;
}
