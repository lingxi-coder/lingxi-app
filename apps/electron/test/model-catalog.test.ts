import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  chatGptRecoveryModel,
  filterModelGroups,
  indexModelDetails,
  filterVisibleModelReferences,
  groupModelReferences,
  modelBillingGroups,
  modelCapabilitySummary,
  modelDisplayLabel,
  modelReference,
  modelSelectionConfirmed,
  resolveModelSelection,
  visibleProviderModelCatalog,
  waitForModelSelection,
} from '../src/renderer/bridge/modelCatalog';
import { providerById } from '../src/shared/providers';
import type { ProviderAccountSnapshot } from '../src/shared/providerAccounts';

test('API credit recovery only offers an eligible, confirmed ChatGPT login for the same visible model', () => {
  const api = 'openai/gpt-6.3-astra';
  const row = { providerId: 'openai', executionBindingId: 'openai-chatgpt', modelId: 'gpt-6.3-astra',
    eligibleAccountIds: ['oauth', 'key'], confirmedAccountIds: ['oauth', 'key'], unverifiedAccountIds: [], forbiddenAccountIds: [] };
  const snapshot: ProviderAccountSnapshot = {
    configRevision: 1, storeScope: 'test', health: [], modelAvailability: [row],
    accounts: [{ accountId: 'oauth', providerId: 'openai', displayName: 'test', authKind: 'oauth', executionBindingId: 'openai-chatgpt',
      enabled: true, identityGeneration: 1, userPriority: 0, configRevision: 1, credentialRef: { storeScope: 'test', secretRef: 'mock' } }],
  };
  assert.equal(chatGptRecoveryModel(api, snapshot), 'openai-chatgpt/gpt-6.3-astra');
  assert.equal(chatGptRecoveryModel('openai-chatgpt/gpt-6.3-astra', snapshot), undefined);
  assert.equal(chatGptRecoveryModel('openai/another-model', snapshot), undefined);
  assert.equal(chatGptRecoveryModel(api, snapshot, { openai: { showInModelPicker: false } }), undefined);
  row.confirmedAccountIds = ['key'];
  assert.equal(chatGptRecoveryModel(api, snapshot), undefined);
  row.confirmedAccountIds = ['oauth'];
  row.eligibleAccountIds = ['key'];
  assert.equal(chatGptRecoveryModel(api, snapshot), undefined);
});

test('groups only the curated qualified references supplied by the engine', () => {
  const references = [
    'anthropic/claude-sonnet-5',
    'openai/gpt-5.4',
    'anthropic/claude-haiku-4-5',
  ];

  const groups = groupModelReferences(references);

  assert.deepEqual(groups.map((group) => group.providerLabel), ['Anthropic', 'OpenAI']);
  assert.deepEqual(
    groups.map((group) => group.models.map((model) => model.reference)),
    [
      ['anthropic/claude-sonnet-5', 'anthropic/claude-haiku-4-5'],
      ['openai/gpt-5.4'],
    ],
  );
  assert.equal(groups.flatMap((group) => group.models).length, references.length);
});

test('same request model from different providers remains independently selectable', () => {
  const groups = groupModelReferences([
    'openai/gpt-5.4',
    'github-copilot/gpt-5.4',
  ]);

  assert.deepEqual(
    groups.flatMap((group) => group.models).map((model) => model.reference),
    ['openai/gpt-5.4', 'github-copilot/gpt-5.4'],
  );
  assert.deepEqual(
    groups.flatMap((group) => group.models).map((model) => model.label),
    ['GPT 5.4', 'GPT 5.4'],
  );
});

test('preserves nested request model paths while parsing the provider once', () => {
  assert.deepEqual(modelReference('openrouter/openai/gpt-5.4'), {
    reference: 'openrouter/openai/gpt-5.4',
    providerId: 'openrouter',
    requestModel: 'openai/gpt-5.4',
    label: 'GPT 5.4',
  });
});

