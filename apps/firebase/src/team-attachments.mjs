import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { isMediaType, validTeamMedia } from './team-media-format.mjs';
import { SharedBotError } from './shared-bots.mjs';
import { validateVoiceRead } from './bot-voice-replies.mjs';
import { contentPreview } from './team-message-preview.mjs';
import { attachmentLimits } from './team-attachment-limits.mjs';
import { requireChannelGeneration } from './team-duties.mjs';
import { pooled } from './async-work.mjs';

/**
 * Files in a Team message (detailed design 19). A member uploads a file for one Chat in parts, the service checks the whole
 * of it, and a message then carries it. The bytes are never public: every preview, download and model pull goes through
 * `readAttachmentParts`, which is answered only to someone who reads that Chat now.
 *
 * `teams/{team}/uploads/{uploadId}` is the record (`uploading → verified → attached`, or `failed`, or `revoked`), and
 * `…/parts/{index}` its bytes in base64. Clients read neither directly.
 */
/** What one member may hold that no message carries yet, and for how long. */
const openUploads = 10, openBytes = 40 * 1024 * 1024, uploadMs = 24 * 60 * 60 * 1000;
const { partBytes, readParts } = attachmentLimits;

const deny = (status, code) => { throw new SharedBotError(status, code); };
const sameMember = (left, right) => left.uid === right.uid && left.generation === right.generation;
const partRefs = (ref, start, count) => Array.from({ length: count }, (_, i) => ref.collection('parts').doc(String(start + i)));
const facts = u => ({ ...(u.voiceMessage ? { voiceMessage: true } : {}), conversationId: u.conversationId, name: u.name, mime: u.mime, byteLength: u.byteLength, sha256: u.sha256 });
const descriptor = u => ({ attachmentId: u.uploadId, name: u.name, mime: u.mime, byteLength: u.byteLength, sha256: u.sha256 });
const pending = u => u.state === 'uploading' || u.state === 'verified';
/** An upload nobody attached in time counts as failed, whatever was stored. */
const view = (u, now) => {
  const state = pending(u) && u.expiresAt <= now ? 'failed' : u.state, code = state !== u.state ? 'UPLOAD_EXPIRED' : u.code;
  return { uploadId: u.uploadId, state, parts: u.parts, partBytes, ...(pending(u) ? { expiresAt: u.expiresAt } : {}), ...(state === 'failed' && code ? { code } : {}) };
};
function retire(tx, ref, state, now, more = {}) {
  tx.update(ref, { state, expiresAt: now, openBy: FieldValue.delete(), ...more });
}
/** The first bytes say what a file is; its name and the type the sender gave do not. */
function typed(mime, head) {
  if (mime === 'image/png') return head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (mime === 'image/jpeg') return head.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  return mime === 'application/pdf' && head.subarray(0, 5).toString('latin1') === '%PDF-';
}

export async function createUpload(store, { tx, team, identity, command: { payload: p }, now, replayed }) {
  const { value: conversation } = await store.conversation(tx, team, p.conversationId, identity, true);
  const channelGeneration = requireChannelGeneration(conversation, identity.uid, p.channelGeneration, deny);
  if (isMediaType(p.mime) && !['channel', 'dm', 'bot_dm'].includes(conversation.kind)) deny(400, 'ATTACHMENT_TYPE');
  const uploads = team.collection('uploads'), ref = uploads.doc(p.uploadId);
  const existing = (await tx.get(ref)).data();
  if (existing) {
    if (!sameMember(existing.uploader, identity) || JSON.stringify(facts(existing)) !== JSON.stringify(facts(p))) deny(409, 'UPLOAD_ID_CONFLICT');
    if (existing.channelGeneration !== channelGeneration) deny(409, 'STALE_CHANNEL_MEMBERSHIP');
    const state = view(existing, now);
    if (state.state !== 'uploading') return state;
    const parts = await tx.get(ref.collection('parts').select('index'));
    return { ...state, received: parts.docs.map(doc => doc.get('index')).sort((a, b) => a - b) };
  }
  if (replayed) deny(410, 'UPLOAD_EXPIRED');
  const mine = await tx.get(uploads.where('openBy', '==', identity.uid).limit(openUploads * 4));
  let count = 0, bytes = 0;
  for (const doc of mine.docs) {
    const upload = doc.data();
    if (upload.expiresAt <= now) retire(tx, doc.ref, 'cancelled', now); else { count += 1; bytes += upload.byteLength; }
  }
  if (count >= openUploads || bytes + p.byteLength > openBytes) deny(429, 'UPLOAD_QUOTA_EXCEEDED');
  const upload = { schemaVersion: 1, uploadId: p.uploadId, ...facts(p), uploader: identity, parts: Math.ceil(p.byteLength / partBytes),
    ...(channelGeneration ? { channelGeneration } : {}),
    state: 'uploading', openBy: identity.uid, createdAt: now, expiresAt: now + uploadMs };
  tx.create(ref, upload);
  return view(upload, now);
}

