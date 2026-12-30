import { test, type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImChannels, connectOwner } from '../src/main/imChannels';
import { channels, secretField, validImValue } from '../src/shared/imChannels';

function configFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'connect-config-'));
  const dir = join(root, createHash('sha256').update('owner').digest('hex'));
  mkdirSync(dir);
  const service = new ImChannels({
    root, account: () => 'owner', bun: 'unused', cli: 'unused', entry: 'unused',
    vault: {
      isEncryptionAvailable: () => true,
      encryptString: value => Buffer.from('mock:' + value),
      decryptString: () => { throw Error('no decryption while editing'); },
    },
  });
  t.after(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const list = () => service.execute({ action: 'list' });
  return { dir, list, service };
}

test('incremental Connect polls coalesce and notice external edits, deletion and concurrent writes', async t => {
  const { dir, list, service } = configFixture(t);
  const file = join(dir, 'telegram.json');
  const revision = randomUUID(), binding = randomUUID();
  const write = (ALLOW: string) => writeFileSync(file, JSON.stringify({ revision, binding, values: { ALLOW, BOT_TOKEN: 'private' } }));
  write('12');
  const first = await list();
  const scope = first[0]!.scope;
  const known = Object.fromEntries(first.map(row => [row.id, row.version!]));
  const poll = () => service.execute({ action: 'list', scope, known });
  assert.deepEqual(await Promise.all([poll(), poll()]), [[], []]);
  write('234');
  const delta = await poll();
  assert.deepEqual(delta.map(r => r.id), ['telegram']);
  assert.deepEqual(delta[0]!.values, { ALLOW: '234' });
  assert.deepEqual(delta[0]!.saved, ['BOT_TOKEN']);
  assert.equal(JSON.stringify(delta).includes('private'), false);
  const stale = first.find(row => row.id === 'telegram')!;
  assert.notEqual(delta[0]!.revision, stale.revision);
  for (const action of ['save', 'remove', 'start'] as const) {
    await assert.rejects(service.execute({ action, id: stale.id, scope, revision: stale.revision,
      values: { ALLOW: '12', BOT_TOKEN: '' } }), /stale config/);
  }
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).values.ALLOW, '234');
  known.telegram = delta[0]!.version!;
  rmSync(file);
  const [removed] = await poll();
  assert.equal(removed?.revision, '');
  known.telegram = removed!.version!;
  const pending = poll();
  await service.execute({ action: 'save', id: 'fakechat', scope, revision: '', values: { PORT: '8787' } });
  assert.deepEqual((await pending).map(r => r.values.PORT), ['8787']);
  assert.equal((await service.execute({ action: 'list', scope: 'other', known })).length, channels.length);
});

test('an unreadable or damaged file cannot poison other channels or be silently overwritten', async t => {
  const { dir, list, service } = configFixture(t);
  const path = join(dir, 'telegram.json');
  writeFileSync(path, '{"BOT_TOKEN":"sensitive-fragment');
  mkdirSync(join(dir, 'discord.json'));
  const first = await list();
  const { scope } = first[0]!;
  const bad = first.find(row => row.id === 'telegram')!;
  const unreadable = first.find(row => row.id === 'discord')!;
  assert.equal(bad.configError, 'damaged');
  assert.equal(unreadable.configError, 'unreadable');
  assert.ok(!JSON.stringify(first).includes('sensitive-fragment'));
  await assert.rejects(service.execute({ action: 'remove', scope, id: 'discord', revision: unreadable.revision }));
  const command = { scope, id: bad.id, revision: bad.revision };
  await assert.rejects(service.execute({ ...command, action: 'save', values: { ALLOW: '12', BOT_TOKEN: 'test' } }));
  await assert.rejects(service.execute({ ...command, action: 'start' }));
  const saved = await service.execute({ action: 'save', scope, id: 'fakechat', revision: '', values: { PORT: '8787' } });
  assert.equal(saved.find(row => row.id === 'fakechat')?.values.PORT, '8787');
  const repaired = { revision: randomUUID(), binding: randomUUID(), values: { ALLOW: '123', BOT_TOKEN: 'c2VjcmV0' } };
  writeFileSync(path, JSON.stringify(repaired));
  await assert.rejects(service.execute({ ...command, action: 'remove' }), /stale/);
  assert.equal((await list()).find(row => row.id === bad.id)?.values.ALLOW, '123');
  writeFileSync(path, JSON.stringify({ revision: randomUUID(), binding: randomUUID(), values: { ALLOW: 123 } }));
  const invalid = (await list()).find(row => row.id === bad.id)!;
  assert.equal(invalid.configError, 'damaged');
  await service.execute({ ...command, action: 'remove', revision: invalid.revision });
  assert.equal(existsSync(path), false);
});

