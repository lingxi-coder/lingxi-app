import vectors from '../../../packages/teams/contracts/execution-vectors.json';
import { isMemberExecutionCommand } from '../../../packages/teams/execution-validation';
import assert from 'node:assert/strict';
import test from 'node:test';
import { executionCommand, sharedBotUsable, type TeamTaskView } from '../../../packages/teams/execution';
import { TeamMessaging, pendingPayload, projectionKey } from '../../../packages/teams/messages';
import type { MessageCommand, PendingCommands } from '../../../packages/teams/messages';
import { FakeTeams, botCard, conversation, memoryStorage, until } from './support/fakeTeams';
const scope = { teamId: 'test-team', generation: 7 };
function fixture() {
  const fake = new FakeTeams(), card = botCard();
  fake.conversations.set(scope.teamId, [conversation('test-chat', { kind: 'bot_dm', participants: ['user:alice', `shared_bot:${card.sharedBotId}`] })]);
  const storage = memoryStorage(), model = new TeamMessaging(fake.api, storage, 'alice', scope);
  return { fake, card, storage, model };
}
test('New command envelope separates stable shared identity from local instances', () => {
  const payload = { conversationId: 'test-chat', messageId: 'message001', changeId: 'change001', text: 'Prepare a trip', targets: ['shared-123'] };
  assert.deepEqual(executionCommand(scope, 'submit', payload, 'command001'), { schemaVersion: 1, commandId: 'command001', ...scope, action: 'submit', payload });
  assert.equal(sharedBotUsable(botCard()), true); assert.equal(sharedBotUsable(botCard({ state: 'paused' })), false); assert.equal(sharedBotUsable(botCard({ permitted: false })), false);
});
test('Bot DM submits raw shared IDs; human edits keep existing mutation infrastructure', async context => {
  const { fake, card, model } = fixture(); context.after(() => model.close()); await model.start(); await until(() => !model.offline); model.select('test-chat');
  await model.queue('create', 'Help me pack'); await until(() => fake.commands.some(c => c.action === 'submit'));
  const submit = fake.commands.find(c => c.action === 'submit')!; assert.equal(submit.action, 'submit'); if (submit.action !== 'submit') return;
  assert.deepEqual(submit.payload.targets, [card.sharedBotId]); assert.equal(submit.schemaVersion, 1);
  await model.queue('edit', 'Revised', 'message001'); await until(() => fake.commands.some(c => c.action === 'mutate')); assert.equal('targets' in fake.commands.find(c => c.action === 'mutate')!, false);
  await assert.rejects(model.queue('edit', 'No new run', 'message001', undefined, [card.sharedBotId]), /INVALID_BOT_TARGET/);
});
test('ACK loss and restart retry exact persisted submit identity and payload', async context => {
  const { fake, card, storage, model } = fixture(); context.after(() => model.close()); let drop = true; const calls: MessageCommand[] = [];
  fake.messages = async <T>(command: MessageCommand) => { calls.push(structuredClone(command)); if (drop) throw new Error('SERVICE_UNAVAILABLE'); return {} as T; };
  await model.start(); await until(() => !model.offline); model.select('test-chat'); const targets = [card.sharedBotId]; await model.queue('create', 'Exact input', undefined, undefined, targets); targets.length = 0;
  await until(() => model.state.outbox[0]?.retryDelay !== undefined); model.close(); drop = false;
  const saved = structuredClone([...storage.records.values()][0]!); assert.equal(saved.version, 2); assert.equal(saved.outbox[0]!.command.action, 'submit'); assert.equal('threads' in saved, false);
  const future = Date.now() + 5000; context.mock.method(Date, 'now', () => future);
  const second = new TeamMessaging(fake.api, storage, 'alice', scope); context.after(() => second.close()); await second.start(); await until(() => !second.state.outbox.length && calls.length === 2);
  assert.deepEqual(calls[1], calls[0]); const payload = pendingPayload(saved.outbox[0]!); assert.deepEqual('targets' in payload ? payload.targets : [], [card.sharedBotId]);
});
test('Shared conversation creation persists new envelope with raw shared IDs', async context => {
  const { fake, card, storage, model } = fixture(); context.after(() => model.close()); fake.messages = async () => { throw new Error('SERVICE_UNAVAILABLE'); };
  await model.start(); await model.create('bot_dm', 'Trip assistant', ['alice'], [card.sharedBotId]); const saved = [...storage.records.values()][0]!.creation!;
  assert.equal(saved.command.action, 'createConversation'); const payload = pendingPayload(saved); assert.deepEqual('sharedBotIds' in payload ? payload.sharedBotIds : [], [card.sharedBotId]); assert.equal(JSON.stringify(saved).includes('botKey'), false);
});
test('Retired projection and stale membership are discarded without replay or conversion', async context => {
  for (const old of [{ version: 1, uid: 'alice', ...scope, answerOutbox: [{ action: 'botAnswer' }], outbox: [{ action: 'recoverBot' }] }, { version: 2, uid: 'alice', ...scope, generation: 8, outbox: [{ command: { action: 'submit' } }] }]) {
    const { fake, storage, model } = fixture(); context.after(() => model.close()); storage.records.set(projectionKey('alice', scope), old as unknown as PendingCommands); await model.start(); await model.refresh(); assert.equal(fake.commands.length, 0); assert.deepEqual(model.state.outbox, []); assert.equal(model.state.version, 2); model.close();
  }
});
test('Quota and host failures are permanent pending errors and never automatically resubmitted', async context => {
  for (const code of ['REQUEST_QUOTA_EXCEEDED', 'HOST_UNAVAILABLE']) {
    const { fake, model } = fixture(); context.after(() => model.close()); let calls = 0; fake.messages = async () => { calls++; throw new Error(code); };
    await model.start(); model.select('test-chat'); await model.queue('create', 'Try once'); await until(() => !!model.state.outbox[0]?.error); const command = structuredClone(model.state.outbox[0]!.command); await model.refresh(); assert.equal(calls, 1); assert.deepEqual(model.state.outbox[0]!.command, command); assert.equal(model.state.outbox[0]!.error, code); model.close();
  }
});

