import { useMemo, useRef } from 'react';
import { BotSpeechTools } from '../../../../packages/teams/BotSpeechTools';
import { browserBotPort, type BrowserCallTarget } from '../../../../packages/teams/direct-bot-port';
import { useTeamsText } from '../../../../packages/teams/i18n';
import { speechLabels } from '../../../../packages/teams/speech-labels';
import { startBrowserTeamVoice } from '../../../../packages/teams/voice-capture';
import type { BotSpeechSlotProps } from '../../../../packages/teams/VoiceComposer';
import type { LiveWire } from '../../../../packages/teams/live-voice';
import { browserSpeech } from './localSpeech';

type Props = Omit<BotSpeechSlotProps, 'call'> & { call?: BrowserCallTarget; locale?: string; raw?: LiveWire };
export function WebSpeechTools({ locale = 'en', ...props }: Props) {
  const labels = useTeamsText(locale);
  const lang = labels.locale === 'zh-Hans' ? 'zh-CN' : labels.locale === 'zh-Hant' ? 'zh-TW'
    : labels.locale === 'en' ? 'en-US' : labels.locale === 'ko' ? 'ko-KR' : 'ja-JP';
  const missing = useRef(false);
  const current = useRef(props);
  current.current = props;
  const api = useMemo(() => browserSpeech(lang, kind => {
    missing.current = false;
    return window.confirm(current.current.name + '\n' + labels(kind === 'file' ? 'teams_speech_allow_file' : 'teams_speech_allow_call')
      + '\n' + labels(kind === 'file' ? 'teams_speech_hint' : 'teams_speech_call_hint'));
  }, () => { missing.current = true; }, () => current.current.disabled ? undefined : current.current.name), [lang]);
  const translate = speechLabels(labels);
  return <BotSpeechTools {...props} key={lang} api={api} record={startBrowserTeamVoice}
    busy={props.call && 'submit' in props.call && props.call.busy}
    tr={key => missing.current && ['bots_input_denied','bots_input_permission'].includes(key) ? labels('teams_speech_unavailable') : translate(key)}
    theme={{ surface: 'var(--surface, Canvas)', text: 'var(--text, CanvasText)', accent: 'var(--accent, #206bdb)' }}
    bind={browserBotPort} />;
}
