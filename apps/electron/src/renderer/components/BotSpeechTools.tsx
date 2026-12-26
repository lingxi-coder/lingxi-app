import { BotSpeechTools as SharedTools, type SpeechToolsProps } from '../../../../../packages/teams/BotSpeechTools';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { directBotPort, knownPlaybackWarning, type CallTarget } from '../audio/directBotCall';

export function BotSpeechTools(props: Omit<SpeechToolsProps<CallTarget>, 'bind' | 'theme' | 'tr' | 'busy'>) {
  return <SharedTools {...props} bind={directBotPort} playbackWarning={knownPlaybackWarning} theme={useT()} tr={tr}
    busy={!!props.call && 'bridge' in props.call && props.call.bridge.running} />;
}
