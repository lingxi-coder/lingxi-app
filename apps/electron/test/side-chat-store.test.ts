import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ClientCommand, ClientEvent } from '@lingxi/bridge-client';
import { SessionRuntime } from '../src/main/bridge.js';
import { SideChatStore, type SideChatStorage } from '../src/main/sideChatStore.js';
import { SideChatRecovery } from '../src/main/sideChatRecovery.js';

const session = '11111111-2222-4333-8444-555555555555';
const child = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function environment(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'side-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Opaque vault handles keep this test independent of the user's Keychain.
  const secrets = new Map<string, string>();
  const storage: SideChatStorage = {
    root,
    account: () => 'alice',
    vault: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (value) => {
        const handle = String(secrets.size);
        secrets.set(handle, value);
        return Buffer.from(handle);
      },
      decryptString: (value) => secrets.get(value.toString())!,
    },
  };
  const warnings: string[] = [];
  const store = (id = session, project = '/project', mode = 'code') =>
    new SideChatStore(storage, storage.account(), id, project, mode, () => warnings.push('storage failure'));
  return { storage, warnings, store };
}

function checkpoint(id = child): ClientEvent {
  return {
    type: 'side_chat_checkpoint',
    side_id: id,
    checkpoint_json: JSON.stringify({
      version: 1,
      side_id: id,
      host_session_id: 'sess:' + session,
      context: { plan_mode: false, permission_mode: 'bypassPermissions', history: ['private parent context'] },
    }),
    events_json: [JSON.stringify({ type: 'text_delta', text: 'private reply' })],
  };
}

test('cold Side Chat restore keeps Plan independent without reviving a prior Full access grant', async (t) => {
  const { store, warnings } = environment(t);
  const disk = store();
  for (const [id, context] of Object.entries({
    planning: { plan_mode: true, permission_mode: 'bypassPermissions' },
    selected: { plan_mode: true, permission_mode: 'auto' },
  })) {
    const row = checkpoint(id) as Extract<ClientEvent, { type: 'side_chat_checkpoint' }>;
    const saved = JSON.parse(row.checkpoint_json);
    assert.ok(disk.save(id, { context: JSON.stringify({ ...saved, context }), events: [] }));
  }
  const restored = await store().load();
  const context = (id: string) => JSON.parse(restored.get(id)!.context).context;
  assert.deepEqual(context('planning'), { plan_mode: true, permission_mode: 'default' });
  assert.deepEqual(context('selected'), { plan_mode: true, permission_mode: 'auto' });
  assert.deepEqual(warnings, []);
});

test('quit flushes a pending save, cold startup restores only the same owner, explicit end removes it', async (t) => {
  const { storage, store, warnings } = environment(t);
  const first = new SideChatRecovery();
  first.attach(store());
  first.observe(checkpoint());
  first.observe({
    type: 'side_chat_event',
    side_id: child,
    event_json: '{"type":"text_delta","text":"tail"}',
  });
  first.clear();
  assert.equal(first.size, 0);
  const folder = join(storage.root, readdirSync(storage.root)[0]!);
  const ciphertext = readFileSync(join(folder, readdirSync(folder)[0]!));
  assert.ok(!ciphertext.includes('private reply'));
  assert.equal(JSON.parse(storage.vault.decryptString(ciphertext)).events.at(-1), '{"type":"text_delta","text":"tail"}');
  assert.equal((await store('foreign').load()).size, 0);
  assert.equal((await store(session, '/other').load()).size, 0);
  assert.equal((await store(session, '/project', 'chat').load()).size, 0);
  storage.account = () => 'bob';
  assert.equal((await store().load()).size, 0);
  storage.account = () => 'alice';
  const next = new SideChatRecovery();
  next.attach(store());
  const sent: ClientCommand[] = [];
  await next.resumeSaved(
    (command) => {
      sent.push(command);
      if (command.type !== 'side_chat_restore') throw new Error();
      assert.equal(JSON.parse(command.checkpoint_json).context.permission_mode, 'default');
      assert.equal(command.events_json.length, 2);
      next.observe({ type: 'side_chat_snapshot', side_id: child, events_json: command.events_json });
    },
    () => warnings.push('restore failed'),
  );
  assert.deepEqual(warnings, []);
  assert.equal(sent.length, 1);
  next.requestEnd(child);
  next.observe({ type: 'side_chat_ended', side_id: child });
  next.clear();
  assert.equal((await store().load()).size, 0);
});

