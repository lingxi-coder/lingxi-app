import { useEffect, useMemo, useRef, useState } from 'react';
import { defaultBotVoice, resolveBotVoice, sameBotVoice, type BotVoice } from '../../shared/botVoice';
import { audioConfigurationDefaults, type AudioVoiceSelection } from '../../shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot, type NativeAudioSnapshot } from '../../shared/nativeAudio';
import type { UseBridge } from '../bridge/bridgeTypes';
import { tr } from '../i18n/locale';
import { Field } from './BotFields';
import { voicePageModel, voicePreviewRequest, voiceSelectionFromValue, voiceSelectionOptionValue } from './settings/pages/Voice';

export type BotVoiceBridge = Pick<UseBridge, 'bootstrap' | 'audioSnapshot' | 'audioRequest' | 'audioExecute' | 'audioCancel'>;
const defaults = audioConfigurationDefaults();
const empty = defaultNativeAudioSnapshot();

type Option<T> = { label: string; value: T };
function Choice<T>({ label, inherited, current, choices, onChange, disabled, idOf = JSON.stringify }: {
  label: string; inherited: string; current: T | undefined; choices: Option<T>[];
  disabled: boolean; onChange(value: T | undefined): void; idOf?(value: T): string;
}) {
  const selected = current === undefined ? -1 : choices.findIndex(item => idOf(item.value) === idOf(current));
  const missing = current !== undefined && selected < 0;
  return <Field label={label}>{control =>
    <select {...control} value={missing ? -2 : selected} disabled={disabled}
      onChange={event => onChange(choices[Number(event.target.value)]?.value)}>
      <option value={-1}>{tr('bots_voice_inherit')} · {inherited}</option>
      {missing && <option value={-2} disabled>{tr('bots_voice_missing')}</option>}
      {choices.map(({ label }, index) => <option key={index} value={index}>{label}</option>)}
    </select>}
  </Field>;
}

function sourceLabel(source: string) {
  return tr(source === 'system' ? 'audio_source_system' : source === 'offline' ? 'audio_settings_offline_models'
    : source === 'provider' ? 'audio_settings_cloud_source' : 'composer_context_policy_auto');
}

