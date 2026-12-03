import { TeamMessaging, type MessageApi } from '../../../../packages/teams/messages';
import { indexedDbCommandStorage } from '../../../../packages/teams/command-storage';

declare global {
  interface Window {
    runTeamMessageProbe(uid: string, conversationId: string): Promise<unknown>;
    checkTeamExchange(uid: string, teamId: string, conversationId: string, incoming: string | null, outgoing: string | null): Promise<void>;
  }
}

const teamId = 'electron-messages';
async function until(condition: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Desktop projection timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function messaging(uid: string, team: string) {
  const desktop = window.lingxi!.teams;
  const api: MessageApi = {
    messages: command => desktop.messages(uid, command),
    onMessagesChanged: callback => desktop.onMessagesChanged(callback),
    watchMessages: (scope, id, next) => desktop.watchMessages(uid, scope, id, next),
  };
  return new TeamMessaging(api, indexedDbCommandStorage(), uid, { teamId: team, generation: 1 });
}
window.runTeamMessageProbe = async (uid, conversationId) => {
  const first = messaging(uid, teamId);
  try {
    await first.start(); await until(() => !first.offline);
    const opened = await first.create('dm', 'Member', [uid, 'teams-member']);
    if (opened !== conversationId) throw new Error('Desktop opened a different DM');
    await until(() => first.state.conversations.some(row => row.id === opened));
    await first.queue('create', 'Synthetic Electron message');
    await until(() => first.state.outbox.length === 0 && first.state.threads[conversationId]?.messages.length === 1);
  } finally { first.close(); }
  const restored = messaging(uid, teamId);
  try {
    await restored.start(); restored.select(conversationId);
    await until(() => restored.state.threads[conversationId]?.messages[0]?.changeSeq === 1);
    const message = restored.state.threads[conversationId]!.messages[0]!;
    if (message.text !== 'Synthetic Electron message') throw new Error('Durable body missing');
    await restored.queue('edit', 'Edited Electron message', message.id); await until(() => restored.state.threads[conversationId]?.messages[0]?.changeSeq === 2);
    await restored.queue('recall', '', message.id); await until(() => restored.state.threads[conversationId]?.messages[0]?.changeSeq === 3);
    await restored.markRead();
    if (restored.state.threads[conversationId]!.messages[0]!.text !== '' || restored.state.conversations.find(row => row.id === conversationId)?.lastReadSeq !== 1) throw new Error('Recall/read failed');
    return { cursor: 3, messageCount: 1, recalled: true, unread: 0, durableRestart: true };
  } finally { restored.close(); }
};

window.checkTeamExchange = async (uid, teamId, conversationId, incoming, outgoing) => {
  const model = messaging(uid, teamId);
  const hasMessage = (text: string) => model.state.threads[conversationId]?.messages.some(message => message.text === text) === true;
  try {
    await model.start(); model.select(conversationId);
    await until(() => !model.offline && model.state.conversations.some(row => row.id === conversationId));
    if (incoming) await until(() => hasMessage(incoming));
    if (outgoing) {
      await model.queue('create', outgoing);
      await until(() => !model.state.outbox.length && hasMessage(outgoing));
    }
  } finally { model.close(); }
};
