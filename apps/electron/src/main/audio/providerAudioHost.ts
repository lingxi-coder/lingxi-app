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
}
interface ProviderAudioFailure { error: { kind: string; message: string }; selectedAccountId?: unknown }

// A logical profile or a capability probe is not proof of which managed
// account actually dispatched. Never log the raw scope or a provider message.
function dispatchedAccountPrefix(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(value)?.[1]?.toLowerCase();
}
type Kind = 'recognition' | 'speech' | 'realtime';
const PROVIDER_TIMEOUT_MS = 120_000;

interface ProbeContext { cwd: string; authority: string; credentials: unknown }
interface CapabilityFlight {
  controller: AbortController;
  result: Promise<ProviderAudioCapabilityResponse>;
  subscribers: number;
}

// An OS credential prompt can outlive an abort. Detach just this waiter, even
// when another snapshot still needs the same capability subprocess.
async function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('Audio operation cancelled'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([pending, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

export interface ProviderAudioHostOptions {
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
function providerErrorMessage({ error }: ProviderAudioFailure): string {
  const issue = audioAccountIssue(error.reasonCode);
  if (issue) return audioAccountMessages[issue];
  if (error.kind === 'all_accounts_unavailable') {
    const reasons = new Set(error.accounts?.map(account => audioAccountIssue(account.reasonCode)));
    const reason = reasons.size === 1 ? [...reasons][0] : undefined;
    return audioAccountMessages[reason ?? 'accounts_unavailable'];
  }
  return error.message;
}
function parseCapability(value: unknown): ProviderAudioCapabilityResponse {
  if (!value || typeof value !== 'object' || failure(value)) throw new Error(failure(value) ? providerErrorMessage(value) : 'Invalid provider audio capabilities');
  const item = value as ProviderAudioCapabilityResponse;
  if (typeof item.supported !== 'boolean' || !['ready', 'needs_configuration', 'unavailable', 'unsupported'].includes(item.readiness)
    || !Array.isArray(item.models) || item.models.length > 512 || item.models.some((model) => (model.id !== null && (typeof model.id !== 'string' || model.id.length > 256)) || !Array.isArray(model.voices) || model.voices.length > 512 || model.voices.some((voice) => !voice || typeof voice.id !== 'string' || voice.id.length > 512))
    || (item.profileId !== undefined && typeof item.profileId !== 'string') || (item.providerId !== undefined && typeof item.providerId !== 'string')) throw new Error('Invalid provider audio capabilities');
  if (item.maxDurationSeconds != null && (!Number.isSafeInteger(item.maxDurationSeconds) || item.maxDurationSeconds < 1)) {
    throw new Error('Invalid provider audio duration');
  }
  return item;
}

/** Credentials, configuration loading, transport, and model admission stay in the Rust host. */
export class ProviderAudioHost {
  private readonly probes = new Map<string, CapabilityFlight>();

  constructor(private readonly options: ProviderAudioHostOptions) {}

  private async loadAccounts(signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new Error('Audio operation cancelled');
    const accounts = await waitFor(this.options.resolveProviderAccounts(signal), signal);
    if (signal.aborted) throw new Error('Audio operation cancelled');
    if (!accounts) throw new Error('Provider account storage is unavailable.');
    return buildCredentialEnvelope(accounts);
  }

  private async probeContext(signal: AbortSignal): Promise<ProbeContext> {
    const cwd = this.options.cwd();
    const envelope = await this.loadAccounts(signal);
    // Resolve authority before joining a flight. A credential rotation may not
    // change the directory revision. Never put the envelope itself in a key.
    const authority = createHash('sha256').update(envelope).digest('hex');
    return { cwd, authority, credentials: JSON.parse(envelope) };
  }

  private async run(kind: string, request: Record<string, unknown>, payload: Record<string, unknown>, signal: AbortSignal, context?: ProbeContext): Promise<unknown> {
    // Paid execution and explicit admission each resolve their own authority.
    const credentials = context?.credentials ?? JSON.parse(await this.loadAccounts(signal));
    if (signal.aborted) throw new Error('Audio operation cancelled');
    const media = { ...(payload['text'] === undefined ? {} : { text: payload['text'] }), ...(payload['audioBase64'] === undefined ? {} : { audioBase64: payload['audioBase64'] }), ...(payload['mimeType'] === undefined ? {} : { mimeType: payload['mimeType'] }) };
    const input = JSON.stringify({ profilesJson: null, kind, request, ...media, credentials });
    if (Buffer.byteLength(input) > 2 * MAX_AUDIO_PAYLOAD_BYTES) return Promise.reject(new Error('Audio request exceeds the host payload limit'));
    const binary = resolveServerBin({ isPackaged: this.options.isPackaged, resourcesPath: this.options.resourcesPath });
    return new Promise((resolve, reject) => {
      const child = (this.options.spawnProcess ?? spawn)(binary, ['--audio-service-json'], {
        cwd: context?.cwd ?? this.options.cwd(), env: buildBridgeEnvironment(process.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      let settled = false;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => { finish(new Error('Audio operation cancelled')); child.kill(); };
      const timer = setTimeout(() => { finish(new Error('Provider audio request timed out')); child.kill(); }, PROVIDER_TIMEOUT_MS);
      signal.addEventListener('abort', abort, { once: true });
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
      if (signal.aborted) abort();
      else child.stdin.end(input);
    });
  }

  private request(kind: Kind, cloud: AudioCloudBinding, session: ProviderAudioSession | undefined) {
    return { operationId: randomUUID(), kind, cloud: { ...cloud }, ...(session ? { session: { ...session } } : {}), timeoutMs: PROVIDER_TIMEOUT_MS, maxPayloadBytes: MAX_AUDIO_PAYLOAD_BYTES };
  }

  private async probe(request: { operationId: string }, context: ProbeContext, signal: AbortSignal, revision?: number) {
    if (signal.aborted) throw new Error('Audio operation cancelled');
    const { operationId: _id, ...query } = request;
    const key = JSON.stringify([context.cwd, context.authority, revision, query]);
    let flight = this.probes.get(key);
    if (!flight) {
      const controller = new AbortController();
      const result = this.run('capabilities', request, {}, controller.signal, context).then(parseCapability);
      flight = { controller, result, subscribers: 0 };
      this.probes.set(key, flight);
      const remove = () => { if (this.probes.get(key) === flight) this.probes.delete(key); };
      void result.then(remove, remove);
    }
    flight.subscribers++;
    try {
      const result = await waitFor(flight.result, signal);
      return structuredClone(result);
    } finally {
      if (--flight.subscribers === 0 && this.probes.get(key) === flight) {
        this.probes.delete(key);
        flight.controller.abort();
      }
    }
  }

  private operationRequest(kind: 'recognition' | 'speech', configuration: AudioConfigurationV4, session: ProviderAudioSession | undefined) {
    const preference = configuration[kind];
    const cloud = preference.source === 'automatic'
      ? { binding: 'follow_session', profileId: null, modelId: null } : preference.cloud;
    if (cloud.binding === 'follow_session' && !session?.profileId) return undefined;
    return { ...this.request(kind, cloud, session), kind, language: configuration.language, ...(kind === 'speech' ? { rate: configuration.rate } : {}) };
  }

  private operationResult(request: NonNullable<ReturnType<ProviderAudioHost['operationRequest']>>, result: ProviderAudioCapabilityResponse) {
    const { cloud, session, kind } = request;
    const profileId = result.profileId ?? (cloud.binding === 'explicit_profile' ? cloud.profileId : session?.profileId);
    if (!profileId) return undefined;
    const capability: AudioProviderCapability = {
      profileId, providerId: result.providerId ?? profileId, kind, supported: result.supported,
      readiness: issue ? 'unreachable' : result.readiness === 'ready' ? 'ready' : result.readiness === 'unavailable' ? 'unreachable' : result.readiness === 'unsupported' ? 'unsupported' : 'configurationRequired',
      defaultModelId: result.modelId ?? null, modelIds: result.models.map((entry) => entry.id),
    };
    return { capability, models: result.models, maxDurationSeconds: result.maxDurationSeconds ?? undefined, reason: issue ? audioAccountMessages[issue] : result.reason };
  }

  async probeOperation(kind: 'recognition' | 'speech', configuration: AudioConfigurationV4, session: ProviderAudioSession | undefined, signal?: AbortSignal, revision?: number) {
    const request = this.operationRequest(kind, configuration, session);
    if (!request) return undefined;
    // NativeAudioManager already supplies the live operation's remaining budget.
    const deadline = signal ?? AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
    const context = await this.probeContext(deadline);
    return this.operationResult(request, await this.probe(request, context, deadline, revision));
  }

  async capabilities(configuration: AudioConfigurationV4, session = this.options.session(), signal?: AbortSignal, revision?: number): Promise<Pick<NativeAudioSnapshot, 'providerCapabilities' | 'providerCatalog' | 'sessionContext' | 'realtimeReadiness'>> {
    if (session) session = { ...session };
    const operations = (['recognition', 'speech'] as const).map(kind => this.operationRequest(kind, configuration, session));
    const realtime = session && this.options.realtimeSupported?.()
      ? { ...this.request('realtime', configuration.conversation.cloud, session), interaction: configuration.conversation.interaction, language: configuration.language, rate: configuration.rate, ...(configuration.conversation.voice ? { voice: configuration.conversation.voice.id } : {}) }
      : undefined;
    const requests = [...operations, realtime];
    // One budget includes account resolution and all (at most three) checks.
    // Only a pending check is lost at the deadline, independent of input order.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), PROVIDER_TIMEOUT_MS);
    const deadline = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    let results: (ProviderAudioCapabilityResponse | undefined)[] = [];
    try {
      if (requests.some(Boolean)) {
        const context = await this.probeContext(deadline).catch(() => undefined);
        if (context) {
          results = await Promise.all(requests.map(request =>
            request && this.probe(request, context, deadline, revision).catch(() => undefined)));
        }
      }
      if (signal?.aborted) throw new Error('Audio operation cancelled');
    } finally { clearTimeout(timer); }

    const providerCapabilities: AudioProviderCapability[] = [];
    const providerCatalog: NonNullable<NativeAudioSnapshot['providerCatalog']> = [];
    for (const [i, request] of operations.entries()) {
      const result = results[i];
      if (!request || !result) continue;
      const probe = this.operationResult(request, result);
      if (!probe) continue;
      providerCatalog.push({ profileId: probe.capability.profileId, kind: request.kind, models: probe.models });
      providerCapabilities.push(probe.capability);
    }
    let realtimeReadiness: NonNullable<NativeAudioSnapshot['realtimeReadiness']> = { supported: false, ready: false, reason: '实时会话需要当前 Agent 的已验证历史、工具与权限契约。' };
    if (realtime) {
      const result = results[operations.length];
      realtimeReadiness = result
        ? { supported: result.supported, ready: result.readiness === 'ready', reason: result.reason,
          ...(result.profileId ? { profileId: result.profileId } : {}), ...(result.providerId ? { providerId: result.providerId } : {}), ...(result.modelId ? { defaultModelId: result.modelId } : {}), modelIds: result.models.map((entry) => entry.id), models: result.models }
        : { supported: true, ready: false, reason: '实时音频服务无法连接，请检查 profile 与凭据。' };
    }
    return { providerCapabilities, providerCatalog, ...(session ? { sessionContext: session } : {}), realtimeReadiness };
  }

  async execute(kind: 'recognition' | 'speech', configuration: AudioConfigurationV4, payload: { onAccountPrefix?: (prefix: string) => void; text?: string; audioBase64?: string; mimeType?: string; language?: string; rate?: number; voice?: string; maxPayloadBytes?: number; timeoutMs?: number; onUsage?: (usage: unknown, route: { profileId: string; providerId: string; modelId: string | null; accountScope?: string }) => void; onResolvedRoute?: (route: { profileId: string; providerId: string; modelId: string | null; voiceId?: string }) => void }, session: ProviderAudioSession | undefined, signal: AbortSignal): Promise<AudioOperationResultDto> {
    try {
      const preference = kind === 'recognition' ? configuration.recognition : configuration.speech;
      // An inactive manual account can remain in saved Automatic settings.
      // Only use a model pinned by the manager on the current session route.
      const cloud = preference.source === 'automatic' && preference.cloud.binding !== 'follow_session'
        ? { binding: 'follow_session', profileId: null, modelId: null } : preference.cloud;
      const request = { ...this.request(kind, cloud, session), language: payload.language ?? configuration.language, ...(kind === 'speech' ? { rate: payload.rate ?? configuration.rate } : {}), ...(payload.maxPayloadBytes === undefined ? {} : { maxPayloadBytes: payload.maxPayloadBytes }), ...(payload.timeoutMs === undefined ? {} : { timeoutMs: payload.timeoutMs }) };
      const admission = parseCapability(await this.run('capabilities', request, {}, signal));
      if (!admission.supported) return failed(admission.reason ?? 'The selected profile does not support this audio operation', 'unsupported');
      if (admission.readiness !== 'ready') return failed(admission.reason ?? 'The audio provider is unavailable');
      const profileId = admission.profileId;
      const modelId = cloud.modelId ?? admission.modelId;
      if (!profileId) return failed(admission.reason ?? 'Choose a configured audio profile and model');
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
        return failed(result.error.message, result.error.kind === 'unsupported' ? 'unsupported' : 'unavailable');
      }
      if (!result || typeof result !== 'object') return failed('Invalid provider audio result', 'native_failure');
      const usageContext = parseAudioUsageContext((result as { usageContext?: unknown }).usageContext);
      if (usageContext?.profileId.startsWith('account.')) {
        const prefix = dispatchedAccountPrefix(usageContext.profileId.slice('account.'.length));
        if (prefix) payload.onAccountPrefix?.(prefix);
      }
      const actualRoute = usageContext ?? { profileId, providerId: admission.providerId ?? profileId, modelId: modelId ?? null };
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