test('idle expiry retains history, a damaged sibling does not block recovery, insecure storage never writes', async (t) => {
  const { storage, store, warnings } = environment(t);
  const recovery = new SideChatRecovery();
  recovery.attach(store());
  recovery.observe(checkpoint());
  recovery.observe({ type: 'side_chat_ended', side_id: child });
  const folder = join(storage.root, readdirSync(storage.root)[0]!);
  writeFileSync(join(folder, 'a'.repeat(64) + '.enc'), 'invalid');
  assert.ok((await store().load()).has(child));
  assert.equal(warnings.length, 1);
  storage.vault.isEncryptionAvailable = () => false;
  recovery.observe(checkpoint('other'));
  recovery.clear();
  assert.equal(readdirSync(folder).length, 2);
  assert.equal(warnings.length, 2);
});

test('two desktop runtime owners can recover without a new prompt or broadcasting private context', async (t) => {
  const { storage } = environment(t);
  const sent: ClientCommand[] = [];
  const renderer: ClientEvent[] = [];
  const launch = () => {
    const runtime = new SessionRuntime({
      sessionId: session,
      expectedSessionMode: 'code',
      projectPath: '/project',
      sideChatStorage: storage,
      launchConfig: () => ({ workspace: '/project', trusted: true }),
      accessState: () => ({ workspace: '/project', trusted: true }),
    });
    const host = runtime as any;
    const client = Object.assign(new EventEmitter(), {
      sendCommand(command: ClientCommand) {
        sent.push(command);
        if (command.type === 'side_chat_restore')
          client.emit('event', {
            type: 'side_chat_snapshot',
            side_id: child,
            events_json: command.events_json,
          });
      },
    });
    host.client = client;
    host.activeWorkspace = '/project';
    host.broadcastClientEvent = (event: ClientEvent) => renderer.push(event);
    host.wireClient(client, host.generation);
    return { host, client };
  };
  const first = launch();
  await first.host.dispatchCommand({ type: 'side_chat_list' });
  first.client.emit('event', checkpoint());
  first.host.client = null;
  await first.host.dispose();
  const second = launch();
  await second.host.dispatchCommand({ type: 'side_chat_list' });
  await second.host.dispatchCommand({ type: 'side_chat_list' });
  assert.deepEqual(
    sent.map((command) => command.type),
    ['side_chat_list', 'side_chat_restore', 'side_chat_list', 'side_chat_list'],
  );
  assert.deepEqual(
    renderer.map((event) => event.type),
    ['side_chat_snapshot'],
  );
  assert.ok(!JSON.stringify(renderer).includes('private parent context'));
  await second.host.dispatchCommand({ type: 'side_chat_end', side_id: child });
  second.client.emit('event', { type: 'side_chat_ended', side_id: child });
  second.host.client = null;
  await second.host.dispose();
  assert.deepEqual(readdirSync(join(storage.root, readdirSync(storage.root)[0]!)), []);
});

test('transient storage failure retries on quit and preserves sibling ordering across restart', async (t) => {
  const { storage, store, warnings } = environment(t);
  const recovery = new SideChatRecovery();
  const owner = store();
  recovery.attach(owner);
  const ids = ['third', 'first', 'second'];
  for (const id of ids) recovery.observe(checkpoint(id));
  storage.vault.isEncryptionAvailable = () => false;
  recovery.flush();
  assert.equal(warnings.length, ids.length);
  storage.vault.isEncryptionAvailable = () => true;
  recovery.clear();
  assert.deepEqual([...(await store().load()).keys()], ids);
  storage.account = () => 'another';
  assert.equal(owner.remove(ids[0]!), false);
  storage.account = () => 'alice';
  assert.deepEqual([...(await store().load()).keys()], ids);
});

