import { knownVoiceQuotaExhausted, voiceAccountName, voiceAccountOptions, voiceDirectoryKey, voiceSelection, voiceTrialKey } from '../../../audio/voiceAccounts';
import { audioAccountIssue } from '../../../../shared/audioAccountIssue';
import { currentLocale, matchLocale, tr, translate } from '../../../i18n/locale';
import { useI18n } from '../../../i18n/useI18n';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { audioDurationOptions, defaultAudioDurationSeconds, listenCompletionAllowanceMs } from '../../../../shared/audioDuration';
import { recordingDestination } from '../../../../shared/realtimeAudio';
import type { ProviderAccountMetadata } from '../../../../shared/providerAccounts';
import type { AudioErrorDto, AudioOperationDto } from '@lingxi/bridge-client';

import {
  defaultNativeAudioSnapshot,
  type NativeAudioCommand,
  type NativeAudioModelSnapshot,
  type NativeAudioSnapshot,
  type NativeAudioVoiceOption,
  type SpeechPermissionStatus,
} from '../../../../shared/nativeAudio';
import {
  AUDIO_LANGUAGE_AUTO,
  audioConfigurationDefaults,
  resolveAudioLanguage,
  resolveAudioRoute,
  type AudioConfigurationV4,
  type AudioOfflineModelAvailability,
  type AudioProviderCapability,
  type AudioProviderKind,
  type AudioRouteResolution,
  type AudioVoiceSelection,
  type AudioCloudBinding,
} from '../../../../shared/generatedAudioConfiguration';
import { offlineVoiceModels } from '../../../../shared/voiceModelCatalog';
import { useT } from '../../../theme/ThemeContext';
import type { PageContentProps } from '../SettingsScreen';
import { VoicePicker } from '../../../../../../../packages/chat-ui/VoicePicker';
import { Icon } from '../../Icon';
import './Voice.css';
import { Toggle } from '../primitives';
import { Card, Row } from '../rows';
import { ghostButtonStyle, inputStyle } from './ghostButton';
import { voiceModelMenu } from './voiceModelRecommendations';

function VoiceSection({ title, icon, children }: { title: string; icon: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="voice-heading"><Icon name={icon} size={17} />{title}</h2>
      <Card>{children}</Card>
    </section>
  );
}

const PROFILE_LABELS = new Map([
  ['openai', 'OpenAI'], ['openai-chatgpt', 'Codex Auth'], ['deepseek', 'DeepSeek'],
  ['kimi', 'Kimi'], ['openrouter', 'OpenRouter'], ['zai', 'Z.ai'],
]);

export function profileLabel(id: string) {
  return PROFILE_LABELS.get(id) ?? id;
}