async function own(tx, team, identity, uploadId) {
  const ref = team.collection('uploads').doc(uploadId), upload = (await tx.get(ref)).data();
  if (!upload || !sameMember(upload.uploader, identity)) deny(404, 'UPLOAD_REQUIRED');
  return { ref, upload };
}

async function ownActiveUpload(store, tx, team, identity, uploadId) {
  const { ref, upload } = await own(tx, team, identity, uploadId);
  const { value } = await store.conversation(tx, team, upload.conversationId, identity, true);
  requireChannelGeneration(value, identity.uid, upload.channelGeneration, deny);
  return { ref, upload };
}

export async function putUploadParts(store, { tx, team, identity, command: { payload: p }, now }) {
  const { ref, upload } = await ownActiveUpload(store, tx, team, identity, p.uploadId);
  if (upload.state !== 'uploading') deny(409, 'UPLOAD_SEALED');
  if (upload.expiresAt <= now) deny(410, 'UPLOAD_EXPIRED');
  if (p.index + p.data.length > upload.parts) deny(400, 'UPLOAD_PART_INVALID');
  const refs = partRefs(ref, p.index, p.data.length);
  for (const [offset, data] of p.data.entries()) {
    const index = p.index + offset;
    const expected = Math.min(partBytes, upload.byteLength - index * partBytes);
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    // The command schema has already checked the alphabet and padding position.
    if (data.length % 4 || data.length / 4 * 3 - padding !== expected) deny(400, 'UPLOAD_PART_INVALID');
    tx.set(refs[offset], { index, data, at: now });
  }
  return { index: p.index };
}

/** The whole file is read back and checked: its length, its digest, and that it is the kind of file it says. Asked again, the answer is the same. */
export async function finalizeUpload(store, { tx, team, identity, command: { payload: p }, now }) {
  const { ref, upload } = await ownActiveUpload(store, tx, team, identity, p.uploadId);
  if (upload.state !== 'uploading') return view(upload, now);
  if (upload.expiresAt <= now) deny(410, 'UPLOAD_EXPIRED');
  const digest = createHash('sha256'), text = upload.mime === 'text/plain' ? new TextDecoder('utf-8', { fatal: true }) : null;
  const media = isMediaType(upload.mime) ? Buffer.allocUnsafe(upload.byteLength) : null;
  let length = 0, head = Buffer.alloc(0), readable = true;
  for (let start = 0; start < upload.parts; start += readParts) {
    const refs = partRefs(ref, start, Math.min(readParts, upload.parts - start));
    for (const part of await tx.getAll(...refs)) {
      if (!part.exists) deny(409, 'UPLOAD_INCOMPLETE');
      const bytes = Buffer.from(part.get('data'), 'base64');
      if (media && length + bytes.length <= media.length) bytes.copy(media, length);
      digest.update(bytes);
      length += bytes.length;
      if (!head.length) head = bytes.subarray(0, 8);
      if (text && readable) try { text.decode(bytes, { stream: true }); readable = !bytes.includes(0); } catch { readable = false; }
    }
  }
  if (text && readable) try { text.decode(); } catch { readable = false; }
  const code = length !== upload.byteLength || digest.digest('hex') !== upload.sha256 ? 'UPLOAD_DIGEST_MISMATCH'
    : (media ? validTeamMedia(upload.mime, media) : text ? readable : typed(upload.mime, head)) ? null : 'UPLOAD_TYPE_MISMATCH';
  if (code) {
    retire(tx, ref, 'failed', now, { code });
    return view({ ...upload, state: 'failed', code }, now);
  }
  tx.update(ref, { state: 'verified', verifiedAt: now });
  return view({ ...upload, state: 'verified' }, now);
}

/** Taking a file out of a draft frees its quota immediately and queues its bytes for cleanup. */
export async function cancelUpload(_store, { tx, team, identity, command: { payload: p }, now }) {
  const ref = team.collection('uploads').doc(p.uploadId), upload = (await tx.get(ref)).data();
  if (!upload) return { uploadId: p.uploadId, state: 'cancelled' };
  if (!sameMember(upload.uploader, identity)) deny(404, 'UPLOAD_REQUIRED');
  if (upload.state === 'attached' || upload.state === 'revoked') deny(409, 'UPLOAD_SEALED');
  if (upload.state !== 'cancelled') retire(tx, ref, 'cancelled', now);
  return { uploadId: p.uploadId, state: 'cancelled' };
}

/**
 * The files a new message may carry: checked files of this sender, uploaded for this Chat, that no other message carries.
 * Reads only; `attach` writes once the message is written in the same transaction.
 */