export function BotVoiceTab({ bridge, value, disabled, onChange }: {
  bridge: BotVoiceBridge; value: BotVoice; disabled: boolean; onChange(value: BotVoice): void;
}) {
  const global = bridge.bootstrap?.settings.voice ?? defaults;
  const base = bridge.audioSnapshot ?? empty;
  const account = base.sessionContext?.accountScope;
  const { configuration, issue } = useMemo(() => resolveBotVoice(global, value, account), [global, value, account]);
  const [observed, setObserved] = useState<{ request: typeof configuration; snapshot: NativeAudioSnapshot }>();
  const [trial, setTrial] = useState<'idle' | 'playing' | 'stopping'>('idle');
  const [failed, setFailed] = useState(false);
  const active = useRef<{ timer?: number }>();
  const busy = trial !== 'idle';
  const locked = disabled || busy;
  const stop = () => {
    const run = active.current;
    if (!run) return;
    setTrial('stopping');
    window.clearTimeout(run.timer);
    void bridge.audioCancel('settings').catch(() => {
      if (active.current === run) setFailed(true);
    });
  };
  useEffect(() => {
    setTrial('idle');
    setFailed(false);
    return () => {
      const run = active.current;
      if (!run) return;
      active.current = undefined;
      window.clearTimeout(run.timer);
      void bridge.audioCancel('settings').catch(() => {});
    };
  }, [bridge.audioCancel, account, base.sessionContext?.sessionId, base.sessionContext?.profileId]);
  useEffect(() => {
    let current = true;
    if (!issue && bridge.audioRequest) {
      void bridge.audioRequest({ type: 'get_snapshot', configuration }).then(result => {
        if (current && result.type !== 'error') setObserved({ request: configuration, snapshot: result.snapshot });
      }).catch(() => { if (current) setObserved(undefined); });
    }
    return () => { current = false; };
  }, [bridge.audioRequest, account, base.sessionContext?.sessionId, base.sessionContext?.profileId, configuration, issue]);
  const snapshot = observed?.request === configuration && observed.snapshot.sessionContext?.accountScope === account
    && observed.snapshot.sessionContext?.sessionId === base.sessionContext?.sessionId
    && observed.snapshot.sessionContext?.profileId === base.sessionContext?.profileId ? observed.snapshot : base;
  const model = voicePageModel(configuration, snapshot);
  const { speech } = configuration;
  const cloud = speech.source === 'provider';
  const services: Option<NonNullable<BotVoice['service']>>[] = [
    { label: sourceLabel('system'), value: { source: 'system' } },
    { label: sourceLabel('offline'), value: { source: 'offline' } },
  ];
  if (account) {
    // The snapshot normally contains just the selected provider. Keep the
    // configured alternatives visible when the preview changes that snapshot.
    const profiles = new Map<string, string>();
    for (const entry of bridge.bootstrap?.providerAccountSnapshot?.accounts ?? []) {
      if (entry.enabled) profiles.set(entry.executionBindingId, entry.displayName || entry.providerId);
    }
    for (const entry of [...(base.providerCapabilities ?? []), ...(snapshot.providerCapabilities ?? [])]) {
      if (entry.kind === 'speech' && entry.supported && !profiles.has(entry.profileId)) {
        profiles.set(entry.profileId, entry.providerId + ' · ' + entry.profileId);
      }
    }
    for (const [profileId, label] of profiles) {
      services.push({ label, value: { source: 'provider', profileId, accountScope: account } });
    }
  }
  const profileId = speech.cloud.binding === 'follow_session' ? snapshot.sessionContext?.profileId : speech.cloud.profileId;
  const capability = snapshot.providerCapabilities?.find(item => item.kind === 'speech' && item.profileId === profileId);
  const cloudModel = speech.cloud.modelId ?? capability?.defaultModelId;
  const catalog = snapshot.providerCatalog?.find(item => item.kind === 'speech' && item.profileId === profileId);
  const models: Option<string | null>[] = [{ value: null, label: tr('bots_voice_default') }];
  const voices: Option<AudioVoiceSelection | null>[] = [{ value: null, label: tr('bots_voice_default') }];
  if (cloud && profileId) {
    for (const id of capability?.modelIds ?? []) {
      if (id) models.push({ value: id, label: catalog?.models.find(item => item.id === id)?.label ?? id });
    }
    for (const voice of catalog?.models.find(item => item.id === cloudModel)?.voices ?? []) {
      voices.push({ value: { source: 'provider', profileId, modelId: cloudModel ?? null, id: voice.id }, label: voice.label ?? voice.id });
    }
  } else if (!cloud) {
    for (const entry of speech.source === 'system' ? [] : model.models) {
      if (entry.kind === 'tts' && entry.state.type === 'ready') models.push({ value: entry.modelId, label: entry.displayName });
    }
    for (const entry of model.voiceOptions) {
      if (entry.source === 'system' ? speech.source === 'offline'
        : speech.source === 'system' || speech.offlineModelId && entry.familyId !== speech.offlineModelId) continue;
      const choice = voiceSelectionFromValue(entry.source === 'system' ? 'system:' + entry.id.replace(/^system:/, '') : entry.id, model.voiceOptions);
      if (choice) voices.push({ value: choice, label: entry.label + ' · ' + entry.languageTag });
    }
  }
  const unavailable = model.speechRoute.status !== 'ready' || (cloud && speech.voice
    && !voices.some(item => item.value?.id === speech.voice?.id));
  const warning = issue === 'rate' ? tr('desktop_voice_cloud_rate') : issue === 'account' ? tr('bots_voice_account')
    : issue || unavailable || bridge.bootstrap?.settings.audioConfigurationError ? tr('bots_voice_unavailable') : '';
  const preview = async () => {
    if (active.current || warning || disabled) return;
    const request = voicePreviewRequest(configuration, snapshot.localeTag);
    const run = { timer: window.setTimeout(stop, 30_000) };
    active.current = run;
    setTrial('playing');
    setFailed(false);
    try {
      const { result } = await bridge.audioExecute(request.operation, undefined, request.configuration, 'settings');
      if (active.current === run && (result.type === 'failed' || result.type === 'failed_without_resource')
        && (result.type === 'failed' || result.error.kind !== 'cancelled')) setFailed(true);
    } catch { if (active.current === run) setFailed(true); }
    finally {
      window.clearTimeout(run.timer);
      if (active.current === run) { active.current = undefined; setTrial('idle'); }
    }
  };
  const change = (patch: Partial<BotVoice>) => { setFailed(false); onChange({ ...value, ...patch }); };
  const rates = Array.from(new Set([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, configuration.rate])).sort((a, b) => a - b);
  return <div className="bots-fields">
    <Field label={tr('bots_voice_reply')} hint={tr('bots_voice_hint')}>{control =>
      <select {...control} value={value.reply} disabled={locked} onChange={event => change({ reply: event.target.value as BotVoice['reply'] })}>
        <option value="follow">{tr('bots_voice_follow')}</option>
        <option value="text">{tr('bots_voice_text')}</option>
        <option value="voice">{tr('bots_voice_audio')}</option>
      </select>}
    </Field>
    <Choice label={tr('desktop_voice_speech_source')} current={value.service} inherited={sourceLabel(global.speech.source)}
      choices={services} disabled={locked} onChange={service => change({ service })} />
    {(speech.source !== 'system' || value.modelId !== undefined) && <Choice label={tr('bots_voice_model')} current={value.modelId}
      inherited={(cloud ? global.speech.cloud.modelId : global.speech.offlineModelId) ?? tr('bots_voice_default')}
      choices={models} disabled={locked} onChange={modelId => change({ modelId })} />}
    <Choice label={tr('desktop_voice_speech_voice')} current={value.voice} inherited={global.speech.voice?.id ?? tr('bots_voice_default')}
      choices={voices} idOf={voice => voiceSelectionOptionValue(voice)} disabled={locked} onChange={voice => change({ voice })} />
    <Choice label={tr('desktop_voice_speech_rate')} current={value.rate} inherited={global.rate + '×'}
      choices={rates.map(rate => ({ value: rate, label: rate + '×' }))} disabled={locked} onChange={rate => change({ rate })} />
    {value.reply !== 'text' && <p className="bots-hint">{tr(cloud ? 'bots_voice_team_cloud' : 'bots_voice_team_local')}</p>}
    {warning && <p className="bots-hint" role="status">{warning}</p>}
    <div className="bots-row-actions">
      <button type="button" disabled={trial === 'stopping' || !busy && (disabled || !!warning)}
        onClick={busy ? stop : () => void preview()}>
        {trial === 'stopping' ? tr('bots_voice_stopping') : busy ? tr('composer_stop') : tr(cloud ? 'audio_preview_cloud' : 'voice_preview')}
      </button>
      <button type="button" disabled={locked || sameBotVoice(value)} onClick={() => { setFailed(false); onChange({ ...defaultBotVoice }); }}>{tr('bots_voice_reset')}</button>
    </div>
    {failed && <p className="bots-problem" role="alert">{tr('bots_voice_preview_failed')}</p>}
  </div>;
}