test('a pending local account read cannot prematurely bind side storage to anonymous', async (t) => {
  const { storage, store } = environment(t);
  const recovery = new SideChatRecovery();
  recovery.attach(store());
  recovery.observe(checkpoint());
  recovery.clear();
  let ready!: () => void;
  const pending = new Promise<void>((resolve) => (ready = resolve));
  storage.ready = () => pending;
  storage.account = () => 'local';
  const sent: string[] = [];
  const runtime = new SessionRuntime({
    sessionId: session,
    expectedSessionMode: 'code',
    projectPath: '/project',
    sideChatStorage: storage,
    launchConfig: () => ({ workspace: '/project', trusted: true }),
    accessState: () => ({ workspace: '/project', trusted: true }),
  });
  const host = runtime as any;
  host.activeWorkspace = '/project';
  host.client = {
    sendCommand(command: ClientCommand) {
      sent.push(command.type);
      if (command.type === 'side_chat_restore')
        host.sideChatRecovery.observe({
          type: 'side_chat_snapshot',
          side_id: child,
          events_json: command.events_json,
        });
    },
  };
  const listing = runtime.dispatchCommand({ type: 'side_chat_list' });
  assert.deepEqual(sent, []);
  storage.account = () => 'alice';
  ready();
  await listing;
  assert.deepEqual(sent, ['side_chat_restore', 'side_chat_list']);
  storage.account = () => 'another';
  await assert.rejects(runtime.dispatchCommand({ type: 'side_chat_end', side_id: child }), /account changed/);
  host.client = null;
  await runtime.dispose();
});

test('a failed restore remains retriable in the same account and preserves raw history', async t => {
  const { storage, store } = environment(t);
  const raw = '{"version":1,"host_session_id":"sess:' + session + '","side_id":"' + child +
    '","context":{"config":{"append_system_prompt":null,"model":"test"},"history":[9223372036854775807]}}';
  store().save(child, { context: raw, events: [] });
  const runtime = new SessionRuntime({ sessionId: session, expectedSessionMode: 'code', projectPath: '/project',
    sideChatStorage: storage, launchConfig: () => ({ workspace: '/project', trusted: true }),
    accessState: () => ({ workspace: '/project', trusted: true }) });
  const host = runtime as any;
  const renderer: ClientEvent[] = [];
  const restores: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    sendCommand(command: ClientCommand) {
      if (command.type !== 'side_chat_restore') return;
      restores.push(command.checkpoint_json);
      client.emit('event', restores.length === 1
        ? { type: 'side_chat_error', side_id: child, message: 'rejected' }
        : { type: 'side_chat_snapshot', side_id: child, events_json: [] });
    },
  });
  host.client = client;
  host.activeWorkspace = '/project';
  host.broadcastClientEvent = (event: ClientEvent) => renderer.push(event);
  host.wireClient(client, host.generation);
  await runtime.dispatchCommand({ type: 'side_chat_list' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(renderer.some(e => e.type === 'side_chat_error' && e.message === 'side_chat_local_recovery_failed'));
  await runtime.dispatchCommand({ type: 'side_chat_list' });
  await runtime.dispatchCommand({ type: 'side_chat_list' });
  assert.deepEqual(restores, Array(2).fill(raw.replace('"append_system_prompt":null,', '')));
  assert.equal(renderer.filter(e => e.type === 'side_chat_snapshot').length, 1);
  host.client = null;
  await runtime.dispose();
});

