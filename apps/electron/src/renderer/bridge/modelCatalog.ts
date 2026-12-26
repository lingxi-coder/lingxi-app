import { logicalProviderId, type ProviderAccountModelAvailability, type ProviderAccountSnapshot } from '../../shared/providerAccounts';
import type { ModelDetailsDto, ProviderModelCatalogEntryDto } from '@lingxi/bridge-client';
import { formatTokens } from '../formatTokens';
import { providerById } from '../../shared/providers';
import type {
  ModelPickerVisibilitySettings,
  ProviderModelPickerVisibility,
} from '../../shared/settings';

export interface ModelReference {
  readonly reference: string;
  readonly providerId: string | null;
  readonly requestModel: string;
  readonly label: string;
}

export interface ModelProviderGroup {
  readonly providerId: string | null;
  readonly providerLabel: string;
  readonly models: readonly ModelReference[];
}

export interface ModelCatalogDetail {
  readonly reference: string;
  readonly display_name?: string;
  readonly pricing?: { readonly billing_mode?: string } | null;
}

export interface VisibleProviderCatalog {
  readonly providerId: string;
  readonly displayName: string;
  readonly models: readonly ModelDetailsDto[];
}

export interface ModelBillingGroup {
  readonly label: 'Paid' | 'Free' | 'subscription' | 'api_key' | null;
  readonly models: readonly ModelReference[];
}

export function modelCapabilitySummary(model: ModelDetailsDto): string {
  const capabilities = model.capabilities;
  const labels = [
    capabilities?.tools ? 'Tools' : null,
    capabilities?.vision ? 'Vision' : null,
    capabilities?.documents ? 'Documents' : null,
    capabilities?.reasoning ? 'Reasoning' : null,
    capabilities?.structured_output ? 'Structured output' : null,
    model.attachments ? 'Attachments' : null,
  ].filter((label): label is string => label !== null);
  if (model.context_window_tokens) {
    labels.push(`${formatTokens(model.context_window_tokens)} context`);
  }
  return labels.join(' · ');
}

export type ModelSelectionDecision =
  | { kind: 'select'; reference: string }
  | { kind: 'connect'; providerId: string; reference: string }
  | { kind: 'loading'; providerId: string; reference: string };

export function modelSelectionConfirmed(currentModel: string | null, requestedModel: string): boolean {
  return currentModel === requestedModel;
}

