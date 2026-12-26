import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Script, runInNewContext } from 'node:vm';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { hash, key } from '../src/team-visualization-contract.mjs';
import { datasetCardPackage } from '../src/team-visualization-dataset-card.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { TeamsStore } from '../src/teams.mjs';

const schema = { type: 'object', additionalProperties: false, properties: {
  item: { type: 'string', title: 'Item' }, amount: { type: 'number', title: 'Amount' },
}, required: ['amount', 'item'] };

test('the first card embeds only typed field metadata and escapes script termination', () => {
  const hostile = '</script><script>throw 1</script>';
  const { bytes, manifest } = datasetCardPackage('Expenses', { ...schema, records: ['private-record'],
    properties: { item: { type: 'string', title: hostile, enum: ['private-option'] } },
  }, hostile);
  assert.equal(manifest.htmlBytes, bytes.length);
  assert.deepEqual(manifest.parts, [hash(bytes)]);
  const html = bytes.toString();
  assert.equal(html.match(/<script>/gu).length, 1);
  assert.equal(html.match(/<\/script>/gu).length, 1);
  assert.doesNotMatch(html, /private-record|private-option/u);
  assert.ok(new Script(html.split('<script>')[1].split('</script>')[0]));
  assert.deepEqual(datasetCardPackage('Expenses', schema, 'default'),
    datasetCardPackage('Expenses', { ...schema, properties: { amount: schema.properties.amount, item: schema.properties.item } }, 'default'));
});