test('a file without a binding cannot reuse a revision as a session directory', async t => {
  const { dir, list, service } = configFixture(t);
  const id = 'telegram', revision = randomUUID();
  const file = join(dir, id + '.json');
  const state = join(dir, id, 'state', revision);
  mkdirSync(state, { recursive: true });
  const snapshot = join(state, 'sessions.json');
  writeFileSync(snapshot, '{"paused":true}');
  const text = JSON.stringify({ revision, values: { ALLOW: '123', BOT_TOKEN: 'private' } });
  writeFileSync(file, text);
  const row = (await list()).find(entry => entry.id === id)!;
  assert.equal(row.configError, 'damaged');
  assert.deepEqual(row.values, {});
  assert.deepEqual(row.saved, []);
  const command = { id, scope: row.scope, revision: row.revision };
  await assert.rejects(service.execute({ ...command, action: 'start' }), /config unavailable/);
  await assert.rejects(service.execute({ ...command, action: 'save', values: { ALLOW: '123', BOT_TOKEN: '' } }), /config unavailable/);
  assert.equal(readFileSync(file, 'utf8'), text);
  await service.execute({ ...command, action: 'remove' });
  assert.equal(readFileSync(snapshot, 'utf8'), '{"paused":true}');
});

test('Graph version and port edits keep paused sessions, a new principal clears them', async t => {
  const { dir, list, service } = configFixture(t);
  const id = 'whatsapp', { scope } = (await list())[0]!;
  const file = join(dir, id + '.json');
  const values = { ALLOW: '123', PORT: '8787', PHONE_ID: '1', GRAPH_VERSION: 'v22.0',
    APP_SECRET: 'test-secret', ACCESS_TOKEN: 'test-token', VERIFY_TOKEN: 'test-verify' };
  const save = async (revision: string, fields: Record<string, string>) => {
    const rows = await service.execute({ action: 'save', id, revision, scope, values: fields });
    assert.ok(!JSON.stringify(rows).includes('test-secret'));
    return { file: JSON.parse(readFileSync(file, 'utf8')), revision: rows.find(row => row.id === id)!.revision };
  };
  const { file: initial, revision } = await save('', values);
  assert.ok(initial.binding);
  assert.notEqual(initial.binding, initial.revision);
  const state = join(dir, id, 'state', initial.binding);
  mkdirSync(state, { recursive: true });
  const snapshot = join(state, 'sessions.json');
  writeFileSync(snapshot, '{"paused":true}');
  const update = { ...values, APP_SECRET: '', ACCESS_TOKEN: '', VERIFY_TOKEN: '', GRAPH_VERSION: 'v23.0' };
  const updated = await save(revision, update);
  assert.equal(updated.file.binding, initial.binding);
  const moved = await save(updated.revision, { ...update, PORT: '9876' });
  assert.equal(moved.file.binding, initial.binding);
  assert.equal(readFileSync(snapshot, 'utf8'), '{"paused":true}');
  const switched = await save(moved.revision, { ...update, PHONE_ID: '2' });
  assert.notEqual(switched.file.binding, initial.binding);
  assert.equal(existsSync(snapshot), false);
  // Simulate a detached snapshot that the OS cannot unlink. Removal and
  // replacement should still report the actual on-disk configuration.
  mkdirSync(join(dir, id, 'state', switched.file.binding, 'sessions.json'), { recursive: true });
  const rotated = await save(switched.revision, { ...update, PHONE_ID: '2', APP_SECRET: 'test-secret' });
  assert.notEqual(rotated.file.binding, switched.file.binding);
  mkdirSync(join(dir, id, 'state', rotated.file.binding, 'sessions.json'), { recursive: true });
  const rows = await service.execute({ action: 'remove', scope, id, revision: rotated.revision });
  assert.equal(rows.find(row => row.id === id)?.revision, '');
  assert.equal(existsSync(file), false);
});