test('does not duplicate repeated engine entries or invent fallback models', () => {
  assert.deepEqual(
    groupModelReferences(['deepseek/deepseek-chat', 'deepseek/deepseek-chat'])
      .flatMap((group) => group.models)
      .map((model) => model.reference),
    ['deepseek/deepseek-chat'],
  );
  assert.deepEqual(groupModelReferences([]), []);
});

test('renders Kimi provider and model labels from qualified engine references', () => {
  const [group] = groupModelReferences(['kimi/kimi-k3']);

  assert.equal(group?.providerLabel, 'Kimi');
  assert.equal(group?.models[0]?.label, 'Kimi K3');
});

test('keeps Kimi Code separate from the pay-as-you-go Kimi provider', () => {
  const groups = groupModelReferences(['kimi/kimi-k3', 'kimi-code/k3']);

  assert.deepEqual(groups.map((group) => group.providerLabel), ['Kimi', 'Kimi Code']);
  assert.deepEqual(groups.map((group) => group.models[0]?.label), ['Kimi K3', 'K3']);
});

test('filters models by friendly name, wire id, and provider without changing catalog order', () => {
  const groups = groupModelReferences([
    'anthropic/claude-sonnet-5',
    'openrouter/~openai/gpt-latest',
    'openrouter/inclusionai/ling-3.0-flash-fin:free',
  ]);
  const details = [
    { reference: 'openrouter/inclusionai/ling-3.0-flash-fin:free', display_name: 'InclusionAI: Ling 3.0 Flash Fin (free)' },
  ];

  assert.deepEqual(
    filterModelGroups(groups, 'flash fin', details).flatMap((group) => group.models.map((model) => model.reference)),
    ['openrouter/inclusionai/ling-3.0-flash-fin:free'],
  );
  assert.deepEqual(
    filterModelGroups(groups, '~OPENAI/GPT', details).flatMap((group) => group.models.map((model) => model.reference)),
    ['openrouter/~openai/gpt-latest'],
  );
  assert.deepEqual(
    filterModelGroups(groups, 'anthropic', details).flatMap((group) => group.models.map((model) => model.reference)),
    ['anthropic/claude-sonnet-5'],
  );
  assert.deepEqual(filterModelGroups(groups, '   ', details), groups);
});

test('separates OpenRouter paid and free choices from authoritative billing metadata', () => {
  const [openrouter] = groupModelReferences([
    'openrouter/openrouter/auto',
    'openrouter/~anthropic/claude-opus-latest',
    'openrouter/openrouter/free',
    'openrouter/cohere/north-mini-code:free',
  ]);
  const details = [
    { reference: 'openrouter/openrouter/auto', display_name: 'OpenRouter Auto', pricing: { billing_mode: 'per_token' } },
    { reference: 'openrouter/~anthropic/claude-opus-latest', display_name: 'Anthropic: Claude Opus Latest', pricing: { billing_mode: 'per_token' } },
    { reference: 'openrouter/openrouter/free', display_name: 'OpenRouter Free', pricing: { billing_mode: 'free' } },
    { reference: 'openrouter/cohere/north-mini-code:free', display_name: 'Cohere: North Mini Code (free)', pricing: { billing_mode: 'free' } },
  ];

  assert.deepEqual(
    modelBillingGroups(openrouter!, details).map((section) => [section.label, section.models.map((model) => model.reference)]),
    [
      ['Paid', ['openrouter/openrouter/auto', 'openrouter/~anthropic/claude-opus-latest']],
      ['Free', ['openrouter/openrouter/free', 'openrouter/cohere/north-mini-code:free']],
    ],
  );
  assert.equal(modelDisplayLabel(openrouter!.models[1]!, details), 'Anthropic: Claude Opus Latest');
});

test('keeps non-OpenRouter providers in one unlabeled billing section', () => {
  const [anthropic] = groupModelReferences(['anthropic/claude-sonnet-5']);
  assert.deepEqual(modelBillingGroups(anthropic!, []), [{ label: null, models: anthropic!.models }]);
});

