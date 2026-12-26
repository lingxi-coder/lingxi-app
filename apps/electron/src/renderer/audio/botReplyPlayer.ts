import { botSpeechPreview, botVoiceProblem, type BotVoiceProblem } from './botVoiceStatus.js';
import { voiceSelection } from './voiceAccounts.js';
import type { ProviderAccountSnapshot } from '../../shared/providerAccounts.js';
import { botReplyFormat, resolveBotVoice, type BotInputKind, type BotVoice } from '../../shared/botVoice.js';
import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import type { NativeAudioSnapshot, NativeBotReplyLease } from '../../shared/nativeAudio.js';
import { resolveNativeAudioRoute } from '../../shared/nativeAudioRoute.js';
import type { UseBridge } from '../bridge/bridgeTypes.js';
import { audioFeatureGate } from './audioFeatureGate.js';
import { sanitizeSpeakableText } from './flow/segmenter.js';

type Tracked = NonNullable<ReturnType<UseBridge['sendTrackedPrompt']>>;
type Host = Pick<UseBridge, 'subscribeTrackedSpeech' | 'audioExecute' | 'audioCancel' | 'audioRequest'>;
export type BotSpeechEnvironment = { directory?: ProviderAccountSnapshot; global: AudioConfigurationV4; preferences: BotVoice; owner: Omit<NativeBotReplyLease, 'kind' | 'playbackId'>; snapshot: NativeAudioSnapshot };
export type BotSpeechState = 'idle' | 'ready' | 'playing' | 'stopping' | 'failed' | 'unconfirmed';

export function botSpeechRequest({ global, preferences, snapshot }: BotSpeechEnvironment, text: string) {
  const { configuration, issue } = resolveBotVoice(global, preferences, snapshot.sessionContext?.accountScope);
  if (issue || !audioFeatureGate(configuration, snapshot, 'speak').ready) return;
  const route = resolveNativeAudioRoute(configuration, snapshot, 'speech').effective;
  if (!route) return;
  const selected = configuration.speech.voice;
  if (selected && selected.id !== 'default') {
    if (route.source === 'system' && !snapshot.voices.some(item => item.source === 'system'
      && item.id.replace(/^system:/, '') === selected.id)) return;
    if (route.source === 'provider' && !snapshot.providerCatalog?.some(entry => entry.kind === 'speech'
      && entry.profileId === route.profileId && entry.models.some(model => model.id === route.modelId
        && model.voices.some(voice => voice.id === selected.id)))) return;
    if (route.source === 'offline' && !snapshot.voices.some(item => item.source === 'sherpa'
      && item.familyId === route.modelId && item.id === 'sherpa:' + route.modelId + ':' + selected.id)) return;
  }
  return { type: 'speak' as const, text };
}

/** Shared by reply playback and personal calls. Never attach text to a
 * capability check. An early rejection wins even if the final IPC reply lags. */
export function prepareBotSpeech(
  host: Pick<Host, 'audioRequest'>, environment: () => BotSpeechEnvironment | undefined,
  active: () => boolean, ready: (env: BotSpeechEnvironment) => void | Promise<void>,
  fail: (problem?: BotVoiceProblem) => void,
) {
  const env = environment();
  if (!env) { fail(); return; }
  const { configuration, issue } = resolveBotVoice(env.global, env.preferences, env.snapshot.sessionContext?.accountScope);
  if (issue === 'account') { fail({ code: issue }); return; }
  const blocked = botVoiceProblem(configuration, env.snapshot, env.directory);
  if (blocked) { fail(blocked); return; }
  if (issue) { fail({ code: issue === 'model' ? 'missing_model' : 'rate' }); return; }
  if (configuration.speech.source !== 'provider') return ready(env);

  const selectionKey = (value: BotSpeechEnvironment) => JSON.stringify([value.directory?.configRevision,
    voiceSelection(configuration.speech, value.snapshot, value.directory).key]);
  const key = selectionKey(env);
  const owner = env.owner;
  function inspect(snapshot: NativeAudioSnapshot, failure?: unknown) {
    if (!active()) return;
    const latest = environment();
    const context = snapshot.sessionContext;
    if (!latest || context?.accountScope !== owner.accountScope || context?.profileId !== owner.profileId
      || context?.sessionId !== owner.sessionId || latest.owner.sessionId !== owner.sessionId
      || latest.owner.botRevision !== owner.botRevision || latest.owner.botId !== owner.botId
      || latest.owner.voiceRevision !== owner.voiceRevision || latest.owner.accountScope !== owner.accountScope
      || latest.owner.profileId !== owner.profileId || key !== selectionKey(latest)) {
      fail(latest && botVoiceProblem(configuration, latest.snapshot, latest.directory));
      return;
    }
    const problem = botVoiceProblem(configuration, snapshot, latest.directory, true, failure);
    if (problem || failure !== undefined) { fail(problem); return; }
    return { ...latest, snapshot };
  }
  return host.audioRequest({ type: 'get_snapshot', configuration: botSpeechPreview(configuration) },
    snapshot => { if (snapshot.providerIssues?.speech) inspect(snapshot); }).then(response => {
    const checked = inspect(response.snapshot, response.type === 'error' ? response.error.message : undefined);
    if (checked) return ready(checked);
  }, error => {
    // A rejected IPC operation has no preview. Do not attribute an issue
    // from the global speech snapshot to a different pinned Bot account.
    if (active()) inspect({ ...env.snapshot, providerIssues: undefined, quotaScopes: undefined }, error);
  });
}