test('transient saves, idle expiry and explicit removal retry without a new checkpoint', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { storage, store } = environment(t);
  const recovery = new SideChatRecovery();
  recovery.attach(store());
  storage.vault.isEncryptionAvailable = () => false;
  recovery.observe(checkpoint());
  recovery.observe(checkpoint('idle'));
  recovery.observe({ type: 'side_chat_ended', side_id: 'idle' });
  t.mock.timers.tick(500);
  storage.vault.isEncryptionAvailable = () => true;
  t.mock.timers.tick(1000);
  assert.equal((await store().load()).size, 2);
  storage.account = () => 'foreign';
  recovery.requestEnd(child);
  recovery.observe({ type: 'side_chat_ended', side_id: child });
  storage.account = () => 'alice';
  t.mock.timers.tick(500);
  assert.deepEqual([...(await store().load()).keys()], ['idle']);
  recovery.clear();
});

test('permanent failure has bounded backoff and disposal stops timers', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { storage, store, warnings } = environment(t);
  const recovery = new SideChatRecovery();
  recovery.attach(store());
  storage.vault.isEncryptionAvailable = () => false;
  recovery.observe(checkpoint());
  for (const delay of [500, 1000, 2000, 4000, 8000, 16000]) t.mock.timers.tick(delay);
  assert.equal(warnings.length, 5);
  recovery.clear();
  t.mock.timers.tick(60_000);
  assert.equal(warnings.length, 6);
});

test('clearing a session while encrypted files are loading cannot restore the old owner', async t => {
  const { store } = environment(t);
  const recovery = new SideChatRecovery();
  recovery.attach(store());
  recovery.observe(checkpoint());
  recovery.flush();
  const pending = recovery.resumeSaved(() => assert.fail('obsolete owner'), () => assert.fail('unexpected failure'));
  recovery.clear();
  await pending;
  assert.equal(recovery.size, 0);
});

test('retrying a remapped checkpoint retires the old file before the user ends the replacement', async t => {
  const { store } = environment(t);
  const disk = store();
  const row = checkpoint() as Extract<ClientEvent, { type: 'side_chat_checkpoint' }>;
  assert.ok(disk.save(child, { context: row.checkpoint_json, events: row.events_json }));
  const recovery = new SideChatRecovery();
  const save = disk.save.bind(disk);
  let first = true;
  disk.save = (id, cp) => { if (first) { first = false; return false; } return save(id, cp); };
  recovery.attach(disk);
  let replacement = '';
  await recovery.resumeSaved(command => {
    if (command.type !== 'side_chat_restore') throw new Error('Expected restore');
    replacement = command.side_id;
    recovery.observe({ type: 'side_chat_snapshot', side_id: replacement, events_json: command.events_json });
  }, () => assert.fail('unexpected recovery failure'), await disk.load(), new Set([child]));
  assert.notEqual(replacement, child);
  recovery.flush();
  assert.deepEqual([...(await store().load()).keys()], [replacement]);
  recovery.requestEnd(replacement);
  recovery.observe({ type: 'side_chat_ended', side_id: replacement });
  recovery.clear();
  assert.equal((await store().load()).size, 0);
});

test('a side chat created before a change of owner never sends its initial text', { timeout: 10000 }, async t => {
  const { storage } = environment(t);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  storage.ready = async () => { started.resolve(); await gate.promise; };
  const runtime = new SessionRuntime({
    sessionId: session, expectedSessionMode: 'code', projectPath: '/project',
    sideChatStorage: storage, launchConfig: () => ({ workspace: '/project', trusted: true }),
    accessState: () => ({ workspace: '/project', trusted: true }),
  });
  const sent: ClientCommand[] = [];
  const host = runtime as any;
  host.activeWorkspace = '/project';
  host.client = { sendCommand: (c: ClientCommand) => sent.push(c) };
  const sending = runtime.dispatchCommand({ type: 'side_chat_create', request_id: 'first', initial_input: 'private' });
  await started.promise;
  storage.account = () => 'bob';
  gate.resolve();
  await assert.rejects(sending, /account changed/);
  assert.ok(!sent.some(command => command.type === 'side_chat_create'));
  host.sideChatRecovery.clear();
});