test('summarizes shared model capabilities for provider settings', () => {
  assert.equal(modelCapabilitySummary({
    capabilities: {
      streaming: true,
      tools: true,
      vision: true,
      documents: false,
      reasoning: true,
      structured_output: false,
    },
    attachments: true,
    context_window_tokens: 128_000,
  } as never), 'Tools · Vision · Reasoning · Attachments · 128k context');
  assert.equal(modelCapabilitySummary({ context_window_tokens: 1_000_000 } as never), '1M context');
});

test('keeps local recommendations aligned with the official catalog', () => {
  assert.equal(providerById('kimi-code')?.defaultModel, 'kimi-code/k3.2-flash');
  assert.equal(providerById('kimi')?.defaultModel, 'kimi/kimi-k3.1-pro');
  assert.equal(providerById('gemini')?.defaultModel, 'gemini/gemini-helium');
  assert.equal(providerById('anthropic')?.defaultModel, 'claude-sonnet-5-6');
});

test('routes an unconfigured known provider to its settings while preserving the model', () => {
  assert.deepEqual(
    resolveModelSelection('deepseek/deepseek-flash', [{ providerId: 'deepseek', executionBindingId: 'deepseek', modelId: 'deepseek-flash', eligibleAccountIds: [], confirmedAccountIds: [], unverifiedAccountIds: [], forbiddenAccountIds: ['account-a'] }]),
    { kind: 'connect', providerId: 'deepseek', reference: 'deepseek/deepseek-flash' },
  );
});

test('maps built-in models to Anthropic and waits for credential status', () => {
  assert.deepEqual(resolveModelSelection('builtin/claude-sonnet-5'), {
    kind: 'loading', providerId: 'anthropic', reference: 'builtin/claude-sonnet-5',
  });
  assert.deepEqual(resolveModelSelection('builtin/claude-sonnet-5', [{ providerId: 'anthropic', executionBindingId: 'anthropic', modelId: 'claude-sonnet-5', eligibleAccountIds: ['account-a'], confirmedAccountIds: ['account-a'], unverifiedAccountIds: [], forbiddenAccountIds: [] }]), {
    kind: 'select', reference: 'builtin/claude-sonnet-5',
  });
});

test('unknown and unqualified models require shared account eligibility', () => {
  assert.deepEqual(resolveModelSelection('community/custom-model', []), { kind: 'connect', providerId: 'community', reference: 'community/custom-model' });
  assert.deepEqual(resolveModelSelection('custom-model'), { kind: 'loading', providerId: '', reference: 'custom-model' });
});

test('model confirmation requires the authoritative model_changed value', () => {
  assert.equal(modelSelectionConfirmed('openai/gpt-5.6-sol', 'deepseek/deepseek-flash'), false);
  assert.equal(modelSelectionConfirmed('deepseek/deepseek-flash', 'deepseek/deepseek-flash'), true);
});

test('waits for authoritative model confirmation and times out deterministically', async () => {
  let current: string | null = 'anthropic/claude-sonnet-5';
  setTimeout(() => { current = 'deepseek/deepseek-flash'; }, 5);
  await waitForModelSelection('deepseek/deepseek-flash', () => current, { timeoutMs: 1_000, pollMs: 1 });
  await assert.rejects(
    waitForModelSelection('never/confirmed', () => current, { timeoutMs: 5, pollMs: 1 }),
    /did not confirm model/,
  );
});