test('permanent attachment errors leave the failed bubble and let later messages through', async context => {
  for (const code of ['ATTACHMENT_REQUIRED', 'ATTACHMENT_LIMIT', 'ATTACHMENT_TYPE', 'UPLOAD_EXPIRED']) {
    const { fake, model } = fixture();
    context.after(() => model.close());
    let attempts = 0;
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action === 'submit' && ++attempts === 1) throw new Error(code);
      return {} as T;
    };
    await model.start();
    model.select('test-chat');
    await model.queue('create', 'With an attachment', 'message001', undefined, [], ['upload_001']);
    await until(() => model.state.outbox[0]?.error === code);
    await model.queue('create', 'Next message');
    await until(() => attempts === 2 && model.state.outbox.length === 1);
    assert.equal(model.state.outbox[0]?.error, code);
    model.close();
  }
});

test('host-unavailable messages can be retried explicitly with their original command identity', async context => {
  const { fake, model } = fixture(); context.after(() => model.close());
  const calls: MessageCommand[] = []; let hostReady = false;
  fake.messages = async <T>(command: MessageCommand) => { calls.push(structuredClone(command)); if (!hostReady) throw new Error('HOST_UNAVAILABLE'); return {} as T; };
  await model.start(); model.select('test-chat'); await model.queue('create', 'Please retry');
  await until(() => model.state.outbox[0]?.error === 'HOST_UNAVAILABLE', 'host failure');
  const failed = structuredClone(model.state.outbox[0]!.command);
  await model.refresh(); assert.equal(calls.length, 1, 'a failed host does not retry without the user');
  hostReady = true; await model.retryHostUnavailable(pendingPayload(model.state.outbox[0]!).changeId);
  await until(() => calls.length === 2 && model.state.outbox.length === 0, 'explicit retry succeeds');
  assert.deepEqual(calls[1], failed, 'the same message and command identities are retained');
});

test('Shared member boundary vectors accept only the new strict envelope', () => { for (const vector of vectors.commands) assert.equal(isMemberExecutionCommand(vector.input), vector.valid, vector.name); });

