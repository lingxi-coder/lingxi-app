import type { RemoteVoiceTarget } from '../../../../packages/teams/direct-bot-port';
import type { SessionController } from './remoteClient';
import { localPlayback } from '../teams/localSpeech';

export function remoteBotVoice(controller: SessionController, authorized: () => boolean, busy: boolean, lang: string): RemoteVoiceTarget {
  const epoch = controller.imageEpoch;
  const current = () => authorized() && !!epoch && epoch === controller.imageEpoch && controller.getState().status === 'live';
  return {
    current, busy,
    async submit(text, id) {
      if (!current()) throw new Error('ACCESS_LOST');
      const turn = await controller.submitVoice(text, id);
      return {
        id: String(turn),
        observe(stage, result) {
          const update = () => {
            if (!current()) return;
            const reply = controller.voiceResult(turn);
            if (reply === undefined) {
              const pending = controller.getState().pending;
              stage(pending.permissions.length || pending.questions.length || pending.computer_access.length ? 'approval' : 'thinking');
            } else if (!reply) result();
            else result({ text: reply, play: () => localPlayback(reply, lang) });
          };
          const off = controller.subscribe(update);
          update();
          return off;
        },
        async cancel() {
          if (!current()) throw new Error('ACCESS_LOST');
          await controller.cancelVoice(turn);
        },
      };
    },
  };
}