export async function attachable(tx, team, identity, conversationId, uploadIds, now, channelGeneration) {
  if (!uploadIds?.length) return { attachments: [], attach() {} };
  const refs = uploadIds.map(id => team.collection('uploads').doc(id)), uploads = (await tx.getAll(...refs)).map(doc => doc.data());
  for (const upload of uploads) {
    if (!upload || !sameMember(upload.uploader, identity) || upload.conversationId !== conversationId || upload.state !== 'verified') deny(409, 'ATTACHMENT_REQUIRED');
    if (upload.channelGeneration !== channelGeneration) deny(409, 'STALE_CHANNEL_MEMBERSHIP');
    if (upload.expiresAt <= now) deny(410, 'UPLOAD_EXPIRED');
  }
  if (uploads.reduce((sum, upload) => sum + upload.byteLength, 0) > attachmentLimits.messageBytes) deny(413, 'ATTACHMENT_LIMIT');
  return { attachments: uploads.map(descriptor), voiceMessage: uploads.some(u => u.voiceMessage === true && u.mime === 'audio/wav'), attach(messageId) {
    for (const ref of refs) tx.update(ref, { state: 'attached', messageId, attachedAt: now, openBy: FieldValue.delete(), expiresAt: FieldValue.delete() });
  } };
}

/** One bounded page of parts. Every page checks the current Chat membership and recall state. */
export async function readAttachmentParts(store, { tx, team, identity, command: { payload: p } }) {
  const ref = team.collection('uploads').doc(p.attachmentId), upload = (await tx.get(ref)).data();
  if (!upload || (upload.state !== 'attached' && upload.state !== 'revoked')) deny(404, 'ATTACHMENT_REQUIRED');
  const chat = await store.conversation(tx, team, upload.conversationId, identity);
  const message = (await tx.get(chat.ref.collection('messages').doc(upload.messageId))).data();
  // A recalled message takes its files with it, however it was recalled.
  const file = message?.attachments?.find(file => file.attachmentId === p.attachmentId && !file.revoked);
  if (upload.state === 'revoked' || !file || message.recalled) deny(410, 'ATTACHMENT_REVOKED');
  if (upload.botVoice) await validateVoiceRead(store, tx, team, upload, message);
  if (p.metadataOnly) {
    if (file.sha256 !== upload.sha256 || file.byteLength !== upload.byteLength) deny(410, 'ATTACHMENT_REVOKED');
    return { attachmentId: p.attachmentId, conversationId: upload.conversationId, messageId: upload.messageId,
      sha256: upload.sha256, byteLength: upload.byteLength };
  }
  if (p.index >= upload.parts) deny(400, 'UPLOAD_PART_INVALID');
  const refs = partRefs(ref, p.index, Math.min(readParts, upload.parts - p.index));
  const parts = await tx.getAll(...refs);
  if (parts.some(part => !part.exists)) deny(410, 'ATTACHMENT_REVOKED');
  return { attachmentId: p.attachmentId, index: p.index, parts: upload.parts, data: parts.map(part => part.get('data')) };
}

/**
 * The sender takes a file back out of a message. Access ends in the same transaction as the message update.
 * The cleanup job removes the bytes in batches. Repeating the command leaves the same state.
 */