test('IndexedDB upgrade deletes only the retired command store and preserves unrelated stores', async context => {
  const { indexedDbCommandStorage } = await import('../../../packages/teams/command-storage');
  const stores = new Set(['projections', 'protected-sentinel']);
  const deleted: string[] = [], opened: unknown[] = [];
  const factory = { open(name: string, version: number) {
    opened.push([name, version]);
    const request: Record<string, any> = {};
    request.result = { objectStoreNames: { contains: (key: string) => stores.has(key) },
      deleteObjectStore(key: string) { deleted.push(key); stores.delete(key); }, createObjectStore(key: string) { stores.add(key); }, close() {},
      transaction(store: string) {
        assert.equal(store, 'commands-v2'); const tx: Record<string, any> = {};
        tx.objectStore = () => ({ get() { const record = { result: undefined }; queueMicrotask(() => tx.oncomplete()); return record; } }); return tx;
      } };
    queueMicrotask(() => { request.onupgradeneeded(); request.onsuccess(); }); return request;
  } };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory }); context.after(() => { if (before) Object.defineProperty(globalThis, 'indexedDB', before); else Reflect.deleteProperty(globalThis, 'indexedDB'); });
  assert.equal(await indexedDbCommandStorage().load('account-team-generation'), undefined);
  assert.deepEqual(opened, [['lingxi-team-messages', 3]]); assert.deepEqual(deleted, ['projections']); assert.deepEqual([...stores], ['protected-sentinel', 'commands-v2']);
});
test('structured and channel commands keep the shared v2 journals readable by older tabs', async context => {
  const { indexedDbCommandStorage } = await import('../../../packages/teams/command-storage');
  const { emptyProjection, pendingCommands } = await import('../../../packages/teams/messages');
  const records = new Map<string, unknown>();
  const factory = { open() {
    const request: Record<string, any> = { result: {
      transaction() {
        const tx: Record<string, any> = {};
        setImmediate(() => tx.oncomplete());
        tx.objectStore = () => ({
          get(key: string) {
            const record: Record<string, any> = {};
            queueMicrotask(() => { record.result = structuredClone(records.get(key)); record.onsuccess?.(); });
            return record;
          },
          put(value: unknown, key: string) { records.set(key, structuredClone(value)); },
          delete(key: string) { records.delete(key); },
        });
        return tx;
      },
    } };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory });
  context.after(() => { if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor); else Reflect.deleteProperty(globalThis, 'indexedDB'); });
  const storage = indexedDbCommandStorage(), key = projectionKey('alice', scope);
  const plain = (changeId: string) => ({ command: { action: 'mutate' as const, operation: 'create' as const, ...scope,
    conversationId: 'chat_0001', messageId: changeId, changeId, text: 'Hello' } });
  const mention = { command: { ...plain('mention_1').command, text: '@Mary Jane',
    mentionEntities: [{ userId: 'mary', offset: 0, length: 10 }] } };
  const formatted = { command: { ...mention.command, messageId: 'format_1', changeId: 'format_1',
    formats: [{ offset: 0, length: 10, style: 3 }] } };
  const first = plain('plain_1'), second = plain('plain_2'), fromOldTab = plain('plain_3');
  await storage.update(key, () => ({ ...emptyProjection('alice', scope), outbox: [first, mention, formatted, second] }));
  const legacy = records.get(key) as ReturnType<typeof pendingCommands>;
  assert.deepEqual(legacy.outbox, [first, second]);
  assert.deepEqual((records.get('mentions:' + key) as typeof legacy).outbox, [mention]);
  assert.deepEqual((records.get('formats:' + key) as typeof legacy).outbox, [formatted]);
  records.set(key, { ...legacy, outbox: [second, fromOldTab] });
  assert.deepEqual((await storage.load(key))?.outbox, [mention, formatted, second, fromOldTab]);

  await storage.update(key, old => ({ ...old!, outbox: old!.outbox.map(row =>
    pendingPayload(row).changeId === 'mention_1' ? { ...row, attempted: true, error: 'MENTION_TARGET_REQUIRED' } : row) }));
  const restored = await indexedDbCommandStorage().load(key);
  assert.deepEqual(restored?.outbox, [{ ...mention, attempted: true, error: 'MENTION_TARGET_REQUIRED' }, formatted, second, fromOldTab]);
  await storage.update(key, old => ({ ...old!, outbox: old!.outbox.filter(row => !['mention_1', 'format_1'].includes(pendingPayload(row).changeId)) }));
  assert.deepEqual((await storage.load(key))?.outbox, [second, fromOldTab]);
  assert.deepEqual([...records.keys()], [key]);

  const channel = { command: { ...plain('channel_1').command, channelGeneration: 9 } };
  await storage.update(key, old => ({ ...old!, outbox: [second, channel, fromOldTab] }));
  const beforeDelivery = records.get(key) as typeof legacy;
  assert.deepEqual(beforeDelivery.outbox, [second, fromOldTab], 'an older tab never sees a channel-generation command');
  assert.deepEqual((await storage.load(key))?.outbox, [second, channel, fromOldTab]);
  const receipt = { changeId: 'channel_1', conversationId: 'chat_0001', acceptedAt: Date.now() };
  await storage.update(key, old => ({ ...old!, outbox: [second, fromOldTab], accepted: [receipt] }));
  records.set(key, { ...beforeDelivery, outbox: [fromOldTab] });
  assert.deepEqual((await storage.load(key))?.accepted, [receipt], 'an older tab rewriting the plain journal cannot drop a delivery receipt');
  assert.deepEqual((await storage.load(key))?.outbox, [fromOldTab]);
});