type VoiceAccounts = readonly Pick<ProviderAccountMetadata, 'accountId' | 'executionBindingId'>[];
const MANAGED_PROFILE = /^account\.([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;

function voiceProfile(id: string, accounts?: VoiceAccounts) {
  const accountId = MANAGED_PROFILE.exec(id)?.[1];
  if (!accountId) return { binding: id, label: PROFILE_LABELS.get(id) ?? id };
  // Only the directory knows whether an OpenAI account uses OAuth or an API key.
  const binding = accounts?.find(account => account.accountId.toLowerCase() === accountId.toLowerCase())?.executionBindingId;
  const name = binding && !MANAGED_PROFILE.test(binding) ? PROFILE_LABELS.get(binding) ?? binding : undefined;
  return { binding, label: [name, accountId.slice(0, 8)].filter(Boolean).join(' · ') };
}

function unsupportedCodexAudio(capability: AudioProviderCapability | undefined, accounts?: VoiceAccounts) {
  return capability?.supported === false && capability.readiness === 'unsupported'
    && voiceProfile(capability.profileId, accounts).binding === 'openai-chatgpt';
}

const EMPTY_NATIVE_AUDIO_SNAPSHOT = defaultNativeAudioSnapshot();
const MODEL_STATE_LABELS: Record<NativeAudioModelSnapshot['state']['type'], string> = {
  'not-installed': "audio_model_not_installed", queued: "voice_model_state_queued", downloading: "apps_status_downloading", verifying: "voice_model_state_verifying", extracting: "voice_model_state_installing", ready: "audio_ready", failed: "voice_model_state_failed",
};
const SOURCE_OPTIONS = [
  { value: 'automatic', label: "composer_context_policy_auto" },
  { value: 'system', label: "audio_source_system" },
  { value: 'offline', label: "audio_settings_offline_models" },
  { value: 'provider', label: "audio_settings_cloud_source" },
] as const;

export interface VoicePageModel {
  displayConfiguration: AudioConfigurationV4;
  recognitionRoute: AudioRouteResolution;
  speechRoute: AudioRouteResolution;
  actualRecognition: string;
  actualSpeech: string;
  voiceOptions: NativeAudioVoiceOption[];
  models: Array<NativeAudioModelSnapshot & { displayName: string; kind: 'stt' | 'tts'; approxSizeBytes: number }>;
  microphonePermission: NativeAudioSnapshot['permissions']['microphone'];
  speechPermission: SpeechPermissionStatus;
  notices: string[];
}

function modelSnapshot(snapshot: NativeAudioSnapshot, modelId: string): NativeAudioModelSnapshot {
  return snapshot.models.find((model) => model.modelId === modelId) ?? { modelId, state: { type: 'not-installed' } };
}

function audioModels(snapshot: NativeAudioSnapshot): AudioOfflineModelAvailability[] {
  return offlineVoiceModels.map((model) => ({
    id: model.id,
    kind: model.kind === 'stt' ? 'recognition' : 'speech',
    languages: model.languages,
    installed: modelSnapshot(snapshot, model.id).state.type === 'ready',
    ...(model.kind === 'tts' ? { voiceIds: model.voices.map((voice) => voice.id) } : {}),
  }));
}

function readiness(snapshot: NativeAudioSnapshot, kind: 'recognition' | 'speech') {
  if (kind === 'speech') return snapshot.voices.some((voice) => voice.source === 'system') ? 'available' as const : 'unavailable' as const;
  if (snapshot.permissions.speech === 'denied' || snapshot.permissions.speech === 'restricted') return 'denied' as const;
  if (snapshot.permissions.speech === 'not_determined') return 'permissionRequired' as const;
  if (snapshot.permissions.speech === 'authorized' && snapshot.recognizerAvailable) return 'available' as const;
  return 'unavailable' as const;
}

function actualRecognition(snapshot: NativeAudioSnapshot, accounts?: VoiceAccounts): string {
  if (snapshot.executedRoute?.kind === 'recognition') return `${tr('desktop_voice_cloud_recognition')} · ${voiceProfile(snapshot.executedRoute.profileId, accounts).label} · ${snapshot.executedRoute.modelId}`;
  const backend = snapshot.recognition?.effectiveBackend;
  if (!backend || backend === 'unavailable') return tr("desktop_voice_no_recognition");
  return `${backend === 'apple' ? tr("desktop_voice_system_recognition") : tr("desktop_voice_offline_recognition")}${snapshot.recognition?.effectiveLanguage ? ` · ${snapshot.recognition.effectiveLanguage}` : ''}`;
}

function actualSpeech(snapshot: NativeAudioSnapshot, accounts?: VoiceAccounts): string {
  if (snapshot.executedRoute?.kind === 'speech') return `${tr('desktop_voice_cloud_speech')} · ${voiceProfile(snapshot.executedRoute.profileId, accounts).label} · ${snapshot.executedRoute.modelId}${snapshot.executedRoute.voiceId ? ` · ${snapshot.executedRoute.voiceId}` : ''}`;
  if (snapshot.activity !== 'speaking') return tr("desktop_voice_no_playback");
  return `${snapshot.playback?.effectiveVoiceLabel ?? snapshot.playback?.effectiveVoiceId ?? tr("desktop_voice_playing")}`;
}

function permissionLabel(status: NativeAudioSnapshot['permissions']['microphone'] | SpeechPermissionStatus): string {
  switch (status) {
    case 'granted':
    case 'authorized': return tr("voice_permission_authorized_label");
    case 'denied': return tr("voice_permission_denied_label");
    case 'prompt':
    case 'not_determined': return tr("voice_permission_pending_label");
    case 'restricted': return tr("voice_permission_restricted_label");
    case 'unavailable': return tr("voice_permission_unknown_label");
  }
}

function operationLabel(kind: 'recognition' | 'speech' | 'conversation'): string {
  return tr(kind === 'recognition' ? 'desktop_voice_recognition' : kind === 'speech' ? 'audio_settings_output' : 'audio_conversation_section');
}

function systemVoiceOptionId(voice: NativeAudioVoiceOption): string {
  return voice.id.replace(/^system:/, '');
}

export function voicePageModel(config: AudioConfigurationV4, snapshot: NativeAudioSnapshot, accounts?: VoiceAccounts): VoicePageModel {
  const displayConfiguration = config;
  const language = resolveAudioLanguage(displayConfiguration.language, snapshot.localeTag ?? 'en-US');
  const offlineModels = audioModels(snapshot);
  const systemVoiceIds = snapshot.voices.filter((voice) => voice.source === 'system').map((voice) => voice.id.replace(/^system:/, ''));
  const recognitionRoute = resolveAudioRoute({
    kind: 'recognition', preference: displayConfiguration.recognition, language,
    systemStatus: readiness(snapshot, 'recognition'), offlineModels, sessionContext: snapshot.sessionContext, providerCapabilities: snapshot.providerCapabilities,
  });
  const speechRoute = resolveAudioRoute({
    kind: 'speech', preference: displayConfiguration.speech, language,
    systemStatus: readiness(snapshot, 'speech'), offlineModels, systemVoiceIds, sessionContext: snapshot.sessionContext, providerCapabilities: snapshot.providerCapabilities,
  });
  const notices: string[] = [];
  if (snapshot.helper.state === 'failed') notices.push(snapshot.helper.message ?? tr("desktop_voice_helper_failed"));
  if (recognitionRoute.status === 'unavailable' || recognitionRoute.status === 'invalidRequest') notices.push(tr('desktop_voice_recognition_unavailable', recognitionRoute.reason));
  if (speechRoute.status === 'unavailable' || speechRoute.status === 'invalidRequest') notices.push(tr('desktop_voice_speech_unavailable', speechRoute.reason));
  return {
    displayConfiguration,
    recognitionRoute,
    speechRoute,
    actualRecognition: actualRecognition(snapshot, accounts),
    actualSpeech: actualSpeech(snapshot, accounts),
    voiceOptions: snapshot.voices,
    models: offlineVoiceModels.map((entry) => ({
      ...modelSnapshot(snapshot, entry.id),
      displayName: localizedModelName(entry.id, entry.displayName),
      kind: entry.kind,
      approxSizeBytes: entry.approxSizeBytes,
    })),
    microphonePermission: snapshot.permissions.microphone,
    speechPermission: snapshot.permissions.speech,
    notices,
  };
}

function localizedModelName(id: string, names: Record<string, string>): string {
  const keys: Record<string, string> = {
    'sherpa.zipformer-zh-14m-mobile': 'voice_model_name_zipformer_zh_14m',
    'sherpa.moonshine-tiny-en': 'voice_model_name_moonshine_tiny_en',
    'sherpa.melo-zh-en': 'voice_model_name_melo_zh_en',
    'sherpa.kitten-nano-en': 'voice_model_name_kitten_nano_en',
  };
  return keys[id] ? tr(keys[id]) : names[currentLocale()] ?? names.en ?? id;
}

export function voicePreviewRequest(configuration: AudioConfigurationV4, deviceLocale?: string): {
  operation: Extract<AudioOperationDto, { type: 'speak' }>;
  configuration: AudioConfigurationV4;
} {
  const voice = configuration.speech.voice;
  const voiceOverride = voice?.source === 'offline'
    ? `sherpa:${voice.modelId ?? configuration.speech.offlineModelId ?? ''}:${voice.id}`
    : voice?.source === 'system' ? `system:${voice.id}` : undefined;
  const language = resolveAudioLanguage(configuration.language, deviceLocale ?? 'en-US');
  return {
    operation: {
      type: 'speak',
      text: translate('desktop_voice_preview_text', matchLocale(language) ?? 'en'),
      language,
      rate: configuration.rate,
      ...(voiceOverride ? { voice: voiceOverride } : {}),
    },
    configuration: structuredClone(configuration),
  };
}

function formatBytes(value: number): string {
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / (1024 * 1024)).toFixed(value >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}

function modelProgress(model: NativeAudioModelSnapshot): string | null {
  if (model.state.type !== 'downloading') return null;
  if (model.state.totalBytes <= 0) return formatBytes(model.state.receivedBytes);
  return `${Math.min(100, Math.round((model.state.receivedBytes / model.state.totalBytes) * 100))}%`;
}

export function voiceSelectionOptionValue(voice: AudioVoiceSelection | null, fallbackModelId?: string | null): string {
  if (!voice) return 'automatic';
  if (voice.source === 'provider') {
    const profile = voice.profileId ?? '';
    return `provider:${MANAGED_PROFILE.exec(profile)?.[1]?.slice(0, 8) ?? profile}:${voice.modelId ?? ''}:${voice.id}`;
  }
  if (voice.source === 'system') return `system:${voice.id.replace(/^system:/, '')}`;
  return `sherpa:${voice.modelId ?? fallbackModelId ?? ''}:${voice.id}`;
}

export function voiceSelectionFromValue(value: string, voices: NativeAudioVoiceOption[]): AudioVoiceSelection | null {
  if (value === 'automatic') return null;
  if (value.startsWith('system:')) return { source: 'system', id: value.slice('system:'.length) };
  const selected = voices.find((voice) => voice.id === value && voice.source === 'sherpa');
  if (!selected) return null;
  const prefix = `sherpa:${selected.familyId}:`;
  return { source: 'offline', modelId: selected.familyId, id: selected.id.startsWith(prefix) ? selected.id.slice(prefix.length) : selected.id };
}

export async function saveVoiceDraftIfUnchanged(
  configuration: AudioConfigurationV4,
  editRevisionAtSave: number,
  currentEditRevision: () => number,
  persist: (configuration: AudioConfigurationV4) => Promise<unknown>,
): Promise<boolean> {
  await persist(configuration);
  return currentEditRevision() === editRevisionAtSave;
}

// Permission, model and playback commands return the host's saved cloud
// routes. Only a preview of this draft can supply its cloud state.
export function withVoiceDeviceState(preview: NativeAudioSnapshot, device: NativeAudioSnapshot): NativeAudioSnapshot {
  return {
    ...device, sessionContext: preview.sessionContext,
    providerIssues: preview.providerIssues, quotaScopes: preview.quotaScopes,
    providerCatalog: preview.providerCatalog, providerCapabilities: preview.providerCapabilities,
    realtimeReadiness: preview.realtimeReadiness,
  };
}

const AUDIO_DEFAULTS = audioConfigurationDefaults();
const RATE_IDLE_MS = 200;
const PREVIEW_SECONDS = 30;

export function voiceTrialFailureCode(error: AudioErrorDto) {
  // Keep only a stable code in component state, never the provider's message.
  return error.kind === 'unavailable' && error.message === 'audio provider returned HTTP 429'
    ? 'provider_http_429' : audioAccountIssue(error.message) ?? error.kind;
}

export function voiceTrialError(error: string | null) {
  const issue = audioAccountIssue(error);
  if (issue) return tr(`desktop_flow_cloud_${issue}`);
  switch (error) {
    case 'provider_http_429': return tr('desktop_audio_guide_quota_detail');
    case 'model': return tr('desktop_voice_model_failed');
    case 'no_speech': return tr('voice_no_speech_recognized');
    case 'permission_denied': return tr('voice_needs_permission_setup');
    case 'busy': return tr('voice_session_busy_retry');
    case 'preview_timeout': return [tr('voice_preview'), tr('chat_status_timed_out'), tr('settings_cu_seconds_fmt', PREVIEW_SECONDS)].join(' · ');
    case 'timeout': return tr('chat_status_timed_out');
    default: return error ? tr('audio_test_error') : tr('desktop_voice_unavailable_hint');
  }
}

// Only an unsaved route belongs exclusively to Settings. A saved route also
// refreshes the snapshot used by the conversation button.
export function voiceSnapshotCommand(draft: AudioConfigurationV4 | undefined, settingsProbeId: string): NativeAudioCommand {
  return draft ? { type: 'get_snapshot', configuration: draft, settingsProbeId } : { type: 'get_snapshot' };
}

// Committed preferences refresh through useBridge on every voice revision.
// Page/account changes, refocus, unapplied drafts and explicit discards need a separate read.
export function watchVoiceSnapshot(
  target: EventTarget,
  state: { adjustingRate: boolean; saving: boolean; dirty: boolean; showSaveBar: boolean; authorityChanged: boolean },
  request: (settingsProbeId: string, onPreview: (snapshot: NativeAudioSnapshot) => void) => Promise<NativeAudioSnapshot>,
  apply: (snapshot: NativeAudioSnapshot) => void,
  failed: () => void,
  cancel?: (settingsProbeId: string) => void,
) {
  if (state.adjustingRate || state.saving || (state.dirty && !state.showSaveBar)) return;
  let disposed = false;
  let pending: string | undefined;
  const refresh = async () => {
    if (disposed || pending) return;
    clearTimeout(timer);
    const id = crypto.randomUUID();
    pending = id;
    const accept = (snapshot: NativeAudioSnapshot) => {
      if (!disposed && pending === id) apply(snapshot);
    };
    try {
      accept(await request(id, accept));
    } catch {
      if (!disposed) failed();
    } finally { pending = undefined; }
  };
  const timer = state.dirty ? setTimeout(refresh, 180) : state.authorityChanged ? setTimeout(refresh, 0) : undefined;
  target.addEventListener('focus', refresh);
  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    target.removeEventListener('focus', refresh);
    if (pending) cancel?.(pending);
  };
}

export function Voice({ bridge }: PageContentProps) {
  const { locale } = useI18n();
  const inputNoticeId = useId();
  const outputNoticeId = useId();
  const t = useT();
  const saved = bridge.bootstrap?.settings?.voice ?? AUDIO_DEFAULTS;
  const durationSeconds = bridge.bootstrap?.settings?.audioDurationSeconds ?? defaultAudioDurationSeconds;
  const revision = bridge.bootstrap?.settings?.voiceRevision ?? 0;
  const baseRevision = useRef(revision);
  const [rateInput, setRateInput] = useState<'pointer' | 'keyboard' | null>(null);
  const adjustingRate = rateInput !== null;
  const [groupEdit, setGroupEdit] = useState(false);
  const [trial, setTrial] = useState<'listen' | 'speak' | null>(null);
  const [transcript, setTranscript] = useState('');
  const activeTrial = useRef<AbortController | null>(null);
  const snapshotFromBridge = bridge.audioSnapshot ?? EMPTY_NATIVE_AUDIO_SNAPSHOT;
  const directory = bridge.bootstrap?.providerAccountSnapshot;
  const directoryKey = useMemo(() => voiceDirectoryKey(directory), [directory]);
  const [snapshot, setSnapshot] = useState(snapshotFromBridge);
  const [draft, setDraft] = useState<AudioConfigurationV4>(saved);
  const draftEditRevision = useRef(0);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const accounts = directory?.accounts;
  // A binding-only directory can identify a provider, but cannot prove credential ownership.
  const scopedDirectory = directory?.storeScope ? directory : undefined;
  const model = useMemo(() => voicePageModel(draft, snapshot, accounts), [draft, snapshot, accounts, locale]);
  const displayDraft = model.displayConfiguration;
  const audioConfigurationError = bridge.bootstrap?.settings?.audioConfigurationError;

  const [deviceRevision, setDeviceRevision] = useState(0);
  const previewScope = JSON.stringify([directoryKey, bridge.bootstrap?.activeSession?.sessionId,
    snapshotFromBridge.sessionContext?.accountScope, snapshotFromBridge.sessionContext?.profileId]);
  const scopeRef = useRef(previewScope);
  const running = useRef<{ kind: 'speech' | 'recognition'; key: string } | null>(null);
  const trialKey = (kind: 'speech' | 'recognition') => voiceTrialKey(draft[kind], snapshotFromBridge, scopedDirectory);
  useLayoutEffect(() => {
    const changed = scopeRef.current !== previewScope;
    scopeRef.current = previewScope;
    if (changed) {
      const run = running.current;
      if (run && run.key !== trialKey(run.kind)) activeTrial.current?.abort();
      setOperationError(null);
      setSnapshot(withVoiceDeviceState({ ...EMPTY_NATIVE_AUDIO_SNAPSHOT,
        sessionContext: snapshotFromBridge.sessionContext }, snapshotFromBridge));
    } else {
      setSnapshot(previous => dirty ? withVoiceDeviceState(previous, snapshotFromBridge) : snapshotFromBridge);
    }
  }, [snapshotFromBridge, dirty, previewScope]);
  const acceptDevice = (next: NativeAudioSnapshot) => {
    if (scopeRef.current !== previewScope) return;
    setSnapshot(previous => withVoiceDeviceState(previous, next));
    setDeviceRevision(n => n + 1);
  };
  useEffect(() => {
    if (!dirty) {
      baseRevision.current = revision;
      setDraft(saved);
      setGroupEdit(false);
    }
  }, [saved, dirty, revision]);
  const recordingTarget = recordingDestination(snapshot, saved, bridge.bootstrap?.activeSession?.sessionId, revision);
  const conflict = dirty && !saving && revision !== baseRevision.current;
  const showSaveBar = dirty && (groupEdit || conflict || Boolean(saveError));
  const saveBar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = saveBar.current;
    const page = bar?.parentElement;
    if (!bar || !page) return;

    // The bar can grow when actions wrap, a conflict arrives or a save fails.
    const observer = new ResizeObserver(() => {
      const height = getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0;
      page.style.setProperty('--voice-save-height', `${height}px`);
      const focused = document.activeElement;
      if (height && focused && page.contains(focused) && !bar.contains(focused)
          && focused.getBoundingClientRect().bottom > bar.getBoundingClientRect().top) {
        focused.scrollIntoView({ block: 'nearest' });
      }
    });
    observer.observe(bar);
    return () => {
      observer.disconnect();
      page.style.removeProperty('--voice-save-height');
    };
  }, [showSaveBar]);
  const stopTrial = () => {
    activeTrial.current?.abort();
    activeTrial.current = null;
    setTrial(null);
    setTranscript('');
  };
  useEffect(() => {
    const hide = () => { if (document.hidden) stopTrial(); };
    document.addEventListener('visibilitychange', hide);
    setTranscript('');
    setTrial(null);
    setOperationError(null);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      activeTrial.current?.abort();
      activeTrial.current = null;
    };
  }, [bridge.bootstrap?.activeSession?.sessionId, snapshotFromBridge.sessionContext?.accountScope, snapshotFromBridge.sessionContext?.profileId, revision]);
  useEffect(() => {
    if (rateInput !== 'keyboard') return;
    const timer = setTimeout(() => setRateInput(null), RATE_IDLE_MS);
    return () => clearTimeout(timer);
  }, [rateInput, draft.rate]);
  const authority = JSON.stringify([
    previewScope, deviceRevision, bridge.connected,
    bridge.bootstrap?.credentialBrokerAvailable,
    directory?.health?.map(row => [row.accountId, row.identityGeneration, row.healthRevision, row.status, row.reason]),
  ]);
  const lastAuthority = useRef<string | null>(null);
  const previewKey = dirty ? JSON.stringify([authority, snapshotFromBridge.sessionContext, draft]) : authority;
  const [draftProbe, setDraftProbe] = useState<{ key: string; snapshot: NativeAudioSnapshot }>();
  const confirmed = dirty && draftProbe?.key === previewKey ? draftProbe.snapshot : undefined;
  const cloudSnapshot = confirmed ?? snapshot;
  const realtime = (dirty ? confirmed : snapshotFromBridge)?.realtimeReadiness;
  const realtimeReady = realtime?.supported && realtime.ready;
  const menu = (kind: AudioProviderKind | 'conversation') =>
    voiceModelMenu(kind, draft, saved, cloudSnapshot, id => voiceProfile(id, accounts).binding, !!confirmed);
  const menus = { recognition: menu('recognition'), speech: menu('speech'), conversation: menu('conversation') };
  const missingModel = (['recognition', 'speech', 'conversation'] as const).find(kind => menus[kind].needsSelection);
  useEffect(() => {
    if (typeof bridge.audioRequest !== 'function') return;
    const edit = draftEditRevision.current;
    const current = () => edit === draftEditRevision.current && scopeRef.current === previewScope;
    return watchVoiceSnapshot(window, { dirty, showSaveBar, adjustingRate, saving, authorityChanged: lastAuthority.current !== authority }, async (settingsProbeId, onPreview) => {
      lastAuthority.current = authority;
      const response = await bridge.audioRequest(voiceSnapshotCommand(dirty ? draft : undefined, settingsProbeId), dirty ? onPreview : undefined);
      if (response.type === 'error') throw new Error('Voice settings preview failed');
      return response.snapshot;
    }, value => {
      // Clean responses arrive via snapshotFromBridge, after its session and
      // revision guards. Never replay a stale return value over that snapshot.
      if (!dirty || !current()) return;
      setSnapshot(value);
      setDraftProbe({ key: previewKey, snapshot: value });
    }, () => {
      if (!current()) return;
      setDraftProbe(undefined);
      setOperationError('unavailable');
    }, settingsProbeId => {
      if (dirty) void bridge.audioRequest({ type: 'cancel_settings_probe', settingsProbeId }).catch(() => {});
    });
  }, [bridge.audioRequest, authority, previewKey, dirty, showSaveBar, adjustingRate, saving, revision]);

  const discardDraft = () => {
    stopTrial();
    // Focus can refresh permissions while editing, without updating the shared
    // bridge snapshot. Read saved settings once even if its revision is unchanged.
    lastAuthority.current = null;
    draftEditRevision.current += 1;
    setDraftProbe(undefined);
    // Drop the draft route immediately but keep permissions refreshed on focus.
    setSnapshot(current => ({ ...snapshotFromBridge, permissions: current.permissions }));
    setRateInput(null);
    setDraft(saved);
    setDirty(false);
    setSaveError(null);
    setOperationError(null);
  };

  const updateDraft = (change: (previous: AudioConfigurationV4) => AudioConfigurationV4) => {
    stopTrial();
    setDraftProbe(undefined);
    draftEditRevision.current += 1;
    setOperationError(null);
    const next = change(draft);
    // The previous draft's rejection belongs to its old account. A slow
    // replacement must never inherit that badge while its preview is pending.
    const switched = (['recognition', 'speech', 'conversation'] as const).filter(kind =>
      next[kind].cloud.profileId !== draft[kind].cloud.profileId || next[kind].cloud.binding !== draft[kind].cloud.binding
      || (kind === 'conversation' ? next[kind].mode !== draft[kind].mode : next[kind].source !== draft[kind].source));
    if (switched.length) setSnapshot(previous => {
      const issues = { ...previous.providerIssues };
      const scopes = { ...previous.quotaScopes };
      for (const kind of switched) {
        if (kind !== 'conversation') delete issues[kind];
        delete scopes[kind === 'conversation' ? 'realtime' : kind];
      }
      return { ...previous, providerIssues: issues, quotaScopes: scopes,
        providerCapabilities: previous.providerCapabilities?.filter(entry => !switched.includes(entry.kind)),
        providerCatalog: previous.providerCatalog?.filter(entry => !switched.includes(entry.kind)),
        ...(switched.includes('conversation') ? { realtimeReadiness: undefined } : {}) };
    });
    const linked = (['recognition', 'speech', 'conversation'] as const).some((kind) => {
      const part = next[kind];
      return part !== draft[kind] && ('mode' in part ? part.mode === 'realtime' : part.source === 'provider');
    });
    if (linked || (next.language !== draft.language && !languageOptions.includes(next.language))) setGroupEdit(true);
    setDraft(next);
    setDirty(true);
    setSaveError(null);
  };
  const save = async () => {
    if (saving || conflict || trial || missingModel) return;
    const saveEditRevision = draftEditRevision.current;
    setSaving(true);
    try {
      const unchanged = await saveVoiceDraftIfUnchanged(
        displayDraft,
        saveEditRevision,
        () => draftEditRevision.current,
        (configuration) => bridge.setVoicePreferences(configuration, baseRevision.current),
      );
      setSaveError(null);
      if (unchanged) setDirty(false);
    } catch (cause) {
      setSaveError(cause instanceof Error && cause.message ? cause.message : tr("desktop_voice_save_failed"));
    } finally {
      setSaving(false);
    }
  };
  useEffect(() => {
    if (!dirty || groupEdit || saving || saveError || conflict || trial || adjustingRate) return;
    void save();
  }, [draft, dirty, groupEdit, saving, saveError, conflict, adjustingRate, trial]);

  const perform = async (operation: AudioOperationDto, configurationOverride: AudioConfigurationV4) => {
    if (activeTrial.current || (operation.type !== 'listen' && operation.type !== 'speak')) return;
    const controller = new AbortController();
    const kind = operation.type === 'listen' ? 'recognition' : 'speech';
    running.current = { kind, key: trialKey(kind) };
    activeTrial.current = controller;
    setTrial(operation.type);
    setTranscript('');
    setOperationError(null);
    const cancel = () => void bridge.audioCancel('settings').catch(() => {});
    controller.signal.addEventListener('abort', cancel, { once: true });
    // Bound a device that never reports capture readiness or completion.
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      setOperationError(operation.type === 'listen' ? 'timeout' : 'preview_timeout');
      controller.abort();
    }, operation.type === 'listen' ? durationSeconds * 1000 + listenCompletionAllowanceMs : PREVIEW_SECONDS * 1000);
    try {
      const response = await bridge.audioExecute(operation, undefined, configurationOverride, 'settings');
      if (controller.signal.aborted) return;
      acceptDevice(response.snapshot);
      const result = response.result;
      if (result.type === 'transcript') setTranscript(result.text.trim() || tr('voice_no_speech_recognized'));
      if (result.type === 'failed' || result.type === 'failed_without_resource') {
        setOperationError(voiceTrialFailureCode(result.error));
      }
    } catch (error) {
      if (!controller.signal.aborted) setOperationError(audioAccountIssue(error instanceof Error ? error.message : error) ?? 'unavailable');
    } finally {
      window.clearTimeout(timer);
      controller.signal.removeEventListener('abort', cancel);
      if (activeTrial.current === controller) {
        running.current = null;
        activeTrial.current = null;
        setTrial(null);
      }
    }
  };
  const capturing = snapshot.activity === 'listening' || snapshot.activeRecordingCount > 0;
  useEffect(() => {
    if (trial !== 'listen' || !capturing) return;
    const timer = window.setTimeout(() => {
      void bridge.audioFinishListen('settings').catch(() => stopTrial());
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [trial, capturing, bridge.audioFinishListen]);

  // The notice and the trial use the same current route. Never copy a
  // transient preflight block into the independent operation-error state.
  const cloudNotice = (kind: 'recognition' | 'speech' | 'conversation') => {
    const preference = displayDraft[kind];
    const { profile, scope } = voiceSelection(preference, snapshot, scopedDirectory);
    const operation = kind === 'conversation' ? 'realtime' : kind;
    const reported = kind === 'conversation' ? audioAccountIssue(snapshot.realtimeReadiness?.reason) : snapshot.providerIssues?.[kind];
    const issue = knownVoiceQuotaExhausted(scopedDirectory, profile, scope) ? 'quota_exhausted' : reported;
    const account = issue === 'quota_exhausted' && voiceAccountName(scopedDirectory, profile,
      profile?.startsWith('account.') && !scope ? undefined : snapshot.quotaScopes?.[operation] ?? scope);
    return { issue, description: issue ? [tr(`desktop_flow_cloud_${issue}`), account].filter(Boolean).join(' · ') : undefined };
  };
  const quotaBlocked = (kind: 'speech' | 'recognition') => {
    const route = kind === 'speech' ? model.speechRoute : model.recognitionRoute;
    if ((displayDraft[kind].source !== 'provider' && route.effective?.source !== 'provider') ||
        cloudNotice(kind).issue !== 'quota_exhausted') return false;
    if (!dirty) void bridge.audioRequest({ type: 'get_snapshot' }).catch(() => {});
    return true;
  };
  const previewVoice = () => {
    if (quotaBlocked('speech')) return;
    const request = voicePreviewRequest(displayDraft, snapshot.localeTag);
    void perform(request.operation, request.configuration);
  };
  const cloudSpeech = displayDraft.speech.source === 'provider' || model.speechRoute.effective?.source === 'provider';
  const cloudInput = displayDraft.recognition.source === 'provider' || model.recognitionRoute.effective?.source === 'provider';
  const offlineInput = model.recognitionRoute.effective?.source === 'offline' || displayDraft.recognition.source === 'offline';
  const requestPermissions = (permission: 'microphone' | 'speech') => {
    if (typeof bridge.audioRequest !== 'function') return;
    setOperationError(null);
    void bridge.audioRequest({ type: 'request_authorization', permissions: [permission] })
      .then(response => {
        if (response.type !== 'error') acceptDevice(response.snapshot);
        else if (scopeRef.current === previewScope) setOperationError('permission_denied');
      })
      .catch(() => { if (scopeRef.current === previewScope) setOperationError('permission_denied'); });
  };
  const tryInput = () => {
    if (trial === 'listen') { stopTrial(); return; }
    if (quotaBlocked('recognition')) return;
    if (model.microphonePermission === 'prompt') { requestPermissions('microphone'); return; }
    if (model.microphonePermission === 'denied') { void bridge.openSystemSettings('microphone'); return; }
    if (model.recognitionRoute.status === 'permissionRequired' && model.speechPermission === 'not_determined') {
      requestPermissions('speech');
      return;
    }
    void perform({ type: 'listen', language: resolveAudioLanguage(displayDraft.language, snapshot.localeTag ?? 'en-US') }, structuredClone(displayDraft));
  };
  const changeModel = (entry: VoicePageModel['models'][number]) => {
    if (typeof bridge.audioRequest !== 'function') return;
    if (entry.state.type === 'ready') {
      if (snapshot.activeModelReferenceCount > 0 || trial) { setOperationError('busy'); return; }
      if (!window.confirm(entry.displayName + '\n' + tr('audio_remove_notice'))) return;
    }
    const busy = ['queued', 'downloading', 'verifying', 'extracting'].includes(entry.state.type);
    const command = entry.state.type === 'ready'
      ? { type: 'remove_model', modelId: entry.modelId } as const
      : busy ? { type: 'cancel_model', modelId: entry.modelId } as const
        : { type: 'install_model', modelId: entry.modelId } as const;
    setOperationError(null);
    void bridge.audioRequest(command).then((response) => {
      acceptDevice(response.snapshot);
      if (response.type === 'error') setOperationError('model');
    }).catch(() => { if (scopeRef.current === previewScope) setOperationError('model'); });
  };

  const providerCapability = (kind: AudioProviderKind, profileId: string | null | undefined) =>
    snapshot.providerCapabilities?.find(entry => entry.profileId === profileId && entry.kind === kind);
  const accountOptions = (selected: string | null) => voiceAccountOptions(
    scopedDirectory, cloudSnapshot.providerCatalog?.map(row => row.profileId) ?? [], selected,
    { profile: profileLabel, automatic: tr('composer_context_policy_auto'), unavailable: tr('desktop_flow_cloud_accounts_unavailable') },
  );
  const accountLabel = (id: string) => scopedDirectory && id.startsWith('account.')
    ? accountOptions(id).find(option => option.value === id)!.label : voiceProfile(id, accounts).label;
  const cloudFields = (kind: 'recognition' | 'speech' | 'conversation', cloud: AudioCloudBinding) => {
    const changeCloud = (patch: Partial<AudioCloudBinding>) => updateDraft((current) => ({
      ...current, [kind]: { ...current[kind], cloud: { ...current[kind].cloud, ...patch }, ...(kind !== 'recognition' ? { voice: null } : {}) },
    }));
    const { resolvedProfile, audioCapability, capability, selectableModels, effectiveModel, selected, retained } = menus[kind];
    const ready = capability && ('ready' in capability ? capability.ready : capability.readiness === 'ready');
    const codexUnsupported = unsupportedCodexAudio(audioCapability, accounts);
    const accountHint = codexUnsupported
      ? tr(kind === 'recognition' ? 'desktop_voice_codex_cloud_recognition' : 'desktop_voice_codex_cloud_speech')
      : cloud.binding === 'follow_session'
        ? (resolvedProfile ? accountLabel(resolvedProfile) : tr('desktop_voice_no_account'))
        : tr('desktop_voice_explicit_account_hint');
    const notice = cloudNotice(kind);
    // Keep UUIDs in the route, outside of rendered labels and option values.
    const options = cloud.binding !== 'explicit_profile' ? [] : scopedDirectory
      ? accountOptions(cloud.profileId)
      : [...new Set([...(cloudSnapshot.providerCatalog?.map(row => row.profileId) ?? []),
        ...(cloud.profileId ? [cloud.profileId] : [])])].map(value => ({ value, label: accountLabel(value), disabled: false }));
    const choices = options.map((option, index) => ({
      ...option, key: MANAGED_PROFILE.test(option.value) ? `managed:${index}` : option.value,
    }));
    const placeholder = selectableModels.includes(null) ? -1 : '';
    const models = kind === 'conversation' ? (capability && 'models' in capability ? capability.models : undefined)
      : cloudSnapshot.providerCatalog?.find(entry => entry.profileId === resolvedProfile && entry.kind === kind)?.models;
    const voices = models?.find((entry) => entry.id === effectiveModel)?.voices ?? [];
    const modelLabel = (id: string) => {
      const entry = models?.find((item) => item.id === id);
      const label = entry?.label ?? id;
      const interaction = entry?.requiredInteraction;
      if (!interaction || kind !== 'conversation') return label;
      return label + ' · ' + tr(interaction === 'interruptible' ? 'audio_realtime_interruptible' : 'audio_realtime_turn_based');
    };
    const selectedVoice = kind === 'conversation' ? displayDraft.conversation.voice : kind === 'speech' ? displayDraft.speech.voice : null;
    const voiceId = selectedVoice?.source === 'provider' ? selectedVoice.id : '';
    const voiceSelect = <VoicePicker aria-label={kind === 'conversation' ? tr("desktop_voice_realtime_voice") : tr("desktop_voice_cloud_voice")} value={voiceId} onChange={(event) => {
      const id = event.target.value;
      if (kind === 'recognition') return;
      updateDraft((current) => ({ ...current, [kind]: { ...current[kind], voice: id && resolvedProfile ? { source: 'provider', id, profileId: resolvedProfile, modelId: effectiveModel ?? null } : null } }));
    }}><option value="">{tr("desktop_voice_provider_voice")}</option>{voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label ?? voice.id}</option>)}{voiceId && !voices.some((voice) => voice.id === voiceId) && <option value={voiceId}>{voiceId}{tr("desktop_voice_check_suffix")}</option>}</VoicePicker>;
    return <>
      <Row title={tr("desktop_voice_account_selection")} desc={accountHint} align="center">
        <VoicePicker aria-label={tr('desktop_voice_account_a11y', operationLabel(kind))} value={cloud.binding} onChange={(event) => changeCloud({ binding: event.target.value, workspaceId: undefined })}><option value="follow_session">{tr('audio_follow_session')}</option><option value="explicit_profile">{tr("desktop_voice_explicit_account")}</option></VoicePicker>
      </Row>
      {kind === 'conversation' && effectiveModel?.startsWith('qwen') && <Row title={tr('audio_qwen_workspace')} align="center">
        <input aria-label={tr('audio_qwen_workspace')} style={inputStyle(t)} value={cloud.workspaceId ?? ''} onChange={event => changeCloud({ workspaceId: event.target.value.trim() || undefined })} />
      </Row>}
      {cloud.binding === 'explicit_profile' && <Row title={tr('audio_settings_account')} align="center">
        <VoicePicker aria-label={tr('audio_settings_account')} value={choices.find(option => option.value === cloud.profileId)?.key ?? ''}
          onChange={(event) => changeCloud({ workspaceId: undefined, profileId: choices.find(option => option.key === event.target.value)?.value ?? null, modelId: null })}>
          <option value="">{tr('audio_settings_select_account')}</option>
          {choices.map(option => <option key={option.key} value={option.key} disabled={option.disabled}>{option.label}</option>)}
        </VoicePicker>
      </Row>}
      <Row title={tr('audio_model')} desc={notice.description ? <span role="status">{notice.description}</span>
        : ready || codexUnsupported ? undefined : tr('desktop_voice_check_capability')} align="center">
        <VoicePicker aria-label={tr('desktop_voice_model_a11y', operationLabel(kind))}
          value={selected ? effectiveModel ?? '' : placeholder} disabled={selectableModels.length === 0}
          onChange={(event) => {
            const modelId = event.target.value || null;
            if (selectableModels.includes(modelId)) changeCloud({ modelId });
          }}>
          {!selected && <option value={placeholder} disabled hidden>{tr(retained ? 'voice_current_selection' : 'composer_select_model')}</option>}
          {selectableModels.map(id => <option key={id ?? ''} value={id ?? ''}>
            {id === null ? tr('desktop_voice_native_model') : cloud.modelId === null && id === effectiveModel
              ? `${tr('desktop_voice_provider_default')} · ${modelLabel(id)}` : modelLabel(id)}
          </option>)}
        </VoicePicker>
      </Row>
      {retained && <div className="voice-notice">{tr('desktop_voice_retained_model_hint')}</div>}
      {kind === 'conversation' && <Row title={tr("desktop_voice_realtime_voice")} desc={tr("desktop_voice_realtime_voice_hint")} align="center">{voiceSelect}</Row>}
      {kind === 'speech' && <Row title={tr("desktop_voice_cloud_voice")} align="center">{voiceSelect}</Row>}
    </>;
  };

  const recognitionModelValue = displayDraft.recognition.offlineModelId ?? 'language-default';
  const speechModelValue = displayDraft.speech.offlineModelId ?? 'language-default';
  const speechVoiceValue = voiceSelectionOptionValue(displayDraft.speech.voice, displayDraft.speech.offlineModelId);
  const systemVoices = model.voiceOptions.filter((voice) => displayDraft.speech.source !== 'offline' && voice.source === 'system');
  const offlineVoices = model.voiceOptions.filter((voice) => displayDraft.speech.source !== 'system' && voice.source === 'sherpa' && (!displayDraft.speech.offlineModelId || voice.familyId === displayDraft.speech.offlineModelId));
  const availableVoiceValues = new Set([
    ...systemVoices.map((voice) => `system:${systemVoiceOptionId(voice)}`),
    ...offlineVoices.map((voice) => voice.id),
  ]);
  const unresolvedVoiceValue = speechVoiceValue !== 'automatic' && !availableVoiceValues.has(speechVoiceValue)
    ? speechVoiceValue
    : null;

  const displayNames = useMemo(() => {
    try { return new Intl.DisplayNames([locale], { type: 'language' }); } catch { return undefined; }
  }, [locale]);
  const languageOptions = useMemo(() => [...new Set(['auto', 'zh-CN', 'en-US', 'zh-TW', 'ja-JP', ...snapshot.voices.map(voice => voice.languageTag), displayDraft.language])].filter(Boolean),
    [snapshot.voices, displayDraft.language]);
  const languageChoices = useMemo(() => languageOptions.map(value => {
      let label = value;
      if (value === 'auto') label = tr('onboarding_voice_language_system');
      else try { label = displayNames?.of(value) ?? value; } catch { /* Preserve unknown native language tags. */ }
      return <option key={value} value={value}>{label}</option>;
    }), [languageOptions, displayNames, locale]);
  const durationOptions = useMemo(() => {
    const format = (unit: string) => new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' });
    const second = format('second'), minute = format('minute');
    return audioDurationOptions.map(seconds => <option key={seconds} value={seconds}>
      {seconds < 60 ? second.format(seconds) : minute.format(seconds / 60)}
    </option>);
  }, [locale]);
  const sourceDescription = (route: AudioRouteResolution) => {
    const kind = route === model.recognitionRoute ? 'recognition' : 'speech';
    if (route.requested.source === 'automatic' && (route.effective?.source === 'provider' || snapshot.providerIssues?.[kind])) {
      const notice = cloudNotice(kind);
      if (notice.issue) return notice.description;
    }
    // Explicit cloud routes show the issue once beside their account/model.
    if (route.requested.source === 'provider' && cloudNotice(kind).issue) return;
    if (route.status === 'permissionRequired') return tr('voice_waiting_permission');
    if (route.status !== 'ready' || !route.effective) {
      switch (route.reason) {
        case 'sessionProfileRequired': return tr('audio_session_required');
        case 'providerProfileRequired':
        case 'providerConfigurationRequired':
        case 'providerBindingInvalid': return tr('audio_configuration_required');
        case 'providerOperationUnsupported': return tr('audio_operation_unsupported');
        case 'providerModelUnsupported': return tr('audio_model_unsupported');
        case 'providerVoiceScopeMismatch': return tr('audio_voice_scope_mismatch');
        default: return tr('desktop_voice_source_unavailable');
      }
    }
    const automatic = route.requested.source === 'automatic';
    const { source, profileId, modelId } = route.effective;
    if (source === 'system') return automatic ? tr('audio_source_system') : undefined;
    if (source === 'offline') return model.models.find(entry => entry.modelId === modelId)?.displayName ?? tr('audio_settings_offline_models');
    if (!automatic) return tr('desktop_voice_cloud_source');
    return [profileId ? accountLabel(profileId) : tr('audio_settings_cloud_source'), modelId].filter(Boolean).join(' · ');
  };
  const automaticNotice = (kind: AudioProviderKind, route: AudioRouteResolution) => {
    if (route.requested.source !== 'automatic') return;
    // Automatic follows the session, ignoring any saved explicit cloud profile.
    if (!route.requested.voice && unsupportedCodexAudio(providerCapability(kind, snapshot.sessionContext?.profileId), accounts)) {
      return tr(kind === 'recognition' ? 'desktop_voice_codex_auto_recognition' : 'desktop_voice_codex_auto_speech');
    }
    return tr('desktop_voice_automatic_hint');
  };
  const inputNotice = automaticNotice('recognition', model.recognitionRoute);
  const outputNotice = automaticNotice('speech', model.speechRoute);

  return (
    <div className="voice-settings" style={{
      '--voice-hover': t.surfaceHover, '--voice-detail': t.text3,
      '--voice-accent': t.accent, '--voice-tint': t.accentBg, '--voice-border': t.border,
      '--voice-action': t.dark ? 'color-mix(in srgb, var(--voice-accent) 53%, white)' : t.accent,
      '--voice-surface': t.surface, '--voice-text': t.text, '--voice-secondary': t.text2,
    } as CSSProperties}>
      <fieldset disabled={saving} style={{ padding: 0, border: 0, margin: 0, minWidth: 0 }}>
      <VoiceSection icon="mic" title={tr('settings_section_voice_input')}>
        <Row title={tr('settings_language_title')} desc={displayDraft.language === 'auto' ? tr("audio_language_hint") : undefined} align="center">
          <VoicePicker aria-label={tr("settings_language_title")} value={displayDraft.language} onChange={(event) => updateDraft((current) => ({ ...current, language: event.target.value }))}>
            {languageChoices}
          </VoicePicker>
        </Row>

        <Row title={tr('desktop_audio_duration')} desc={tr('desktop_voice_duration_hint')} align="center">
          <VoicePicker aria-label={tr('desktop_audio_duration')} value={durationSeconds} disabled={!!trial}
            onChange={event => void bridge.setAudioDurationSeconds(Number(event.currentTarget.value))}>
            {durationOptions}
          </VoicePicker>
        </Row>
        <Row title={tr("desktop_voice_recognition_source")} desc={sourceDescription(model.recognitionRoute)} align="center">
          <VoicePicker aria-label={tr("desktop_voice_recognition_source")} value={displayDraft.recognition.source} onChange={(event) => updateDraft((current) => ({ ...current, recognition: { ...current.recognition, source: event.target.value } }))}>
            {SOURCE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{tr(option.label)}</option>)}
            {!SOURCE_OPTIONS.some((option) => option.value === displayDraft.recognition.source) && <option value={displayDraft.recognition.source}>{tr("desktop_voice_unknown_source")}</option>}
          </VoicePicker>
        </Row>
        {inputNotice && <div className="voice-notice">{inputNotice}</div>}
        {displayDraft.recognition.source === 'offline' && (
        <Row title={tr('audio_offline_recognition_models')} desc={tr("audio_offline_recognition_hint")} align="center">
          <VoicePicker aria-label={tr('audio_offline_recognition_models')} value={recognitionModelValue} onChange={(event) => updateDraft((current) => ({ ...current, recognition: { ...current.recognition, offlineModelId: event.target.value === 'language-default' ? null : event.target.value } }))}>
            <option value="language-default">{tr('audio_language_default_model')}</option>
            {model.models.filter((entry) => entry.kind === 'stt').map((entry) => <option key={entry.modelId} value={entry.modelId}>{entry.displayName} · {entry.state.type === 'ready' ? tr('apps_installed') : entry.state.type === 'not-installed' ? tr('settings_linux_not_installed') : tr("desktop_voice_model_pending")}</option>)}
            {displayDraft.recognition.offlineModelId && !model.models.some((entry) => entry.modelId === displayDraft.recognition.offlineModelId) && <option value={displayDraft.recognition.offlineModelId}>{tr("desktop_voice_unknown_model")}</option>}
          </VoicePicker>
        </Row>
        )}
        {displayDraft.recognition.source === 'provider' && cloudFields('recognition', displayDraft.recognition.cloud)}
        <div className="voice-trial">
          <span id={inputNoticeId}>{tr(cloudInput ? 'audio_cloud_input_notice' : offlineInput ? 'audio_test_local' : 'audio_system_notice')}</span>
          <button type="button" aria-describedby={inputNoticeId} disabled={trial ? trial !== 'listen' : dirty || saving} onClick={tryInput}>
            <Icon name={trial === 'listen' ? 'stop' : 'mic'} size={15} />
            {trial === 'listen' ? tr('common_cancel') : cloudInput ? tr('audio_try_cloud') : tr('audio_try_input')}
          </button>
        </div>
        {transcript && <div role="status" className="voice-transcript">{transcript}</div>}
      </VoiceSection>
      <VoiceSection icon="waveform" title={tr('settings_section_voice_output')}>
        <Row title={tr("desktop_voice_speech_source")} desc={sourceDescription(model.speechRoute)} align="center">
          <VoicePicker aria-label={tr("desktop_voice_speech_source")} value={displayDraft.speech.source} onChange={(event) => updateDraft((current) => ({ ...current, speech: { ...current.speech, source: event.target.value, voice: current.speech.voice?.source === event.target.value ? current.speech.voice : null } }))}>
            {SOURCE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{tr(option.label)}</option>)}
            {!SOURCE_OPTIONS.some((option) => option.value === displayDraft.speech.source) && <option value={displayDraft.speech.source}>{tr("desktop_voice_unknown_source")}</option>}
          </VoicePicker>
        </Row>
        {outputNotice && outputNotice !== inputNotice && <div className="voice-notice">{outputNotice}</div>}
        {displayDraft.speech.source === 'offline' && (
        <Row title={tr('audio_offline_speech_models')} desc={tr("desktop_voice_offline_speech_hint")} align="center">
          <VoicePicker aria-label={tr('audio_offline_speech_models')} value={speechModelValue} onChange={(event) => updateDraft((current) => ({ ...current, speech: { ...current.speech, offlineModelId: event.target.value === 'language-default' ? null : event.target.value, voice: null } }))}>
            <option value="language-default">{tr('audio_language_default_model')}</option>
            {model.models.filter((entry) => entry.kind === 'tts').map((entry) => <option key={entry.modelId} value={entry.modelId}>{entry.displayName} · {entry.state.type === 'ready' ? tr('apps_installed') : entry.state.type === 'not-installed' ? tr('settings_linux_not_installed') : tr("desktop_voice_model_pending")}</option>)}
            {displayDraft.speech.offlineModelId && !model.models.some((entry) => entry.modelId === displayDraft.speech.offlineModelId) && <option value={displayDraft.speech.offlineModelId}>{tr("desktop_voice_unknown_model")}</option>}
          </VoicePicker>
        </Row>
        )}
        {displayDraft.speech.source === 'provider' && cloudFields('speech', displayDraft.speech.cloud)}
        {displayDraft.speech.source !== 'provider' && (
          <Row title={tr("desktop_voice_voice")} align="center">
            <VoicePicker aria-label={tr("desktop_voice_speech_voice")} value={speechVoiceValue} onChange={(event) => updateDraft((current) => {
              const voice = voiceSelectionFromValue(event.target.value, model.voiceOptions);
              if (!voice) return { ...current, speech: { ...current.speech, voice: null } };
              return { ...current, speech: { ...current.speech, source: voice.source, offlineModelId: voice.source === 'offline' ? voice.modelId ?? null : current.speech.offlineModelId, voice } };
            })}>
              <option value="automatic">{tr("desktop_voice_automatic_voice")}</option>
              {unresolvedVoiceValue && <option value={unresolvedVoiceValue}>{tr("desktop_voice_unknown_voice")}{displayDraft.speech.voice?.id}</option>}
              {systemVoices.map((voice) => <option key={voice.id} value={`system:${voice.id.replace(/^system:/, '')}`}>{voice.label}</option>)}
              {offlineVoices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}{tr("desktop_voice_offline_suffix")}</option>)}
            </VoicePicker>
          </Row>
        )}
        {displayDraft.speech.source === 'provider' ? (
          <Row title={tr('desktop_voice_speech_rate')} desc={displayDraft.rate === 1 ? tr("desktop_voice_cloud_rate") : tr('desktop_voice_cloud_rate_saved', displayDraft.rate.toFixed(2))} align="center">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12.5, color: t.text3 }}>1.0×</span>
              {displayDraft.rate !== 1 && <button type="button" onClick={() => updateDraft((current) => ({ ...current, rate: 1 }))} style={ghostButtonStyle(t)}>{tr("audio_cloud_rate_reset")}</button>}
            </div>
          </Row>
        ) : (
          <Row title={tr('desktop_voice_speech_rate')} align="center">
            <div className="voice-rate">
              <input type="range" min={0.5} max={2} step={0.05} value={displayDraft.rate}
                aria-label={tr("desktop_voice_speech_rate")} aria-valuetext={`${displayDraft.rate.toFixed(2)}×`}
                onPointerDown={() => setRateInput('pointer')} onLostPointerCapture={() => setRateInput(null)}
                onPointerUp={() => setRateInput(null)} onPointerCancel={() => setRateInput(null)}
                onBlur={() => setRateInput(null)}
                onChange={(event) => {
                  setRateInput(current => current ?? 'keyboard');
                  updateDraft((current) => ({ ...current, rate: Number(event.target.value) }));
                }} />
              <span aria-hidden="true">{displayDraft.rate.toFixed(2)}×</span>
            </div>
          </Row>
        )}
        <Row title={tr("desktop_voice_autoplay")} desc={tr("desktop_voice_autoplay_hint")} align="center">
          <Toggle label={tr("desktop_voice_autoplay")} value={displayDraft.autoPlayReplies}
            onChange={(autoPlayReplies) => updateDraft((current) => ({ ...current, autoPlayReplies }))} />
        </Row>
        <div className="voice-trial">
          {cloudSpeech && <span id={outputNoticeId}>{tr('audio_cloud_output_notice')}</span>}
          <button type="button" aria-describedby={cloudSpeech ? outputNoticeId : undefined}
            disabled={trial ? trial !== 'speak' : menus.speech.needsSelection} onClick={trial === 'speak' ? stopTrial : previewVoice}>
            <Icon name={trial === 'speak' ? 'stop' : 'play'} size={15} />
            {trial === 'speak' ? tr('composer_stop') : cloudSpeech ? tr('audio_preview_cloud') : tr('voice_preview')}
          </button>
        </div>
      </VoiceSection>

      {(audioConfigurationError || operationError || model.notices.length > 0) && <div role="status" aria-live="polite" style={{ padding: '0 0 16px', color: t.danger, fontSize: 12.5, lineHeight: 1.5 }}>
        {audioConfigurationError || voiceTrialError(operationError)}
      </div>}
      <VoiceSection icon="chat" title={tr("audio_conversation_section")}>
        <Row title={tr("desktop_voice_conversation_mode")} desc={displayDraft.conversation.mode === 'realtime' ? (realtimeReady ? tr('settings_status_available') : realtime?.reason ?? tr(dirty && !confirmed ? 'desktop_voice_check_capability' : 'desktop_voice_realtime_host_unavailable')) : tr('audio_agent_explanation')} align="center">
          <VoicePicker aria-label={tr("desktop_voice_voice_mode")} value={displayDraft.conversation.mode} onChange={(event) => updateDraft((current) => ({ ...current, conversation: { ...current.conversation, mode: event.target.value } }))}>
            <option value="agent">{tr("audio_agent_conversation")}</option>
            <option value="realtime">{tr("audio_realtime_conversation")}{realtimeReady ? '' : tr("desktop_voice_realtime_suffix")}</option>
          </VoicePicker>
        </Row>
        {displayDraft.conversation.mode === 'agent' && (
          <Row title={tr('desktop_voice_flow_use_now')} desc={tr('desktop_voice_flow_use_now_hint')} align="center">
            <Toggle label={tr('desktop_voice_flow_use_now')} value={bridge.bootstrap?.settings?.voiceFlowUseNow === true}
              onChange={enabled => void bridge.setVoiceFlowUseNow(enabled)} />
          </Row>
        )}
        {displayDraft.conversation.mode === 'realtime' && <><Row title={tr('audio_independent')} desc={tr('audio_independent_guide')}>{null}</Row><Row title={tr("desktop_voice_interaction")} desc={tr(displayDraft.conversation.interaction === "interruptible" ? "audio_duplex_hint" : "desktop_voice_turn_hint")} align="center"><VoicePicker aria-label={tr("desktop_voice_realtime_interaction")} value={displayDraft.conversation.interaction} onChange={(event) => updateDraft((current) => ({ ...current, conversation: { ...current.conversation, interaction: event.target.value } }))}><option value="turn_based">{tr("audio_realtime_turn_based")}</option><option value="interruptible">{tr("audio_realtime_interruptible")}</option></VoicePicker></Row>{cloudFields('conversation', displayDraft.conversation.cloud)}</>}
        {recordingTarget && !dirty && <Row title={tr('audio_send_recording')} desc={tr('audio_recording_disclosure')}>
          <span style={{ color: t.text2 }}>{recordingTarget.model}</span>
        </Row>}
        <details className="voice-guide">
          <summary>{tr('audio_send_chat')}</summary>
          <p>{tr('audio_chat_guide')}</p>
        </details>
      </VoiceSection>
      </fieldset>
      <VoiceSettingsDisclosure title={tr('audio_settings_offline_models')} detail={tr('desktop_voice_installed_count', model.models.filter((entry) => entry.state.type === 'ready').length)} initiallyOpen={displayDraft.recognition.source === 'offline' || displayDraft.speech.source === 'offline' || model.models.some((entry) => ['downloading', 'failed'].includes(entry.state.type))}>
      <Card>
        <div style={{ padding: "12px 18px", color: t.text3, fontSize: 12 }}>{tr("audio_offline_models_hint")}</div>
        {model.models.map((entry) => {
          const busy = ['queued', 'downloading', 'verifying', 'extracting'].includes(entry.state.type);
          const action = entry.state.type === 'ready' ? tr("common_delete") : busy ? tr("common_cancel") : entry.state.type === 'failed' ? tr("common_retry") : tr("voice_offline_download");
          return <Row key={entry.modelId} title={entry.displayName} desc={`${entry.kind === 'stt' ? tr("desktop_voice_recognition") : tr("audio_settings_output")} · ${formatBytes(entry.approxSizeBytes)}${entry.state.type === 'failed' ? ` · ${entry.state.message}` : ''}`} align="center"><div style={{ display: 'flex', alignItems: 'center', gap: 10 }}><span style={{ fontSize: 12, color: entry.state.type === 'failed' ? t.danger : t.text3 }}>{tr(MODEL_STATE_LABELS[entry.state.type])}{modelProgress(entry) ? ` ${modelProgress(entry)}` : ''}</span><button type="button" onClick={() => changeModel(entry)} style={ghostButtonStyle(t, false, entry.state.type === 'ready')}>{action}</button></div></Row>;
        })}
      </Card>

      </VoiceSettingsDisclosure>
      <VoiceSettingsDisclosure title={tr('audio_settings_advanced')} initiallyOpen={snapshot.permissions.microphone !== 'granted'}>
      <Card title={tr('settings_parity_permissions')}>
        <Row title={tr('voice_microphone')} desc={tr('desktop_voice_status', permissionLabel(model.microphonePermission))} align="center">{model.microphonePermission === 'denied' ? <button type="button" onClick={() => void bridge.openSystemSettings('microphone')} style={ghostButtonStyle(t)}>{tr("desktop_voice_open_settings")}</button> : model.microphonePermission === 'prompt' ? <button type="button" onClick={() => requestPermissions('microphone')} style={ghostButtonStyle(t)}>{tr("desktop_voice_request_permission")}</button> : <span style={{ color: t.text3, fontSize: 12.5 }}>{permissionLabel(model.microphonePermission)}</span>}</Row>
        {['system', 'automatic'].includes(displayDraft.recognition.source) && <Row title={tr("desktop_voice_system_speech")} desc={tr('desktop_voice_status', permissionLabel(model.speechPermission))} align="center">{model.speechPermission === 'denied' || model.speechPermission === 'restricted' ? <button type="button" onClick={() => void bridge.openSystemSettings('speech_recognition')} style={ghostButtonStyle(t)}>{tr("desktop_voice_open_settings")}</button> : model.speechPermission === 'not_determined' ? <button type="button" onClick={() => requestPermissions('speech')} style={ghostButtonStyle(t)}>{tr("desktop_voice_request_permission")}</button> : <span style={{ color: t.text3, fontSize: 12.5 }}>{permissionLabel(model.speechPermission)}</span>}</Row>}
        <Row title={tr("desktop_voice_native_service")} desc={snapshot.helper.message ?? tr("desktop_voice_local_processing")} align="center"><span style={{ color: t.text3, fontSize: 12.5 }}>{snapshot.helper.state === "running" ? tr('settings_status_available') : tr("desktop_voice_check")}</span></Row>
      </Card>
        <Card title={tr("desktop_voice_actual")}>
          <Row title={tr("desktop_voice_recognition")} desc={model.actualRecognition}>{null}</Row>
          <Row title={tr('audio_settings_output')} desc={model.actualSpeech}>{null}</Row>
          <Row title={tr("desktop_voice_custom_language")} desc={tr("desktop_voice_language_hint")} align="center"><input aria-label={tr("desktop_voice_custom_voice_language")} disabled={saving} value={displayDraft.language} onChange={(event) => updateDraft((current) => ({ ...current, language: event.target.value.trim() || AUDIO_LANGUAGE_AUTO }))} style={inputStyle(t)} /></Row>
        </Card>
      </VoiceSettingsDisclosure>
      {showSaveBar && <div className="voice-save" ref={saveBar}>
        <Card>
          <Row title={tr('desktop_voice_save')} desc={<span role="status" style={{ color: saveError && !saving && !conflict ? t.danger : undefined }}>
            {conflict ? tr('audio_settings_changed') : saving ? tr('audio_settings_saving')
              : missingModel ? `${operationLabel(missingModel)} · ${tr('composer_select_model')}` : saveError || tr('desktop_voice_unsaved')}
          </span>} align="center">
            {!saving && <div style={{ display: 'flex', gap: 10 }}>
              <button type="button" style={ghostButtonStyle(t)} onClick={discardDraft}>
                {conflict ? tr('audio_reload') : tr('common_cancel')}
              </button>
              {!conflict && <button type="button" className="voice-apply" disabled={!!trial || !!missingModel} onClick={() => void save()} style={ghostButtonStyle(t)}>{tr('audio_apply_selection')}</button>}
            </div>}
          </Row>
        </Card>
      </div>}
    </div>
  );
}

function VoiceSettingsDisclosure({ title, detail, initiallyOpen, children }: { title: string; detail?: string; initiallyOpen?: boolean; children: ReactNode }) {
  const [expanded, setExpanded] = useState(Boolean(initiallyOpen));
  useEffect(() => { if (initiallyOpen) setExpanded(true); }, [initiallyOpen]);
  return <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)} className="voice-disclosure">
    <summary>
      {title}{detail && <span>{detail}</span>}
    </summary>
    {children}
  </details>;
}
