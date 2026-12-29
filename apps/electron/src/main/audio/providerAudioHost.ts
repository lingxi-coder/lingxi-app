import { parseAudioUsageContext } from '../../shared/audioUsage.js';
import { type AudioAccountIssue, AUDIO_ACCOUNT_CHECK_MS, audioAccountIssue, audioAccountMessages } from '../../shared/audioAccountIssue.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolveServerBin } from '../bridgeDiscovery.js';
import { builtinAccountGroup, type ProviderAccountSnapshot } from '../../shared/providerAccounts.js';
import type { CredentialSelection, ProviderAccountLaunch } from '../provider-accounts.js';
import { buildBridgeEnvironment, buildCredentialEnvelope } from '../host-utils.js';
import type { AudioCloudBinding, AudioConfigurationV4, AudioProviderCapability } from '../../shared/generatedAudioConfiguration.js';
import type { NativeAudioSnapshot } from '../../shared/nativeAudio.js';
import type { AudioOperationResultDto } from '@lingxi/bridge-client';
import { MAX_AUDIO_PAYLOAD_BYTES, isSendableAudioBase64, isSendableAudioText } from '../../shared/audioResponse.js';

export interface ProviderAudioSession { sessionId: string; profileId: string; accountScope?: string }
interface ProviderAudioCapabilityResponse {
  supported: boolean;
  readiness: 'ready' | 'needs_configuration' | 'unavailable' | 'unsupported';
  reason?: string;
  accountIssue?: string;
  accountScope?: string;
  profileId?: string;
  providerId?: string;
  credentialId?: string;
  modelId?: string | null;
  maxDurationSeconds?: number | null;
  models: Array<{ id: string | null; label?: string; requiredInteraction?: 'interruptible' | 'turn_based'; voices: Array<{ id: string; label?: string }> }>;
  streaming: boolean;
  realtime: boolean;
  agentDuplex?: boolean;
}
interface ProviderAudioFailure { selectedAccountId?: unknown; error: { kind: string; message: string; reasonCode?: string; accounts?: Array<{ reasonCode?: string }> } }
function dispatchedAccountPrefix(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(value)?.[1]?.toLowerCase();
}

interface CapabilityFlight {
  controller: AbortController;
  result: Promise<unknown>;
  subscribers: number;
}

type Kind = 'recognition' | 'speech' | 'realtime';
export type AudioPreview = Pick<NativeAudioSnapshot, 'providerCapabilities' | 'providerCatalog' | 'sessionContext' | 'realtimeReadiness' | 'providerIssues' | 'quotaScopes'>;
type PreviewOptions = {
  signal?: AbortSignal;
  /** Publish the remaining operations after the first actionable result. */
  onComplete?: (preview: AudioPreview) => void;
  /** Draft previews stream early issues to the requester, then resolve with every result. */
  onProgress?: (preview: AudioPreview) => void;
  settings?: boolean;
};

export interface ProviderAudioHostOptions {
  consent?: import('../desktopSafety.js').DesktopConsent;
  providerSettings?(): Promise<unknown>;
  isPackaged: boolean;
  resourcesPath: string;
  cwd(): string;
  session(): ProviderAudioSession | undefined;
  realtimeSupported?(): boolean;
  resolveProviderAccounts: (signal?: AbortSignal, check?: CredentialSelection) => Promise<ProviderAccountLaunch | undefined>;
  spawnProcess?: typeof spawn;
}

