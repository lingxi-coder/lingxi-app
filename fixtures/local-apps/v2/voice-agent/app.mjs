const agent = window.localApp?.agent;
const voice = agent?.voice;
const language = 'zh-CN';
const byId = id => document.getElementById(id);
const draft = byId('draft'), listen = byId('listen'), speak = byId('speak');
const send = byId('send'), cancel = byId('cancel'), answer = byId('answer');
const status = byId('status');
let support, mode = 'idle';

function update(next, message) {
  mode = next;
  status.textContent = message;
  const listening = mode === 'listening';
  const speaking = mode === 'speaking';
  draft.readOnly = mode !== 'idle';
  listen.textContent = listening ? '结束听写' : '开始听写';
  listen.disabled = !support?.listen || (!listening && mode !== 'idle');
  cancel.hidden = !listening;
  send.disabled = !agent?.ask || mode !== 'idle';
  speak.hidden = !support?.speak || !answer.textContent || answer.textContent.length > 4096;
  speak.textContent = speaking ? '停止朗读' : '朗读回答';
  speak.disabled = !speaking && mode !== 'idle';
}

function explain(error) {
  const hints = {
    cancelled: '已停止，输入的文字已保留。',
    no_speech: '没有听清，请再试一次或直接打字。',
    permission_denied: '请在应用库启用 Agent，并允许麦克风访问。',
    busy: '语音设备正在使用中，请稍后再试。',
    timeout: '语音处理超时，请检查语音设置。',
  };
  return hints[error?.code] ?? '语音暂不可用。请检查系统权限和灵犀的语音设置。';
}

listen.addEventListener('click', async () => {
  if (mode === 'listening') {
    try { await voice.finishListening(); } catch (error) { status.textContent = explain(error); }
    return;
  }
  update('listening', '请说普通话，说完后稍停片刻或点「结束听写」。');
  try {
    const { text } = await voice.listen({ language });
    draft.value += text;
    update('idle', '请核对听写内容，确认后再发送。');
    draft.focus();
  } catch (error) { update('idle', explain(error)); }
});

async function stopVoice() {
  try { await voice.cancel(); } catch (error) { status.textContent = explain(error); }
}
cancel.addEventListener('click', stopVoice);

draft.form.addEventListener('submit', async event => {
  event.preventDefault();
  if (mode !== 'idle' || !agent?.ask) return;
  const text = draft.value.trim();
  if (!text) { status.textContent = '请先输入问题。'; draft.focus(); return; }
  update('sending', '正在等待回答…');
  try {
    const { newMessages } = await agent.ask(text);
    const reply = newMessages.findLast(message => message.role === 'assistant' && typeof message.content === 'string');
    if (!reply?.content.trim()) throw new Error('empty_reply');
    answer.textContent = reply.content;
    byId('answerTitle').textContent = '回答';
    byId('result').hidden = false;
    draft.value = '';
    update('idle', '已收到回答。');
  } catch {
    update('idle', '未收到完整回答。问题已保留，请检查应用的 Agent 设置和网络。');
  }
});

async function speakAnswer() {
  if (mode === 'speaking') return stopVoice();
  update('speaking', '正在朗读…');
  try {
    await voice.speak(answer.textContent, { language, rate: 0.9 });
    update('idle', '朗读完成。');
  } catch (error) { update('idle', explain(error)); }
}
speak.addEventListener('click', speakAnswer);

try { support = await voice?.capabilities(); } catch { /* Typed requests remain available. */ }
update('idle', support?.listen ? '可以开始听写，也可以直接打字。' : '可直接打字。听写需要麦克风与本机语音。');
if (!agent?.ask) update('idle', '请在支持语音问答的新版灵犀桌面端中打开。');
