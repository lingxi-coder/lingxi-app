import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration';
import type { NativeAudioSnapshot } from '../../shared/nativeAudio';
import type { ProviderAccountMetadata, ProviderAccountSnapshot } from '../../shared/providerAccounts';

export interface VoiceAccountOption { value: string; label: string; disabled?: boolean }

/** Health can change without a settings revision. Ignore unrelated usage refreshes. */
export function voiceDirectoryKey(directory?: ProviderAccountSnapshot) {
  if (!directory) return '';
  return JSON.stringify([directory.storeScope, directory.configRevision,
    directory.accounts.map(a => [a.accountId, a.identityGeneration, a.enabled, a.executionBindingId]),
    directory.health?.filter(h => h.status === 'quota_exhausted')
      .map(h => [h.accountId, h.identityGeneration, h.cooldownUntilMs])]);
}

// Presentation only. The account ID remains the selection value. A short
// stable tag distinguishes duplicate names without showing a credential or ID.
function accountTag(id: string): string {
  let value = 2166136261;
  for (let i = 0; i < id.length; i++) value = Math.imul(value ^ id.charCodeAt(i), 16777619);
  return (value >>> 0).toString(36).toUpperCase().padStart(4, '0').slice(-4);
}

function accountNames(directory: ProviderAccountSnapshot | undefined) {
  const byName = new Map<string, ProviderAccountMetadata[]>();
  for (const row of directory?.accounts ?? []) {
    if (row.credentialRef.storeScope !== directory?.storeScope) continue;
    const name = row.displayName.trim() || row.executionBindingId;
    const group = byName.get(name) ?? [];
    group.push(row);
    byName.set(name, group);
  }
  const names = new Map<string, string>();
  for (const [name, group] of byName) {
    if (group.length === 1) { names.set(group[0].accountId, name); continue; }
    const used = new Map<string, number>();
    for (const { accountId } of group.sort((a, b) => a.accountId.localeCompare(b.accountId, 'en'))) {
      const tag = accountTag(accountId);
      const count = (used.get(tag) ?? 0) + 1;
      used.set(tag, count);
      names.set(accountId, name + ' · ' + tag + (count > 1 ? '-' + count : ''));
    }
  }
  return names;
}

/** Keep old group selections intact, but never collapse two credentials into one choice. */
export function voiceAccountOptions(
  directory: ProviderAccountSnapshot | undefined,
  catalog: readonly string[],
  selected: string | null,
  labels: { profile(id: string): string; automatic: string; unavailable: string },
): VoiceAccountOption[] {
  const options: VoiceAccountOption[] = [];
  const groups = new Set<string>();
  const names = accountNames(directory);
  const accounts = directory?.accounts.filter(account => account.enabled &&
    account.credentialRef.storeScope === directory.storeScope) ?? [];
  for (const account of accounts) {
    const group = account.executionBindingId;
    groups.add(group);
    const provider = labels.profile(group);
    const name = names.get(account.accountId);
    const label = name && name !== provider ? provider + ' · ' + name : provider;
    options.push({ value: 'account.' + account.accountId, label });
  }
  for (const id of catalog) if (!id.startsWith('account.')) groups.add(id);
  if (selected && !selected.startsWith('account.')) groups.add(selected);
  for (const id of groups) {
    options.push({ value: id, label: labels.profile(id) + ' · ' + labels.automatic });
  }
  if (selected?.startsWith('account.') && !options.some(entry => entry.value === selected)) {
    options.push({ value: selected, label: labels.unavailable, disabled: true });
  }
  return options;
}

/** Only attribute a quota message to an exact selection. A group may route to several accounts. */
function selectedVoiceAccount(
  directory: ProviderAccountSnapshot,
  profile: string | null,
  sessionScope?: string,
): ProviderAccountMetadata | undefined {
  if (sessionScope && sessionScope !== 'unbound') {
    try {
      const scope = JSON.parse(sessionScope);
      if (scope?.store_scope !== directory.storeScope) return;
      return directory.accounts.find(row => row.accountId === scope.account_id &&
        row.credentialRef.storeScope === scope.store_scope && row.identityGeneration === scope.identity_generation);
    } catch { return; }
  }
  if (profile?.startsWith('account.')) {
    return directory.accounts.find(row => row.accountId === profile.slice('account.'.length) &&
      row.credentialRef.storeScope === directory.storeScope);
  }
  return undefined;
}