for (const native of [true, false]) test('generated table uses ' + (native ? 'one host form' : 'the optional-field fallback') + ' and follows totals and access', async t => {
  const guest = new URL('../../../resources/team-visualization/guest.js', import.meta.url);
  const requireGuest = createRequire(guest);
  let build;
  try { ({ build } = requireGuest('esbuild')); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return t.skip('Install resources/team-visualization dependencies for the guest test');
    throw error;
  }
  const script = (await build({ entryPoints: [fileURLToPath(guest)], bundle: true, write: false,
    platform: 'browser', format: 'iife' })).outputFiles[0].text;
  const html = datasetCardPackage('Expenses', native ? schema : { ...schema, required: ['item'] }, 'default').bytes.toString();
  const requests = [];
  const env = { atob, btoa, __lingxiEmit: value => requests.push(JSON.parse(value)), __lingxiSchedule() {}, __lingxiCancel() {} };
  runInNewContext(script, env);
  const surface = env.__lingxiSurface;
  surface.initialize({ aliases: ['records'], html, theme: { mode: 'light' }, locale: 'en', state: { version: 1 } });
  surface.start();
  const { document } = env;
  const click = text => [...document.querySelectorAll('button')].find(el => el.textContent === text).click();
  const total = () => document.querySelector('aside strong').textContent;
  const reply = async value => { surface.result({ id: requests.at(-1).id, value }); await tick(); };
  const page = (lunch, coffee) => ({ access: 'edit', canInsert: true, records: [
    { reference: { record: 'lunch', revision: 1 }, value: { item: 'Lunch', amount: lunch } },
    ...(coffee ? [{ reference: { record: 'coffee', revision: 1 }, value: { item: 'Coffee', amount: coffee } }] : []),
  ] });
  assert.equal(requests[0].action, 'watch');
  await reply(page(32));
  assert.equal(total(), 'Total 32');
  click('Add');
  const [amount, item] = document.querySelectorAll('section input');
  if (native) {
    assert.equal(amount, undefined);
    assert.equal(requests.at(-1).action, 'form');
    assert.deepEqual(requests.at(-1).changes, { partition: 'default' });
  } else {
    amount.value = '18';
    item.value = 'Coffee';
    assert.equal(requests.length, 1);
    click('Review');
    assert.equal(requests.at(-1).action, 'insert');
    assert.deepEqual(requests.at(-1).changes, { partition: 'default', changes: { item: 'Coffee', amount: 18 } });
  }
  surface.result({ id: requests.at(-1).id, error: 'DATA_CANCELLED' });
  await tick();
  if (!native) assert.equal(item.value, 'Coffee');
  click(native ? 'Add' : 'Review');
  await reply({ reference: { record: 'coffee', revision: 1 } });
  assert.equal(requests.at(-1).action, 'read');
  await reply(page(32, 18));
  assert.equal(total(), 'Total 50');
  const update = value => surface.data({ alias: 'records', subscription: requests[0].subscription, value });
  update(page(35, 18));
  assert.equal(total(), 'Total 53');
  [...document.querySelectorAll('tbody button')].at(-1).click();
  if (native) {
    assert.equal(requests.at(-1).action, 'form');
    assert.deepEqual(requests.at(-1).changes, { record: 'coffee', expectedRevision: 1 });
  } else {
    document.querySelector('section input').value = '20';
    click('Review');
    assert.equal(requests.at(-1).action, 'patch');
    assert.deepEqual(requests.at(-1).changes, { record: 'coffee', changes: { amount: 20 }, expectedRevision: 1 });
  }
  await reply({ reference: { record: 'coffee', revision: 2 } });
  await reply(page(35, 20));
  assert.equal(total(), 'Total 55');
  update({ ...page(35, 20), access: 'live', canInsert: false });
  assert.ok(document.querySelector('header button:last-child').hasAttribute('hidden'));
  assert.equal(document.querySelector('tbody button'), null);
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
test('owner publishes only to approved audience, recovers a failed upload and reuses the same grant',
  { skip: !host, timeout: 60000 }, async t => {
    assert.match(host, /^(localhost|127\.0\.0\.1):\d+$/u);
    const suffix = randomUUID().replaceAll('-', '');
    const app = initializeApp({ projectId: 'demo-lingxi-teams-t0' }, 'generated-card-' + suffix);
    const db = getFirestore(app);
    t.after(() => deleteApp(app));
    const teamId = 't' + suffix, dataset = 'd' + suffix;
    const owner = { uid: 'owner', name: 'Owner' };
    const location = { teamId, conversationId: 'expenses', generation: 1 };
    const team = db.doc('teams/' + teamId);
    const root = db.doc('datasetV2/' + dataset);
    const messages = team.collection('conversations').doc(location.conversationId).collection('messages');
    const teams = new TeamsStore(db);
    await teams.execute(owner, { action: 'create', teamId, name: 'Expenses team' });
    const { code } = await teams.execute(owner, { action: 'invite', teamId, requestId: 'invite-editor',
      name: 'Editor', role: 'member', maxUses: 1, ttlSeconds: 3600 });
    await teams.execute({ uid: 'editor', name: 'Editor' }, { action: 'join', code, requestId: 'join-editor' });
    await new TeamMessagesStore(db).execute(owner, { action: 'create', ...location, kind: 'channel',
      title: 'Expenses', participantUids: ['owner', 'editor'] });
    await root.set({ deleted: false, owner: { kind: 'team', id: teamId } });
    let prepared = 0, uploads = 0, page;
    t.after(async () => {
      if (page) await db.recursiveDelete(db.doc('teamVisualizations/' + page));
      await db.recursiveDelete(root);
      await db.recursiveDelete(team);
    });
    const service = createTeamVisualizations({ db, channels: '*', bucket: { file: () => ({
      async save(bytes) {
        if (++uploads === 1) throw new Error('Temporary storage outage');
        assert.match(bytes.toString(), /data\.insert/u);
      },
    }) }, core: async (token, body) => {
      assert.equal(token, 'owner-token');
      assert.equal(body.command.action, 'prepareShare');
      const { share } = body.command;
      assert.equal(share.mode, 'edit');
      assert.deepEqual(share.projection, { partitions: ['default'] });
      const reference = { kind: 'dataset', dataset };
      const grant = 'expense-grant';
      page = share.visualization.message;
      prepared++;
      await root.collection('grants').doc(grant).create({ status: 'pending', destination: share.destination,
        issuer: owner.uid, mode: share.mode, reference, audience: { owner: 1, editor: 1 }, message: page,
        visualization: share.visualization, textDigest: share.textDigest });
      return { grant, reference, messageId: page };
    } });
    const { audienceDigest, audience } = await service.execute(owner, 'owner-token', { action: 'audience', ...location });
    const membership = key([audience, { owner: 1, editor: 1 }, 'chat']);
    const publish = (changes = {}) => service.publishDatasetCard(owner, 'owner-token', {
      ...location, operation: 'create_expenses', dataset, title: 'Expenses', schema, mode: 'edit', audienceDigest, membership, ...changes,
    });
    await assert.rejects(publish({ audienceDigest: 'wrong' }), { code: 'DATA_SHARE_CHANGED' });
    await assert.rejects(publish({ membership: key([audience, { owner: 1, editor: 2 }, 'chat']) }), { code: 'DATA_SHARE_CHANGED' });
    assert.equal(prepared, 0);
    await assert.rejects(publish(), /Temporary storage outage/u);
    assert.equal((await messages.get()).size, 0);
    const result = await publish();
    assert.equal(result.status, 'published');
    assert.deepEqual(await publish(), result);
    assert.equal(prepared, 1);
    assert.equal(uploads, 2);
    assert.equal((await messages.get()).size, 1);
    const message = (await messages.doc(result.messageId).get()).data();
    assert.equal(message.author.uid, owner.uid);
    assert.deepEqual(message.visualization.bindings, [result.binding]);
    assert.equal(result.binding.grant, 'expense-grant');
    await assert.rejects(publish({ mode: 'live' }), { code: 'MESSAGE_ID_CONFLICT' });
  });
