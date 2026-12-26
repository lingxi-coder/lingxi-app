import { currentLocale, translate } from '../src/renderer/i18n/locale';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import type { ModelDetailsDto } from '@lingxi/bridge-client';
import {
  candidatesFromCatalog,
  configuredCandidates,
  missingRoles,
  rolesFromFusionObject,
  routeOf,
} from '../src/renderer/components/settings/pages/Fusion';
import { SETTINGS_NAV, searchNav } from '../src/renderer/components/settings/nav';
import { PAGE_CONTENT, resolveInitialPage } from '../src/renderer/components/settings/SettingsScreen';
import { FUSION_AVAILABLE } from '../src/shared/fusionAvailability';
import { accountModelAvailability, resolveModelSelection } from '../src/renderer/bridge/modelCatalog';


const originalLanguageStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
before(() => Object.defineProperty(globalThis, 'localStorage', {
  configurable: true, value: { getItem: () => 'zh-Hans' },
}));
after(() => {
  if (originalLanguageStorage) Object.defineProperty(globalThis, 'localStorage', originalLanguageStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

function model(id: string, overrides: Partial<ModelDetailsDto> = {}): ModelDetailsDto {
  return {
    reference: `anthropic/${id}`,
    provider_id: 'anthropic',
    provider_label: 'Anthropic',
    display_name: id,
    model_id: id,
    input_modalities: ['text'],
    output_modalities: ['text'],
    capabilities: {
      streaming: true, tools: true, vision: false,
      documents: false, reasoning: true, structured_output: true,
    },
    reasoning: { options: [], forced_reasoning: false, editable: true },
    ...overrides,
  } as ModelDetailsDto;
}

test('Fusion availability controls navigation, search and stale settings links', () => {
  const page = SETTINGS_NAV.find((entry) => entry.id === 'fusion');
  if (!FUSION_AVAILABLE) {
    assert.equal(page, undefined);
    assert.equal(PAGE_CONTENT.fusion, undefined);
    assert.equal(resolveInitialPage('fusion'), 'general');
    for (const term of ['fusion', '合议', 'panelModels', 'analystModel']) {
      assert.deepEqual(searchNav(term), []);
    }
    return;
  }
  assert.ok(page, 'the nav must declare the Fusion page');
  assert.equal(page.layered, false, 'Fusion presents all scopes and must not show a second outer scope switcher');
  assert.equal(page.needsEngine, true, 'the model pickers read the live provider catalog');
  assert.ok(PAGE_CONTENT.fusion, 'a declared page with no component renders a placeholder');
});

test('roles read out of one layer, and a malformed entry reads as absent', () => {
  const roles = rolesFromFusionObject({
    panelModels: [
      { profile: 'anthropic', model: 'claude-opus-5' },
      { profile: '', model: 'gpt-5.6-sol' },
      { model: 'no-profile' },
      'not-an-object',
    ],
    analystModel: { profile: 'openai', model: 'gpt-5.6-terra' },
  });
  assert.deepEqual(roles.panels.map(routeOf), ['anthropic/claude-opus-5']);
  assert.deepEqual(roles.analyst, { profile: 'openai', model: 'gpt-5.6-terra' });
  assert.equal(Object.hasOwn(roles, 'synthesizer'), false);
});

test('a one-model roster reports as missing, not as a small roster', () => {
  const roles = rolesFromFusionObject({
    panelModels: [{ profile: 'anthropic', model: 'claude-opus-5' }],
    analystModel: { profile: 'openai', model: 'gpt-5.6-terra' },
  });
  assert.deepEqual(missingRoles(roles), [translate('settings_parity_panel_models', currentLocale())]);
});

test('an empty fusion object reports every role missing, in engine order', () => {
  assert.deepEqual(
    missingRoles(rolesFromFusionObject({})),
    [translate('settings_parity_panel_models', currentLocale()), translate('settings_parity_analyst', currentLocale())],
  );
});

test('analyst candidates gate on fusion_analyst_capable, not on the capability bit', () => {
  // The Gemini shape: the MODEL claims structured output, but its profile's
  // codec cannot put a `response_format` on the wire. Offering it would sell a
  // pick whose only symptom is a failed run after every panel has spent.
  const rows = candidatesFromCatalog([
    {
      provider_id: 'anthropic',
      provider_label: 'Anthropic',
      models: [
        model('claude-opus-5', { fusion_analyst_capable: true }),
        model('gemini-3-pro', { fusion_analyst_capable: false }),
        model('older-engine-row'),
      ],
    },
  ]);
  assert.deepEqual(
    rows.filter((row) => row.analystCapable).map((row) => row.choice.model),
    ['claude-opus-5'],
  );
  assert.equal(
    rows.find((row) => row.choice.model === 'gemini-3-pro')?.analystCapable,
    false,
    'structured_output: true alone must not make a route analyst-capable',
  );
  assert.equal(
    rows.find((row) => row.choice.model === 'older-engine-row')?.analystCapable,
    false,
    'an engine too old to send the field must fail closed, not open',
  );
});

test('a catalog row with no addressable route is dropped rather than written as a broken choice', () => {
  const rows = candidatesFromCatalog([
    {
      provider_id: '',
      provider_label: 'Broken',
      models: [model('has-id', { provider_id: '' }), model('', { model_id: '' })],
    },
  ]);
  assert.deepEqual(rows, []);
});

test('a model_id is what goes into settings, never the display name or the reference', () => {
  const rows = candidatesFromCatalog([
    {
      provider_id: 'openai',
      provider_label: 'OpenAI',
      models: [model('gpt-5.6-sol', {
        provider_id: 'openai',
        provider_label: 'OpenAI',
        display_name: 'GPT-5.6 Sol',
        reference: 'openai/gpt-5.6-sol',
      })],
    },
  ]);
  assert.deepEqual(rows[0]?.choice, { profile: 'openai', model: 'gpt-5.6-sol' });
  assert.equal(routeOf(rows[0]!.choice), 'openai/gpt-5.6-sol');
});


test('Fusion only offers configured providers including custom profiles and builtin alias', () => {
  const rows = candidatesFromCatalog(['openai', 'deepseek', 'custom', 'builtin'].map((provider_id) => ({
    provider_id, provider_label: provider_id,
    models: [model('test-model', { provider_id, fusion_analyst_capable: true })],
  })));
  assert.deepEqual(configuredCandidates(rows, ['deepseek', 'custom', 'anthropic'].map(executionBindingId => ({ providerId: executionBindingId, executionBindingId, modelId: 'test-model', eligibleAccountIds: ['mock-account'], confirmedAccountIds: [], unverifiedAccountIds: ['mock-account'], forbiddenAccountIds: [] }))).map(row => row.choice.profile), ['deepseek', 'custom', 'builtin']);
  assert.deepEqual(configuredCandidates(rows), []);
  assert.deepEqual(configuredCandidates(rows, []), []);
});

test('Fusion and the model menu share one index but keep distinct duplicate eligibility rules', () => {
  let reads = 0;
  const record = (binding: string, eligible: boolean) => ({
    providerId: binding, get executionBindingId() { reads++; return binding; }, modelId: 'test-model',
    eligibleAccountIds: eligible ? ['mock'] : [], confirmedAccountIds: [], unverifiedAccountIds: [], forbiddenAccountIds: [],
  });
  const rows = candidatesFromCatalog(['other', 'missing', 'builtin'].map(provider_id => ({
    provider_id, provider_label: provider_id, models: [model('test-model', { provider_id })],
  })));
  const availability = [record('anthropic', false), record('other', true), record('anthropic', true)];
  assert.deepEqual(configuredCandidates(rows, availability), [rows[0], rows[2]]);
  assert.equal(accountModelAvailability('test-model', availability), availability[0]);
  assert.deepEqual(resolveModelSelection('builtin/test-model', availability),
    { kind: 'connect', providerId: 'anthropic', reference: 'builtin/test-model' });
  assert.equal(resolveModelSelection('other/test-model', availability).kind, 'select');
  assert.equal(resolveModelSelection('missing/test-model', availability).kind, 'connect');
  assert.equal(resolveModelSelection('other/test-model').kind, 'loading');
  assert.equal(reads, availability.length);
  const next = [record('anthropic', true)];
  assert.deepEqual(configuredCandidates(rows, next), [rows[2]]);
  assert.equal(resolveModelSelection('test-model', next).kind, 'select');
  assert.equal(reads, availability.length + 1);
});


import { copiedFusionStrategy, fusionNameError, fusionStrategyKey, parseFusionCatalog, type FusionCatalogScope } from '../src/renderer/components/settings/pages/FusionCatalog';

function catalogScope(scope: FusionCatalogScope['scope'], name = 'Review'): FusionCatalogScope {
  return { scope, admitted: true, path: '/fixture/settings.json', revision: 'r1', strategies: [{ id: 'stable-id', name, config: { panelModels: [{ profile: 'test', model: 'model' }] } }], default_strategy_id: null, globals: {}, diagnostic: null };
}

test('strategy identities include scope, and duplicate names are rejected only inside the selected scope', () => {
  const user = catalogScope('user');
  const project = catalogScope('project', 'Project review');
  assert.notEqual(fusionStrategyKey('user', 'stable-id'), fusionStrategyKey('project', 'stable-id'));
  assert.equal(fusionNameError('  Review ', user, 'new-id'), '该作用域中已有同名策略，请使用其他名称。');
  assert.equal(fusionNameError('Review', project, 'new-id'), null);
  assert.equal(fusionNameError('Review', user, 'stable-id'), null);
  assert.equal(fusionNameError(' ', user, 'new-id'), '请输入策略名称。');
});
test('copy gets a distinct identity and cannot mutate the source strategy', () => {
  const original = catalogScope('user').strategies[0]!;
  const copy = copiedFusionStrategy(original, 'new-id');
  assert.equal(copy.id, 'new-id');
  assert.equal(copy.name, 'Review 副本');
  assert.notEqual(copy.config, original.config);
  (copy.config.panelModels as {model:string}[])[0]!.model = 'changed';
  assert.equal((original.config.panelModels as {model:string}[])[0]!.model, 'model');
});
test('catalog keeps per-scope strategies and diagnostics without reading legacy singleton settings', () => {
  const user = catalogScope('user'); const project = catalogScope('project');
  const parsed = parseFusionCatalog(JSON.stringify({ scopes: [user, project], effective_globals: { enabled: true }, default_strategy: { scope: 'project', id: 'stable-id' }, diagnostics: ['legacy local configuration'] }));
  assert.equal(parsed.scopes.length, 2);
  assert.equal(parsed.scopes[0]!.strategies[0]!.name, parsed.scopes[1]!.strategies[0]!.name);
  assert.deepEqual(parsed.default_strategy, { scope: 'project', id: 'stable-id' });
  assert.deepEqual(parsed.diagnostics, ['legacy local configuration']);
  assert.equal(parseFusionCatalog('{not json').diagnostics.length, 1);
  assert.deepEqual(parseFusionCatalog(undefined).scopes, []);
});