// A session pin wins over any other account, including a healthy sibling.
// Without a pin, restrict the directory to the profile's actual provider group.
// Rust still owns selection, billing policy and model capability checks.
function checkAudioQuota(snapshot: ProviderAccountSnapshot, request: Record<string, unknown>,
  blockedAccount?: (scope: string) => void): ReadonlySet<string> | undefined {
  const cloud = request['cloud'] as AudioCloudBinding;
  const session = request['session'] as ProviderAudioSession | undefined;
  const profile = cloud.binding === 'follow_session' ? session?.profileId : cloud.profileId;
  if (!profile) return;
  const enabled = snapshot.accounts.filter(account => account.enabled);
  let candidates;
  if (cloud.binding === 'follow_session' && session?.accountScope?.startsWith('{')) {
    let scope;
    try { scope = JSON.parse(session.accountScope); } catch { return new Set(); }
    if (scope?.store_scope !== snapshot.storeScope) return new Set();
    candidates = enabled.filter(a => a.accountId === scope.account_id && a.identityGeneration === scope.identity_generation
      && a.credentialRef.storeScope === scope.store_scope);
  } else if (profile.startsWith('account.')) {
    candidates = enabled.filter(a => profile === `account.${a.accountId}` &&
      a.credentialRef.storeScope === snapshot.storeScope);
    if (!candidates.length) throw new Error(audioAccountMessages.accounts_unavailable);
  } else {
    const provider = snapshot.accounts.find(a => a.executionBindingId === profile)?.providerId ?? builtinAccountGroup(profile);
    const group = enabled.filter(a => a.providerId === provider);
    if (!group.length) return; // An unknown custom group needs the authoritative resolver.
    candidates = group.filter(a => request['kind'] === 'realtime'
      ? a.executionBindingId === profile
      : a.executionBindingId !== 'openai-chatgpt');
  }
  const now = Date.now();
  const health = new Map(snapshot.health.map(row => [row.accountId, row]));
  const usable = candidates.filter(account => {
    const row = health.get(account.accountId);
    return !row || row.identityGeneration !== account.identityGeneration || row.status !== 'quota_exhausted'
      || (row.cooldownUntilMs != null && row.cooldownUntilMs <= now);
  });
  if (candidates.length && !usable.length) {
    // Attribute only an unambiguous rejection. A whole exhausted pool does
    // not imply a particular sibling was the recipient.
    if (candidates.length === 1) {
      const account = candidates[0];
      blockedAccount?.(JSON.stringify({ store_scope: account.credentialRef.storeScope,
        account_id: account.accountId, identity_generation: account.identityGeneration }));
    }
    throw new Error(audioAccountMessages.quota_exhausted);
  }
  return new Set(usable.map(account => account.accountId));
}

function failed(message: string, kind: 'unsupported' | 'unavailable' | 'invalid_request' | 'cancelled' | 'native_failure' | 'timeout' = 'unavailable'): AudioOperationResultDto {
  return { type: 'failed', error: { kind, message } };
}
function failure(value: unknown): value is ProviderAudioFailure {
  return !!value && typeof value === 'object' && 'error' in value;
}
function providerIssue({ error }: ProviderAudioFailure): AudioAccountIssue | undefined {
  if (!error || typeof error !== 'object') return 'service_error';
  const issue = audioAccountIssue(error.reasonCode) ?? audioAccountIssue(error.kind);
  if (issue) return issue;
  if (error.kind === 'all_accounts_unavailable') {
    const reasons = new Set(Array.isArray(error.accounts) ? error.accounts.map(account => audioAccountIssue(account?.reasonCode)) : []);
    const reason = reasons.size === 1 ? [...reasons][0] : undefined;
    return reason ?? 'accounts_unavailable';
  }
  if (error.kind === 'timeout') return 'request_timeout';
  // Older hosts emit these specific service failures without a reasonCode.
  // Other configuration and validation errors can concern the model or voice.
  if (error.kind === 'needs_configuration' && error.message === 'the selected audio account requires authentication') return 'needs_auth';
  if (error.kind === 'invalid_request' && error.message === 'the audio account binding is no longer valid') return 'accounts_unavailable';
  return audioAccountIssue(error.message);
}
function providerErrorMessage(value: ProviderAudioFailure): string {
  const issue = providerIssue(value);
  return issue ? audioAccountMessages[issue] : value.error.message;
}
function parseCapability(value: unknown): ProviderAudioCapabilityResponse {
  if (failure(value)) {
    const issue = providerIssue(value);
    if (!issue && value.error?.kind === 'unsupported') {
      return { supported: false, readiness: 'unsupported', models: [], realtime: false, streaming: false };
    }
    throw new Error(audioAccountMessages[issue ?? 'service_error']);
  }
  if (!value || typeof value !== 'object') throw new Error(audioAccountMessages.service_error);
  const item = value as ProviderAudioCapabilityResponse;
  if (typeof item.supported !== 'boolean' || !['ready', 'needs_configuration', 'unavailable', 'unsupported'].includes(item.readiness)
    || !Array.isArray(item.models) || item.models.length > 512 || item.models.some((model) => !model || (model.id !== null && (typeof model.id !== 'string' || model.id.length > 256)) || !Array.isArray(model.voices) || model.voices.length > 512 || model.voices.some((voice) => !voice || typeof voice.id !== 'string' || voice.id.length > 512))
    || (item.profileId !== undefined && typeof item.profileId !== 'string') || (item.providerId !== undefined && typeof item.providerId !== 'string')) throw new Error(audioAccountMessages.service_error);
  if (item.maxDurationSeconds != null && (!Number.isSafeInteger(item.maxDurationSeconds) || item.maxDurationSeconds < 1)) {
    throw new Error(audioAccountMessages.service_error);
  }
  return item;
}

