import type { CallPlayback, CallTask, DirectVoicePort } from './direct-voice';
import type { ConversationCall } from './VoiceComposer';
import { callTaskSubmission } from './call-task';
import { openCallMicrophone } from './call-microphone';
import { downloadAttachment, type MessageAttachment } from './attachments';
import { executionCommand, sharedBotUsable } from './execution';
import type { SpeechInputApi } from './voice-input';

export interface RemoteVoiceTarget extends Pick<DirectVoicePort, 'submit' | 'current'> {
  busy: boolean;
}
export type BrowserCallTarget = ConversationCall | RemoteVoiceTarget;

/** A Team Bot's voice is delivered by its own host after approval. Never
 * route a Team reply through the foreground user's personal speech profile. */
function teamSpeech(target: ConversationCall, messageId: string, changeId: string, file: MessageAttachment, current: () => boolean): CallPlayback {
  const abort = new AbortController();
  const element = new Audio();
  let url: string | undefined, settle: (() => void) | undefined;
  const valid = () => current() && target.workspace.getSnapshot().messages.some(message => message.id === messageId
    && message.changeId === changeId && !message.recalled && message.voiceReply?.state === 'ready'
    && message.attachments?.some(row => row.attachmentId === file.attachmentId && !row.revoked && row.sha256 === file.sha256));
  let unsubscribe: (() => void) | undefined;
  function clear() {
    unsubscribe?.();
    unsubscribe = undefined;
    element.onended = element.onerror = null;
    element.pause();
    element.removeAttribute('src');
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    settle?.();
  }
  unsubscribe = target.workspace.subscribe(() => { if (!valid()) { abort.abort(); clear(); } });
  const done = (async () => {
    if (!valid()) return;
    const bytes = await downloadAttachment(target.workspace.api, { teamId: target.teamId, generation: target.generation }, file, abort.signal);
    if (abort.signal.aborted || !valid()) return;
    url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    element.src = url;
    await new Promise<void>((resolve, reject) => {
      settle = resolve;
      element.onended = resolve.bind(null, undefined);
      element.onerror = () => reject(new Error('PLAYBACK_FAILED'));
      void element.play().catch(reject);
    });
  })().finally(clear);
  return { done, async stop() { abort.abort(); clear(); } };
}

function authorized(target: BrowserCallTarget | undefined) {
  if (!target) return false;
  if ('submit' in target) return target.current();
  const snap = target.workspace.getSnapshot();
  return !snap.offline && !snap.messagingConnecting && snap.uid === target.uid && snap.team?.id === target.teamId
    && snap.team.generation === target.generation && snap.selectedConversationId === target.conversationId
    && snap.conversation?.kind === 'bot_dm' && snap.conversation.participants.includes('user:' + target.uid)
    && snap.conversation.participants.includes('shared_bot:' + target.botId)
    && !snap.blockedBotIds.includes(target.botId)
    && snap.bots.some(card => card.sharedBotId === target.botId && sharedBotUsable(card) && card.availability !== 'offline');
}

/** One subscription to the current conversation. React forwards updates from
 * the existing task observer. A voice call adds no timer-based task reads. */
export function browserBotPort(api: SpeechInputApi, target: () => BrowserCallTarget | undefined) {
  const id = crypto.randomUUID();
  let observing: (() => void) | undefined;
  let closed = false;
  const current = () => !closed && authorized(target());
  const submit: DirectVoicePort['submit'] = async (text, assignmentId) => {
    const to = target();
    if (!current() || !to) throw new Error('ACCESS_LOST');
    if ('submit' in to) return to.submit(text, assignmentId);
    const send = callTaskSubmission({ teamId: to.teamId, generation: to.generation, conversationId: to.conversationId,
      sharedBotId: to.botId, assignmentId, text, voiceTurn: true },
      command => {
        if (!current()) throw new Error('ACCESS_LOST');
        return to.workspace.api.messages<{ tasks: { taskId: string }[] }>(command);
      });
    const receipt = await send();
    const taskId = receipt.tasks?.length === 1 ? receipt.tasks[0]?.taskId : undefined;
    if (!taskId) throw new Error('NO_RECEIPT');
    return {
      id: taskId,
      observe(stage, result) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const refresh = () => {
          const live = target();
          if (!live || 'submit' in live || !current()) return;
          const task = live.tasks.find(task => task.taskId === taskId && task.sharedBotId === to.botId
            && task.conversationId === to.conversationId && task.requester.uid === to.uid && task.requester.generation === to.generation);
          if (task && ['waiting','awaiting_approval','authorization_required'].includes(task.state)) { stage('approval'); return; }
          if (task && !['queued','running','completed'].includes(task.state)) { result(); return; }
          const message = live.workspace.getSnapshot().messages.find(row => row.taskId === taskId && !row.waitId && row.author.kind === 'shared_bot'
            && row.author.sharedBotId === to.botId && (!task?.replyId || row.id === task.replyId));
          if (!message) { stage('thinking'); return; }
          if (message.recalled) { result(); return; }
          const voice = message.voiceReply;
          if (voice?.state === 'pending' && !timedOut) {
            // The service owns the grant expiry. Bound only our local wait,
            // independent of clock skew or duplicate subscription updates.
            stage('thinking', message.text);
            timer ??= setTimeout(() => { timedOut = true; refresh(); }, 45_000);
            return;
          }
          const file = voice?.state === 'ready' && message.attachments?.find(item => !item.revoked && item.mime === 'audio/wav');
          result({ text: message.text, ...(file ? { play: () => teamSpeech(to, message.id, message.changeId, file, current) } : {}) });
        };
        observing = refresh;
        refresh();
        return () => { observing = undefined; clearTimeout(timer); };
      },
      async cancel() {
        if (!current()) throw new Error('ACCESS_LOST');
        await to.workspace.api.messages(executionCommand({ teamId: to.teamId, generation: to.generation }, 'cancelTask', { taskId }));
      },
    } satisfies CallTask;
  };
  const port: DirectVoicePort = {
    current,
    allow: async () => (await api({ action: 'call', id })).status === 'allowed',
    open: openCallMicrophone,
    async recognize(pcm) {
      const answer = await api({ action: 'utterance', id, pcm });
      if (answer.status === 'expired' || answer.status === 'denied') throw new Error('ACCESS_LOST');
      if (answer.status !== 'transcribed') throw new Error('UNAVAILABLE');
      return answer.text;
    },
    async release() {
      closed = true;
      if ((await api({ action: 'close', id })).status !== 'closed') throw new Error('CLOSE_UNCONFIRMED');
    },
    submit,
  };
  return { port, refresh() { observing?.(); } };
}
