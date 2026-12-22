import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { ClientCommand, ClientEvent } from '@lingxi/bridge-client';
import { SessionRuntime } from '../src/main/bridge.js';
import { SideChatRecovery } from '../src/main/sideChatRecovery.js';

function checkpoint(id = 'side-1'): ClientEvent {
  return {
    type: 'side_chat_checkpoint',
    side_id: id,
    checkpoint_json: `private-${id}`,
    events_json: ['user-row'],
  };
}

test('side recovery restores context and partial output without dispatching a prompt', async () => {
  const recovery = new SideChatRecovery();
  assert.equal(recovery.observe(checkpoint()), true);
  recovery.observe({
    type: 'side_chat_event',
    side_id: 'side-1',
    event_json: 'partial-output',
  });
  const sent: ClientCommand[] = [];
  let complete = false;
  const restored = recovery
    .restore((command) => {
      sent.push(command);
    })
    .then(() => {
      complete = true;
    });
  await Promise.resolve();
  assert.equal(complete, false, 'sending is not proof of restoration');
  assert.deepEqual(sent, [
    {
      type: 'side_chat_restore',
      side_id: 'side-1',
      checkpoint_json: 'private-side-1',
      events_json: ['user-row', 'partial-output'],
    },
  ]);
  recovery.observe({
    type: 'side_chat_snapshot',
    side_id: 'side-1',
    events_json: ['restored-user', 'cancelled'],
  });
  await restored;
  assert.equal(complete, true);
});

test('failures and transport interruptions retain side context for retry', async () => {
  const recovery = new SideChatRecovery();
  recovery.observe(checkpoint());
  await assert.rejects(
    recovery.restore(() => {
      throw new Error('connection lost');
    }),
    /connection lost/,
  );
  const interrupted = recovery.restore(() => {});
  recovery.interrupt();
  await assert.rejects(interrupted, /interrupted/);
  await recovery.restore(() => {
    recovery.observe({
      type: 'side_chat_snapshot',
      side_id: 'side-1',
      events_json: [],
    });
  });
  assert.equal(recovery.size, 1);
});

test('side identities are isolated and explicit end or disposal prevents resurrection', async () => {
  const recovery = new SideChatRecovery();
  recovery.observe(checkpoint('first'));
  recovery.observe(checkpoint('second'));
  recovery.observe({ type: 'side_chat_ended', side_id: 'first' });
  const sent: ClientCommand[] = [];
  await recovery.restore((command) => {
    sent.push(command);
    recovery.observe({
      type: 'side_chat_snapshot',
      side_id: 'second',
      events_json: [],
    });
  });
  assert.deepEqual(
    sent.map((command) =>
      command.type === 'side_chat_restore' ? command.checkpoint_json : '',
    ),
    ['private-second'],
  );
  recovery.clear();
  await recovery.restore(() => {
    assert.fail('disposed sides must not be restored');
  });
});

test('a newer checkpoint replaces stale replay and a backend rejection fails restoration', async () => {
  const recovery = new SideChatRecovery();
  recovery.observe(checkpoint());
  recovery.observe({
    type: 'side_chat_event',
    side_id: 'side-1',
    event_json: 'old-partial',
  });
  recovery.observe({
    ...checkpoint(),
    events_json: ['committed-replay'],
  } as ClientEvent);
  await assert.rejects(
    recovery.restore((command) => {
      if (command.type !== 'side_chat_restore')
        assert.fail('only restore is allowed');
      assert.deepEqual(command.events_json, ['committed-replay']);
      recovery.observe({
        type: 'side_chat_error',
        side_id: 'side-1',
        message: 'invalid checkpoint owner',
      });
    }),
    /invalid checkpoint owner/,
  );
  assert.equal(recovery.size, 1);
});

test('host-private checkpoint context never reaches renderer or remote event broadcasting', async () => {
  const runtime = new SessionRuntime({
    sessionId: '11111111-2222-4333-8444-555555555555',
    projectPath: '/workspace',
    launchConfig: () => ({ workspace: '/workspace', trusted: true }),
  });
  const internal = runtime as any;
  const client = Object.assign(new EventEmitter(), { sendCommand(): void {} });
  const events: unknown[] = [];
  internal.broadcastClientEvent = (event: unknown): void => {
    events.push(event);
  };
  internal.wireClient(client, internal.generation);
  client.emit('event', checkpoint());
  assert.equal(internal.sideChatRecovery.size, 1);
  assert.deepEqual(events, []);
  await runtime.dispose();
});

test('transport recovery only restores absent children and never replays a turn', async () => {
  const recovery = new SideChatRecovery();
  for (const id of ['kept', 'closed', 'lost']) recovery.observe(checkpoint(id));
  recovery.requestEnd('closed');
  const restored: string[] = [];
  await recovery.restoreMissing(new Set(['kept']), command => {
    assert.equal(command.type, 'side_chat_restore');
    if (command.type !== 'side_chat_restore') return;
    restored.push(command.side_id);
    recovery.observe({ type: 'side_chat_snapshot', side_id: command.side_id, events_json: [] });
  });
  assert.deepEqual(restored, ['lost']);
});