export async function revokeAttachment(store, { tx, team, identity, command: { payload: p }, now }) {
  const ref = team.collection('uploads').doc(p.attachmentId), upload = (await tx.get(ref)).data();
  if (!upload || (upload.state !== 'attached' && upload.state !== 'revoked')) deny(404, 'ATTACHMENT_REQUIRED');
  // A Bot DM maintainer can read the conversation without participating
  // as a person. Only the same uploading membership may withdraw its audio.
  const chat = await store.conversation(tx, team, upload.conversationId, identity, !upload.botVoice);
  if (upload.uploader.uid !== identity.uid || (upload.botVoice && !sameMember(upload.uploader, identity))) deny(403, 'MESSAGE_AUTHOR_REQUIRED');
  const messageRef = chat.ref.collection('messages').doc(upload.messageId), changeRef = chat.ref.collection('changes').doc(p.changeId);
  const [message, change] = (await tx.getAll(messageRef, changeRef)).map(doc => doc.data());
  if (upload.botVoice && upload.state === 'attached') {
    if (message?.author?.kind !== 'shared_bot' || message.taskId !== upload.botVoice.taskId
      || !message.attachments?.some(file => file.attachmentId === upload.uploadId)) deny(410, 'ATTACHMENT_REVOKED');
    const bot = (await tx.get(team.collection('sharedBots').doc(message.author.sharedBotId))).data();
    if (!bot || !sameMember(bot.identity.maintainer, identity)) deny(403, 'MESSAGE_AUTHOR_REQUIRED');
  }
  if (change && (change.messageId !== upload.messageId || change.actorUid !== identity.uid || upload.state !== 'revoked')) deny(409, 'MESSAGE_ID_CONFLICT');
  if (upload.state === 'revoked') return { attachmentId: p.attachmentId, state: 'revoked' };
  const channelGeneration = requireChannelGeneration(chat.value, identity.uid, p.channelGeneration, deny);
  retire(tx, ref, 'revoked', now, { revokedAt: now });
  if (message && !message.recalled) {
    const changeSeq = chat.value.lastChangeSeq + 1;
    if (!Number.isSafeInteger(changeSeq)) deny(409, 'CURSOR_LIMIT');
    const attachments = (message.attachments ?? []).map(a => a.attachmentId === p.attachmentId ? { ...a, revoked: true } : a);
    tx.update(messageRef, { attachments, ...(upload.botVoice ? { voiceReply: { state: 'revoked' } } : {}), editedAt: new Date(now), changeSeq, changeId: p.changeId });
    tx.create(changeRef, { seq: changeSeq, messageId: upload.messageId, operation: 'edit', actorUid: identity.uid, generation: identity.generation,
      ...(channelGeneration ? { channelGeneration } : {}),
      textDigest: createHash('sha256').update(message.text, 'utf8').digest('hex'), at: FieldValue.serverTimestamp() });
    const update = { lastChangeSeq: changeSeq, lastChange: { id: p.changeId, seq: changeSeq } };
    if (chat.value.lastMessage?.id === upload.messageId) update['lastMessage.preview'] = contentPreview(message.text, attachments);
    tx.update(chat.ref, update);
  }
  return { attachmentId: p.attachmentId, state: 'revoked' };
}

/** The files a finished task says its model was given, as far as the service can stand behind them: each a file a message of the
 * task's own conversation carries or carried, with the digest the service checked. The names are the service's, not the host's. */
export async function taskFiles(tx, team, task, claimed = [], allowMedia = false) {
  const wanted = claimed.filter((file, index) => claimed.findIndex(other => other.attachmentId === file.attachmentId) === index);
  if (!wanted.length) return [];
  const uploads = (await tx.getAll(...wanted.map(file => team.collection('uploads').doc(file.attachmentId)))).map(doc => doc.data());
  return wanted.flatMap((file, index) => {
    const upload = uploads[index];
    return upload && (!isMediaType(upload.mime) || (allowMedia && upload.messageId === task.messageId))
      && upload.conversationId === task.conversationId && upload.sha256 === file.sha256 && ['attached', 'revoked'].includes(upload.state)
      ? [{ attachmentId: file.attachmentId, name: upload.name, sha256: upload.sha256 }] : [];
  });
}

/** A message recalled through the service gives up its files at once. Reads first; the returned function writes. */
export async function recallAttachments(tx, team, message, now) {
  const live = (message.attachments ?? []).filter(a => !a.revoked);
  if (!live.length) return () => {};
  const refs = live.map(a => team.collection('uploads').doc(a.attachmentId)), uploads = (await tx.getAll(...refs)).map(doc => doc.data());
  return () => { for (const [index, upload] of uploads.entries()) if (upload?.state === 'attached') {
    retire(tx, refs[index], 'revoked', now, { revokedAt: now });
  } };
}

/** Retire stale drafts and reclaim terminal uploads in restartable, byte-bounded batches. */
export async function sweepUploads(db, now = Date.now(), limit = 200) {
  const deadline = Date.now() + 4 * 60_000;
  const pagesPerUpload = 1 + Math.ceil(attachmentLimits.fileBytes / partBytes / readParts);
  const expired = await db.collectionGroup('uploads').where('expiresAt', '<=', now).select().limit(limit).get();
  let visited = 0;
  await pooled(expired.docs, async ({ ref }) => {
    if (Date.now() >= deadline) return;
    visited++;
    for (let page = 0; page < pagesPerUpload && Date.now() < deadline; page++) {
      const more = await db.runTransaction(async tx => {
        const upload = (await tx.get(ref)).data();
        if (!upload || upload.state === 'attached' || upload.expiresAt == null || upload.expiresAt > now) return false;
        // A part document is just under 1 MiB. Keep each deletion safely below
        // Firestore's transaction size limit, including the deleted documents.
        const parts = await tx.get(ref.collection('parts').select().limit(readParts));
        for (const part of parts.docs) tx.delete(part.ref);
        const more = parts.size === readParts;
        if (more) {
          if (pending(upload)) retire(tx, ref, 'cancelled', now);
        } else if (pending(upload) || upload.state === 'cancelled') tx.delete(ref);
        else tx.update(ref, { expiresAt: FieldValue.delete() });
        return more;
      });
      if (!more) break;
    }
  }, 4);
  return visited;
}