/** One local playback owner. No send/cancel-task API is exposed here.
 * The last reply lives only as long as this Bot/session/revision. */
export class BotReplyPlayer {
  private text = '';
  private generation = 0;
  private unsubscribe?: () => void;
  private inFlight?: Promise<void>;
  private preparing?: object;
  private lease?: NativeBotReplyLease;
  private state: BotSpeechState = 'idle';
  private readonly host: Host;
  private readonly environment: () => BotSpeechEnvironment | undefined;
  private readonly publish: (state: BotSpeechState, problem?: BotVoiceProblem) => void;
  constructor(host: Host, environment: () => BotSpeechEnvironment | undefined, publish: (state: BotSpeechState, problem?: BotVoiceProblem) => void) {
    this.host = host;
    this.environment = environment;
    this.publish = publish;
  }
  private show(state: BotSpeechState, problem?: BotVoiceProblem) { this.state = state; this.publish(state, problem); }
  track(tracked: Tracked, input: BotInputKind) {
    this.clear();
    const version = this.generation;
    this.unsubscribe = this.host.subscribeTrackedSpeech(tracked.token, event => {
      if (version !== this.generation || event.type !== 'completion') return;
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      if (event.terminal !== 'turn_ended') return;
      const env = this.environment();
      if (!env || (!env.global.autoPlayReplies && botReplyFormat(input, env.preferences) !== 'voice')) return;
      const text = sanitizeSpeakableText(event.text);
      if (!text) return;
      const ready = () => {
        if (version !== this.generation || !this.environment() || this.state === 'unconfirmed') return;
        this.text = text;
        this.show('ready');
        if (env.global.autoPlayReplies) void this.play();
      };
      if (this.inFlight) void this.inFlight.then(ready);
      else ready();
    });
    void tracked.queued.catch(() => { if (version === this.generation) this.clear(); });
  }
  play() {
    if (this.inFlight || this.preparing || !this.text || this.state === 'unconfirmed' || this.state === 'stopping') return;
    const env = this.environment();
    if (!env) return;
    const pending = {};
    this.preparing = pending;
    const isCurrent = () => this.preparing === pending;
    const result = prepareBotSpeech(this.host, this.environment, isCurrent, ready => {
      this.preparing = undefined;
      return this.execute(ready);
    }, problem => {
      this.preparing = undefined;
      this.show('failed', problem);
    });
    if (isCurrent()) this.show('playing');
    return result;
  }
  private execute(env: BotSpeechEnvironment) {
    const request = botSpeechRequest(env, this.text);
    const { configuration } = resolveBotVoice(env.global, env.preferences, env.snapshot.sessionContext?.accountScope);
    const problemFor = (cause: unknown) => botVoiceProblem(configuration, env.snapshot, env.directory, false, cause);
    if (!request) { this.show('failed', botVoiceProblem(configuration, env.snapshot, env.directory, true)); return; }
    this.show('playing');
    this.lease = { ...env.owner, kind: 'bot-reply', playbackId: crypto.randomUUID() };
    this.inFlight = this.host.audioExecute(request, undefined, undefined, this.lease).then(({ result }) => {
      if (result.type === 'playback_completed' || result.type === 'owner_ended'
        || result.type === 'failed_without_resource' && result.error.kind === 'cancelled') this.show(this.text ? 'ready' : 'idle');
      else {
        const problem = this.text && (result.type === 'failed' || result.type === 'failed_without_resource')
          ? problemFor(result.error.message) : undefined;
        this.show(result.type === 'failed_without_resource' ? (this.text ? 'failed' : 'idle') : 'unconfirmed', problem);
      }
    }).catch(error => this.show('unconfirmed', problemFor(error))).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  stop() {
    if (this.preparing) {
      this.preparing = undefined;
      this.show(this.text ? 'ready' : 'idle');
      return;
    }
    if (!this.lease || !this.inFlight && this.state !== 'unconfirmed') return;
    if (this.state === 'stopping') return;
    this.show('stopping');
    const current = this.inFlight;
    void this.host.audioCancel(this.lease).then(() => {
      if (!current && !this.inFlight) this.show(this.text ? 'ready' : 'idle');
    }).catch(() => { if (this.state === 'stopping' && this.inFlight === current) this.show('unconfirmed'); });
  }
  clear() {
    ++this.generation;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.text = '';
    if (this.preparing || this.inFlight || this.state === 'unconfirmed') this.stop();
    else this.show('idle');
  }
}