test('an invalid child neither interrupts its siblings nor erases retry data', async () => {
  const recovery = new SideChatRecovery();
  for (const id of ['invalid', 'healthy']) recovery.observe(checkpoint(id));
  const attempts: string[] = [];
  const failures: string[] = [];
  await recovery.restoreMissing(new Set(), command => {
    assert.equal(command.type, 'side_chat_restore');
    if (command.type !== 'side_chat_restore') return;
    const side_id = command.side_id;
    attempts.push(side_id);
    if (side_id === 'invalid') recovery.observe({ type: 'side_chat_error', side_id, message: 'Unknown version' });
    else recovery.observe({ type: 'side_chat_snapshot', side_id, events_json: [] });
  }, id => failures.push(id));
  assert.deepEqual(attempts, ['invalid', 'healthy']);
  assert.deepEqual(failures, ['invalid']);
  assert.equal(recovery.size, 2);
  await assert.rejects(recovery.restoreMissing(new Set(), () => { throw new Error('connection lost'); }), /connection lost/);
});

test('a change of side chat owner discards late responses before reattachment', async () => {
  const runtime = new SessionRuntime({
    sessionId: '11111111-2222-4333-8444-555555555555', projectPath: '/workspace',
    launchConfig: () => ({ workspace: '/workspace', trusted: true }),
  });
  const internal = runtime as any;
  const sent: ClientCommand[] = [];
  const events: ClientEvent[] = [];
  const client = Object.assign(new EventEmitter(), { sendCommand(command: ClientCommand) { sent.push(command); } });
  internal.broadcastClientEvent = (event: ClientEvent) => events.push(event);
  internal.wireClient(client, internal.generation);
  internal.savedSidesOwner = 'prior';
  internal.opts.sideChatStorage = { account: () => 'current' };
  internal.sideChatRecovery.observe(checkpoint());
  internal.liveSideChats.add('side-1');
  client.emit('event', { type: 'side_chat_snapshot', side_id: 'side-1', events_json: ['old'] });
  client.emit('event', checkpoint());
  client.emit('event', { type: 'side_chat_error', side_id: 'side-1', message: 'unavailable' });
  assert.deepEqual(sent, [{ type: 'side_chat_end', side_id: 'side-1' }]);
  assert.deepEqual(events, [{ type: 'side_chat_ended', side_id: 'side-1' }]);
  assert.equal(internal.sideChatRecovery.size, 0);
  assert.equal(internal.liveSideChats.size, 0);
  await runtime.dispose();
});

test('a checkpoint arriving before a released creation receipt stays with its original owner', async () => {
  const runtime = new SessionRuntime({
    sessionId: '11111111-2222-4333-8444-555555555555', projectPath: '/workspace',
    launchConfig: () => ({ workspace: '/workspace', trusted: true }),
  });
  const internal = runtime as any;
  const sent: ClientCommand[] = [];
  const client = Object.assign(new EventEmitter(), { sendCommand(command: ClientCommand) { sent.push(command); } });
  internal.wireClient(client, internal.generation);
  internal.savedSidesOwner = 'prior';
  internal.opts.sideChatStorage = { account: () => 'current' };
  internal.pendingSideCreates.add('prior-create');
  client.emit('event', { ...checkpoint('old'), checkpoint_json: JSON.stringify({ creation_ids: ['prior-create'] }) });
  assert.equal(internal.sideChatRecovery.size, 0);
  client.emit('event', { ...checkpoint('current'), checkpoint_json: JSON.stringify({ creation_ids: ['new-create'] }) });
  client.emit('event', { type: 'side_chat_created', request_id: 'prior-create', side_id: 'old' });
  client.emit('event', { type: 'side_chat_list', side_ids: ['old', 'current'] });
  assert.deepEqual(internal.sideChatRecovery.ids, ['current']);
  assert.deepEqual([...internal.liveSideChats], ['current']);
  assert.deepEqual(sent, [{ type: 'side_chat_end', side_id: 'old' }]);
  await runtime.dispose();
});

test('a failed restore can be retried or discarded without touching the other child', async () => {
  const recovery = new SideChatRecovery();
  recovery.observe(checkpoint('bad'));
  recovery.observe(checkpoint('ok'));
  await recovery.restoreMissing(new Set(['ok']), cmd => {
    assert.equal(cmd.type, 'side_chat_restore');
    recovery.observe({ type: 'side_chat_error', side_id: 'bad', message: 'incompatible' });
  });
  await recovery.retry('bad', cmd => {
    assert.equal(cmd.type, 'side_chat_restore');
    recovery.observe({ type: 'side_chat_snapshot', side_id: 'bad', events_json: [] } as ClientEvent);
  });
  recovery.discard('bad');
  assert.deepEqual(recovery.ids, ['ok']);
});
