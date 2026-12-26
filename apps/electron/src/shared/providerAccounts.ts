/** Host-owned redacted account contract. Secrets never occur in snapshots. */
export interface ProviderAccountMetadata {
  accountId: string;
  providerId: string;
  displayName: string;
  authKind: 'api_key' | 'oauth';
  executionBindingId: string;
  credentialRef: { storeScope: string; secretRef: string };
  enabled: boolean;
  additionalOpenaiModels?: boolean;
  userPriority: number;
  configRevision: number;
  identityGeneration: number;
}
export interface ProviderAccountHealth {
  accountId: string;
  identityGeneration: number;
  status: 'ready' | 'cooling_down' | 'needs_auth' | 'quota_exhausted' | 'storage_unavailable' | 'disabled';
  reason?: string;
  cooldownUntilMs?: number;
  healthRevision: number;
}
export interface ProviderAccountModelEntitlement {
  accountId: string;
  identityGeneration: number;
  modelId: string;
  status: 'unverified' | 'confirmed' | 'forbidden';
  observedAtMs: number;
  retryAtMs?: number;
  reason?: string;
}
export interface ProviderAccountModelAvailability {
  providerId: string;
  executionBindingId: string;
  modelId: string;
  eligibleAccountIds: string[];
  confirmedAccountIds: string[];
  unverifiedAccountIds: string[];
  forbiddenAccountIds: string[];
}
export interface ProviderAccountScopedHealth {
  accountId: string;
  identityGeneration: number;
  scopeKind: 'model' | 'endpoint';
  scopeId: string;
  unavailableUntilMs?: number;
  reason: string;
}
export interface ProviderAccountSnapshot {
  storeScope: string;
  configRevision: number;
  accounts: ProviderAccountMetadata[];
  health: ProviderAccountHealth[];
  scopedHealth?: ProviderAccountScopedHealth[];
  modelEntitlements?: ProviderAccountModelEntitlement[];
  modelAvailability?: ProviderAccountModelAvailability[];
  providerPolicies?: Record<string, { allowSubscriptionToMetered: boolean }>;
  /** After an add or reconnect asked for `cloudSync`: the sync under way, whose result comes as `CH_PROVIDER_VAULT_SYNCED`. */
  cloudSync?: { syncId: string };
}
export interface ProviderAccountCommand {
  action: 'list' | 'add' | 'update' | 'reorder' | 'enable' | 'remove' | 'test' | 'logout' | 'reconnect' | 'set_credential' | 'set_policy' | 'set_additional_openai_models';
  expectedRevision: number;
  operationId?: number;
  providerId?: string;
  accountId?: string;
  displayName?: string;
  executionBindingId?: string;
  authKind?: 'api_key' | 'oauth';
  accountIds?: string[];
  enabled?: boolean;
  allowSubscriptionToMetered?: boolean;
  /** Add or reconnect with a key only: also store the key in the signed-in account's cloud vault (`shared/providerVault.ts`). */
  cloudSync?: boolean;
}
export interface ProviderAccountRouting {
  logicalCallId: string;
  model: string;
  attempt: number;
  status: 'selected' | 'all_unavailable';
  selectedAccountId: string | null;
  identityGeneration: number | null;
  configRevision: number | null;
}
export function parseProviderAccountRouting(input: unknown): ProviderAccountRouting {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid account routing event.');
  const row = input as Record<string, unknown>;
  const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
  if (!text(row.logicalCallId, 128) || !text(row.model, 256) || !Number.isSafeInteger(row.attempt) || (row.attempt as number) < 0
    || !['selected', 'all_unavailable'].includes(String(row.status))
    || (row.selectedAccountId !== null && !text(row.selectedAccountId, 128))
    || (row.identityGeneration !== null && !Number.isSafeInteger(row.identityGeneration))
    || (row.configRevision !== null && !Number.isSafeInteger(row.configRevision))) throw new Error('Invalid account routing event.');
  return { logicalCallId: row.logicalCallId, model: row.model, attempt: row.attempt as number, status: row.status as ProviderAccountRouting['status'],
    selectedAccountId: row.selectedAccountId as string | null, identityGeneration: row.identityGeneration as number | null, configRevision: row.configRevision as number | null };
}
export const CH_USAGE_REPORT = 'lingxi:usage:report';
export const CH_USAGE_LIMITS = 'lingxi:usage:account-limits';
export const CH_USAGE_WEEK = 'lingxi:usage:account-week';
export const CH_USAGE_QUERY = 'lingxi:usage:query';
export const CH_USAGE_SYNC = 'lingxi:usage:sync';
// Local Desktop UI only. Never part of a shared directory or runtime launch.
export type IdentityRead = 'saved' | 'refresh';
export interface ProviderDisplayIdentity {
  accountId: string;
  identityGeneration: number;
  name?: string;
  email?: string;
  login?: string;
}
/** Credential availability can change independently of the directory revision. */
export function canDisplayProviderIdentity(snapshot: ProviderAccountSnapshot, account: ProviderAccountMetadata): boolean {
  if (account.credentialRef.storeScope !== snapshot.storeScope || account.credentialRef.secretRef !== `acct.${account.accountId}`) return false;
  const health = snapshot.health.find(row => row.accountId === account.accountId && row.identityGeneration === account.identityGeneration);
  return health?.status !== 'storage_unavailable' && health?.reason !== 'credential_missing';
}
export const CH_PROVIDER_IDENTITIES = 'lingxi:provider-accounts:display-identities';
export const CH_PROVIDER_SIGN_IN_PROGRESS = 'lingxi:provider-accounts:sign-in-progress';
/** Only the initiating window sees these phases. The snapshot contains no grant. */
export type ProviderSignInProgress =
  | { phase: 'exchanging' | 'saving' }
  | { phase: 'saved'; snapshot: ProviderAccountSnapshot };
