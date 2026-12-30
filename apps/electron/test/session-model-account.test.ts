import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureAccountSnapshot } from './fixtures/provider-accounts-mock.js';
import { sessionProviders } from '../src/renderer/bridge/sessionProviders.js';
import { conversationModelGroups } from '../src/renderer/bridge/modelCatalog.js';
import { identityOf, resolveSessionAccount, sessionAccountRows } from '../src/shared/sessionModelAccount.js';
import { DESKTOP_LOCALES, loadLocaleCatalog, translate } from '../src/renderer/i18n/locale.js';
import { providerAccountsCatalog } from '../src/renderer/i18n/providerAccountsCatalog.js';

const api = 'openai/gpt-6.3-astra', sub = 'openai-chatgpt/gpt-6.3-astra';
const snapshot = fixtureAccountSnapshot(['openai', 'openai-chatgpt', 'openai-chatgpt'], [api, sub]);
const [key, first, second] = snapshot.accounts.map(identityOf);
snapshot.modelAvailability![1].eligibleAccountIds.push(key.accountId, second.accountId);

test('conversation picker folds only exact OpenAI wire ids and preserves a compatible binding', () => {
  const models = (current: string | null) =>
    conversationModelGroups([api, 'openai/gpt-other', sub, 'custom/gpt-6.3-astra'], current, snapshot)
      .map(group => group.models.map(entry => entry.reference));
  assert.deepEqual(models(null), [[sub, 'openai/gpt-other'], ['custom/gpt-6.3-astra']]);
  assert.deepEqual(models(api)[0], [api, 'openai/gpt-other']);
  assert.deepEqual(models(sub)[0], [sub, 'openai/gpt-other']);
  const onlyKey = structuredClone(snapshot);
  onlyKey.modelAvailability![1].eligibleAccountIds = [key.accountId];
  assert.equal(conversationModelGroups([sub, api], null, onlyKey)[0].models[0].reference, api);
});

test('automatic mode honors session order and manual changes are scope, revision, generation and billing fenced', () => {
  const request = { model: sub, storeScope: snapshot.storeScope, configRevision: 1, pinned: null, order: [second, first] };
  assert.deepEqual(sessionAccountRows(sub, snapshot, request.order).map(row => identityOf(row.account)), [second, first, key]);
  const labels = sessionAccountRows(sub, snapshot, request.order).map(row => row.label);
  assert.deepEqual(labels.slice(0, 2), ['Fixture openai-chatgpt (2)', 'Fixture openai-chatgpt (1)']);
  assert.equal(resolveSessionAccount(api, snapshot, { ...request, model: api }).model, sub);
  assert.equal(resolveSessionAccount(sub, snapshot, { ...request, pinned: key, confirmMetered: true }).model, api);
  for (const change of [{ model: api }, { configRevision: 0 }, { storeScope: 'old' }, { pinned: key },
    { order: [first, first] }, { order: [key] }, { pinned: { ...first, identityGeneration: 5 } }]) {
    assert.throws(() => resolveSessionAccount(sub, snapshot, { ...request, ...change }));
  }
  const changed = structuredClone(snapshot);
  changed.accounts[1].enabled = false;
  changed.modelAvailability![1].eligibleAccountIds = [key.accountId];
  assert.throws(() => resolveSessionAccount(sub, changed, { ...request, order: [], pinned: second }));
  assert.throws(() => resolveSessionAccount(sub, changed, { ...request, order: [] }));
  assert.deepEqual(snapshot.accounts.map(identityOf), [key, first, second]);
});

