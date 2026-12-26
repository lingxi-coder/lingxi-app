import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { ToolCall } from '../../src/renderer/components/ToolCall';
import { AskUserQuestionPrompt } from '../../src/renderer/components/AskUserQuestionPrompt';
import '../../src/renderer/global.css';
import { audioConfigurationDefaults } from '../../src/shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot, type NativeAudioOperationResponse } from '../../src/shared/nativeAudio';
import type { QuestionAudio } from '../../src/renderer/components/useQuestionDictation';

const audioSnapshot = defaultNativeAudioSnapshot();
audioSnapshot.permissions = { ...audioSnapshot.permissions, microphone: 'granted', speech: 'authorized' };
audioSnapshot.recognizerAvailable = true;
audioSnapshot.localeTag = 'en-US';
audioSnapshot.capabilities!.supported_operations = ['listen'];
let resolveListen: ((response: NativeAudioOperationResponse) => void) | undefined;
const events: string[] = [];
let heldRelease: Promise<void> | undefined;
let release: (() => void) | undefined;
const audio: QuestionAudio = {
  activeSession: { sessionId: 'fixture', projectPath: '' }, bootstrap: null, audioSnapshot,
  async audioRequest() {
    events.push('refresh');
    return { type: 'snapshot', snapshot: audioSnapshot };
  },
  async audioRetainFlow(_, id, retain) {
    events.push((retain ? 'retain:' : 'release:') + id);
    if (!retain) await heldRelease;
  },
  audioExecute(_, __, ___, lease) {
    events.push('listen:' + lease?.leaseId);
    return new Promise(resolve => { resolveListen = resolve; });
  },
  async audioFinishListen(lease) {
    events.push('finish:' + lease?.leaseId);
    resolveListen?.({ snapshot: audioSnapshot, result: { type: 'transcript', text: 'dictated answer', language: 'en-US' } });
  },
  async audioCancel(lease) {
    events.push('cancel:' + lease?.leaseId);
    resolveListen?.({ snapshot: audioSnapshot, result: { type: 'transcript', text: 'late answer', language: 'en-US' } });
  },
};
const listeners = new Set<(event: unknown) => void>();
Object.assign(window, {
  events,
  failAndHoldRelease() {
    heldRelease = new Promise(resolve => { release = resolve; });
    resolveListen?.({ snapshot: audioSnapshot,
      result: { type: 'failed_without_resource', error: { kind: 'unavailable', message: 'Cloud audio quota exhausted' } } });
  },
  resumeRelease() { release?.(); heldRelease = undefined; },
  lingxi: { audio: {
    onEvent(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } },
  emitLevel(level: number) {
    for (const listener of listeners) listener({ type: 'input_level', owner: { kind: 'ui', id: '1' }, level });
  },
  listenerCount: () => listeners.size,
});

const question = '这次统一语音服务，要不要同时纳入 provider 原生实时语音对话（双向音频、打断、会话管理）？';
function forAccount(id: 'A' | 'B'): QuestionAudio {
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  voice.recognition.cloud = { binding: 'follow_session', profileId: null, modelId: null };
  return {
    ...audio,
    bootstrap: {
      settings: { voice, voiceRevision: 1 },
      providerAccountSnapshot: {
        storeScope: 's', configRevision: 1,
        accounts: ['A', 'B'].map(accountId => ({
          accountId, enabled: true, identityGeneration: 1, displayName: 'Studio ' + accountId,
          executionBindingId: 'openai', credentialRef: { storeScope: 's' },
        })),
        health: [{ accountId: 'A', identityGeneration: 1, status: 'quota_exhausted' }],
      },
    } as unknown as QuestionAudio['bootstrap'],
    audioSnapshot: {
      ...audioSnapshot,
      capabilities: { ...audioSnapshot.capabilities!, supported_operations: ['listen', 'record'] },
      sessionContext: { sessionId: 'fixture', profileId: 'openai',
        accountScope: JSON.stringify({ store_scope: 's', account_id: id, identity_generation: 1 }) },
      providerCapabilities: [{ kind: 'recognition', profileId: 'openai', providerId: 'openai', supported: true,
        readiness: 'ready', defaultModelId: 'm', modelIds: ['m'] }],
    },
  };
}

function Fixture() {
  const [account, setAccount] = useState<'A' | 'B'>();
  const [ready, setReady] = useState(true);
  const [id, setId] = useState(1);
  const [open, setOpen] = useState<boolean>();
  const [result, setResult] = useState('');
  const params = new URLSearchParams(location.search);
  const theme = tokens(params.get('theme') === 'dark');
  const pending = params.has('pending');
  return <Theme.Provider value={theme}><main style={{ background: theme.windowBg, minHeight: '100vh', padding: 24, fontFamily: '-apple-system, sans-serif', '--conversation-gutter': '0px', '--conversation-width': '860px' } as React.CSSProperties}>
    {pending && <button hidden id="quota" onClick={() => setAccount('A')}>A</button>}
    {pending ? <AskUserQuestionPrompt onAudioSettings={() => setAccount('B')} audio={account ? forAccount(account) : ready ? audio : { ...audio, audioSnapshot: defaultNativeAudioSnapshot() }} request={{ request_id: id, questions: [{ question, header: '范围', multi_select: false, options: [{ label: '同时纳入原生实时对话', description: '双向音频、打断与会话管理' }, { label: '先统一基础语音', description: '后续再扩展' }] }] }} onSubmit={(_, answers) => setResult(JSON.stringify(answers))} onCancel={() => setResult('cancelled')} />
      : <ToolCall item={{ type: 'tool', id: 'ask', tool: 'AskUserQuestion', status: 'done', view: { verb: 'generic', label: 'AskUserQuestion', title: 'AskUserQuestion' }, nativeOutput: { questions: [{ question }], answers: { [question]: '同时纳入原生实时对话' } } }} open={open} onSetOpen={(_, value) => setOpen(value)} />}
    <output>{result}</output>
    <button hidden id="toggle-ready" onClick={() => setReady(value => !value)} />
    <button hidden id="replace" onClick={() => setId(id + 1)} />
  </main></Theme.Provider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
