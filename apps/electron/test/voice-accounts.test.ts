import assert from 'node:assert/strict';
import { test } from 'node:test';
import { voiceAccountName, voiceAccountOptions } from '../src/renderer/audio/voiceAccounts';
import { audioConfigurationDefaults, normalizeAudioConfiguration } from '../src/shared/generatedAudioConfiguration';

test('two keys for one provider remain individually selectable and survive normalization', () => {
  const directory = { storeScope: 's', configRevision: 1, health: [], accounts: ['A', 'B'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
    displayName: 'Work', userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
    credentialRef: { storeScope: 's', secretRef: 'acct.' + accountId },
  })) };
  const choices = (id: string | null) => voiceAccountOptions(directory, ['openai', 'account.unknown'], id,
    { profile: id => id, automatic: 'Automatic', unavailable: 'Unavailable' });
  assert.deepEqual(choices(null).map(item => item.value), ['account.A', 'account.B', 'openai']);
  assert.equal(new Set(choices(null).map(item => item.label)).size, 3);
  const first = new Map(choices(null).map(({ value, label }) => [value, label]));
  const reordered = { ...directory, accounts: [...directory.accounts].reverse() };
  const names = new Set<string>();
  for (const option of voiceAccountOptions(reordered, [], null, { profile: x => x, automatic: 'Automatic', unavailable: '-' })) {
    assert.equal(option.label, first.get(option.value));
    if (!option.value.startsWith('account.')) continue;
    const name = voiceAccountName(reordered, option.value)!;
    assert.equal(option.label, 'openai · ' + name);
    assert.equal(voiceAccountName(reordered, 'openai', JSON.stringify({
      store_scope: 's', account_id: option.value.slice(8), identity_generation: 1,
    })), name);
    assert.ok(!name.includes('acct.') && !name.includes(option.value));
    names.add(name);
  }
  assert.equal(names.size, 2);
  const cfg = audioConfigurationDefaults();
  for (const kind of ['conversation', 'speech', 'recognition'] as const) {
    cfg[kind].cloud = { binding: 'explicit_profile', profileId: choices(null)[1].value, modelId: null };
    assert.equal(normalizeAudioConfiguration(JSON.parse(JSON.stringify(cfg)))[kind].cloud.profileId, 'account.B');
  }
  directory.accounts[1].displayName = 'Alternate';
  assert.equal(voiceAccountName(directory, 'account.B'), 'Alternate');
  assert.equal(voiceAccountName(directory, 'openai'), undefined);
  const scope = JSON.stringify({ store_scope: 's', account_id: 'B', identity_generation: 1 });
  assert.equal(voiceAccountName(directory, 'openai', scope), 'Alternate');
  directory.accounts[1].identityGeneration++;
  assert.equal(voiceAccountName(directory, 'openai', scope), undefined);
  directory.accounts[1].enabled = false;
  assert.equal(choices('account.B').find(row => row.value === 'account.B')?.disabled, true);
  assert.equal(choices(null).some(row => row.value === 'account.B'), false);
  assert.equal(choices('openai').some(row => row.value === 'openai'), true);
});
