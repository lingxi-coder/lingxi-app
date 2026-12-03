import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reportingProvider } from '../../../firebase/src/usage-providers.mjs';
import type {
  AccountLimitWindows, AccountWeekResult, UsageAccountKey,
  ProviderHistory,
  ReportQuery,
  UsageProvider,
  UsageReport,
} from '../../../../packages/usage/model.js';
import { providerById, type ProviderDefinition } from '../shared/providers.js';
import type { ProviderAccountSnapshot } from '../shared/providerAccounts.js';

export type ProviderLimitsReply = AccountLimitWindows | { status: 'unauthorized' };
export type AccountLimitsReply = AccountLimitWindows | { status: 'needs_auth' };

type Options = {
  directory(): Promise<ProviderAccountSnapshot>;
  customProfiles?(): Promise<unknown>;
  definition?(id: string): ProviderDefinition | undefined;
  accountHome?(): Promise<string>;
  limits(key: UsageAccountKey): Promise<AccountLimitsReply>;
  history?(query: ReportQuery): Promise<ProviderHistory>;
};

const protocols: Record<string, string> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  openrouter: 'openai',
};
function profileService(profile: unknown) {
  if (!profile || typeof profile !== 'object') return null;
  const cfg = profile as { type?: unknown; baseUrl?: unknown; connections?: unknown; enabled?: boolean };
  if (cfg.enabled === false) return null;
  if (cfg.connections === undefined) return reportingProvider(cfg.baseUrl, cfg.type);
  if (!Array.isArray(cfg.connections) || !cfg.connections.length) return null;
  const connections = cfg.connections.map((c) =>
    c && typeof c === 'object' ? reportingProvider(c.baseUrl ?? cfg.baseUrl, c.type ?? cfg.type) : null,
  );
  const first = connections[0];
  return first && connections.every((c) => c?.id === first.id) ? first : null;
}

export class DesktopProviderUsage {
  private readonly queries = new Map<string, { id: symbol; done: Promise<unknown> }>();
  private readonly limitReads = new Map<string, Promise<AccountLimitsReply>>();
  constructor(private readonly options: Options) {}

  private async groups(snapshot: ProviderAccountSnapshot) {
    const keys = snapshot.accounts.filter((account) => account.authKind === 'api_key');
    if (!keys.length) return [];
    const configured = await this.options.customProfiles?.();
    if (configured != null && (typeof configured !== 'object' || Array.isArray(configured)))
      throw new Error('Invalid provider settings.');
    const groups = new Map<string, { provider: UsageProvider; members: string[]; enabled: boolean }>();
    for (const account of keys) {
      const { providerId, executionBindingId: binding } = account;
      const custom = configured != null && Object.hasOwn(configured, binding);
      const definition = this.options.definition?.(binding) ?? providerById(binding);
      const profile = custom ? Reflect.get(configured as object, binding) : undefined;
      const target = custom
        ? profileService(profile)
        : providerId === binding
          ? reportingProvider(definition?.defaultApiBase, protocols[binding])
          : null;
      const id = target?.id ?? (custom ? 'custom/' + binding : providerId);
      const group = groups.get(id) ?? {
        provider: {
          id,
          name: target?.name ?? (custom ? binding : (definition?.label ?? providerId)),
          reporting: null,
        },
        members: [],
        enabled: false,
      };
      group.enabled ||= account.enabled;
      if (account.enabled && target) {
        group.provider.reporting = target.reporting;
        const endpoints =
          custom && Array.isArray(profile?.connections)
            ? profile.connections.map((c: { type?: string; baseUrl?: string }) => [
                c.type ?? profile.type,
                c.baseUrl ?? profile.baseUrl,
              ])
            : [
                [
                  custom ? profile.type : protocols[binding],
                  custom ? profile.baseUrl : definition?.defaultApiBase,
                ],
              ];
        group.members.push(
          JSON.stringify([binding, account.accountId, account.identityGeneration, target.id, endpoints]),
        );
      }
      groups.set(id, group);
    }
    return [...groups.values()].map(({ provider, members, enabled }) => ({
      provider: enabled ? provider : { ...provider, disabled: true },
      binding: provider.reporting
        ? createHash('sha256')
            .update(JSON.stringify([snapshot.storeScope, members.sort()]))
            .digest('hex')
        : null,
    }));
  }

  private accountLimits(key: UsageAccountKey): Promise<AccountLimitsReply> {
    if (!key || typeof key.id !== 'string' || !key.id || typeof key.scope !== 'string' || !key.scope
      || !Number.isSafeInteger(key.generation) || key.generation < 1) return Promise.reject(new Error('Invalid quota selection.'));
    const { id, scope, generation } = key;
    const identity = JSON.stringify([scope, id, generation]);
    const pending = this.limitReads.get(identity);
    if (pending) return pending;
    const result = this.options.limits({ id, scope, generation }).finally(() => this.limitReads.delete(identity));
    this.limitReads.set(identity, result);
    return result;
  }