test('aborting an authoritative wait clears its polling path', async () => {
  const controller = new AbortController();
  const pending = waitForModelSelection('never/confirmed', () => null, { timeoutMs: 100, pollMs: 1, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /wait aborted/);
});

test('provider visibility hides whole providers and keeps explicit allowlists closed to future models', () => {
  const providers = [
    {
      provider_id: 'openai',
      provider_label: 'OpenAI',
      models: [
        { reference: 'openai/gpt-5.6-sol', model_id: 'gpt-5.6-sol' },
        { reference: 'openai/gpt-5.7-preview', model_id: 'gpt-5.7-preview' },
      ],
    },
    {
      provider_id: 'deepseek',
      provider_label: 'DeepSeek',
      models: [
        { reference: 'deepseek/deepseek-flash', model_id: 'deepseek-flash' },
      ],
    },
  ];

  assert.deepEqual(
    visibleProviderModelCatalog(providers as never, {
      openai: { visibleModelIds: ['gpt-5.6-sol'] },
      deepseek: { showInModelPicker: false },
    }),
    [{
      providerId: 'openai',
      displayName: 'OpenAI',
      models: [{ reference: 'openai/gpt-5.6-sol', model_id: 'gpt-5.6-sol' }],
    }],
  );
});

test('visible reference filtering preserves unknown providers and drops explicitly hidden ones', () => {
  const references = [
    'openai/gpt-5.6-sol',
    'openai/gpt-5.7-preview',
    'deepseek/deepseek-flash',
    'community/custom-model',
  ];
  const providers = [{
    provider_id: 'openai',
    provider_label: 'OpenAI',
    models: [{ reference: 'openai/gpt-5.6-sol', model_id: 'gpt-5.6-sol' }],
  }];

  assert.deepEqual(
    filterVisibleModelReferences(references, providers as never, {
      openai: { visibleModelIds: ['gpt-5.6-sol'] },
      deepseek: { showInModelPicker: false },
    }),
    ['openai/gpt-5.6-sol', 'community/custom-model'],
  );
});

test('missing visibility settings still restrict known providers to the authoritative catalog', () => {
  assert.deepEqual(
    filterVisibleModelReferences(
      [
        'openai/gpt-5.6-sol',
        'openai/gpt-legacy-hidden',
        'community/custom-model',
      ],
      [{
        provider_id: 'openai',
        provider_label: 'OpenAI',
        models: [{ reference: 'openai/gpt-5.6-sol', model_id: 'gpt-5.6-sol' }],
      }] as never,
      undefined,
    ),
    ['openai/gpt-5.6-sol', 'community/custom-model'],
  );
});

test('picker visibility can hide every row without changing the current-model label lookup', () => {
  const current = 'openai/gpt-5.7-preview';

  assert.deepEqual(
    filterVisibleModelReferences(
      [current],
      [{
        provider_id: 'openai',
        provider_label: 'OpenAI',
        models: [{ reference: current, model_id: 'gpt-5.7-preview' }],
      }] as never,
      { openai: { showInModelPicker: false, visibleModelIds: ['gpt-5.7-preview'] } },
    ),
    [],
  );
  assert.equal(
    modelDisplayLabel(modelReference(current), [{ reference: current, display_name: 'GPT 5.7 Preview' }]),
    'GPT 5.7 Preview',
  );
});

test('model eligibility follows exact shared account-model permission instead of a provider-wide credential flag', () => {
  const availability = [
    { providerId: 'openai', executionBindingId: 'openai', modelId: 'gpt-accessible', eligibleAccountIds: ['api-account'], confirmedAccountIds: ['api-account'], unverifiedAccountIds: [], forbiddenAccountIds: [] },
    { providerId: 'openai', executionBindingId: 'openai', modelId: 'gpt-restricted', eligibleAccountIds: [], confirmedAccountIds: [], unverifiedAccountIds: [], forbiddenAccountIds: ['api-account'] },
    { providerId: 'openai', executionBindingId: 'openai-chatgpt', modelId: 'gpt-restricted', eligibleAccountIds: ['subscription-account'], confirmedAccountIds: [], unverifiedAccountIds: ['subscription-account'], forbiddenAccountIds: [] },
  ];
  assert.equal(resolveModelSelection('openai/gpt-accessible', availability).kind, 'select');
  assert.equal(resolveModelSelection('openai/gpt-restricted', availability).kind, 'connect');
  assert.equal(resolveModelSelection('openai-chatgpt/gpt-restricted', availability).kind, 'select');
  assert.equal(resolveModelSelection('openai/unknown-model', availability).kind, 'connect');
});


test('account-specific discovered models join the provider catalog while retaining user visibility choices', () => {
  const reference = 'openai/account-only-model';
  const providers = [{ provider_id: 'openai', provider_label: 'OpenAI', models: [] }];
  const availability = [{ providerId: 'openai', executionBindingId: 'openai', modelId: 'account-only-model', eligibleAccountIds: ['account-a'], confirmedAccountIds: [], unverifiedAccountIds: ['account-a'], forbiddenAccountIds: [] }];
  assert.deepEqual(filterVisibleModelReferences([reference], providers, undefined, availability), [reference]);
  assert.deepEqual(filterVisibleModelReferences([reference], providers, { openai: { showInModelPicker: false } }, availability), []);
  assert.deepEqual(filterVisibleModelReferences([reference], providers, { openai: { visibleModelIds: [] } }, availability), []);
  assert.deepEqual(filterVisibleModelReferences([reference], providers, undefined, [{ ...availability[0], eligibleAccountIds: [] }]), []);
});


test('OpenAI groups OAuth and API models together while selecting only exact eligible bindings', () => {
  const groups = groupModelReferences(['openai/gpt-6.1-sol', 'gemini/example', 'openai-chatgpt/gpt-6.1-sol']);
  const openai = groups.find(group => group.providerId === 'openai')!;
  assert.equal(groups.filter(group => group.providerId === 'openai').length, 1);
  assert.equal(openai.providerLabel, 'OpenAI');
  assert.deepEqual(openai.models.map(model => model.reference), ['openai/gpt-6.1-sol', 'openai-chatgpt/gpt-6.1-sol']);
  const snapshot = [{ providerId: 'openai', executionBindingId: 'openai-chatgpt', modelId: 'gpt-6.1-sol', eligibleAccountIds: ['oauth'], confirmedAccountIds: [], unverifiedAccountIds: ['oauth'], forbiddenAccountIds: [] }];
  const sections = modelBillingGroups(openai, [], snapshot);
  assert.equal(sections[0].label, 'subscription');
  assert.equal(resolveModelSelection(sections[0].models[0].reference, snapshot).kind, 'select');
  assert.equal(sections[1].label, 'api_key');
  assert.equal(resolveModelSelection(sections[1].models[0].reference, snapshot).kind, 'connect');
  const api = { ...snapshot[0], executionBindingId: 'openai', eligibleAccountIds: ['api'], confirmedAccountIds: ['api'], unverifiedAccountIds: [] };
  assert.equal(modelBillingGroups(openai, [], [api])[0].label, 'api_key');
});


test('OpenAI visibility choices apply to OAuth models in the same logical provider', () => {
  const reference = 'openai-chatgpt/gpt-6.1-sol';
  const availability = [{ providerId: 'openai', executionBindingId: 'openai-chatgpt', modelId: 'gpt-6.1-sol', eligibleAccountIds: ['oauth'], confirmedAccountIds: [], unverifiedAccountIds: ['oauth'], forbiddenAccountIds: [] }];
  assert.deepEqual(filterVisibleModelReferences([reference], [], { openai: { showInModelPicker: false } }, availability), []);
  assert.deepEqual(filterVisibleModelReferences([reference], [], { openai: { visibleModelIds: [] } }, availability), []);
  assert.deepEqual(filterVisibleModelReferences([reference], [], { openai: { visibleModelIds: ['gpt-6.1-sol'] } }, availability), [reference]);
});

test('model detail index scans once and keeps the first display and billing match', () => {
  const groups = groupModelReferences(['openrouter/m1', 'openrouter/m2']);
  const model = groups[0]!.models.find(row => row.reference === 'openrouter/m1')!;
  let reads = 0;
  const details = ['first', 'duplicate'].map((display_name, i) => ({
    get reference() { reads++; return 'openrouter/m1'; },
    display_name, pricing: { billing_mode: i ? 'paid' : 'free' },
  }));
  const index = indexModelDetails(details);
  assert.equal(modelDisplayLabel(model, index), 'first');
  assert.equal(filterModelGroups(groups, 'first', index).length, 1);
  assert.equal(filterModelGroups(groups, 'duplicate', index).length, 0);
  assert.equal(modelBillingGroups(groups[0]!, index).find(row => row.label === 'Free')?.models[0], model);
  assert.equal(reads, 2);
});