test('channel validation matches numeric sender, room, version and HTTPS origin requirements', async t => {
  for (const id of ['feishu', 'lark']) {
    assert.ok(validImValue(id, 'APP_ID', 'cli_0123456789abcdef'));
    assert.ok(!validImValue(id, 'APP_ID', 'wrong'));
  }
  for (const id of ['telegram', 'discord', 'zulip']) {
    assert.ok(!validImValue(id, 'ALLOW', '@name'));
    assert.ok(validImValue(id, 'ALLOW', '123, 456'));
  }
  for (const value of ['https://010.1.2.3:443/', 'https://127.1', 'https://0x7f000001', 'https://2130706433',
    'https://x:0', 'https://x:', 'https://x:012', 'https://x:65536', 'https://user@x',
    'https://x/path', 'https://x#fragment', 'https://x?query', 'http://x']) {
    assert.ok(!validImValue('matrix', 'SERVER', value), value);
  }
  assert.ok(validImValue('matrix', 'SERVER', 'https://Example.org:443/'));
  assert.ok(validImValue('matrix', 'SERVER', 'https://127.0.0.1:8443'));
  assert.ok(!validImValue('matrix', 'ROOMS', 'one, *'));
  assert.ok(!validImValue('matrix', 'ROOMS', 'x'.repeat(2049)));
  assert.ok(!validImValue('instagram', 'GRAPH_VERSION', 'v1'));
  const { list, service } = configFixture(t);
  const { scope } = (await list())[0]!;
  await assert.rejects(service.execute({ action: 'save', id: 'telegram', scope, revision: '',
    values: { ALLOW: '@name', BOT_TOKEN: 'test' } }), /invalid ALLOW/);
});

test('owner namespace separates guests, diagnostic profiles and projects without moving UID directories', async t => {
  const root = mkdtempSync(join(tmpdir(), 'im-owner-'));
  const legacy = (id: string) => join(root, createHash('sha256').update(id).digest('hex'));
  const text = JSON.stringify({ revision: randomUUID(), binding: randomUUID(), values: { PORT: '8787' } });
  for (const uid of ['local', 'known']) {
    mkdirSync(legacy(uid));
    writeFileSync(join(legacy(uid), 'fakechat.json'), text);
  }
  let uid: string | undefined = 'local';
  const service = new ImChannels({
    root: join(root, 'v2'), account: () => connectOwner('prod', undefined, uid),
    bun: 'unused', entry: 'unused', cli: 'unused',
    vault: { isEncryptionAvailable: () => false, encryptString: () => { throw Error() }, decryptString: () => { throw Error() } },
  });
  t.after(async () => { await service.dispose(); rmSync(root, { recursive: true, force: true }); });
  const read = async () => (await service.execute({ action: 'list' })).find(row => row.id === 'fakechat')!;
  const user = await read();
  assert.equal(user.revision, '');
  uid = undefined;
  const guest = await read();
  assert.notEqual(guest.scope, user.scope);
  assert.equal(guest.revision, '');
  assert.ok(existsSync(legacy('local')));
  uid = 'known';
  const current = await read();
  assert.equal(current.revision, '');
  assert.equal(existsSync(join(root, 'v2')), false);
  await service.execute({ action: 'save', scope: current.scope, id: 'fakechat', revision: '',
    values: { PORT: '9876' } });
  assert.equal((await read()).values.PORT, '9876');
  for (const key of ['local', 'known']) assert.equal(readFileSync(join(legacy(key), 'fakechat.json'), 'utf8'), text);
  const owners = [connectOwner('prod', undefined, uid), connectOwner('stage', undefined, uid),
    connectOwner('prod', 'diag', uid), connectOwner('prod', undefined, undefined), connectOwner('prod', undefined, 'local')];
  assert.equal(new Set(owners).size, owners.length);
});

