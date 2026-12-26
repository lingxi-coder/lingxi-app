import type { ProviderModelCatalogEntryDto } from '@lingxi/bridge-client';
import { PROVIDERS, providerById, providersFromCatalog } from '../../shared/providers';
import { canDisplayProviderIdentity, logicalProviderId, type ProviderAccountSnapshot,
  type ProviderDisplayIdentity } from '../../shared/providerAccounts';
import type { ModelPickerVisibilitySettings } from '../../shared/settings';
import { isSubscription, modelBinding, sameAccount, type AccountIdentity } from '../../shared/sessionModelAccount';
import { modelReference, providerVisibilityConfig } from './modelCatalog';

export function sessionProviders(current: string, snapshot: ProviderAccountSnapshot | undefined,
  catalog: readonly ProviderModelCatalogEntryDto[] = [], visibility?: ModelPickerVisibilitySettings,
  order: AccountIdentity[] = [], identities: ProviderDisplayIdentity[] = []) {
  const active = modelBinding(current);
  const wire = modelReference(current).requestModel;
  const definitions = providersFromCatalog(catalog);
  const presets = definitions.length ? definitions : PROVIDERS;
  const accounts = (snapshot?.accounts ?? []).filter(row => row.credentialRef.storeScope === snapshot?.storeScope);
  const configured = new Set(accounts.map(row => logicalProviderId(row.executionBindingId)));
  const available = presets.filter(provider => provider.available && provider.id !== 'openai-chatgpt' && !configured.has(provider.id))
    .map(({ id, label }) => ({ id, label, custom: false }));
  for (const entry of catalog) {
    const id = logicalProviderId(entry.provider_id);
    if (!configured.has(id) && !available.some(row => row.id === id) && entry.models.length > 0) {
      available.push({ id, label: providerById(id)?.label ?? entry.provider_label, custom: !providerById(id) });
    }
  }
  const rank = (item: AccountIdentity) => {
    const index = order.findIndex(row => sameAccount(item, row));
    return index < 0 ? order.length : index;
  };
  const directory = accounts.slice().sort((a, b) => a.userPriority - b.userPriority || a.accountId.localeCompare(b.accountId));
  const rows = directory.map(account => {
    const binding = account.executionBindingId;
    const id = logicalProviderId(binding);
    const entry = catalog.find(row => row.provider_id === binding);
    const preset = providerById(id);
    const provider = { id, label: isSubscription(account) ? 'ChatGPT' : entry?.provider_label || preset?.label || binding };
    const config = providerVisibilityConfig(visibility, binding);
    // Preserve the current wire model if possible, then prefer this provider's
    // default. Only advertise models the specific credential can actually use.
    const models = (snapshot?.modelAvailability ?? []).filter(row => account.enabled
      && row.executionBindingId === binding && row.eligibleAccountIds.includes(account.accountId)
      && ((binding === active && row.modelId === wire) || (config?.showInModelPicker !== false
        && (!config?.visibleModelIds || config.visibleModelIds.includes(row.modelId)))));
    const defaultRef = providerById(binding)?.defaultModel;
    const preferred = entry?.definition?.default_model_id ?? (defaultRef?.startsWith(binding + '/')
      ? defaultRef.slice(binding.length + 1) : defaultRef);
    const modelId = (models.find(row => row.modelId === wire)
      ?? models.find(row => row.modelId === preferred) ?? models[0])?.modelId;
    const targetModel = !modelId ? undefined : binding === active && modelId === wire ? current : binding + '/' + modelId;
    const modelLabel = entry?.models.find(model => model.model_id === modelId)?.display_name?.trim()
      || (targetModel && modelReference(targetModel).label);
    const identity = snapshot && canDisplayProviderIdentity(snapshot, account)
      ? identities.find(row => sameAccount(row, account)) : undefined;
    const alias = account.displayName.trim();
    const generic = [id, binding, preset?.label, provider.label, id + ' API', id + ' ChatGPT'].includes(alias);
    const contact = identity?.name || identity?.email || identity?.login;
    const label = !generic && alias ? [alias, contact !== alias && contact].filter(Boolean).join(' · ') : contact || alias || provider.label;
    return { account, provider, targetModel, modelLabel, label, email: identity?.email || identity?.login };
  });
  const labeled = rows.map(row => {
    const peers = rows.filter(item => item.label === row.label && item.account.executionBindingId === row.account.executionBindingId);
    if (peers.length < 2) return row;
    const suffix = row.email && row.email !== row.label && !peers.some(peer => peer !== row && peer.email === row.email)
      ? ' · ' + row.email : ' (' + (peers.indexOf(row) + 1) + ')';
    return { ...row, label: row.label + suffix };
  });
  const groupOrder = [logicalProviderId(active), ...new Set(rows.map(row => row.provider.id))];
  labeled.sort((a, b) => groupOrder.indexOf(a.provider.id) - groupOrder.indexOf(b.provider.id)
    || Number(isSubscription(b.account)) - Number(isSubscription(a.account)) || rank(a.account) - rank(b.account));
  return { rows: labeled, available };
}
