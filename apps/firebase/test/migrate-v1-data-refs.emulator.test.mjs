// D0: the operator script that turns v1 message dataRefs into v2 record shares.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { main, resolveTarget, Refusal } from '../scripts/migrate-v1-data-refs.mjs';

const run = promisify(execFile);
const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
const projectId = 'demo-lingxi-migrate-refs', team = 'team_migr01', chat = 'chat_migr01', other = 'chat_migr02', service = 'svc_migr01';
const script = new URL('../scripts/migrate-v1-data-refs.mjs', import.meta.url).pathname;
const ref = (dataset, record, revision = 3) => ({ dataset, record, revision, schemaVersion: 2 });
const at = n => Timestamp.fromMillis(1_700_000_000_000 + n * 1000);
let app, db, dir, environment;

const thread = (root, id, id2 = chat) => db.doc(`${root}/${id}/conversations/${id2}`);
const message = (id, fields) => ({ seq: 1, changeSeq: 1, changeId: 'create_' + id, kind: 'text', text: 'text of ' + id,
  author: { kind: 'user', uid: 'alice' }, createdAt: at(1), ...fields });
async function seed() {
  for (const name of ['teams', 'services']) await db.recursiveDelete(db.collection(name));
  await db.doc(`teams/${team}`).set({ state: 'active' });
  await db.doc(`teams/${team}/members/alice`).set({ generation: 4, role: 'owner' });
  await db.doc(`${'services'}/${service}`).set({ kind: 'service' });
  const base = { kind: 'group', title: 'Orders', participants: ['user:alice', 'user:bob'], memberUids: ['alice', 'bob'], lastSeq: 9, lastChangeSeq: 7,
    lastChange: { id: 'create_m8', seq: 7 }, lastMessage: null };
  await thread('teams', team).set(base);
  await thread('teams', team, other).set({ ...base, lastSeq: 0, lastChangeSeq: 0, lastChange: null });
  await thread('services', service).set({ ...base, kind: 'bot_dm' });
  const messages = thread('teams', team).collection('messages');
  await Promise.all(Object.entries({
    m1: message('m1', { dataRef: ref('ds1', 'r1'), createdAt: at(1) }),
    m2: message('m2', { dataRef: ref('ds1', 'r2', 1), author: { kind: 'user', uid: 'bob' }, createdAt: at(2) }),
    m3: message('m3', { dataRef: null, recalled: true, text: '' }),
    m4: message('m4', { dataRef: ref('ds1', 'r4'), recalled: true }),
    m5: message('m5', { dataRef: ref('ds1', 'r5'), author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01' } }),
    m6: message('m6', { dataRef: { dataset: 'ds1' } }),
    m7: message('m7', { dataRef: ref('ds2', 'r7'), editedAt: at(9), text: 'edited text' }),
    m8: message('m8', {}),
  }).map(([id, value]) => messages.doc(id).set(value)));
  await thread('services', service).collection('messages').doc('s1').set(message('s1', { dataRef: ref('ds1', 'r9'), author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01' } }));
}
function capture() {
  const out = [], err = [];
  return { out, err, io: { out: text => out.push(text), err: text => err.push(text) } };
}
async function cli(argv) {
  const { out, err, io } = capture();
  const code = await main(argv, environment, io);
  return { code, json: out.length ? JSON.parse(out.join('')) : undefined, err: err.join('\n'), out: out.join('') };
}
const fieldsOf = (dataset, record, grant, revision = 3) => ({ resourceRef: { kind: 'record', ...ref(dataset, record, revision) }, resourceGrant: grant });
const active = (message, dataset, record, grant, revision = 3, conversation = chat) => ({ message, team, conversation, dataset, record: { kind: 'record', ...ref(dataset, record, revision) },
  grant, status: 'active', messageFields: fieldsOf(dataset, record, grant, revision) });
const result = (grants, mode = 'apply') => ({ version: 1, mode, datasets: [], grants, summary: {}, failed: 0 });
async function file(value) {
  const path = join(dir, `result-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(path, JSON.stringify(value));
  return path;
}
const read = async (id, root = 'teams', parent = team, conversation = chat) => (await thread(root, parent, conversation).collection('messages').doc(id).get()).data();
const conversation = async (root = 'teams', parent = team, id = chat) => (await thread(root, parent, id).get()).data();

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  app = initializeApp({ projectId }, 'migrate-refs'); db = getFirestore(app);
  dir = await mkdtemp(join(tmpdir(), 'migrate-refs-'));
  environment = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST, GCLOUD_PROJECT: projectId };
});
beforeEach(async () => { if (db) await seed(); });
after(async () => { await db?.terminate(); if (app) await deleteApp(app); if (dir) await rm(dir, { recursive: true, force: true }); });

test('targets: the emulator or an explicit project only, and production writes need their own flag', () => {
  assert.throws(() => resolveTarget(['--plan'], {}), Refusal);
  assert.throws(() => resolveTarget(['--plan'], { FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }), Refusal);
  assert.throws(() => resolveTarget(['--drop-remaining', '--project', 'p'], {}), Refusal);
  assert.throws(() => resolveTarget(['--apply', '--project', 'p', '--i-understand-this-writes-production'], {}), /grants/u);
  assert.throws(() => resolveTarget(['--plan', '--drop-remaining', '--project', 'p'], {}), Refusal);
  assert.equal(resolveTarget(['--plan', '--project', 'p'], {}).kind, 'production');
  assert.equal(resolveTarget(['--drop-remaining', '--project', 'p', '--i-understand-this-writes-production'], {}).kind, 'production');
  assert.equal(resolveTarget(['--plan'], { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8085' }).kind, 'emulator');
});

test('--plan: prints only the bindings of live member-authored messages, writes nothing, and explains the rest on stderr', options, async () => {
  const before = await conversation();
  const { stdout, stderr } = await run(process.execPath, [script, '--plan'], { env: { ...process.env, ...environment } });
  const plan = JSON.parse(stdout);
  assert.deepEqual(Object.keys(plan), ['version', 'bindings']);
  assert.equal(plan.version, 1);
  assert.deepEqual(plan.bindings, [
    { team, conversation: chat, message: 'm1', sender: 'alice', createdAt: 1_700_000_001_000, text: 'text of m1', reference: ref('ds1', 'r1') },
    { team, conversation: chat, message: 'm2', sender: 'bob', createdAt: 1_700_000_002_000, text: 'text of m2', reference: ref('ds1', 'r2', 1) },
    { team, conversation: chat, message: 'm7', sender: 'alice', createdAt: 1_700_000_001_000, text: 'edited text', reference: ref('ds2', 'r7') },
  ]);
  assert.match(stderr, /m4: recalled/u);
  assert.match(stderr, /m5: not authored by a member/u);
  assert.match(stderr, /m6: malformed dataRef/u);
  assert.match(stderr, /1 service-conversation messages/u);
  assert.match(stderr, /Leftovers: 4 messages/u);
  assert.deepEqual(await conversation(), before, 'plan is read-only');
  assert.equal((await read('m1')).changeId, 'create_m1');
});

test('--apply: rewrites the active grants like an edit, leaves conflicts alone, and a second run changes nothing', options, async () => {
  const { json: plan } = await cli(['--plan']);
  assert.equal(plan.bindings.length, 3);
  const grants = [active('m1', 'ds1', 'r1', 'grant_m1'), active('m2', 'ds1', 'r2', 'grant_m2', 1),
    { message: 'm7', team, conversation: chat, status: 'skipped', reason: 'senderNotOwner' },
    active('m5', 'ds1', 'r5', 'grant_m5'), active('m4', 'ds1', 'r4', 'grant_m4'), active('missing_one', 'ds1', 'r1', 'grant_x'),
    { ...active('m6', 'ds1', 'r6', 'grant_m6'), messageFields: { ...fieldsOf('ds1', 'r6', 'grant_m6'), text: 'changed' } }];
  const path = await file(result(grants));
  const first = await cli(['--apply', '--grants', path]);
  assert.equal(first.code, 2, 'a conflict and an invalid entry make the exit code 2');
  assert.deepEqual(first.json.counts, { rewritten: 2, skipped: 1, conflict: 1, recalled: 1, missing: 1, invalid: 1 });
  const status = id => first.json.messages.find(entry => entry.message === id)?.status;
  assert.deepEqual(['m1', 'm2', 'm7', 'm5', 'm4', 'missing_one', 'm6'].map(status), ['rewritten', 'rewritten', 'skipped', 'conflict', 'recalled', 'missing', 'invalid']);

  const m1 = await read('m1'), m2 = await read('m2');
  assert.equal(m1.dataRef, undefined, 'the v1 field is deleted, not nulled');
  assert.deepEqual([m1.resourceRef, m1.resourceGrant], [fieldsOf('ds1', 'r1', 'grant_m1').resourceRef, 'grant_m1']);
  assert.deepEqual([m1.text, m1.author, m1.seq, m1.createdAt.toMillis(), m1.editedAt], ['text of m1', { kind: 'user', uid: 'alice' }, 1, 1_700_000_001_000, undefined]);
  assert.deepEqual([m1.changeSeq, m2.changeSeq], [8, 9], 'each rewrite is the next change of the conversation');
  const changes = (await thread('teams', team).collection('changes').orderBy('seq').get()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
  assert.equal(changes.length, 2);
  assert.deepEqual(changes.map(change => [change.id, change.seq, change.messageId, change.operation, change.actorUid, change.generation]),
    [[m1.changeId, 8, 'm1', 'edit', 'alice', 4], [m2.changeId, 9, 'm2', 'edit', 'bob', 0]]);
  assert.equal(changes[0].textDigest.length, 64);
  assert.deepEqual((await conversation()).lastChange, { id: m2.changeId, seq: 9 });
  assert.equal((await conversation()).lastChangeSeq, 9);
  assert.deepEqual((await read('m5')).dataRef, ref('ds1', 'r5'), 'a Bot-authored message is not rewritten');
  assert.deepEqual((await read('m7')).dataRef, ref('ds2', 'r7'), 'a skipped entry is not touched');
  assert.deepEqual(first.json.remaining.map(entry => entry.message).sort(), ['m4', 'm5', 'm6', 'm7']);
  assert.match(first.err, /conflict team_migr01\/chat_migr01\/m5/u);

  const again = await cli(['--apply', '--grants', path]);
  assert.equal(again.json.counts.done, 2);
  assert.equal(again.json.counts.rewritten, undefined);
  assert.equal((await conversation()).lastChangeSeq, 9, 'a second run writes nothing');
  assert.equal((await read('m1')).changeId, m1.changeId);

  // The message changed after the plan: the grant does not describe it any more.
  await thread('teams', team).collection('messages').doc('m7').update({ dataRef: ref('ds2', 'r7', 4) });
  const stale = await cli(['--apply', '--grants', await file(result([active('m7', 'ds2', 'r7', 'grant_m7')]))]);
  assert.equal(stale.json.messages[0].status, 'conflict');
  assert.equal((await conversation()).lastChangeSeq, 9);
});

test('--apply refuses what is not an apply result of the core tool', options, async () => {
  for (const value of [result([], 'plan'), { ...result([]), version: 2 }, { version: 1, mode: 'apply' }]) {
    const refused = await cli(['--apply', '--grants', await file(value)]);
    assert.equal(refused.code, 1);
    assert.equal(refused.out, '');
  }
  assert.equal((await cli(['--apply', '--grants', join(dir, 'nothing.json')])).code, 1);
});

test('--drop-remaining: removes every leftover dataRef with the same change tracking, says what it removed, and is a no-op the second time', options, async () => {
  await cli(['--apply', '--grants', await file(result([active('m1', 'ds1', 'r1', 'grant_m1')]))]);
  const dropped = await cli(['--drop-remaining']);
  assert.equal(dropped.code, 0);
  assert.deepEqual(dropped.json.counts, { dropped: 6 });
  assert.deepEqual(dropped.json.dropped.map(entry => [entry.root, entry.message, entry.dataRef?.record]).sort(),
    [['services', 's1', 'r9'], ['teams', 'm2', 'r2'], ['teams', 'm4', 'r4'], ['teams', 'm5', 'r5'], ['teams', 'm7', 'r7'], ['teams', 'm6', undefined]].sort());
  for (const id of ['m2', 'm4', 'm5', 'm6', 'm7']) assert.equal((await read(id)).dataRef, undefined, id);
  assert.equal((await read('s1', 'services', service)).dataRef, undefined);
  assert.equal((await read('m4')).recalled, true);
  assert.equal((await read('m1')).resourceGrant, 'grant_m1', 'a migrated message keeps its v2 share');
  assert.equal((await conversation()).lastChangeSeq, 8 + 5, 'one change per message, after the rewritten one');
  assert.equal((await conversation('services', service)).lastChangeSeq, 8);
  const m5 = await read('m5');
  assert.equal((await thread('teams', team).collection('changes').doc(m5.changeId).get()).data().messageId, 'm5');

  const second = await cli(['--drop-remaining']);
  assert.deepEqual(second.json.dropped, []);
  assert.equal((await conversation()).lastChangeSeq, 13);
  const plan = await cli(['--plan']);
  assert.deepEqual(plan.json.bindings, []);
  assert.match(plan.err, /Leftovers: 0 messages/u);
});

test('--plan pages through a conversation with more messages than one page, without an index', options, async () => {
  const messages = thread('teams', team, other).collection('messages');
  const writer = db.bulkWriter();
  for (let i = 0; i < 650; i++) void writer.set(messages.doc('bulk_' + String(i).padStart(4, '0')), message('bulk' + i, { dataRef: ref('ds_' + (i % 7), 'r' + i) }));
  await writer.close();
  const { json } = await cli(['--plan']);
  assert.equal(json.bindings.filter(binding => binding.conversation === other).length, 650);
  assert.equal(new Set(json.bindings.map(binding => binding.message)).size, json.bindings.length);
});