/** Credentials, configuration loading, transport, and model admission stay in the Rust host. */
export class ProviderAudioHost {
  private readonly probes = new Map<string, CapabilityFlight>();
  constructor(private readonly options: ProviderAudioHostOptions) {}

  private async loadAccounts(signal?: AbortSignal, check?: CredentialSelection): Promise<ProviderAccountLaunch | undefined> {
    // An OS credential prompt can outlive both a deadline and an explicit stop.
    // Release this caller immediately and discard any late credentials.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), AUDIO_ACCOUNT_CHECK_MS);
    const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error(signal?.aborted ? 'Audio operation cancelled' : audioAccountMessages.check_timeout));
      combined.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([cancelled, this.options.resolveProviderAccounts(combined, check)]);
    } finally {
      clearTimeout(timer);
      combined.removeEventListener('abort', abort);
    }
  }

  private async run(kind: string, request: Record<string, unknown> | Record<string, unknown>[], options: {
    revision?: number; payload?: Record<string, unknown>; signal?: AbortSignal; onDispatch?: () => void; selectPreview?: CredentialSelection;
  } = {}): Promise<unknown> {
    const { payload = {}, signal, onDispatch, selectPreview } = options;
    if (signal?.aborted) return Promise.reject(new Error('Audio operation cancelled'));
    const media = { ...(payload['text'] === undefined ? {} : { text: payload['text'] }), ...(payload['audioBase64'] === undefined ? {} : { audioBase64: payload['audioBase64'] }), ...(payload['mimeType'] === undefined ? {} : { mimeType: payload['mimeType'] }) };
    const checkOwner = !Array.isArray(request) && kind !== 'capabilities' ? this.options.consent?.captureOwner() : undefined;
    const accounts = await this.loadAccounts(signal, Array.isArray(request) ? selectPreview : snapshot => checkAudioQuota(snapshot, request));
    if (signal?.aborted) throw new Error('Audio operation cancelled');
    if (!accounts) throw new Error('Provider account storage is unavailable.');
    if (this.options.consent && !Array.isArray(request) && kind !== 'capabilities') {
      const cloud = request['cloud'] as AudioCloudBinding;
      const session = request['session'] as ProviderAudioSession | undefined;
      const route = { service: 'Audio' as const, directory: accounts.providerAccounts,
        model: (cloud.binding === 'follow_session' ? session?.profileId : cloud.profileId) ?? undefined,
        settings: await this.options.providerSettings?.() };
      checkOwner?.();
      await this.options.consent.request(route);
      checkOwner?.();
      signal?.throwIfAborted();
      this.options.consent.assert(route);
    }
    const credentials = buildCredentialEnvelope(accounts);
    const cwd = this.options.cwd();
    const send = (owner?: AbortSignal) => {
      const input = JSON.stringify({ profilesJson: null, kind, request, ...media, expectedVoice: payload['expectedVoice'], credentials: JSON.parse(credentials) });
      return this.dispatch(input, cwd, owner, onDispatch);
    };
    // Paid operations are never joined or replayed. Re-resolve credentials first,
    // then share only overlapping probes with the same authority and revision.
    if (kind !== 'preview_batch' && kind !== 'capabilities') return send(signal);
    const query = (Array.isArray(request) ? request : [request]).map(({ operationId: _id, ...item }) => item);
    const authority = createHash('sha256').update(credentials).digest('hex');
    const key = JSON.stringify([cwd, authority, options.revision, kind, query]);
    let flight = this.probes.get(key);
    if (!flight) {
      const controller = new AbortController();
      const result = send(controller.signal);
      flight = { result, controller, subscribers: 0 };
      this.probes.set(key, flight);
      const remove = () => { if (this.probes.get(key) === flight) this.probes.delete(key); };
      void result.then(remove, remove);
    }
    flight.subscribers++;
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error('Audio operation cancelled'));
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
    });
    try {
      return structuredClone(await Promise.race([flight.result, cancelled]));
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (--flight.subscribers === 0 && this.probes.get(key) === flight) {
        this.probes.delete(key);
        flight.controller.abort();
      }
    }
  }

  private dispatch(input: string, cwd: string, signal?: AbortSignal, onDispatch?: () => void): Promise<unknown> {
    if (Buffer.byteLength(input) > 2 * MAX_AUDIO_PAYLOAD_BYTES) return Promise.reject(new Error('Audio request exceeds the host payload limit'));
    const binary = resolveServerBin({ isPackaged: this.options.isPackaged, resourcesPath: this.options.resourcesPath });
    return new Promise((resolve, reject) => {
      const child = (this.options.spawnProcess ?? spawn)(binary, ['--audio-service-json'], {
        cwd, env: buildBridgeEnvironment(process.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      let settled = false;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => { finish(new Error('Audio operation cancelled')); child.kill(); };
      const timer = setTimeout(() => { finish(new Error(audioAccountMessages.request_timeout)); child.kill(); }, 120_000);
      signal?.addEventListener('abort', abort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 2 * MAX_AUDIO_PAYLOAD_BYTES) { finish(new Error('Provider audio response exceeds the host payload limit')); child.kill(); return; }
        chunks.push(chunk);
      });
      // Drain stderr without exposing credential-bearing provider diagnostics.
      child.stderr.on('data', () => undefined);
      child.once('error', (error) => finish(error));
      child.stdin.once('error', (error) => finish(error));
      child.once('close', (code) => {
        if (settled) return;
        if (code !== 0) { finish(new Error('Provider audio host could not complete the operation')); return; }
        try { finish(undefined, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { finish(new Error('Provider audio host returned invalid JSON')); }
      });
      if (signal?.aborted) { abort(); return; }
      // Once the media request can reach the bridge, cancellation needs confirmation.
      onDispatch?.();
      child.stdin.end(input);
    });
  }

  private request(kind: Kind, cloud: AudioCloudBinding, session: ProviderAudioSession | undefined) {
    return { operationId: randomUUID(), kind, cloud: { ...cloud }, ...(session ? { session: { ...session } } : {}), timeoutMs: 120_000, maxPayloadBytes: MAX_AUDIO_PAYLOAD_BYTES };
  }

  private probeRequest(kind: 'recognition' | 'speech', configuration: AudioConfigurationV4, session: ProviderAudioSession | undefined) {
    const preference = configuration[kind];
    const cloud = preference.source === 'automatic'
      ? { binding: 'follow_session', profileId: null, modelId: null } : preference.cloud;
    if (cloud.binding === 'follow_session' && !session?.profileId) return undefined;
    return { ...this.request(kind, cloud, session), language: configuration.language, ...(kind === 'speech' ? { rate: configuration.rate } : {}) };
  }

  async probeOperation(kind: 'recognition' | 'speech', configuration: AudioConfigurationV4, session: ProviderAudioSession | undefined, signal?: AbortSignal, revision?: number) {
    const request = this.probeRequest(kind, configuration, session);
    if (!request) return undefined;
    const response = await this.run('capabilities', request, { signal, revision });
    return this.readProbe(kind, request.cloud, session, response);
  }

  private readProbe(kind: 'recognition' | 'speech', cloud: AudioCloudBinding, session: ProviderAudioSession | undefined, response: unknown) {
    const result = parseCapability(response);
    // A settings snapshot outlives the cooldown. Check account health on
    // each actual attempt, so Retry can succeed without a settings edit.
    const issue = audioAccountIssue(result.accountIssue);
    const profileId = result.profileId ?? (cloud.binding === 'explicit_profile' ? cloud.profileId : session?.profileId);
    if (!profileId) return undefined;
    const capability: AudioProviderCapability = {
      profileId, providerId: result.providerId ?? profileId, kind, supported: result.supported,
      readiness: issue ? 'unreachable' : result.readiness === 'ready' ? 'ready' : result.readiness === 'unavailable' ? 'unreachable' : result.readiness === 'unsupported' ? 'unsupported' : 'configurationRequired',
      defaultModelId: result.modelId ?? null, modelIds: result.models.map((entry) => entry.id),
    };
    return { capability, models: result.models, maxDurationSeconds: result.maxDurationSeconds ?? undefined, reason: issue ? audioAccountMessages[issue] : result.reason };
  }

  private realtimeRequest(config: AudioConfigurationV4, session: ProviderAudioSession) {
    const { cloud, interaction, voice } = config.conversation;
    return { ...this.request('realtime', cloud, session), interaction, language: config.language,
      rate: config.rate, ...(voice ? { voice: voice.id } : {}) };
  }

  private readRealtime(response: unknown): NonNullable<NativeAudioSnapshot['realtimeReadiness']> {
    const result = parseCapability(response);
    const issue = audioAccountIssue(result.accountIssue);
    return {
      supported: result.supported, ready: !issue && result.readiness === 'ready',
      agentDuplex: !issue && result.agentDuplex === true,
      reason: issue ? audioAccountMessages[issue] : result.reason, profileId: result.profileId, providerId: result.providerId,
      ...(typeof result.accountScope === 'string' && result.accountScope ? { accountScope: result.accountScope } : {}),
      defaultModelId: result.modelId ?? undefined, modelIds: result.models.map(entry => entry.id), models: result.models,
    };
  }

  async checkRealtime(config: AudioConfigurationV4, session: ProviderAudioSession, signal: AbortSignal) {
    if (!this.options.realtimeSupported?.()) return undefined;
    const request = this.realtimeRequest(config, session);
    return this.readRealtime(await this.run('capabilities', request, { signal }));
  }

  async capabilities(configuration: AudioConfigurationV4, session = this.options.session(), input: PreviewOptions | AbortSignal = {}, revision?: number): Promise<AudioPreview> {
    const options = 'aborted' in input ? { signal: input } as PreviewOptions : input;
    type Request = ReturnType<ProviderAudioHost['request']>;
    const realtime = !!session && !!this.options.realtimeSupported?.();
    const live = configuration.conversation.mode === 'realtime';
    const groups = new Map<string, Request[]>();
    const groupKey = ({ cloud }: Request) => cloud.binding === 'follow_session'
      ? 'session' : 'profile:' + (cloud.profileId ?? '');
    const add = (request: Request) => {
      const follow = request.cloud.binding === 'follow_session';
      const profile = follow ? session?.profileId : request.cloud.profileId;
      const pinned = follow && session?.accountScope && session.accountScope !== 'unbound';
      // A provider group can mean OAuth for live audio and an API key for
      // dictation. Only an exact identity can share the live credential wait.
      const independent = live && request.kind === 'realtime' && !pinned && !profile?.startsWith('account.');
      const key = independent ? 'realtime' : groupKey(request);
      const group = groups.get(key) ?? [];
      group.push(request);
      groups.set(key, group);
    };
    const realtimeRequest = session && realtime ? this.realtimeRequest(configuration, session) : undefined;
    for (const kind of ['recognition', 'speech'] as const) {
      const preference = configuration[kind];
      const cloud = preference.source === 'provider' || (preference.source === 'automatic' &&
        (kind === 'recognition' || !configuration.speech.voice || configuration.speech.voice.source === 'provider'));
      if (!cloud) continue;
      const request = this.probeRequest(kind, configuration, session);
      if (!request) continue;
      // Chat dictation can use a different account from a live conversation.
      // An inactive speech preset must not pull its key into a live preflight.
      if (live && !options.settings && (kind === 'speech' ||
        (!options.onComplete && (!realtimeRequest || groupKey(request) !== groupKey(realtimeRequest))))) continue;
      add(request);
    }
    if (realtimeRequest && (live || (!options.onComplete && !options.settings && groups.has(groupKey(realtimeRequest))))) add(realtimeRequest);

    const capabilities: AudioProviderCapability[] = [];
    const catalog: NonNullable<AudioPreview['providerCatalog']> = [];
    const issues: NonNullable<AudioPreview['providerIssues']> = {};
    const quotaScopes: NonNullable<AudioPreview['quotaScopes']> = {};
    let readiness: NonNullable<AudioPreview['realtimeReadiness']> = realtime
      ? { supported: true, ready: false, reason: '实时音频服务无法连接，请检查 profile 与凭据。' }
      : { supported: false, ready: false, reason: '实时会话需要当前 Agent 的已验证历史、工具与权限契约。' };
    const snapshot = (): AudioPreview => ({
      providerCapabilities: [...capabilities], providerCatalog: [...catalog], providerIssues: { ...issues }, quotaScopes: { ...quotaScopes },
      ...(session ? { sessionContext: session } : {}), realtimeReadiness: readiness,
    });
    const report = (kind: Kind, issue: AudioAccountIssue) => {
      if (kind === 'realtime') readiness = { supported: true, ready: false, reason: audioAccountMessages[issue] };
      else issues[kind] = issue;
    };
    let release!: (value: AudioPreview) => void;
    const foreground = new Promise<AudioPreview>(resolve => { release = resolve; });
    let published = false;
    let releaseHandle: NodeJS.Immediate | undefined;
    const complete = Promise.all([...groups.values()].map(async requests => {
      // A shared credential lookup is safe only within the same binding. The
      // registry calls this selector again after projecting current key status.
      const blocked = new Map<Kind, AudioAccountIssue>();
      const select: CredentialSelection = directory => {
        const ids = new Set<string>();
        let unrestricted = false;
        blocked.clear();
        for (const request of requests) {
          try {
            delete quotaScopes[request.kind];
            const eligible = checkAudioQuota(directory, request, scope => { quotaScopes[request.kind] = scope; });
            if (!eligible) unrestricted = true;
            else for (const id of eligible) ids.add(id);
          } catch (error) {
            const issue = audioAccountIssue(error instanceof Error ? error.message : undefined);
            if (!issue) throw error;
            blocked.set(request.kind, issue);
          }
        }
        if (blocked.size === requests.length) throw new Error(audioAccountMessages[blocked.get(requests[0].kind)!]);
        return unrestricted ? undefined : ids;
      };
      let results: unknown;
      let failed: AudioAccountIssue | undefined;
      try {
        results = await this.run('preview_batch', requests, { selectPreview: select, signal: options.signal, revision });
      } catch (error) {
        failed = audioAccountIssue(error instanceof Error ? error.message : undefined) ?? 'service_error';
      }
      if (options.signal?.aborted) throw new Error('Audio operation cancelled');
      requests.forEach(({ kind, cloud }, index) => {
        const issue = blocked.get(kind) ?? failed;
        if (issue) return report(kind, issue);
        if (!Array.isArray(results) || results.length !== requests.length) return report(kind, 'service_error');
        try {
          if (kind === 'realtime') {
            readiness = this.readRealtime(results[index]);
            return;
          }
          const probe = this.readProbe(kind, cloud, session, results[index]);
          if (!probe) return;
          const reason = audioAccountIssue(probe.reason);
          if (reason) report(kind, reason);
          catalog.push({ profileId: probe.capability.profileId, kind, models: probe.models });
          capabilities.push(probe.capability);
        } catch (error) {
          report(kind, audioAccountIssue(error instanceof Error ? error.message : undefined) ?? 'service_error');
        }
      });
      // The composer still offers dictation while conversation mode is live.
      // Either operation can finish first. Never make a known quota error
      // wait for the other operation's credentials.
      const urgent = requests.some(({ kind }) => kind === 'realtime'
        ? live : issues[kind] === 'quota_exhausted');
      if (groups.size > 1 && urgent && !releaseHandle && (!published || options.onProgress)) {
        // Coalesce siblings that resolved in this turn only. Never wait for a
        // keychain prompt or network timeout to show the foreground result.
        releaseHandle = setImmediate(() => {
          releaseHandle = undefined;
          if (options.signal?.aborted) return;
          published = true;
          if (options.onProgress) options.onProgress(snapshot());
          else release(snapshot());
        });
      }
    })).then(() => {
      if (releaseHandle) clearImmediate(releaseHandle);
      const result = snapshot();
      if (published && !options.signal?.aborted) options.onComplete?.(result);
      return result;
    });
    return options.onProgress ? complete : Promise.race([complete, foreground]);
  }

  async execute(kind: 'recognition' | 'speech', configuration: AudioConfigurationV4, payload: { onAccountPrefix?: (prefix: string) => void; text?: string; audioBase64?: string; mimeType?: string; language?: string; rate?: number; voice?: string; maxPayloadBytes?: number; timeoutMs?: number; onDispatch?: () => void; onUsage?: (usage: unknown, route: { profileId: string; providerId: string; modelId: string | null; accountScope?: string }) => void; onResolvedRoute?: (route: { profileId: string; providerId: string; modelId: string | null; voiceId?: string }) => void }, session: ProviderAudioSession | undefined, signal: AbortSignal): Promise<AudioOperationResultDto> {
    try {
      const preference = kind === 'recognition' ? configuration.recognition : configuration.speech;
      // An inactive manual account can remain in saved Automatic settings.
      const cloud = preference.source === 'automatic' && preference.cloud.binding !== 'follow_session'
        ? { binding: 'follow_session', profileId: null, modelId: null } : preference.cloud;
      const request = { ...this.request(kind, cloud, session), language: payload.language ?? configuration.language, ...(kind === 'speech' ? { rate: payload.rate ?? configuration.rate } : {}), ...(payload.maxPayloadBytes === undefined ? {} : { maxPayloadBytes: payload.maxPayloadBytes }), ...(payload.timeoutMs === undefined ? {} : { timeoutMs: payload.timeoutMs }) };
      const voice = kind === 'speech' ? configuration.speech.voice : null;
      if (voice && voice.source !== 'provider') return failed('The selected voice is not a provider voice', 'invalid_request');
      const expectedVoice = voice ? { profileId: voice.profileId, modelId: voice.modelId ?? null } : undefined;
      // The bridge rechecks account health, capability and voice binding with the
      // same credential snapshot used for dispatch. No second account lookup.
      const result = await this.run(kind === 'recognition' ? 'transcribe' : 'synthesize',
        { ...request, ...(voice ? { voice: voice.id } : {}) },
        { payload: { ...payload, expectedVoice }, signal, onDispatch: payload.onDispatch });
      if (signal.aborted) return failed('Audio operation cancelled', 'cancelled');
      if (failure(result)) {
        const prefix = dispatchedAccountPrefix(result.selectedAccountId);
        if (prefix) payload.onAccountPrefix?.(prefix);
        const kind = result.error.kind;
        if (kind === 'timeout') return failed(audioAccountMessages.request_timeout, 'timeout');
        return failed(providerErrorMessage(result), kind === 'unsupported' || kind === 'invalid_request' ? kind : 'unavailable');
      }
      if (!result || typeof result !== 'object') return failed('Invalid provider audio result', 'native_failure');
      const usageContext = parseAudioUsageContext((result as { usageContext?: unknown }).usageContext);
      if (usageContext?.profileId.startsWith('account.')) {
        const prefix = dispatchedAccountPrefix(usageContext.profileId.slice('account.'.length));
        if (prefix) payload.onAccountPrefix?.(prefix);
      }
      const profileId = cloud.binding === 'explicit_profile' ? cloud.profileId : session?.profileId;
      const actualRoute = usageContext ?? (profileId ? { profileId, providerId: profileId, modelId: cloud.modelId } : undefined);
      if (kind === 'recognition') {
        const transcript = result as { text: unknown; language?: string };
        if (!isSendableAudioText(transcript.text, MAX_AUDIO_PAYLOAD_BYTES)) return failed('Provider audio returned an invalid transcript', 'native_failure');
        if (actualRoute) payload.onResolvedRoute?.(actualRoute);
        if (usageContext) payload.onUsage?.((result as { usage?: unknown }).usage, usageContext);
        return { type: 'transcript', text: transcript.text as string, ...(transcript.language ? { language: transcript.language } : {}) };
      }
      const synthesized = result as { pcmBase64: unknown; sampleRateHz: unknown };
      if (!isSendableAudioBase64(synthesized.pcmBase64) || typeof synthesized.sampleRateHz !== 'number' || !Number.isInteger(synthesized.sampleRateHz) || synthesized.sampleRateHz < 8_000 || synthesized.sampleRateHz > 768_000) return failed('Provider audio returned invalid PCM', 'native_failure');
      if (actualRoute) payload.onResolvedRoute?.({ ...actualRoute, ...(voice ? { voiceId: voice.id } : {}) });
      if (usageContext) payload.onUsage?.((result as { usage?: unknown }).usage, usageContext);
      return { type: 'synthesized', pcm_base64: synthesized.pcmBase64 as string, sample_rate_hz: synthesized.sampleRateHz };
    } catch (error) {
      if (signal.aborted) return failed('Audio operation cancelled', 'cancelled');
      const issue = audioAccountIssue(error instanceof Error ? error.message : undefined) ?? 'service_error';
      return failed(audioAccountMessages[issue], issue === 'check_timeout' || issue === 'request_timeout' ? 'timeout' : 'unavailable');
    }
  }
}
