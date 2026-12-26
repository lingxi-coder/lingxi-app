import type { ProviderAccountMetadata, ProviderAccountSnapshot } from '../../shared/providerAccounts';

export interface VoiceAccountOption { value: string; label: string; disabled?: boolean }

/** Health can change without a settings revision. Ignore unrelated usage refreshes. */
export function voiceDirectoryKey(directory?: ProviderAccountSnapshot) {
  if (!directory) return '';
  return JSON.stringify([directory.storeScope, directory.configRevision,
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
export function voiceAccountName(
  directory: ProviderAccountSnapshot | undefined,
  profile: string | null,
  sessionScope?: string,
): string | undefined {
  if (!directory) return;
  if (sessionScope && sessionScope !== 'unbound') {
    try {
      const scope = JSON.parse(sessionScope);
      if (scope?.store_scope !== directory.storeScope) return;
      const match = directory.accounts.find(row => row.accountId === scope.account_id &&
        row.credentialRef.storeScope === scope.store_scope &&
        row.identityGeneration === scope.identity_generation);
      return match && accountNames(directory).get(match.accountId);
    } catch { return; }
  }
  if (profile?.startsWith('account.')) return accountNames(directory).get(profile.slice('account.'.length));
  return undefined;
}