export async function waitForModelSelection(
  requestedModel: string,
  readCurrentModel: () => string | null,
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 50;
  if (modelSelectionConfirmed(readCurrentModel(), requestedModel)) return;
  if (options.signal?.aborted) return Promise.reject(new Error('model selection wait aborted'));

  await new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new Error('model selection wait aborted'));
    const timer = setInterval(() => {
      if (options.signal?.aborted) return onAbort();
      if (modelSelectionConfirmed(readCurrentModel(), requestedModel)) {
        finish();
      } else if (Date.now() - startedAt >= timeoutMs) {
        finish(new Error(`The engine did not confirm model ${requestedModel} in time.`));
      }
    }, pollMs);
    const timeout = setTimeout(() => {
      finish(new Error(`The engine did not confirm model ${requestedModel} in time.`));
    }, timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface AvailabilityIndex {
  firstByModel: Map<string, ProviderAccountModelAvailability>;
  byBinding: Map<string, Map<string, { first: ProviderAccountModelAvailability; anyEligible: boolean }>>;
}

const availabilityIndexes = new WeakMap<readonly ProviderAccountModelAvailability[], AvailabilityIndex>();

// Account refreshes replace this snapshot. The menu takes the first match,
// while Fusion admits a binding if any matching row has an eligible account.
function availabilityIndex(rows: readonly ProviderAccountModelAvailability[]): AvailabilityIndex {
  const cached = availabilityIndexes.get(rows);
  if (cached) return cached;
  const index: AvailabilityIndex = { firstByModel: new Map(), byBinding: new Map() };
  for (const row of rows) {
    const { executionBindingId, modelId } = row;
    if (!index.firstByModel.has(modelId)) index.firstByModel.set(modelId, row);
    let models = index.byBinding.get(executionBindingId);
    if (!models) index.byBinding.set(executionBindingId, models = new Map());
    const existing = models.get(modelId);
    if (existing) existing.anyEligible ||= row.eligibleAccountIds.length > 0;
    else models.set(modelId, { first: row, anyEligible: row.eligibleAccountIds.length > 0 });
  }
  availabilityIndexes.set(rows, index);
  return index;
}

export function hasEligibleModel(rows: readonly ProviderAccountModelAvailability[], profile: string, modelId: string): boolean {
  const binding = profile === 'builtin' ? 'anthropic' : profile;
  return availabilityIndex(rows).byBinding.get(binding)?.get(modelId)?.anyEligible ?? false;
}

function firstAvailability(model: ModelReference, rows: readonly ProviderAccountModelAvailability[]) {
  const index = availabilityIndex(rows);
  const profile = model.providerId === 'builtin' ? 'anthropic' : model.providerId;
  return profile ? index.byBinding.get(profile)?.get(model.requestModel)?.first : index.firstByModel.get(model.requestModel);
}

/** Eligibility is projected by the shared runtime, never inferred from provider configuration. */
export function accountModelAvailability(reference: string, rows?: readonly ProviderAccountModelAvailability[]): ProviderAccountModelAvailability | undefined {
  return rows && firstAvailability(modelReference(reference), rows);
}

/** An eligible metered fallback alone does not establish subscription access. */
export function chatGptRecoveryModel(current: string | null, snapshot?: ProviderAccountSnapshot, visibility?: ModelPickerVisibilitySettings): string | undefined {
  if (!current || !snapshot) return;
  const model = modelReference(current);
  if (model.providerId !== 'openai') return;
  const reference = `openai-chatgpt/${model.requestModel}`;
  const row = accountModelAvailability(reference, snapshot.modelAvailability);
  if (!row || !snapshot.accounts.some(account => account.enabled && account.authKind === 'oauth'
      && account.executionBindingId === row.executionBindingId && row.eligibleAccountIds.includes(account.accountId)
      && row.confirmedAccountIds.includes(account.accountId))) return;
  return filterVisibleModelReferences([reference], undefined, visibility, snapshot.modelAvailability)[0];
}

export function resolveModelSelection(reference: string, availability?: readonly ProviderAccountModelAvailability[]): ModelSelectionDecision {
  const parsed = modelReference(reference);
  const providerId = parsed.providerId === 'builtin' ? 'anthropic' : parsed.providerId ?? '';
  if (!availability) return { kind: 'loading', providerId, reference };
  const row = firstAvailability(parsed, availability);
  return row?.eligibleAccountIds.length ? { kind: 'select', reference }
    : { kind: 'connect', providerId: providerId || row?.executionBindingId || '', reference };
}

function titleCase(value: string): string {
  return value
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function modelLabel(requestModel: string): string {
  const leaf = requestModel.split('/').at(-1) ?? requestModel;
  const parts = leaf
    .split(/[-_]/)
    .filter(Boolean)
    .filter((part, index, all) => !(index === all.length - 1 && /^\d{6,}$/.test(part)));
  return parts.map((part) => {
    switch (part.toLowerCase()) {
      case 'gpt': return 'GPT';
      case 'glm': return 'GLM';
      case 'deepseek': return 'DeepSeek';
      case 'kimi': return 'Kimi';
      case 'gemini': return 'Gemini';
      case 'claude': return 'Claude';
      default: return part.charAt(0).toUpperCase() + part.slice(1);
    }
  }).join(' ');
}

export function modelReference(reference: string): ModelReference {
  const separator = reference.indexOf('/');
  const qualified = separator > 0 && separator < reference.length - 1;
  const providerId = qualified ? reference.slice(0, separator) : null;
  const requestModel = qualified ? reference.slice(separator + 1) : reference;

  return {
    reference,
    providerId,
    requestModel,
    label: modelLabel(requestModel),
  };
}

export function indexModelDetails<T extends ModelCatalogDetail>(rows: readonly T[]): ReadonlyMap<string, T> {
  const index = new Map<string, T>();
  for (const row of rows) {
    const key = row.reference;
    if (!index.has(key)) index.set(key, row);
  }
  return index;
}

type ModelDetails = readonly ModelCatalogDetail[] | ReadonlyMap<string, ModelCatalogDetail>;
function detailsIndex(details: ModelDetails) {
  return 'get' in details ? details : indexModelDetails(details);
}

export function modelDisplayLabel(
  model: ModelReference,
  details: ModelDetails,
): string {
  const detail = 'get' in details ? details.get(model.reference) : details.find(row => row.reference === model.reference);
  return detail?.display_name?.trim()
    || model.label;
}

export function filterModelGroups(
  groups: readonly ModelProviderGroup[],
  query: string,
  details: ModelDetails = [],
): readonly ModelProviderGroup[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return groups;
  const index = detailsIndex(details);

  return groups.flatMap((group) => {
    const providerMatches = `${group.providerLabel} ${group.providerId ?? ''}`
      .toLocaleLowerCase()
      .includes(normalized);
    const models = group.models.filter((model) => providerMatches || [
      modelDisplayLabel(model, index),
      model.label,
      model.requestModel,
      model.reference,
    ].some((value) => value.toLocaleLowerCase().includes(normalized)));
    return models.length > 0 ? [{ ...group, models }] : [];
  });
}

/** The conversation rail owns account selection. Bots still select exact
 * bindings because they do not have a per-conversation account menu. */
export function conversationModelGroups(references: readonly string[], current: string | null, snapshot?: ProviderAccountSnapshot) {
  const active = modelReference(current ?? '').providerId;
  const rank = (model: ModelReference) => {
    const row = accountModelAvailability(model.reference, snapshot?.modelAvailability);
    const direct = row?.eligibleAccountIds.some(id => snapshot?.accounts.some(account =>
      account.enabled && account.accountId === id && account.executionBindingId === model.providerId));
    // A fallback API key on the subscription route is not a subscription.
    return Number(!!direct) * 8 + Number(!!row?.eligibleAccountIds.length) * 4 +
      Number(model.providerId === active) * 2 + Number(model.providerId === 'openai-chatgpt');
  };
  return groupModelReferences(references).map(group => {
    if (group.providerId !== 'openai') return group;
    const models = new Map<string, ModelReference>();
    for (const model of group.models) {
      const previous = models.get(model.requestModel);
      if (!previous || rank(model) > rank(previous)) models.set(model.requestModel, model);
    }
    return { ...group, models: [...models.values()] };
  });
}

export function modelBillingGroups(
  group: ModelProviderGroup,
  details: ModelDetails = [],
  availability?: readonly ProviderAccountModelAvailability[],
): readonly ModelBillingGroup[] {
  if (group.providerId === 'openai') {
    const subscription = group.models.filter(model => model.providerId === 'openai-chatgpt');
    const api = group.models.filter(model => model.providerId !== 'openai-chatgpt');
    const bindings: ModelBillingGroup[] = [
      ...(subscription.length ? [{ label: 'subscription' as const, models: subscription }] : []),
      ...(api.length ? [{ label: 'api_key' as const, models: api }] : []),
    ];
    return bindings.sort((a, b) => Number(b.models.some(model => accountModelAvailability(model.reference, availability)?.eligibleAccountIds.length)) - Number(a.models.some(model => accountModelAvailability(model.reference, availability)?.eligibleAccountIds.length)));
  }
  if (group.providerId !== 'openrouter') return [{ label: null, models: group.models }];

  const index = detailsIndex(details);
  const free: ModelReference[] = [];
  const paid: ModelReference[] = [];
  for (const model of group.models) {
    const detail = index.get(model.reference);
    const isFree = detail?.pricing?.billing_mode === 'free'
      || model.requestModel === 'openrouter/free'
      || model.requestModel.endsWith(':free');
    (isFree ? free : paid).push(model);
  }

  return [
    ...(paid.length > 0 ? [{ label: 'Paid' as const, models: paid }] : []),
    ...(free.length > 0 ? [{ label: 'Free' as const, models: free }] : []),
  ];
}

export function groupModelReferences(references: readonly string[]): readonly ModelProviderGroup[] {
  const groups = new Map<string | null, ModelProviderGroup>();
  const seen = new Set<string>();

  for (const reference of references) {
    if (!reference || seen.has(reference)) continue;
    seen.add(reference);

    const model = modelReference(reference);
    const groupId = model.providerId ? logicalProviderId(model.providerId) : null;
    const existing = groups.get(groupId);
    if (existing) {
      groups.set(groupId, { ...existing, models: [...existing.models, model] });
      continue;
    }

    const provider = groupId ? providerById(groupId) : undefined;
    const providerLabel = model.providerId === 'builtin'
      ? 'Anthropic (Built-in)'
      : provider?.label ?? (model.providerId ? titleCase(model.providerId) : 'Models');
    groups.set(groupId, {
      providerId: groupId,
      providerLabel,
      models: [model],
    });
  }

  return [...groups.values()];
}

export function providerVisibilityConfig(
  settings: ModelPickerVisibilitySettings | undefined,
  providerId: string,
): ProviderModelPickerVisibility | undefined {
  return settings?.[logicalProviderId(providerId)];
}

export function visibleModelsForProvider(
  providerId: string,
  models: readonly ModelDetailsDto[],
  settings: ModelPickerVisibilitySettings | undefined,
): readonly ModelDetailsDto[] {
  const config = providerVisibilityConfig(settings, providerId);
  if (config?.showInModelPicker === false) return [];
  if (config?.visibleModelIds === undefined) return models;
  if (config.visibleModelIds.length === 0) return [];
  const allowed = new Set(config.visibleModelIds);
  return models.filter((model) => allowed.has(model.model_id));
}

export function selectedModelIdsForPickerSettings(
  candidates: readonly string[],
  visibility: ProviderModelPickerVisibility | undefined,
): string[] {
  const unique = [...new Set(candidates.filter((id) => id.trim().length > 0))];
  if (visibility?.visibleModelIds === undefined) return unique;
  const allowed = new Set(visibility.visibleModelIds);
  return unique.filter((id) => allowed.has(id));
}

export function visibleProviderModelCatalog(
  providers: readonly ProviderModelCatalogEntryDto[],
  settings: ModelPickerVisibilitySettings | undefined,
): readonly VisibleProviderCatalog[] {
  return providers.flatMap((provider) => {
    const models = visibleModelsForProvider(provider.provider_id, provider.models, settings);
    return models.length > 0
      ? [{ providerId: provider.provider_id, displayName: provider.provider_label, models }]
      : [];
  });
}

export function filterVisibleModelReferences(
  references: readonly string[],
  providers: readonly ProviderModelCatalogEntryDto[] | undefined,
  settings: ModelPickerVisibilitySettings | undefined,
  accountAvailability?: readonly ProviderAccountModelAvailability[],
): readonly string[] {
  const catalog = providers ?? [];
  if (catalog.length === 0 && (!settings || Object.keys(settings).length === 0)) return references;
  const providerIds = new Set(catalog.map((provider) => provider.provider_id));
  const visible = new Set(
    visibleProviderModelCatalog(catalog, settings).flatMap((provider) => provider.models.map((model) => model.reference)),
  );
  return references.filter((reference) => {
    const parsed = modelReference(reference);
    if (!parsed.providerId) return true;
    if (visible.has(reference)) return true;
    const config = providerVisibilityConfig(settings, parsed.providerId);
    if (accountModelAvailability(reference, accountAvailability)?.eligibleAccountIds.length) {
      return config?.showInModelPicker !== false
        && (config?.visibleModelIds === undefined || config.visibleModelIds.includes(parsed.requestModel));
    }
    if (!providerIds.has(parsed.providerId)) {
      if (!config) return true;
      if (config.showInModelPicker === false) return false;
      if (config.visibleModelIds === undefined) return true;
      if (config.visibleModelIds.length === 0) return false;
      return config.visibleModelIds.includes(parsed.requestModel);
    }
    return false;
  });
}