export function voiceAccountName(
  directory: ProviderAccountSnapshot | undefined,
  profile: string | null,
  sessionScope?: string,
): string | undefined {
  const account = directory && selectedVoiceAccount(directory, profile, sessionScope);
  return account && accountNames(directory).get(account.accountId);
}

/** Give immediate feedback while the authoritative preview for a new selection is pending. */
export function knownVoiceQuotaExhausted(
  directory: ProviderAccountSnapshot | undefined,
  profile: string | null,
  sessionScope?: string,
): boolean {
  return exhaustedAccount(directory, profile, sessionScope) !== undefined;
}

function exhaustedAccount(directory: ProviderAccountSnapshot | undefined, profile: string | null, sessionScope?: string, checkedAt = Date.now()) {
  if (!directory) return;
  const account = selectedVoiceAccount(directory, profile, sessionScope);
  if (!account?.enabled) return;
  const health = directory.health?.find(row => row.accountId === account.accountId
    && row.identityGeneration === account.identityGeneration);
  return health?.status === 'quota_exhausted' && (health.cooldownUntilMs == null || health.cooldownUntilMs > checkedAt)
    ? account : undefined;
}

function* voiceQuotaSelections(configuration: AudioConfigurationV4, snapshot: NativeAudioSnapshot) {
  for (const operation of ['recognition', 'speech', 'realtime'] as const) {
    const selection = operation === 'realtime' ? configuration.conversation : configuration[operation];
    if ('mode' in selection ? selection.mode !== 'realtime'
      : selection.source !== 'provider' && selection.source !== 'automatic') continue;
    if (operation === 'speech' && (configuration.conversation.mode === 'realtime'
      || (configuration.speech.source === 'automatic' && configuration.speech.voice && configuration.speech.voice.source !== 'provider'))) continue;
    const { profile, scope: session } = voiceSelectionRoute(selection, snapshot);
    yield { operation, profile, session };
  }
}

/** A shared credential or a simultaneous expiry needs only one new preview. */
export function voiceQuotaDeadlines(configuration: AudioConfigurationV4, snapshot: NativeAudioSnapshot,
  directory?: ProviderAccountSnapshot) {
  const deadlines = new Set<number>();
  if (!directory?.health?.length) return [];
  for (const { operation, profile, session } of voiceQuotaSelections(configuration, snapshot)) {
    const pinned = profile?.startsWith('account.') || (session && session !== 'unbound');
    const account = selectedVoiceAccount(directory, profile, pinned ? session : snapshot.quotaScopes?.[operation]);
    if (!pinned && !account && profile) {
      // An exhausted pool can be blocked without a single attributable account.
      const blocked = operation === 'realtime' ? snapshot.realtimeReadiness?.reason === 'quota_exhausted'
        : snapshot.providerIssues?.[operation] === 'quota_exhausted';
      if (blocked) {
        for (const row of directory.accounts) {
          if (!row.enabled || row.executionBindingId !== profile || row.credentialRef.storeScope !== directory.storeScope) continue;
          const health = directory.health.find(h => h.accountId === row.accountId && h.identityGeneration === row.identityGeneration);
          const until = health?.cooldownUntilMs;
          if (health?.status === 'quota_exhausted' && until != null && Number.isFinite(until)) deadlines.add(until);
        }
      }
      continue;
    }
    if (!account?.enabled) continue;
    const health = directory.health.find(row => row.accountId === account.accountId &&
      row.identityGeneration === account.identityGeneration);
    const until = health?.cooldownUntilMs;
    if (health?.status === 'quota_exhausted' && until != null && Number.isFinite(until)) deadlines.add(until);
  }
  return [...deadlines].sort((a, b) => a - b);
}

