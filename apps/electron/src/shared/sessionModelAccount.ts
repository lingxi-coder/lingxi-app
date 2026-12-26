import { orderedProviderAccounts, type ProviderAccountMetadata, type ProviderAccountSnapshot } from './providerAccounts.js';

export const CH_SESSION_MODEL_ACCOUNT = 'lingxi:session:model-account';

export type AccountIdentity = Pick<ProviderAccountMetadata, 'accountId' | 'identityGeneration'>;
export interface SessionModelAccount {
  storeScope: string;
  providerId: string;
  executionBindingId: string;
  pinned: AccountIdentity | null;
  order: AccountIdentity[];
}

export interface SessionAccountState {
  choice?: SessionModelAccount;
  lastUsed?: AccountIdentity;
}

export interface SessionAccountRequest {
  /** Current model guards the originating chat. The target is only a proposal. */
  model: string;
  targetModel?: string;
  storeScope: string;
  configRevision: number;
  pinned: AccountIdentity | null;
  order: AccountIdentity[];
  confirmMetered?: boolean;
}

export function identityOf({ accountId, identityGeneration }: AccountIdentity): AccountIdentity {
  return { accountId, identityGeneration };
}

export function sameAccount(left?: AccountIdentity | null, right?: AccountIdentity | null): boolean {
  return !!left && !!right && left.accountId === right.accountId && left.identityGeneration === right.identityGeneration;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function validAccount(value: unknown): value is AccountIdentity {
  const row = value as AccountIdentity | null;
  return !!row && validId(row.accountId) && Number.isSafeInteger(row.identityGeneration) && row.identityGeneration >= 0;
}

function validSelection(value: SessionModelAccount | SessionAccountRequest): boolean {
  return validId(value.storeScope) && (value.pinned === null || validAccount(value.pinned))
    && Array.isArray(value.order) && value.order.length <= 64 && value.order.every(validAccount)
    && new Set(value.order.map(item => item.accountId)).size === value.order.length;
}

export function readSessionModelAccount(input: unknown): SessionModelAccount | undefined {
  const value = input as SessionModelAccount | undefined;
  if (!value || !validSelection(value) || !validId(value.providerId) || !validId(value.executionBindingId)) return;
  return { storeScope: value.storeScope, providerId: value.providerId, executionBindingId: value.executionBindingId,
    pinned: value.pinned && identityOf(value.pinned), order: value.order.map(identityOf) };
}

export function modelBinding(model: string): string {
  const slash = model.indexOf('/');
  const profile = slash > 0 ? model.slice(0, slash) : '';
  return profile === 'builtin' ? 'anthropic' : profile;
}

export function needsMeteredConfirmation(row: ProviderAccountMetadata, manual: boolean, model: string): boolean {
  return row.authKind === 'api_key' && (manual || modelBinding(model) !== row.executionBindingId);
}

export function isSubscription(row: ProviderAccountMetadata): boolean {
  return row.executionBindingId === 'openai-chatgpt' && row.authKind === 'oauth';
}

// A subscription row can contain metered fallbacks. Match each account to
// its own execution binding before offering it as a direct choice.
export function sessionAccountRows(model: string, snapshot?: ProviderAccountSnapshot, order: AccountIdentity[] = []) {
  const binding = modelBinding(model);
  if (!snapshot || !binding) return [];
  const id = model.slice(model.indexOf('/') + 1);
  const rank = (account: AccountIdentity) => {
    const index = order.findIndex(row => sameAccount(row, account));
    return index < 0 ? order.length : index;
  };
  const directory = orderedProviderAccounts(snapshot, binding);
  return directory
    .filter(account => account.credentialRef.storeScope === snapshot.storeScope
      && (account.executionBindingId === binding || (account.providerId === 'openai'
        && ['openai', 'openai-chatgpt'].includes(account.executionBindingId))))
    .sort((a, b) => Number(isSubscription(b)) - Number(isSubscription(a)) || rank(a) - rank(b))
    .map(account => {
      const eligible = account.enabled && !!snapshot.modelAvailability?.some(row => row.modelId === id
        && row.executionBindingId === account.executionBindingId && row.eligibleAccountIds.includes(account.accountId));
      // Multiple logins can share a default name. Keep their numbers stable
      // when the user changes this chat's order. Never display credential IDs.
      const namesakes = directory.filter(row => row.displayName === account.displayName && row.authKind === account.authKind);
      const label = namesakes.length > 1 ? account.displayName + ' (' + (namesakes.indexOf(account) + 1) + ')' : account.displayName;
      return { account, eligible, label };
    });
}

// A provider change must name the exact model previewed in the menu. A
// directory change must never silently substitute a different paid route.
export function resolveSessionAccount(model: string, snapshot: ProviderAccountSnapshot, input: unknown) {
  const value = input as SessionAccountRequest;
  if (!value || value.model !== model || !validSelection(value) || value.storeScope !== snapshot.storeScope
      || value.configRevision !== snapshot.configRevision) throw new Error('Stale session account request.');
  const target = value.targetModel ?? model;
  if (value.targetModel !== undefined && (!value.pinned || !validId(value.targetModel) || !modelBinding(target)))
    throw new Error('Invalid provider model.');
  const rows = sessionAccountRows(target, snapshot, value.order);
  const selected = rows.find(({ account, eligible }) => eligible && (!value.pinned || sameAccount(value.pinned, account))
    && (!value.targetModel || account.executionBindingId === modelBinding(target)))?.account;
  if (!selected || value.order.some(item => !snapshot.accounts.some(account =>
    account.enabled && account.credentialRef.storeScope === snapshot.storeScope
    && isSubscription(account) && sameAccount(item, account)))) throw new Error('Session account unavailable.');
  if (needsMeteredConfirmation(selected, !!value.pinned, model)
    && value.confirmMetered !== true) throw new Error('Metered account confirmation required.');
  const choice: SessionModelAccount = {
    storeScope: snapshot.storeScope, providerId: selected.providerId, executionBindingId: selected.executionBindingId,
    pinned: value.pinned && identityOf(selected), order: value.order.map(identityOf),
  };
  return { choice, model: modelBinding(target) === selected.executionBindingId ? target
    : selected.executionBindingId + target.slice(target.indexOf('/')) };
}