test('provider rows preview the exact eligible model and keep real names scoped to their credential generation', () => {
  const providers = fixtureAccountSnapshot(['gemini', 'openai-chatgpt', 'custom'],
    ['gemini/a', 'gemini/b', 'gemini/gpt-6.3-astra', sub, 'custom/team/wire']);
  const [gemini, subscription, custom] = providers.accounts.map(identityOf);
  const catalog = [{ provider_id: 'gemini', provider_label: 'Google Gemini', models: [],
    definition: { default_model_id: 'b', base_url: '', protocol: '', auth: '', credential_env: null, description: '' } },
    { provider_id: 'anthropic', provider_label: 'Anthropic', models: [],
      definition: { default_model_id: 'claude', base_url: '', protocol: '', auth: '', credential_env: null, description: '' } }];
  providers.accounts[1].displayName = 'OpenAI';
  const identities = [{ ...subscription, name: 'Ari' }, { ...gemini, identityGeneration: 0, name: 'Previous' }];
  const { rows, available } = sessionProviders(sub, providers, catalog, undefined, [], identities);
  assert.equal(rows[0].label, 'Ari');
  assert.ok(!rows.some(row => row.label.includes('Previous')));
  assert.equal(rows[1].targetModel, 'gemini/gpt-6.3-astra');
  assert.deepEqual(rows[1].modelOptions.map(item => item.reference), ['gemini/gpt-6.3-astra', 'gemini/a', 'gemini/b']);
  assert.deepEqual(available.map(entry => entry.id), ['anthropic']);
  assert.equal(rows[2].targetModel, 'custom/team/wire');
  assert.equal(rows[2].modelOptions[0].reference, 'custom/team/wire');
  const request = { model: sub, configRevision: 1, storeScope: providers.storeScope, pinned: gemini,
    targetModel: rows[1].targetModel, order: [], confirmMetered: true };
  assert.equal(resolveSessionAccount(sub, providers, request).model, rows[1].targetModel);
  for (const change of [{ pinned: custom }, { pinned: null }, { targetModel: sub }, { confirmMetered: false }]) {
    assert.throws(() => resolveSessionAccount(sub, providers, { ...request, ...change }));
  }
  providers.modelAvailability![2].eligibleAccountIds = [];
  assert.throws(() => resolveSessionAccount(sub, providers, request), 'must not silently change the preview');
  assert.equal(sessionProviders(sub, providers, catalog).rows[1].targetModel, 'gemini/b');
  const visible = sessionProviders(sub, providers, catalog, { gemini: { visibleModelIds: ['a'] } }).rows[1];
  assert.equal(visible.targetModel, 'gemini/a');
  assert.deepEqual(visible.modelOptions.map(item => item.reference), ['gemini/a']);
  const hidden = sessionProviders(sub, providers, catalog, { gemini: { showInModelPicker: false } }).rows[1];
  assert.equal(hidden.targetModel, undefined);
  assert.deepEqual(hidden.modelOptions, []);
  assert.equal(providers.accounts[0].providerId, 'gemini');
});

test('account options disambiguate duplicate labels and keep the current visible model first', () => {
  const directory = fixtureAccountSnapshot(['custom'], ['custom/org-a/alpha', 'custom/org-b/alpha', 'custom/org-a/alpha']);
  const current = 'custom/org-b/alpha';
  const [account] = sessionProviders(current, directory).rows;
  assert.deepEqual(account.modelOptions, [
    { reference: current, label: 'org-b/alpha' },
    { reference: 'custom/org-a/alpha', label: 'org-a/alpha' },
  ]);
  assert.equal(account.modelLabel, 'org-b/alpha');
  const [hidden] = sessionProviders(current, directory, [], { custom: { showInModelPicker: false } }).rows;
  assert.deepEqual(hidden.modelOptions.map(item => item.reference), [current]);
});

test('account menu, billing confirmation and errors have complete desktop translations', async () => {
  for (const locale of DESKTOP_LOCALES) {
    await loadLocaleCatalog(locale);
    for (const [key, entry] of Object.entries(providerAccountsCatalog)) {
      if (!key.startsWith('session_account_')) continue;
      assert.ok(entry[locale]?.trim(), key + ' ' + locale);
      assert.equal(translate(key, locale, 'Work'), entry[locale].replace('%@', 'Work'));
    }
  }
});