test('durable wait member commands are strict and host-only commands are not member commands', () => {
  const answer = { conversationId: 'chat_0001', waitId: 'wait_0001', messageId: 'message_0002', changeId: 'change_0002', text: 'Lisbon' };
  assert.deepEqual(executionCommand(scope, 'answerWait', answer, 'command001'), { schemaVersion: 1, commandId: 'command001', ...scope, action: 'answerWait', payload: answer });
  assert.deepEqual(executionCommand(scope, 'cancelTask', { taskId: 'task_0001' }, 'command002').payload, { taskId: 'task_0001' });
  assert.throws(() => executionCommand(scope, 'answerWait', { ...answer, text: '' }, 'command001'));
  assert.throws(() => executionCommand(scope, 'answerWait', { ...answer, text: 'x'.repeat(8193) }, 'command001'));
  assert.throws(() => executionCommand(scope, 'answerWait', { ...answer, extra: 1 } as never, 'command001'));
  assert.throws(() => executionCommand(scope, 'cancelTask', { taskId: 'short' }, 'command001'));
  for (const action of ['pauseTask', 'continueTask', 'startTask', 'completeTask']) {
    assert.equal(isMemberExecutionCommand({ schemaVersion: 1, commandId: 'command001', ...scope, action, payload: { taskId: 'task_0001' } }), false, action);
  }
  const view: TeamTaskView = { taskId: 'task_0001', conversationId: 'chat_0001', sharedBotId: 'sharedbot_01', requester: { uid: 'alice', generation: 1 },
    state: 'waiting', createdAt: 1, deadline: 2, epoch: 1, activeSpentMs: 1000,
    wait: { waitId: 'wait_0001', kind: 'human_input', recipient: { uid: 'alice', generation: 1 }, expiresAt: 2, messageId: 'bot_message' } };
  const cancelled: TeamTaskView = { ...view, state: 'cancelled', cancelRequestedAt: 3, wait: undefined };
  assert.equal(view.wait?.kind, 'human_input'); assert.equal(cancelled.state, 'cancelled');
});

