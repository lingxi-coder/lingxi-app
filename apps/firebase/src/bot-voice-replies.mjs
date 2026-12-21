import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { botId, hash, same, SharedBotError } from './shared-bots.mjs';
import { validTeamMedia } from './team-media-format.mjs';
import { attachmentLimits } from './team-attachment-limits.mjs';

const deny = (status, code) => { throw new SharedBotError(status, code); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const lifetimeMs = 10 * 60_000;
const leaseMs = 90_000;
const maxPending = 32;
const maxAttempts = 3;
const pending = (deployment, now) => (deployment?.replyVoices ?? []).filter(job => job.expiresAt > now);

// The regular, authenticated listHostTasks read already fetched each deployment.
// No additional listener, query or timer is needed to discover a new reply.
export function voiceJobs(byDeployment, now) {
  const jobs = [];
  for (const [deploymentId, deployment] of byDeployment) {
    for (const job of pending(deployment, now)) {
      if ((job.until ?? 0) <= now && job.attempts < maxAttempts) jobs.push({ deploymentId, taskId: job.taskId, preset: job.preset });
    }
  }
  return jobs.length ? { voiceJobs: jobs } : {};
}

/** Called only on the publishing path, after any maintainer edits. Never
 * enqueue a draft, a refusal, a restricted body, or a service's reply. */
export async function enqueueVoice(tx, team, task, gate, result, now, replyId, changeId) {
  const preference = result.voiceReply;
  if (!preference || team.parent.id !== 'teams' || result.outcome !== 'completed' || !result.text?.trim()
    || result.mediaUnsupported || result.fileInputLimited || task.unverifiedOperations > 0
    || task.delegation || task.scheduledOccurrence || task.managedScheduleId || task.cancelRequestedAt
    || !gate.allowed || gate.restricted || !['channel', 'bot_dm'].includes(gate.c.kind)
    || !gate.readers.some(member => same(member, task.maintainer))
    || (preference.mode === 'follow' && task.voiceMessage !== true)) return;
  const ref = team.collection('deployments').doc(task.deploymentId);
  const deployment = (await tx.get(ref)).data();
  if (!deployment?.enabled || deployment.sharedBotId !== task.sharedBotId || !same(deployment.owner, task.maintainer)) return;
  const queue = pending(deployment, now);
  if (queue.length >= maxPending) return;
  const expiresAt = now + lifetimeMs;
  const version = hash([task.taskId, replyId, changeId, result.text]);
  const job = { taskId: task.taskId, preset: preference.preset, expiresAt, attempts: 0, version };
  tx.update(ref, { replyVoices: [...queue, job] });
  tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
  const retryUntil = now + 60 * 60_000;
  return { status: { state: 'pending', expiresAt, retryUntil },
    retry: { remaining: 2, expiresAt: retryUntil, preset: preference.preset, textDigest: sha(result.text) } };
}

async function output(store, tx, team, task, bot) {
  if (!task || task.state !== 'completed' || task.cancelRequestedAt || !task.replyId
    || task.sharedBotId !== bot?.identity.sharedBotId || task.deploymentId !== bot.identity.activeDeploymentId
    || bot.identity.state !== 'published' || !store.requesterAuthorized(bot, task)) deny(403, 'TASK_REVOKED');
  const gate = await store.outputGate(tx, team, task, bot, {
    inputGrantIds: task.inputGrantIds, outputAudience: { mode: 'published_inputs' },
  });
  if (!gate.allowed || gate.restricted || !gate.c.memberUids.includes(task.maintainer.uid)
    || !gate.readers.some(member => same(member, task.maintainer))) deny(403, 'TASK_REVOKED');
  return gate;
}

export async function validateVoiceRead(store, tx, team, upload, message) {
  const voice = upload.botVoice;
  if (!voice) return;
  if (message.taskId !== voice.taskId || message.author?.kind !== 'shared_bot' || message.restrictedReply
    || message.changeId !== voice.changeId || sha(message.text) !== voice.textDigest) deny(410, 'ATTACHMENT_REVOKED');
  const [task, bot] = await tx.getAll(team.collection('tasks').doc(voice.taskId), team.collection('sharedBots').doc(message.author.sharedBotId));
  if (task.get('replyId') !== upload.messageId || task.get('conversationId') !== upload.conversationId) deny(410, 'ATTACHMENT_REVOKED');
  await output(store, tx, team, task.data(), bot.data());
}

function checkedWav(base64) {
  const wav = Buffer.from(base64, 'base64');
  // Only the canonical PCM payload produced by the host, no private RIFF
  // chunks, tags, trailing bytes, extra tracks or alternate encodings.
  if (wav.toString('base64') !== base64 || wav.length < 46 || wav.length > 44 + 60 * 32_000
    || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE'
    || wav.toString('latin1', 12, 16) !== 'fmt ' || wav.readUInt32LE(16) !== 16
    || wav.toString('latin1', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44
    || !validTeamMedia('audio/wav', wav)) deny(400, 'UPLOAD_TYPE_MISMATCH');
  return wav;
}

function storeVoice(tx, team, task, identity, message, changeId, wav, now) {
  const attachmentId = botId(['replyVoice', task.taskId, task.replyId]);
  const file = { attachmentId, name: 'Voice.wav', mime: 'audio/wav', byteLength: wav.length, sha256: sha(wav) };
  const ref = team.collection('uploads').doc(attachmentId);
  const { partBytes } = attachmentLimits;
  const parts = Math.ceil(wav.length / partBytes);
  tx.create(ref, { schemaVersion: 1, uploadId: attachmentId, conversationId: task.conversationId,
    messageId: task.replyId, uploader: identity, state: 'attached', parts, createdAt: now, attachedAt: now,
    name: file.name, mime: file.mime, byteLength: file.byteLength, sha256: file.sha256,
    botVoice: { taskId: task.taskId, changeId, textDigest: sha(message.text) } });
  for (let index = 0; index < parts; index++) {
    const data = wav.subarray(index * partBytes, (index + 1) * partBytes).toString('base64');
    tx.create(ref.collection('parts').doc(String(index)), { index, data, at: now });
  }
  return file;
}

/** No reusable command receipt may contain the approved text. A worker
 * can resume its own live claim, and can never complete someone else's. */
export async function processVoice(store, { tx, team, identity, command: { action, payload: p }, now }) {
  if (team.parent.id !== 'teams') deny(403, 'DEPLOYMENT_REQUIRED');
  const { bot, deployment, ref } = await store.checkHost(tx, team, identity, p);
  const queue = pending(deployment, now);
  const job = queue.find(item => item.taskId === p.taskId);
  if (!job) deny(410, 'VOICE_EXPIRED');
  const task = (await tx.get(team.collection('tasks').doc(p.taskId))).data();
  if (!task || task.deploymentId !== p.deploymentId || !same(task.maintainer, identity)
    || !deployment.ready || deployment.onlineUntil <= now) deny(403, 'TASK_REVOKED');
  await store.assertEffectHost(tx, deployment, task, now);
  const gate = await output(store, tx, team, task, bot);
  const messageRef = gate.conversation.ref.collection('messages').doc(task.replyId);
  const message = (await tx.get(messageRef)).data();
  if (!message || message.recalled || message.restrictedReply || message.taskId !== task.taskId
    || message.voiceReply?.state !== 'pending' || message.attachments?.length
    || message.author?.kind !== 'shared_bot' || message.author.sharedBotId !== task.sharedBotId
    || hash([task.taskId, task.replyId, message.changeId, message.text]) !== job.version) deny(410, 'VOICE_EXPIRED');

  if (action === 'claimReplyVoice') {
    if (job.preset !== p.preset) deny(409, 'VOICE_PRESET_CHANGED');
    if (job.until > now && job.attemptId !== p.attemptId) deny(409, 'VOICE_BUSY');
    if (!(job.until > now)) {
      if (job.attempts >= maxAttempts || job.attemptId === p.attemptId) deny(410, 'VOICE_EXPIRED');
      job.attemptId = p.attemptId;
      job.attempts++;
      job.until = Math.min(now + leaseMs, job.expiresAt);
      tx.update(ref, { replyVoices: queue });
    }
    return { taskId: job.taskId, text: message.text, version: job.version, remainingMs: job.until - now };
  }
  if (job.attemptId !== p.attemptId || !(job.until > now) || p.version !== job.version) deny(409, 'VOICE_STALE');
  const changeId = botId(['replyVoiceChange', job.version, p.attemptId]);
  const file = p.wav ? storeVoice(tx, team, task, identity, message, changeId, checkedWav(p.wav), now) : undefined;
  const state = file ? 'ready' : 'failed';
  tx.update(ref, { replyVoices: queue.filter(item => item !== job) });
  updateVoice(tx, gate, messageRef, identity, message.text, changeId,
    file ? { state } : { state, retryUntil: task.voiceRetry?.remaining ? task.voiceRetry.expiresAt : 0 }, file);
  if (file) tx.update(team.collection('tasks').doc(task.taskId), { voiceRetry: FieldValue.delete() });
  return { state, replyId: task.replyId };
}

/** A retry requeues only the approved message version. The caller supplies
 * no body, voice settings, destination, upload or model command. */
export async function retryVoice(store, { tx, team, identity, command: { payload: p }, now }) {
  const taskRef = team.collection('tasks').doc(p.taskId);
  const task = (await tx.get(taskRef)).data();
  if (team.parent.id !== 'teams' || !task?.voiceRetry ||
      (!same(task.requester, identity) && !same(task.maintainer, identity))) deny(403, 'VOICE_RETRY_DENIED');
  const retry = task.voiceRetry;
  if (retry.remaining < 1 || retry.expiresAt <= now) deny(410, 'VOICE_EXPIRED');
  const ref = team.collection('deployments').doc(task.deploymentId);
  const [bot, deployment] = await tx.getAll(team.collection('sharedBots').doc(task.sharedBotId), ref);
  const gate = await output(store, tx, team, task, bot.data());
  const messageRef = gate.conversation.ref.collection('messages').doc(task.replyId);
  const message = (await tx.get(messageRef)).data();
  if (!message || message.taskId !== p.taskId || message.recalled || message.restrictedReply
    || message.changeId !== p.changeId || message.attachments?.length || sha(message.text) !== retry.textDigest
    || message.author?.kind !== 'shared_bot' || message.author.sharedBotId !== task.sharedBotId
    || !(message.voiceReply?.state === 'failed' || (message.voiceReply?.state === 'pending' && message.voiceReply.expiresAt <= now))) {
    deny(409, 'VOICE_STALE');
  }
  const active = deployment.data();
  if (!active?.enabled || !same(task.maintainer, active.owner) || active.sharedBotId !== task.sharedBotId) deny(403, 'TASK_REVOKED');
  const queue = pending(active, now);
  if (queue.length >= maxPending || queue.some(item => item.taskId === p.taskId)) deny(409, 'VOICE_BUSY');
  const changeId = botId(['retryVoice', task.taskId, p.changeId]);
  const expiresAt = Math.min(now + lifetimeMs, retry.expiresAt);
  const version = hash([task.taskId, task.replyId, changeId, message.text]);
  const job = { taskId: p.taskId, preset: retry.preset, expiresAt, attempts: 0, version };
  tx.update(ref, { replyVoices: [...queue, job] });
  tx.update(taskRef, { 'voiceRetry.remaining': retry.remaining - 1 });
  tx.set(team.collection('signals').doc(task.sharedBotId), { updatedAt: FieldValue.serverTimestamp() });
  updateVoice(tx, gate, messageRef, identity, message.text, changeId,
    { state: 'pending', expiresAt, retryUntil: retry.remaining > 1 ? retry.expiresAt : 0 });
  return { state: 'pending', replyId: task.replyId };
}

// A media update advances the change cursor without bumping the unread
// message count or pretending someone edited the text.
function updateVoice(tx, gate, messageRef, identity, text, changeId, voiceReply, file) {
  const changeSeq = gate.c.lastChangeSeq + 1;
  if (!Number.isSafeInteger(changeSeq)) deny(409, 'CURSOR_LIMIT');
  tx.update(messageRef, { changeId, changeSeq, voiceReply, ...(file ? { attachments: [file] } : {}) });
  tx.create(gate.conversation.ref.collection('changes').doc(changeId), { seq: changeSeq, messageId: messageRef.id,
    operation: 'edit', actorUid: identity.uid, generation: identity.generation,
    textDigest: sha(text), at: FieldValue.serverTimestamp() });
  tx.update(gate.conversation.ref, { lastChangeSeq: changeSeq, lastChange: { id: changeId, seq: changeSeq } });
}