// Directory health may arrive before the current session's audio preview.
// Only a pinned account can block here. An automatic group needs host resolution.
export function withKnownVoiceQuota(configuration: AudioConfigurationV4, snapshot: NativeAudioSnapshot,
  directory?: ProviderAccountSnapshot, checkedAt?: number): NativeAudioSnapshot {
  if (!directory || (!directory.health?.length && !snapshot.quotaScopes)) return snapshot;
  let result = snapshot;
  for (const { operation, profile, session } of voiceQuotaSelections(configuration, snapshot)) {
    // A sibling operation may publish first. Until this operation reports a
    // result, an incomplete preview cannot clear a past directory block.
    const reported = operation === 'realtime' ? snapshot.realtimeReadiness?.ready || snapshot.quotaScopes?.realtime
      : snapshot.providerIssues?.[operation] || snapshot.providerCapabilities?.some(item => item.kind === operation);
    const row = exhaustedAccount(directory, profile, session, checkedAt !== undefined && !reported ? 0 : checkedAt);
    if (!row) {
      // A previously reported quota belongs to a specific credential. While
      // the new preview is pending, revoke its old readiness as well as its label.
      const prior = snapshot.quotaScopes?.[operation];
      if (!prior) continue;
      const priorAccount = selectedVoiceAccount(directory, null, prior);
      const pinned = profile?.startsWith('account.') || (session && session !== 'unbound');
      if (priorAccount?.enabled && (!pinned || priorAccount === selectedVoiceAccount(directory, profile, session))) continue;
      const quotaScopes = { ...result.quotaScopes };
      delete quotaScopes[operation];
      if (operation === 'realtime') {
        result = { ...result, quotaScopes, realtimeReadiness: undefined };
      } else {
        const providerIssues = { ...result.providerIssues };
        delete providerIssues[operation];
        result = { ...result, quotaScopes, providerIssues,
          providerCapabilities: result.providerCapabilities?.filter(item => item.kind !== operation) };
      }
      continue;
    }
    const scope = JSON.stringify({ store_scope: directory.storeScope, account_id: row.accountId, identity_generation: row.identityGeneration });
    result = { ...result, quotaScopes: { ...result.quotaScopes, [operation]: scope } };
    if (operation === 'realtime') result.realtimeReadiness = { supported: true, ready: false, reason: 'quota_exhausted' };
    else result.providerIssues = { ...result.providerIssues, [operation]: 'quota_exhausted' };
  }
  return result;
}

type VoicePreference = AudioConfigurationV4['recognition' | 'speech' | 'conversation'];

function voiceSelectionRoute(selection: VoicePreference, snapshot?: NativeAudioSnapshot) {
  const source = 'mode' in selection ? selection.mode : selection.source;
  const fixedLocal = source === 'automatic' && 'voice' in selection && selection.voice && selection.voice.source !== 'provider';
  const cloud = source === 'realtime' || source === 'provider' || (source === 'automatic' && !fixedLocal);
  const follow = cloud && (source === 'automatic' || selection.cloud.binding === 'follow_session');
  const profile = !cloud ? null : follow ? snapshot?.sessionContext?.profileId ?? null : selection.cloud.profileId;
  const scope = follow ? snapshot?.sessionContext?.accountScope : undefined;
  return { source, cloud, profile, scope };
}

// A catalog refresh can invalidate previews without interrupting an active trial.
export function voiceTrialKey(selection: VoicePreference, snapshot: NativeAudioSnapshot, directory?: ProviderAccountSnapshot) {
  const { key, profile, scope } = voiceSelection(selection, snapshot, directory);
  return JSON.stringify([snapshot.sessionContext?.sessionId, key, knownVoiceQuotaExhausted(directory, profile, scope)]);
}

// Bind callbacks to the credential actually selected for this operation.
// Unrelated provider usage updates must not invalidate an active microphone.
export function voiceSelection(
  selection: VoicePreference,
  snapshot: NativeAudioSnapshot | undefined, directory?: ProviderAccountSnapshot,
) {
  const { source, cloud, profile, scope } = voiceSelectionRoute(selection, snapshot);
  const row = directory && selectedVoiceAccount(directory, profile, scope);
  const group = cloud && !profile?.startsWith('account.') && (!scope || scope === 'unbound');
  const key = JSON.stringify([cloud ? directory?.storeScope : undefined, source,
    cloud ? selection.cloud.binding : undefined, profile, scope,
    row?.identityGeneration, row?.enabled, group ? directory?.configRevision : undefined]);
  return { key, profile, scope };
}
