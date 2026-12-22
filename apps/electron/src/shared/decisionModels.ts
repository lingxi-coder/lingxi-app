import { decisionPresets, type DecisionModelBinding } from './decision.js';
import { builtinAccountGroup, type ProviderAccountMetadata, type ProviderAccountSnapshot } from './providerAccounts.js';
import { PROVIDER_PROTOCOLS } from './providerProtocols.js';

// Native resources have their own models, credentials and wire formats. Chat
// model visibility, schema output and an OpenAI-compatible URL prove none of these.
// See docs/DESKTOP_DECISION_PROVIDERS.md for contracts and verified model IDs.
interface DecisionResource {
  label: string;
  protocol: 'openai_decisions' | 'typesafe_systemone' | 'gemini_decisions' | 'openrouter_decisions' | 'dashscope_systemone' | 'azure_decisions';
  endpoint: string;
  resourceId?: string;
  models: readonly string[];
}
const openai: DecisionResource = {
  label: 'OpenAI', protocol: 'openai_decisions', endpoint: decisionPresets.openai.endpoint,
  models: [decisionPresets.openai.model],
};
const gemini: DecisionResource = {
  label: 'Google Gemini', protocol: 'gemini_decisions', endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
  models: ['gemini-decision-2', 'gemini-decision-1'],
};
const openrouter: DecisionResource = {
  label: 'OpenRouter', protocol: 'openrouter_decisions', endpoint: 'https://openrouter.ai/api/v1/decisions',
  models: ['typesafe/jev-1.16', 'google/gemini-decision-2', 'openai/gpt-6-luna-decisions'],
};
function bailian(base: string): DecisionResource {
  return { label: 'Qwen', protocol: 'dashscope_systemone', endpoint: base + '/systemone', models: ['decision-model'] };
}
const builtins = new Map<string, DecisionResource>([
  ['openai', openai],
  ['gemini', gemini],
  ['openrouter', openrouter],
  ['qwen', bailian('https://dashscope.aliyuncs.com/compatible-mode/v1')],
  ['qwen-intl', bailian('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')],
]);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function customResource(profile: Record<string, unknown>): DecisionResource | undefined {
  if (typeof profile.baseUrl !== 'string' || !Array.isArray(profile.models) || !profile.models.length) return;
  const base = profile.baseUrl.replace(/\/+$/, '');
  const azure = /^https:\/\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)\.openai\.azure\.com(?:\/openai(?:\/v1)?)?$/.exec(base);
  if (profile.type === 'azure-openai' && azure) {
    // Azure expects a deployment name. Never infer the underlying model from a chat alias.
    if (!profile.models.some(m => (record(m) ? m.id : m) === decisionPresets.openai.model)) return;
    return { ...openai, label: 'Azure OpenAI', protocol: 'azure_decisions', resourceId: 'azure:' + azure[1].toLowerCase(),
      endpoint: new URL('/openai/v1/decisions', base).href };
  }
  if (profile.type === 'gemini' && base === 'https://generativelanguage.googleapis.com/v1beta') return gemini;
  if (profile.type !== 'openai' && profile.type !== 'openai-responses') return;
  if (base === 'https://api.typesafe.ai/v1') {
    return { label: 'TypeSafe', protocol: 'typesafe_systemone', endpoint: decisionPresets.jev.endpoint, models: [decisionPresets.jev.model, 'jev-latest'] };
  }
  const workspace = /^https:\/\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.(?:cn-beijing|cn-hongkong|ap-southeast-1|us-east-1|eu-central-1|ap-northeast-1))\.maas\.aliyuncs\.com\/compatible-mode\/v1$/.exec(base);
  if (workspace) {
    return { ...bailian(new URL(base).href), resourceId: 'bailian:' + workspace[1].toLowerCase() };
  }
  for (const [id, resource] of builtins) {
    if (resource.endpoint === base + '/systemone') return { ...resource, resourceId: 'bailian:' + id };
    if (resource !== gemini && resource.endpoint === base + '/decisions') return resource;
  }
}

function regionOf(settings: Record<string, unknown>) {
  return settings.providerRegion === undefined ? 'international' : settings.providerRegion;
}

function inRegion(profile: string, settings: Record<string, unknown>) {
  const region = regionOf(settings);
  return (region === 'china_mainland' || region === 'international') &&
    (PROVIDER_PROTOCOLS.find(row => row.profile === profile)?.regions.includes(region) ?? true);
}

