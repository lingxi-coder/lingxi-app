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
      context: { permission_mode: 'bypassPermissions', history: ['private parent context'] },
    }),
    events_json: [JSON.stringify({ type: 'text_delta', text: 'private reply' })],
  };
}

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
  assert.equal(readFileSync(join(folder, readdirSync(folder)[0]!), 'utf8'), '0');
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

test('interrupting an in-flight disk read prevents decryption and late restoration', async t => {
  const { storage, store } = environment(t);
  const saved = store();
  const event = checkpoint();
  if (event.type !== 'side_chat_checkpoint') throw Error();
  saved.save(child, { context: event.checkpoint_json, events: [] });
  const recovery = new SideChatRecovery();
  recovery.attach(saved);
  let decrypted = false;
  storage.vault.decryptString = () => { decrypted = true; return ''; };
  const calls: unknown[] = [];
  const opening = recovery.resumeSaved(command => calls.push(command), reason => calls.push(reason));
  recovery.interrupt();
  await opening;
  assert.equal(decrypted, false);
  assert.deepEqual(calls, []);
  assert.equal(recovery.size, 0);
});

test('a child ended during disk recovery cannot be recreated from an earlier read', async t => {
  const { store } = environment(t);
  const saved = store();
  const recovery = new SideChatRecovery();
  recovery.attach(saved);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  saved.load = async () => {
    await pending;
    return new Map([[child, { context: '{}', events: [] }]]);
  };
  const sent: unknown[] = [];
  const opening = recovery.resumeSaved(cmd => { sent.push(cmd); throw Error(); }, reason => sent.push(reason));
  recovery.requestEnd(child);
  recovery.observe({ type: 'side_chat_ended', side_id: child });
  release();
  await opening;
  assert.deepEqual(sent, []);
});

test('simultaneous Side Chat listings share disk IO without waiting for engine acknowledgement', async t => {
  const { storage, store } = environment(t);
  const event = checkpoint();
  if (event.type !== 'side_chat_checkpoint') throw Error();
  store().save(child, { context: event.checkpoint_json, events: [] });
  const decrypt = storage.vault.decryptString;
  let reads = 0;
  storage.vault.decryptString = bytes => { reads++; return decrypt(bytes); };
  const runtime = new SessionRuntime({ sessionId: session, expectedSessionMode: 'code', projectPath: '/project',
    sideChatStorage: storage, launchConfig: () => ({ workspace: '/project', trusted: true }),
    accessState: () => ({ workspace: '/project', trusted: true }) });
  const host = runtime as any;
  const calls: string[] = [];
  host.activeWorkspace = '/project';
  host.client = { sendCommand(command: ClientCommand) { calls.push(command.type); } };
  const lists = Promise.all([runtime.dispatchCommand({ type: 'side_chat_list' }), runtime.dispatchCommand({ type: 'side_chat_list' })]);
  await new Promise<void>(resolve => queueMicrotask(resolve));
  assert.equal(reads, 0);
  await lists;
  assert.equal(reads, 1);
  assert.deepEqual(calls, ['side_chat_restore', 'side_chat_list', 'side_chat_list']);
  host.sideChatRecovery.observe({ type: 'side_chat_snapshot', side_id: child, events_json: [] });
  host.client = null;
  await runtime.dispose();
});
