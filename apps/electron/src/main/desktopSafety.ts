import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { AccountService } from './account.js';
import type { ProviderAccountSnapshot } from '../shared/providerAccounts.js';
import { REPORT_KINDS, REPORT_REASONS, SAFETY_VERSION, safetyCopy, validReportDetails, type SafetyReport } from '../shared/desktopSafety.js';
import { nativeLocale } from '../shared/nativeLocale.js';

type Account = Pick<AccountService, 'snapshot' | 'sessionEpoch' | 'getIdToken'>;

function identity(account: Account): string | null {
  const state = account.snapshot();
  if (state.busy || state.storageLocked || state.sessionExpired) throw new Error('ACCOUNT_UNAVAILABLE');
  return state.user?.uid ?? null;
}

export async function submitSafetyReport(account: Account, expectedUid: unknown, input: unknown, checkSender: () => void, send = fetch) {
  try {
    const { reportId, kind, reason, details } = input as SafetyReport;
    if (typeof reportId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reportId)
      || !REPORT_KINDS.includes(kind) || !REPORT_REASONS.includes(reason)
      || !validReportDetails(details)) throw new Error();
    const epoch = account.sessionEpoch();
    if (identity(account) !== expectedUid) throw new Error();
    const guest = expectedUid === null;
    const token = guest ? undefined : await account.getIdToken();
    if (!guest && !token) throw new Error();
    const current = () => {
      checkSender();
      if (account.sessionEpoch() !== epoch || identity(account) !== expectedUid) throw new Error();
    };
    current();
    const result = await send('https://lingxios.net/v1/safety/reports', {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ reportId, kind, reason, details: details.trim(), ...(guest ? { anonymous: true } : {}) }),
    });
    if (result.status !== 200) throw new Error();
    const body = await result.json() as { ok?: boolean; reportId?: string };
    current();
    if (body.ok !== true || body.reportId !== reportId) throw new Error();
  } catch {
    // Do not send HTTP response bodies, account errors, credentials or report text into IPC logs.
    throw new Error('SAFETY_REPORT_FAILED');
  }
}

export interface AiRoute {
  service: 'Chat' | 'Bot' | 'Decision' | 'Audio';
  model?: string;
  endpoint?: string;
  settings?: unknown;
  directory?: ProviderAccountSnapshot;
  profiles?: readonly Record<string, unknown>[];
  remote?: { kind: 'Service' | 'Team'; scope: string; generation: number; conversationId: string; targets: string[]; operation?: string };
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const blocked = () => new Error(safetyCopy[nativeLocale()].blocked);

// Only identifiers and URL origins go to the native disclosure. Never display raw
// configuration, URL credentials/query strings, user paths, account IDs or API keys.
export function aiRecipients(route: AiRoute) {
  if (route.remote) {
    const { kind, scope, targets } = route.remote;
    const destination = [kind + ' · ' + scope, ...targets.map(id => 'Bot · ' + id)].join('\n');
    return { key: digest(['remote', route.remote]), description: safetyCopy[nativeLocale()].remote + '\n' + destination };
  }
  const names = new Set<string>();
  const add = (label: unknown) => {
    if (typeof label === 'string' && /^[a-z0-9][a-z0-9._:#-]{0,100}$/i.test(label) && !label.startsWith('account.')) names.add(label);
  };
  function endpoint(raw: unknown) {
    if (raw === undefined || raw === null || raw === '') return;
    if (typeof raw !== 'string') throw blocked();
    try {
      const url = new URL(raw);
      if (!['https:', 'http:'].includes(url.protocol)) throw blocked();
      names.add(url.origin);
    } catch { throw blocked(); }
  }
  endpoint(route.endpoint);
  if (route.model) add(route.model.split('/')[0]);
  const settings = record(route.settings);
  for (const [id, value] of Object.entries(record(settings.providers))) {
    const profile = record(value);
    if (profile.enabled === false) continue;
    add(id);
    endpoint(profile.baseUrl ?? profile.base_url);
    if (Array.isArray(profile.connections)) for (const connection of profile.connections) {
      if (record(connection).enabled !== false) endpoint(record(connection).baseUrl ?? record(connection).base_url);
    }
  }
  for (const profile of route.profiles ?? []) {
    add(profile.provider_id);
    endpoint(profile.base_url);
  }
  const directory = route.directory?.accounts.filter(account => account.enabled)
    .map(({ providerId, executionBindingId, accountId, identityGeneration }) => {
      add(providerId);
      return [providerId, executionBindingId, accountId, identityGeneration];
    });
  if (!names.size) throw blocked();
  const recipients = [...names].sort().join(', ');
  const key = digest([route.service, route.model, route.endpoint, settings.providers, settings.providerRegion,
    route.profiles, route.directory?.storeScope, directory, route.directory?.providerPolicies, recipients]);
  return { key, description: route.service + ' · ' + recipients };
}

interface Permissions { version: string; acceptedAt: number; grants: string[] }
export class DesktopConsent {
  private state?: Permissions;
  private generation = 0;
  private pending?: Promise<void>;
  constructor(private readonly file: string, private readonly account: () => Account | undefined,
    private readonly ask: (recipients: string) => Promise<boolean>) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (saved.version === SAFETY_VERSION && Number.isSafeInteger(saved.acceptedAt) && saved.acceptedAt > 0 &&
        Array.isArray(saved.grants) && saved.grants.length <= 512 &&
        saved.grants.every((key: unknown) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))) this.state = saved;
    } catch { /* Missing and invalid state require a new decision. */ }
  }
  private save(next: Permissions) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, this.file);
    this.state = next;
  }
  async acceptTerms(confirm: () => Promise<boolean>) {
    if (!this.state) {
      if (!await confirm()) return false;
      this.save({ version: SAFETY_VERSION, acceptedAt: Date.now(), grants: [] });
    }
    return true;
  }
  revoke() {
    this.generation++;
    if (!this.state) return;
    this.state.grants = [];
    this.save(this.state);
  }
  /** Fence asynchronous setup and each frame of a live audio stream without rehashing the directory. */
  captureOwner() {
    const generation = this.generation;
    const account = this.account();
    if (!account) throw blocked();
    const epoch = account.sessionEpoch();
    const uid = identity(account);
    return () => {
      if (generation !== this.generation || this.account() !== account || account.sessionEpoch() !== epoch || identity(account) !== uid) throw blocked();
    };
  }
  private scope(route: AiRoute) {
    const account = this.account();
    if (!account || !this.state) throw blocked();
    const { key, description } = aiRecipients(route);
    return { key: digest([SAFETY_VERSION, identity(account), key]), description, epoch: account.sessionEpoch() };
  }
  /** Preflight may await a native dialog. Recheck synchronously at dispatch after all other awaits. */
  async request(route: AiRoute) {
    const { key, description, epoch } = this.scope(route);
    if (this.state!.grants.includes(key)) return;
    if (this.pending) {
      await this.pending;
      this.assert(route);
      return;
    }
    const generation = this.generation;
    const confirm = async () => {
      if (!await this.ask(description)) throw blocked();
      const current = this.scope(route);
      if (generation !== this.generation || current.epoch !== epoch || current.key !== key) throw blocked();
      this.save({ ...this.state!, grants: [...this.state!.grants.slice(-511), key] });
    };
    this.pending = confirm().finally(() => { this.pending = undefined; });
    await this.pending;
  }
  assert(route: AiRoute) {
    const { key } = this.scope(route);
    if (!this.state!.grants.includes(key)) throw blocked();
  }
}