// Mirror only the identity of a visible execution profile. The host projection
// below is authoritative for whether the profile was successfully assembled.
function customProfile(account: ProviderAccountMetadata, definition: unknown, settings: Record<string, unknown>) {
  if (!record(definition) || definition.enabled === false) return;
  let profile = definition;
  let binding = account.providerId;
  if (definition.connections !== undefined) {
    if (!Array.isArray(definition.connections)) return;
    const connection = definition.connections.find(c => record(c) && typeof c.id === 'string' &&
      account.executionBindingId.split('#')[0] === binding + ':' + c.id);
    if (!record(connection) || connection.enabled === false) return;
    binding += ':' + connection.id;
    profile = { ...definition, ...connection };
  }
  if (profile.credentialIds !== undefined) {
    if (!Array.isArray(profile.credentialIds) || !profile.credentialIds.length) return;
    binding += '#0'; // Other key slots are hidden failover routes.
  }
  if (binding !== account.executionBindingId || (profile.regions !== undefined &&
      (!Array.isArray(profile.regions) || !profile.regions.includes(regionOf(settings))))) return;
  return customResource(profile);
}

export function decisionAccountReady(snapshot: ProviderAccountSnapshot, account: ProviderAccountMetadata) {
  const health = snapshot.health.find(row => row.accountId === account.accountId && row.identityGeneration === account.identityGeneration);
  return account.enabled && account.authKind === 'api_key' && account.credentialRef.storeScope === snapshot.storeScope &&
    health?.status === 'ready';
}

export function decisionProviderLabels(settings: Record<string, unknown>) {
  return [...new Set([...builtins].filter(([profile]) => inRegion(profile, settings)).map(([, resource]) => resource.label))];
}

export function decisionModelChoices(snapshot: ProviderAccountSnapshot, settings: Record<string, unknown>) {
  const profiles = record(settings.providers) ? settings.providers : {};
  const now = Date.now();
  return snapshot.accounts.filter(account => decisionAccountReady(snapshot, account))
    .sort((a, b) => a.userPriority - b.userPriority)
    .flatMap(account => {
      const profile = account.executionBindingId;
      const group = account.providerId;
      const preset = PROVIDER_PROTOCOLS.some(row => row.profile === profile);
      const definition = preset ? profile : group;
      const custom = Object.prototype.hasOwnProperty.call(profiles, definition);
      if (!inRegion(definition, settings)) return [];
      if (!custom && group !== profile && group !== builtinAccountGroup(profile)) return [];
      const resource = custom ? customProfile(account, profiles[definition], settings) : builtins.get(profile);
      if (!resource) return [];
      // A custom entry cannot redirect a built-in provider's credential.
      if (custom && preset && builtins.get(profile)?.endpoint !== resource.endpoint) return [];
      // Verify that the runtime published this binding, without requiring
      // a Decision-only model to appear in the chat catalog.
      const rows = snapshot.modelAvailability?.filter(row => row.executionBindingId === profile && row.providerId === group);
      if (!rows?.length) return [];
      const current = (row: {accountId: string; identityGeneration: number}) =>
        row.accountId === account.accountId && row.identityGeneration === account.identityGeneration;
      const models = resource.models.filter(model =>
        !rows.some(row => row.modelId === model && (!row.eligibleAccountIds.includes(account.accountId) || row.forbiddenAccountIds.includes(account.accountId))) &&
        !snapshot.modelEntitlements?.some(row => current(row) && row.modelId === model && row.status === 'forbidden' && (row.retryAtMs ?? Infinity) > now) &&
        !snapshot.scopedHealth?.some(row => current(row) && (row.unavailableUntilMs ?? Infinity) > now &&
          (row.scopeKind === 'model' ? row.scopeId === model : row.scopeId === resource.endpoint || row.scopeId === profile)));
      if (!models.length) return [];
      return [{ ...resource, models, account, custom, label: custom ? profile : resource.label,
        resourceId: preset ? undefined : resource.resourceId }];
    });
}

export function resolveDecisionModel(snapshot: ProviderAccountSnapshot, settings: Record<string, unknown>, binding: DecisionModelBinding) {
  return decisionModelChoices(snapshot, settings).find(({ account, models, resourceId }) =>
    account.accountId === binding.accountId && account.executionBindingId === binding.profileId &&
    resourceId === binding.resourceId && models.includes(binding.model));
}