test('An answer to a Bot question is a persisted answerWait, never a submit, and a retry after a lost response reuses its ids', async context => {
  const { fake, storage, model } = fixture(); context.after(() => model.close()); let drop = true; const calls: MessageCommand[] = [];
  fake.messages = async <T>(command: MessageCommand) => { calls.push(structuredClone(command)); if (drop) throw new Error('SERVICE_UNAVAILABLE'); return {} as T; };
  await model.start(); await until(() => !model.offline); model.select('test-chat');
  await model.answer('wait-test', 'Lisbon');
  await until(() => model.state.outbox[0]?.retryDelay !== undefined); model.close(); drop = false;
  const saved = structuredClone([...storage.records.values()][0]!); const stored = saved.outbox[0]!.command;
  assert.equal(stored.action, 'answerWait', 'a Bot DM would otherwise submit its text to the Bot');
  const future = Date.now() + 5000; context.mock.method(Date, 'now', () => future);
  const second = new TeamMessaging(fake.api, storage, 'alice', scope); context.after(() => second.close()); await second.start(); await until(() => !second.state.outbox.length && calls.length === 2);
  assert.deepEqual(calls[1], calls[0]); assert.deepEqual(calls.map(c => c.action), ['answerWait', 'answerWait']);
  const payload = pendingPayload(saved.outbox[0]!); assert.ok('waitId' in payload && payload.waitId === 'wait-test' && payload.messageId !== payload.changeId);
});
test('A refused answer is thrown to the caller and leaves nothing queued; other failures stay queued', async context => {
  for (const code of ['WAIT_CLOSED', 'WAIT_RECIPIENT_REQUIRED', 'WAIT_REQUIRED', 'TASK_REVOKED']) {
    const { fake, model } = fixture(); const calls: MessageCommand[] = [];
    fake.messages = async (command: MessageCommand) => { calls.push(command); throw new Error(code); };
    await model.start(); model.select('test-chat');
    await assert.rejects(model.answer('wait-test', 'Lisbon'), new RegExp(code)); assert.equal(model.state.outbox.length, 0, code); assert.equal(calls.length, 1, `${code} is not retried`); model.close();
  }
  const { fake, model } = fixture(); context.after(() => model.close()); fake.messages = async () => { throw new Error('MESSAGE_ID_CONFLICT'); };
  await model.start(); model.select('test-chat'); await model.answer('wait-test', 'Lisbon');
  assert.equal(model.state.outbox[0]?.error, 'MESSAGE_ID_CONFLICT', 'an id conflict is kept for the person to discard, like any rejected message');
  await assert.rejects(model.answer('wait-test', '  '), /INVALID_INPUT/);
});
test('The message model carries a waitId from Firestore, and the client has the two new commands and errors', async () => {
  const { firestoreMessage } = await import('../../../packages/teams/firestore');
  const base = { seq: 2, author: { kind: 'user', uid: 'alice' }, kind: 'text', text: 'Lisbon', changeSeq: 2, changeId: 'change-2', createdAt: null };
  assert.equal(firestoreMessage('message-2', { ...base, waitId: 'wait-test', replyTo: 'message-1' }).waitId, 'wait-test');
  assert.equal('waitId' in firestoreMessage('message-2', base), false);
  const { messageErrorText } = await import('../../../packages/teams/errors');
  for (const code of ['WAIT_CLOSED', 'WAIT_RECIPIENT_REQUIRED', 'WAIT_REQUIRED', 'TASK_REVOKED', 'TASK_CANCEL_FORBIDDEN']) for (const locale of ['en', 'zh-Hans']) assert.doesNotMatch(messageErrorText(code, locale), /Could not sync|消息同步未完成/, `${code} has its own text`);
});
test('document and operation member commands are strict; ledger writes belong to the host', () => {
  const document = { title: 'Trip plan', body: '# Trip plan' }, revise = { artifactId: 'artifact_01', expectedRevision: 1, operationId: 'operation_01', document };
  assert.deepEqual(executionCommand(scope, 'reviseArtifact', revise, 'command001').payload, revise);
  assert.deepEqual(executionCommand(scope, 'readArtifact', { artifactId: 'artifact_01', revision: 3 }, 'command001').payload, { artifactId: 'artifact_01', revision: 3 });
  assert.throws(() => executionCommand(scope, 'readArtifact', { artifactId: 'artifact_01', revision: 0 }, 'command001'));
  assert.throws(() => executionCommand(scope, 'reviseArtifact', { ...revise, expectedRevision: 0 }, 'command001'));
  assert.throws(() => executionCommand(scope, 'reviseArtifact', { ...revise, document: { title: ' ', body: 'x' } }, 'command001'));
  assert.throws(() => executionCommand(scope, 'reviseArtifact', { ...revise, document: { title: 'T', body: 'x'.repeat(256 * 1024 + 1) } }, 'command001'));
  assert.doesNotThrow(() => executionCommand(scope, 'reviseArtifact', { ...revise, document: { title: 'T', body: 'x'.repeat(256 * 1024) } }, 'command001'));
  assert.throws(() => executionCommand(scope, 'resolveOperation', { taskId: 'task_0001', operationId: 'operation_01', resolution: 'failed' }, 'command001'));
  assert.throws(() => executionCommand(scope, 'resolveOperation', { taskId: 'task_0001', operationId: 'a'.repeat(64), resolution: 'unknown' as never }, 'command001'));
  assert.equal(executionCommand(scope, 'listOperations', { taskId: 'task_0001' }, 'command001').action, 'listOperations');
  for (const action of ['recordOperation', 'settleOperation']) assert.equal(isMemberExecutionCommand({ schemaVersion: 1, commandId: 'command001', ...scope, action, payload: { taskId: 'task_0001' } }), false, action);
});