  accountWeek(key: UsageAccountKey): Promise<AccountWeekResult> {
    return this.accountLimits(key).then((reply): AccountWeekResult => {
      if (!reply || typeof reply !== 'object') return null;
      if ('status' in reply) return reply.status === 'needs_auth' ? { status: 'needs_auth' } : null;
      const week = reply.week;
      if (!week || !Number.isFinite(week.usedPercent) || week.usedPercent < 0 || week.usedPercent > 100) return null;
      if (week.resetsAt !== null) {
        if (!Number.isFinite(week.resetsAt)) return null;
        if (week.resetsAt <= Date.now()) return { status: 'expired' };
      }
      return { usedPercent: week.usedPercent, resetsAt: week.resetsAt, ...(week.unit === 'credits' ? { unit: week.unit } : {}) };
    });
  }

  async usageAccounts(): Promise<Pick<UsageReport, 'accounts' | 'providers' | 'providersUnavailable'>> {
    const directory = await this.options.directory();
    const accountRows = directory.accounts
      .filter((a) => a.authKind === 'oauth')
      .map(async (account) => {
        const base = {
          id: account.accountId,
          provider:
            this.options.definition?.(account.providerId)?.label ??
            providerById(account.providerId)?.label ??
            account.providerId,
          name: account.displayName,
          week: null,
          month: null,
        };
        if (!account.enabled) return { ...base, state: 'disabled' as const };
        try {
          const limits = await this.accountLimits({ id: account.accountId, generation: account.identityGeneration, scope: directory.storeScope });
          return 'status' in limits ? { ...base, state: 'unavailable' as const } : { ...base, ...limits, state: 'ready' as const };
        } catch {
          return { ...base, state: 'unavailable' as const };
        }
      });
    const groups = await this.groups(directory).catch(() => null);
    if (!groups)
      return { accounts: await Promise.all(accountRows), providers: [], providersUnavailable: true };
    const providerRows = groups.map(async ({ provider, binding }) => {
      if (binding && this.options.accountHome) {
        try {
          const file = join(await this.options.accountHome(), 'usage', provider.id + '.json');
          const cached = JSON.parse(await readFile(file, 'utf8'));
          if (
            cached.binding === binding &&
            cached.history?.state === 'available' &&
            Array.isArray(cached.history.days)
          )
            provider.history = cached.history;
        } catch {
          /* This account has no readable report. */
        }
      }
      return binding ? { ...provider, binding } : provider;
    });
    const [accounts, providers] = await Promise.all([Promise.all(accountRows), Promise.all(providerRows)]);
    return { accounts, providers };
  }

  queryUsage(query: ReportQuery): Promise<ProviderHistory> {
    if (
      !query ||
      typeof query.provider !== 'string' ||
      typeof query.managementCredential !== 'string' ||
      query.managementCredential.length > 8192
    )
      return Promise.reject(new Error('Invalid reporting query.'));
    const { expectedBinding, ...request } = query;
    const provider = request.provider,
      id = Symbol();
    const previous = this.queries.get(provider)?.done ?? Promise.resolve();
    const current = () => {
      if (this.queries.get(provider)?.id !== id) throw new Error('Usage query superseded.');
    };
    const done = previous
      .catch(() => undefined)
      .then(async () => {
        current();
        const bindingForProvider = async () =>
          (await this.groups(await this.options.directory())).find((g) => g.provider.id === provider)
            ?.binding;
        const binding = await bindingForProvider();
        if (!binding || !this.options.history) throw new Error('Provider reporting unavailable.');
        if (expectedBinding !== undefined && binding !== expectedBinding)
          throw new Error('Provider account changed.');
        current();
        const history = await this.options.history(request);
        if (binding !== (await bindingForProvider())) throw new Error('Provider account changed.');
        current();
        if (history.state === 'available' && this.options.accountHome) {
          const directory = join(await this.options.accountHome(), 'usage');
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const temporary = join(directory, randomUUID() + '.tmp');
          try {
            await writeFile(temporary, JSON.stringify({ binding, history }), { mode: 0o600, flag: 'wx' });
            current();
            await rename(temporary, join(directory, provider + '.json'));
          } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
          }
        }
        current();
        return history;
      })
      .finally(() => {
        if (this.queries.get(provider)?.id === id) this.queries.delete(provider);
      });
    this.queries.set(provider, { id, done });
    return done;
  }
}