export interface ProviderAccountsApi {
  onSignInProgress?(callback: (event: ProviderSignInProgress & { operationId: number }) => void): () => void;
  sessionAccount?(sessionId: string, change?: import('./sessionModelAccount.js').SessionAccountRequest): Promise<import('./sessionModelAccount.js').SessionAccountState>;
  displayIdentities?(providerId: string, scope: string, revision: number, mode?: IdentityRead): Promise<ProviderDisplayIdentity[]>;
  accountLimits?(key: import('../../../../packages/usage/model.js').UsageAccountKey): Promise<import('../../../../packages/usage/model.js').AccountLimitWindows | { status: 'needs_auth' }>;
  accountWeek?(key: import('../../../../packages/usage/model.js').UsageAccountKey): Promise<import('../../../../packages/usage/model.js').AccountWeekResult>;
  onDailyUsageChanged?(callback: () => void): () => void;
  dailyUsage?(key: import('../../../../packages/usage/model.js').UsageAccountKey): Promise<import('../../../../packages/usage/model.js').ProviderDay[]>;
  usage?(): Promise<import('../../../../packages/usage/model.js').UsageReport>;
  queryUsage?(query: import('../../../../packages/usage/model.js').ReportQuery): Promise<import('../../../../packages/usage/model.js').ProviderHistory>;
  syncUsage?(expectedUid: string): Promise<void>;
  routing?(): Promise<ProviderAccountRouting | undefined>;
  onRouting?(callback: (event: ProviderAccountRouting) => void): () => void;
  snapshot(): Promise<ProviderAccountSnapshot>;
  command(request: ProviderAccountCommand, credential?: string): Promise<ProviderAccountSnapshot>;
  cancel(operationId: number): Promise<void>;
}
export interface HostProviderSettings { raw: Record<string, unknown>; effective: Record<string, unknown>; locked: string[] }

export const CH_PROVIDER_ACCOUNTS = 'lingxi:provider-accounts';
export const CH_PROVIDER_ACCOUNTS_CANCEL = 'lingxi:provider-accounts:cancel';
export function logicalProviderId(providerId: string): string { return providerId === 'openai-chatgpt' ? 'openai' : providerId; }
// The built-in catalog owns the credential group. Keep the execution profile
// intact for region selection, model references and custom profile overrides.
export function builtinAccountGroup(profile: string): string {
  if (profile === 'qwen') return 'qwen-cn';
  if (profile === 'qwen-intl') return 'qwen-sg';
  return logicalProviderId(profile);
}
export function orderedProviderAccounts(snapshot: ProviderAccountSnapshot, providerId: string): ProviderAccountMetadata[] {
  return snapshot.accounts.filter(account => account.providerId === logicalProviderId(providerId) ||
    (account.executionBindingId === providerId && account.providerId === builtinAccountGroup(providerId)))
    .sort((a, b) => a.userPriority - b.userPriority || a.accountId.localeCompare(b.accountId));
}

/** Configuration health is independent from model-specific permissions. */
export function providerAccountSummary(snapshot: ProviderAccountSnapshot, providerId: string): {
  status: 'unconfigured' | 'configured' | 'unverified' | 'disabled' | 'needs_auth' | 'temporarily_unavailable' | 'storage_unavailable';
  total: number;
  enabled: number;
} {
  const accounts = orderedProviderAccounts(snapshot, providerId);
  const enabled = accounts.filter(account => account.enabled);
  const counts = { total: accounts.length, enabled: enabled.length };
  if (!accounts.length) return { ...counts, status: 'unconfigured' };
  if (!enabled.length) return { ...counts, status: 'disabled' };
  const health = enabled.map(account => snapshot.health.find(row => row.accountId === account.accountId && row.identityGeneration === account.identityGeneration)?.status);
  if (health.includes('ready')) return { ...counts, status: 'configured' };
  if (health.some(status => !status || status === 'disabled')) return { ...counts, status: 'unverified' };
  if (health.every(status => status === 'needs_auth')) return { ...counts, status: 'needs_auth' };
  if (health.includes('storage_unavailable')) return { ...counts, status: 'storage_unavailable' };
  return { ...counts, status: 'temporarily_unavailable' };
}