test('IM configuration isolation, validation, revision and removal without secret access', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'im-qa-'));
  let account = 'sim-a';
  const unavailable = (): never => {
    throw Error('vault access forbidden');
  };
  const service = new ImChannels({
    root,
    account: () => account,
    bun: join(root, 'missing'),
    cli: 'unused',
    entry: 'unused',
    vault: { isEncryptionAvailable: () => false, encryptString: unavailable, decryptString: unavailable },
  });
  t.after(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const list = () => service.execute({ action: 'list' });
  const scope = (await list())[0]!.scope;
  assert.equal((await list()).length, 20);
  assert.equal(new Set(channels.map((c) => c.id)).size, 20);
  for (const c of channels.filter((c) => c.id !== 'fakechat')) {
    assert.ok(c.fields.includes('ALLOW'));
    await assert.rejects(service.execute({ action: 'start', id: c.id, scope, revision: '' }));
    await assert.rejects(
      service.execute({ action: 'save', id: c.id, scope, revision: '', values: { ALLOW: '*' } }),
    );
  }
  for (const k of ['ACCESS_TOKEN', 'CHANNEL_SECRET', 'API_KEY', 'BOT_TOKEN', 'VERIFY_TOKEN'])
    assert.ok(secretField(k));
  const id = 'fakechat';
  const save = (PORT: string) =>
    service.execute({ action: 'save', id, scope, revision: '', values: { PORT } });
  await assert.rejects(save('80'));
  await assert.rejects(save('65536'));
  const row = (await save('43210')).find((c) => c.id === id)!;
  assert.equal(row.values.PORT, '43210');
  await assert.rejects(save('43211'));
  account = 'sim-b';
  assert.equal((await list()).find((c) => c.id === id)?.revision, '');
  await assert.rejects(save('4444'));
  account = 'sim-a';
  const restored = (await list())[0]!.scope;
  await service.execute({ action: 'start', id, scope: restored, revision: row.revision });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await list()).find((c) => c.id === id)?.status, 'failed');
  await service.execute({ action: 'remove', id, scope: restored, revision: row.revision });
  assert.equal((await list()).find((c) => c.id === id)?.revision, '');
});

test('desktop bot callbacks restrict registration and sender identifiers', () => {
  const guid = '00000000-0000-0000-0000-000000000001';
  for (const [channel, field, value, invalid] of [
    ['qq', 'APP_ID', '10001', 'user'],
    ['qq', 'ALLOW', 'openid_1,openid_2', 'a/b'],
    ['teams', 'APP_ID', guid, 'not-an-app'],
    ['teams', 'TENANT_ID', guid, 'common'],
    ['teams', 'ALLOW', guid, 'user@example.org'],
    ['googlechat', 'AUDIENCE', 'https://chat.example.org/events', 'https://a:b@example.org/'],
    ['googlechat', 'ALLOW', 'users/123', 'spaces/123'],
  ] as const) {
    const c = channels.find(c => c.id === channel)!;
    assert.equal(c.kind, 'hook');
    assert.ok(c.fields.includes(field) && c.fields.includes('PORT'));
    assert.ok(validImValue(channel, field, value));
    assert.ok(!validImValue(channel, field, invalid));
  }
  assert.ok(secretField('APP_SECRET'));
  assert.ok(!channels.some(c => c.id === 'signal'));
});
