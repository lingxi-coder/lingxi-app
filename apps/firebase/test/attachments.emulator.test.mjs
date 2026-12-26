// M3-4: files in a Team message — upload, check, send, read, revoke (acceptance L2–L4, service side).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { createTeamsHandler, TeamsStore } from '../src/teams.mjs';
import { SharedBotsStore } from '../src/shared-bots.mjs';
import { TeamMessagesStore } from '../src/team-messages.mjs';
import { attachmentLimits } from '../src/team-attachment-limits.mjs';
import { sweepUploads } from '../src/team-attachments.mjs';
import { sharedBotCommand } from '../src/shared-bot-commands.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 120000 };
const projectId = 'demo-lingxi-teams-execution', teamId = 'team_attachments', botId = 'sharedbot_01', chat = 'chat_group_01', botChat = 'chat_botdm_01', otherChat = 'chat_other_01';
const owner = { uid: 'owner', name: 'Owner' }, member = { uid: 'member', name: 'Member' }, other = { uid: 'other', name: 'Other' };
const host = { deploymentId: 'deployment_01', hostId: 'host_0001', accountEpoch: 1 };
let app, db, teams, store, messages, now, serial = 0;
const sha = value => createHash('sha256').update(value).digest('hex');
const command = (action, payload, commandId = `command_${++serial}`, generation = 1) => ({ schemaVersion: 1, commandId, teamId, generation, action, payload });
const execute = (action, payload, actor = member, commandId, generation) => store.execute(actor, command(action, payload, commandId, generation));
const png = size => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(size - 8)]);
const pdf = size => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(size - 9)]);
const slices = bytes => Array.from({ length: Math.ceil(bytes.length / attachmentLimits.partBytes) }, (_, index) =>
  bytes.subarray(index * attachmentLimits.partBytes, (index + 1) * attachmentLimits.partBytes).toString('base64'));
const facts = (bytes, more = {}) => ({ conversationId: chat, uploadId: `upload_${++serial}`, name: 'photo.png', mime: 'image/png', byteLength: bytes.length, sha256: sha(bytes), ...more });
/** A member's whole upload of one file, to the point where a message can carry it. */
async function upload(bytes, more = {}, actor = member, call = execute) {
  const file = facts(bytes, more), created = await call('createUpload', file, actor);
  const parts = slices(bytes);
  assert.deepEqual([created.state, created.parts, created.partBytes], ['uploading', parts.length, attachmentLimits.partBytes]);
  for (let index = 0; index < parts.length; index += attachmentLimits.writeParts) {
    await call('putUploadParts', { uploadId: file.uploadId, index, data: parts.slice(index, index + attachmentLimits.writeParts) }, actor);
  }
  return { ...file, result: await call('finalizeUpload', { uploadId: file.uploadId }, actor) };
}
async function download(attachmentId, actor, call = execute) {
  const first = await call('readAttachmentParts', { attachmentId, index: 0 }, actor), parts = first.data.slice();
  for (let index = parts.length; index < first.parts; index += attachmentLimits.readParts) {
    const page = await call('readAttachmentParts', { attachmentId, index }, actor);
    assert.deepEqual([page.attachmentId, page.index, page.parts], [attachmentId, index, first.parts]);
    parts.push(...page.data);
  }
  return Buffer.concat(parts.map(part => Buffer.from(part, 'base64')));
}
const send = (attachments, more = {}, actor = member, id = ++serial) => execute('submit',
  { conversationId: chat, messageId: `message_${id}`, changeId: `change_${id}`, text: '', targets: [], attachments, ...more }, actor);
const messageData = async (id, conversationId = chat) => (await db.doc(`teams/${teamId}/conversations/${conversationId}/messages/${id}`).get()).data();
const chatData = async (conversationId = chat) => (await db.doc(`teams/${teamId}/conversations/${conversationId}`).get()).data();
const uploadData = async id => (await db.doc(`teams/${teamId}/uploads/${id}`).get()).data();
const partCount = async id => (await db.collection(`teams/${teamId}/uploads/${id}/parts`).get()).size;
const publish = () => ({ sharedBotId: botId, expectedRevision: 0, name: 'Travel assistant', description: 'Shared travel notes', usePolicy: { mode: 'all' },
  deployment: { ...host, sharedBotId: botId, revision: 1, owner: { uid: owner.uid, generation: 1 }, instanceId: 'instance_owner', definitionDigest: 'a'.repeat(64),
    capabilitySnapshotDigest: 'b'.repeat(64), executionVersion: 2, capabilities: { durableWait: false, writeOperations: true, delegation: false }, enabled: true },
  inputs: [{ kind: 'persona', resourceId: 'persona_01', revision: 1, digest: sha('persona_01'), sourceAudience: { mode: 'team' } }], quotas: { team: 100, member: 20, bot: 100 } });

test('attachments: the upload sweep has its index, and the bytes are not indexed', () => {
  const indexes = JSON.parse(readFileSync(new URL('../../../infra/firebase/firestore.teams.indexes.json', import.meta.url), 'utf8')).fieldOverrides;
  const of = (group, field) => indexes.find(item => item.collectionGroup === group && item.fieldPath === field)?.indexes.map(index => index.queryScope).sort();
  assert.deepEqual([of('uploads', 'expiresAt'), of('parts', 'data'), of('transferParts', 'data')], [['COLLECTION', 'COLLECTION_GROUP'], [], []]);
});

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
  app = initializeApp({ projectId }, 'team-attachment-tests'); db = getFirestore(app);
});
beforeEach(async () => {
  if (!db) return;
  await db.recursiveDelete(db.collection('teams')); await db.recursiveDelete(db.collection('users'));
  now = Date.UTC(2026, 10, 13); teams = new TeamsStore(db, () => now); store = new SharedBotsStore(db, () => now); messages = new TeamMessagesStore(db, () => now);
  await teams.execute(owner, { action: 'create', teamId, name: 'Attachment test' });
  const { code } = await teams.execute(owner, { action: 'invite', name: 'Fixture invitation', teamId, requestId: 'invite_01', role: 'member', maxUses: 10, ttlSeconds: 3600 });
  for (const actor of [member, other]) await teams.execute(actor, { action: 'join', code, requestId: `join_${actor.uid}` });
  // `other` is in the team and not in this Chat.
  await messages.execute(owner, { action: 'create', teamId, generation: 1, conversationId: chat, kind: 'group', title: 'Trip', participantUids: [owner.uid, member.uid] });
  await messages.execute(member, { action: 'create', teamId, generation: 1, conversationId: otherChat, kind: 'group', title: 'Other', participantUids: [member.uid, other.uid] });
});
after(async () => { await db?.terminate(); if (app) await deleteApp(app); });

test('one upload sweep crosses full pages with equal deadlines and skips live files', options, async () => {
  const batch = db.batch();
  for (let i = 0; i < 401; i++) {
    const ref = db.doc(`teams/team_${i % 2}/uploads/expired_${i}`);
    batch.set(ref, { state: 'cancelled', expiresAt: now });
    if (i % 100 === 0) batch.set(ref.collection('parts').doc('0'), { data: 'old' });
  }
  const uploads = db.collection(`teams/${teamId}/uploads`);
  batch.set(uploads.doc('revoked'), { state: 'revoked', expiresAt: now - 1 });
  batch.set(uploads.doc('active'), { state: 'uploading', expiresAt: now + 1 });
  batch.set(uploads.doc('attached'), { state: 'attached' });
  await batch.commit();
  assert.equal(await sweepUploads(db, now), 402);
  assert.equal(await sweepUploads(db, now), 0);
  assert.equal((await db.collectionGroup('parts').get()).empty, true);
  assert.deepEqual((await db.collectionGroup('uploads').get()).docs.map(doc => doc.id).sort(),
    ['active', 'attached', 'revoked']);
  assert.deepEqual(await uploadData('revoked'), { state: 'revoked' });
});

test('a failed upload keeps its retry while the sweep reaches later pages', options, async () => {
  const uploads = db.collection(`teams/${teamId}/uploads`);
  await uploads.doc('first').set({ state: 'cancelled', expiresAt: now - 1 });
  await uploads.doc('last').set({ state: 'cancelled', expiresAt: now });
  let fail = true;
  const retry = {
    collectionGroup: name => db.collectionGroup(name),
    runTransaction(work) {
      if (fail) { fail = false; throw new Error('temporary failure'); }
      return db.runTransaction(work);
    }
  };
  await assert.rejects(sweepUploads(retry, now, 1), /temporary failure/);
  assert.equal(await uploadData('last'), undefined);
  assert.equal(await sweepUploads(db, now, 1), 1);
});

test('attachments: a picture and a document are uploaded in parts, sent, and read back whole by each reader of the Chat and by nobody else (L2)', options, async () => {
  const picture = png(attachmentLimits.partBytes * 2 + 4321), notes = Buffer.from('Flight CA 981, 9 March, 13:05, gate 12\n集合地点：三号航站楼', 'utf8');
  const first = await upload(picture), second = await upload(notes, { name: '行程 notes.txt', mime: 'text/plain' });
  assert.deepEqual([first.result.state, second.result.state, first.result.parts, second.result.parts], ['verified', 'verified', 3, 1]);
  // Before a message carries it, a file is nobody's to read, its sender included: the sender has it on their own device.
  await assert.rejects(execute('readAttachmentParts', { attachmentId: first.uploadId, index: 0 }, member), { code: 'ATTACHMENT_REQUIRED' });
  const sent = await send([first.uploadId, second.uploadId], { text: 'Boarding passes' });
  assert.deepEqual(sent.tasks, []);
  const message = await messageData(sent.messageId);
  assert.deepEqual(message.attachments, [
    { attachmentId: first.uploadId, name: 'photo.png', mime: 'image/png', byteLength: picture.length, sha256: sha(picture) },
    { attachmentId: second.uploadId, name: '行程 notes.txt', mime: 'text/plain', byteLength: notes.length, sha256: sha(notes) }]);
  assert.deepEqual([message.kind, message.text, 'taskIds' in message, 'mentions' in message], ['text', 'Boarding passes', false, false], 'a message that asks no Bot looks like any other');
  assert.deepEqual([(await uploadData(first.uploadId)).state, (await uploadData(first.uploadId)).messageId, 'expiresAt' in await uploadData(first.uploadId)], ['attached', sent.messageId, false]);
  // The other reader, and the sender on a second device: the same bytes, every time through the service.
  for (const reader of [owner, member]) {
    assert.equal(sha(await download(first.uploadId, reader)), sha(picture));
    assert.equal((await download(second.uploadId, reader)).toString('utf8'), notes.toString('utf8'));
  }
  // A member of the team who does not read this Chat, and someone outside the team.
  await assert.rejects(execute('readAttachmentParts', { attachmentId: first.uploadId, index: 0 }, other), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(execute('readAttachmentParts', { attachmentId: first.uploadId, index: 0 }, { uid: 'stranger' }), { code: 'MEMBERSHIP_REQUIRED' });
  await assert.rejects(execute('readAttachmentParts', { attachmentId: first.uploadId, index: 3 }, owner), { code: 'UPLOAD_PART_INVALID' });
  await assert.rejects(execute('readAttachmentParts', { attachmentId: 'upload_unknown', index: 0 }, owner), { code: 'ATTACHMENT_REQUIRED' });
  // Files alone are a message too, listed by their names.
  const ticket = await upload(pdf(2048), { name: 'tickets.pdf', mime: 'application/pdf' });
  const alone = await send([ticket.uploadId]);
  assert.deepEqual([(await messageData(alone.messageId)).text, (await chatData()).lastMessage.preview, (await chatData()).lastSeq], ['', 'tickets.pdf', 2]);
  await execute('revokeAttachment', { attachmentId: first.uploadId, changeId: 'revoke_older_file' });
  assert.equal((await chatData()).lastMessage.preview, 'tickets.pdf');
  await execute('revokeAttachment', { attachmentId: ticket.uploadId, changeId: 'revoke_latest_file' });
  const last = (await chatData()).lastMessage;
  assert.deepEqual([last.id, last.seq, last.preview, last.recalled], [alone.messageId, 2, '', undefined]);
});

test('an attachment remains in the draft when its post is recalled before a reply is sent', options, async () => {
  const conversationId = 'chat_attachment_post';
  const channel = { teamId, generation: 1, conversationId };
  await messages.execute(owner, { action: 'create', ...channel, kind: 'channel', title: 'Updates', participantUids: [owner.uid, member.uid] });
  await messages.execute(owner, { action: 'channelSettings', teamId, generation: 1, request: {
    op: 'posting', actorChannelGeneration: 1, conversationId, posting: { mode: 'posts', senders: 'all', selected: [], replies: 'all' },
  } });
  const root = { action: 'mutate', ...channel, channelGeneration: 1, messageId: 'attachment-post', channelMode: 'posts' };
  await messages.execute(owner, { ...root, changeId: 'create-file-post', operation: 'create', text: 'Please attach the agenda.' });
  const file = await upload(Buffer.from('Agenda'), { conversationId, channelGeneration: 1, name: 'agenda.txt', mime: 'text/plain' });
  await messages.execute(owner, { ...root, changeId: 'recall-file-post', operation: 'recall', text: '' });
  await assert.rejects(send([file.uploadId], { conversationId, channelGeneration: 1, channelMode: 'posts', replyTo: root.messageId }), { code: 'CHANNEL_POST_REQUIRED' });
  assert.equal((await uploadData(file.uploadId)).state, 'verified');
  assert.equal((await chatData(conversationId)).lastSeq, 1);
  assert.equal((await messageData(root.messageId, conversationId)).postStats.replies, 0);
});

test('one reply can mention a participant, ask a Bot and carry an attachment', options, async () => {
  await execute('publishSharedBot', publish(), owner);
  await execute('heartbeatDeployment', { ...host, ready: true }, owner);
  const conversationId = 'chat_mentions_bot';
  await execute('createConversation', { conversationId, kind: 'group', title: 'Trip', participantUids: [owner.uid, member.uid], sharedBotIds: [botId] });
  const replyTo = 'original_01';
  await messages.execute(owner, { action: 'mutate', teamId, generation: 1, conversationId,
    operation: 'create', messageId: replyTo, changeId: 'change_initial', text: 'Travel itinerary' });
  const file = await upload(png(4096), { conversationId });
  const text = '@Trip Owner itinerary';
  const mention = { userId: owner.uid, offset: 0, length: '@Trip Owner'.length };
  const formats = [{ offset: 0, length: mention.length, style: 3 }];
  const payload = { text, formats, conversationId, replyTo, targets: [botId] };
  await assert.rejects(send([file.uploadId], { ...payload, mentionEntities: [{ ...mention, userId: other.uid }] }), { code: 'MENTION_TARGET_REQUIRED' });
  const sent = await send([file.uploadId], { ...payload, mentionEntities: [mention] });
  const message = await messageData(sent.messageId, conversationId);
  assert.deepEqual(message.mentionEntities, [mention]);
  assert.deepEqual(message.formats, formats);
  assert.deepEqual(message.mentionRecipientUids, [owner.uid]);
  assert.deepEqual(message.mentions, [`shared_bot:${botId}`, `user:${owner.uid}`]);
  assert.equal(message.replyTo, replyTo);
  assert.equal(message.attachments[0].attachmentId, file.uploadId);
  assert.equal(sent.tasks[0].sharedBotId, botId);
});

test('attachments: a file that is not what it says, is cut short or was changed on the way is refused, and its bytes are not kept (L3)', options, async () => {
  const picture = png(5000);
  // Called a JPEG, a text file that is not text, a text file with a NUL.
  for (const [bytes, more] of [[picture, { mime: 'image/jpeg', name: 'photo.jpg' }], [Buffer.from([0xff, 0xfe, 0xfd, 0x80]), { mime: 'text/plain', name: 'a.txt' }],
    [Buffer.from('a\u0000b'), { mime: 'text/plain', name: 'b.txt' }], [Buffer.from('not a pdf'), { mime: 'application/pdf', name: 'c.pdf' }]]) {
    const refused = await upload(bytes, more);
    assert.deepEqual([refused.result.state, refused.result.code], ['failed', 'UPLOAD_TYPE_MISMATCH']);
    await assert.rejects(send([refused.uploadId]), { code: 'ATTACHMENT_REQUIRED' });
    await sweepUploads(db, now);
    assert.equal(await partCount(refused.uploadId), 0);
    await assert.rejects(send([refused.uploadId]), { code: 'ATTACHMENT_REQUIRED' });
  }
  // Not the bytes that were announced.
  const changed = facts(picture, { sha256: sha('something else') });
  await execute('createUpload', changed); await execute('putUploadParts', { uploadId: changed.uploadId, index: 0, data: [picture.toString('base64')] });
  assert.deepEqual((({ state, code }) => [state, code])(await execute('finalizeUpload', { uploadId: changed.uploadId })), ['failed', 'UPLOAD_DIGEST_MISMATCH']);
  // A part of the wrong size never gets in, and a missing part is not a failure: the upload goes on.
  const large = png(attachmentLimits.partBytes + 10), file = facts(large);
  await execute('createUpload', file);
  await assert.rejects(execute('putUploadParts', { uploadId: file.uploadId, index: 0, data: [slices(large)[0], 'eA=='] }), { code: 'UPLOAD_PART_INVALID' });
  assert.equal(await partCount(file.uploadId), 0, 'a rejected batch makes no part visible');
  await assert.rejects(execute('putUploadParts', { uploadId: file.uploadId, index: 0, data: [large.subarray(0, 100).toString('base64')] }), { code: 'UPLOAD_PART_INVALID' });
  await assert.rejects(execute('putUploadParts', { uploadId: file.uploadId, index: 2, data: [large.subarray(0, 12).toString('base64')] }), { code: 'UPLOAD_PART_INVALID' });
  await execute('putUploadParts', { uploadId: file.uploadId, index: 1, data: [slices(large)[1]] });
  await assert.rejects(execute('finalizeUpload', { uploadId: file.uploadId }), { code: 'UPLOAD_INCOMPLETE' });
  await assert.rejects(send([file.uploadId]), { code: 'ATTACHMENT_REQUIRED' }, 'an unchecked file cannot be sent');
  await assert.rejects(execute('putUploadParts', { uploadId: file.uploadId, index: 0, data: [slices(large)[0]] }, owner), { code: 'UPLOAD_REQUIRED' }, 'only its sender adds to it');
  await execute('putUploadParts', { uploadId: file.uploadId, index: 0, data: [slices(large)[0]] });
  assert.equal((await execute('finalizeUpload', { uploadId: file.uploadId })).state, 'verified');
  await assert.rejects(execute('putUploadParts', { uploadId: file.uploadId, index: 0, data: [slices(large)[0]] }), { code: 'UPLOAD_SEALED' });
  // What the service will not take at all: other kinds of file, more than 10 MiB, a path for a name, six files in a message.
  const parses = (action, payload) => sharedBotCommand.safeParse(command(action, payload)).success;
  assert.equal(parses('createUpload', facts(picture)), true);
  for (const more of [{ mime: 'image/gif' }, { mime: 'application/zip' }, { byteLength: attachmentLimits.fileBytes + 1 }, { byteLength: 0 }, { name: '../photo.png' }, { name: 'a\\b.png' }, { name: '' }])
    assert.equal(parses('createUpload', facts(picture, more)), false, JSON.stringify(more));
  const message = { conversationId: chat, messageId: 'message_x1', changeId: 'change_x01', text: '', targets: [] };
  assert.equal(parses('submit', { ...message, attachments: ['upload_a1', 'upload_a2', 'upload_a3', 'upload_a4', 'upload_a5'] }), true);
  assert.equal(parses('submit', { ...message, attachments: ['upload_a1', 'upload_a2', 'upload_a3', 'upload_a4', 'upload_a5', 'upload_a6'] }), false);
  assert.equal(parses('submit', { ...message, attachments: ['upload_a1', 'upload_a1'] }), false);
  assert.equal(parses('submit', message), false, 'neither text for a Bot nor a file');
  assert.equal(parses('submit', { ...message, text: 'hello' }), false, 'an ordinary message is not sent this way');
});

test('attachments: files of more than 20 MiB together do not go into one message (L3)', options, async () => {
  // Checked uploads written directly: the sum is what is tested here, not 24 MiB of emulator traffic.
  const ids = ['upload_big_1', 'upload_big_2', 'upload_big_3'];
  for (const uploadId of ids) await db.doc(`teams/${teamId}/uploads/${uploadId}`).set({ schemaVersion: 1, uploadId, conversationId: chat, name: `${uploadId}.pdf`, mime: 'application/pdf',
    byteLength: 8 * 1024 * 1024, sha256: sha(uploadId), uploader: { uid: member.uid, generation: 1 }, parts: 12, state: 'verified', openBy: member.uid, createdAt: now, expiresAt: now + 3600000 });
  await assert.rejects(send(ids), { code: 'ATTACHMENT_LIMIT' });
  assert.deepEqual((await send(ids.slice(0, 2))).tasks, []);
  assert.equal((await chatData()).lastSeq, 1);
});

test('attachments: every step asked again gives the same answer, and one file goes into one message once (L3)', options, async () => {
  const picture = png(3000), file = facts(picture);
  const created = await execute('createUpload', file, member, 'command_create1');
  assert.deepEqual(await execute('createUpload', file, member, 'command_create1'), { ...created, received: [] }, 'the same command');
  assert.deepEqual(await execute('createUpload', file, member, 'command_create2'), { ...created, received: [] }, 'the same upload under a new command');
  await assert.rejects(execute('createUpload', { ...file, name: 'other.png' }, member, 'command_create1'), { code: 'COMMAND_ID_CONFLICT' });
  await assert.rejects(execute('createUpload', { ...file, name: 'other.png' }), { code: 'UPLOAD_ID_CONFLICT' });
  await assert.rejects(execute('createUpload', file, owner), { code: 'UPLOAD_ID_CONFLICT' }, 'an id belongs to the member who took it');
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await execute('putUploadParts', { uploadId: file.uploadId, index: 0, data: [picture.toString('base64')] }, member, 'command_part001'), { index: 0 });
  assert.deepEqual(await execute('createUpload', file, member, 'command_create1'), { ...created, received: [0] });
  const checked = await execute('finalizeUpload', { uploadId: file.uploadId }, member, 'command_final01');
  assert.deepEqual(await execute('finalizeUpload', { uploadId: file.uploadId }, member, 'command_final01'), checked);
  assert.deepEqual(await execute('finalizeUpload', { uploadId: file.uploadId }, member, 'command_final02'), checked);
  assert.deepEqual(await execute('createUpload', file, member, 'command_create1'), checked);
  assert.equal(await partCount(file.uploadId), 1);
  // Someone else's file, a file uploaded for another Chat, and a file that is already in a message.
  await assert.rejects(send([file.uploadId], {}, owner), { code: 'ATTACHMENT_REQUIRED' });
  await assert.rejects(send([file.uploadId], { conversationId: otherChat }), { code: 'ATTACHMENT_REQUIRED' });
  const payload = { conversationId: chat, messageId: 'message_once', changeId: 'change_once', text: 'One', targets: [], attachments: [file.uploadId] };
  const sent = await execute('submit', payload, member, 'command_send01');
  assert.deepEqual(await execute('submit', payload, member, 'command_send01'), sent, 'a repeated tap');
  assert.deepEqual(await execute('submit', payload, member, 'command_send02'), sent, 'the same message sent again after a lost answer');
  await assert.rejects(execute('submit', { ...payload, text: 'Two' }, member), { code: 'MESSAGE_ID_CONFLICT' });
  await assert.rejects(send([file.uploadId]), { code: 'ATTACHMENT_REQUIRED' }, 'not into a second message');
  assert.deepEqual([(await chatData()).lastSeq, (await db.collection(`teams/${teamId}/conversations/${chat}/messages`).get()).size], [1, 1]);
  await assert.rejects(execute('cancelUpload', { uploadId: file.uploadId }), { code: 'UPLOAD_SEALED' }, 'a sent file is revoked, not cancelled');
});

test('attachments: a cancelled or expired draft frees quota and the sweep reclaims its parts', options, async () => {
  const small = png(64), kept = [];
  for (let i = 0; i < 10; i += 1) kept.push(await upload(small));
  await assert.rejects(execute('createUpload', facts(small)), { code: 'UPLOAD_QUOTA_EXCEEDED' });
  assert.equal((await execute('createUpload', facts(small), owner)).state, 'uploading', 'one member’s drafts do not count against another');
  // Cancellation frees quota and seals the upload in the same transaction.
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await execute('cancelUpload', { uploadId: kept[0].uploadId }), { uploadId: kept[0].uploadId, state: 'cancelled' });
  await assert.rejects(execute('cancelUpload', { uploadId: kept[1].uploadId }, owner), { code: 'UPLOAD_REQUIRED' });
  assert.equal((await uploadData(kept[0].uploadId)).state, 'cancelled');
  await assert.rejects(send([kept[0].uploadId]), { code: 'ATTACHMENT_REQUIRED' });
  const waiting = facts(small); await execute('createUpload', waiting);
  // A day later: none of it can be sent or added to.
  now += 24 * 60 * 60 * 1000;
  await assert.rejects(send([kept[1].uploadId]), { code: 'UPLOAD_EXPIRED' });
  await assert.rejects(execute('putUploadParts', { uploadId: waiting.uploadId, index: 0, data: [small.toString('base64')] }), { code: 'UPLOAD_EXPIRED' });
  await assert.rejects(execute('finalizeUpload', { uploadId: waiting.uploadId }), { code: 'UPLOAD_EXPIRED' });
  assert.deepEqual((({ state, code }) => [state, code])(await execute('finalizeUpload', { uploadId: kept[1].uploadId })), ['failed', 'UPLOAD_EXPIRED']);
  // The member's next upload releases their expired quota. The sweep reclaims everyone's parts.
  assert.equal((await execute('createUpload', facts(small))).state, 'uploading');
  assert.equal((await uploadData(kept[1].uploadId)).state, 'cancelled');
  assert.equal((await uploadData(waiting.uploadId)).state, 'cancelled');
  assert.equal((await db.collection(`teams/${teamId}/uploads`).where('openBy', '==', owner.uid).get()).size, 1);
  assert.equal(await sweepUploads(db, now), 12);
  assert.deepEqual([await uploadData(kept[0].uploadId), await partCount(kept[0].uploadId),
    await uploadData(kept[1].uploadId), await partCount(kept[1].uploadId), await uploadData(waiting.uploadId)], [undefined, 0, undefined, 0, undefined]);
  assert.equal((await db.collection(`teams/${teamId}/uploads`).where('openBy', '==', owner.uid).get()).size, 0);
  assert.equal((await db.collection(`teams/${teamId}/uploads`).get()).size, 1, 'the upload that is still in time stays');
});

test('attachments: a file taken back, a recalled message and a member who left each end reading for good (L4)', options, async () => {
  const picture = png(2000), notes = Buffer.from('notes');
  const first = await upload(picture), second = await upload(notes, { name: 'notes.txt', mime: 'text/plain' });
  const sent = await send([first.uploadId, second.uploadId], { text: 'Two files' });
  assert.equal(sha(await download(first.uploadId, owner)), sha(picture));
  const metadata = attachmentId => ({ attachmentId, index: 0, metadataOnly: true });
  const cacheCheck = 'metadata_before_recall';
  assert.deepEqual(await execute('readAttachmentParts', metadata(first.uploadId), owner, cacheCheck), {
    attachmentId: first.uploadId, conversationId: chat, messageId: sent.messageId,
    sha256: sha(picture), byteLength: picture.length,
  });
  await assert.rejects(execute('readAttachmentParts', metadata(first.uploadId), other), { code: 'CONVERSATION_REQUIRED' });
  // Only the sender takes a file back. The message records the change and access ends immediately.
  await assert.rejects(execute('revokeAttachment', { attachmentId: first.uploadId, changeId: 'change_revoke1' }, owner), { code: 'MESSAGE_AUTHOR_REQUIRED' });
  await assert.rejects(execute('revokeAttachment', { attachmentId: first.uploadId, changeId: 'change_revoke1' }, other), { code: 'CONVERSATION_REQUIRED' });
  const before = await chatData();
  for (const commandId of ['command_revoke1', 'command_revoke1', 'command_revoke2'])
    assert.deepEqual(await execute('revokeAttachment', { attachmentId: first.uploadId, changeId: 'change_revoke1' }, member, commandId), { attachmentId: first.uploadId, state: 'revoked' });
  const message = await messageData(sent.messageId), after = await chatData();
  assert.deepEqual(message.attachments.map(a => [a.attachmentId, a.revoked ?? false]), [[first.uploadId, true], [second.uploadId, false]]);
  assert.deepEqual([after.lastChangeSeq, message.changeSeq, message.changeId, after.lastSeq, message.text], [before.lastChangeSeq + 1, before.lastChangeSeq + 1, 'change_revoke1', before.lastSeq, 'Two files']);
  const change = (await db.doc(`teams/${teamId}/conversations/${chat}/changes/change_revoke1`).get()).data();
  assert.deepEqual([change.operation, change.messageId, change.actorUid, change.seq], ['edit', sent.messageId, member.uid, after.lastChangeSeq]);
  assert.equal((await uploadData(first.uploadId)).state, 'revoked');
  for (const reader of [owner, member]) await assert.rejects(execute('readAttachmentParts', { attachmentId: first.uploadId, index: 0 }, reader), { code: 'ATTACHMENT_REVOKED' });
  await assert.rejects(execute('readAttachmentParts', metadata(first.uploadId), owner, cacheCheck), { code: 'ATTACHMENT_REVOKED' });
  assert.equal((await download(second.uploadId, owner)).toString(), 'notes');
  // Recalled through the service: its files go with it.
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId: chat, messageId: sent.messageId, changeId: 'change_recall1', operation: 'recall', text: '' });
  assert.equal((await uploadData(second.uploadId)).state, 'revoked');
  await assert.rejects(execute('readAttachmentParts', { attachmentId: second.uploadId, index: 0 }, owner), { code: 'ATTACHMENT_REVOKED' });
  await assert.rejects(execute('readAttachmentParts', metadata(second.uploadId), owner), { code: 'ATTACHMENT_REVOKED' });
  await sweepUploads(db, now);
  assert.deepEqual([await partCount(first.uploadId), await partCount(second.uploadId)], [0, 0]);
  // A member who was removed reads nothing more, with the id they already know; back in the team as a new member they are a reader again like for the messages.
  const fourth = await upload(picture, {}, owner), kept = await send([fourth.uploadId], {}, owner);
  assert.equal(sha(await download(fourth.uploadId, member)), sha(picture));
  await teams.execute(owner, { action: 'remove', teamId, uid: member.uid, generation: 1 });
  await assert.rejects(execute('readAttachmentParts', { attachmentId: fourth.uploadId, index: 0 }, member), { code: 'MEMBERSHIP_REQUIRED' });
  await assert.rejects(execute('readAttachmentParts', metadata(fourth.uploadId), member), { code: 'MEMBERSHIP_REQUIRED' });
  assert.equal((await messageData(kept.messageId)).attachments.length, 1);
});

test('attachments: a request to a Bot carries its files, and the Bot’s maintainer reads them for the model like any reader', options, async () => {
  await execute('publishSharedBot', publish(), owner); await execute('heartbeatDeployment', { ...host, ready: true }, owner);
  await execute('createConversation', { conversationId: botChat, kind: 'bot_dm', title: 'Travel', participantUids: [member.uid], sharedBotIds: [botId] }, member);
  const picture = png(4096), file = await upload(picture, { conversationId: botChat });
  const asked = await send([file.uploadId], { conversationId: botChat, text: 'What does this ticket say?', targets: [botId] });
  assert.equal(asked.tasks.length, 1);
  const message = await messageData(asked.messageId, botChat);
  assert.deepEqual([message.attachments[0].sha256, message.taskIds, message.mentions], [sha(picture), [asked.tasks[0].taskId], [`shared_bot:${botId}`]]);
  assert.equal(sha(await download(file.uploadId, owner)), sha(picture), 'the maintainer’s host');
  await assert.rejects(execute('readAttachmentParts', { attachmentId: file.uploadId, index: 0 }, other), { code: 'CONVERSATION_REQUIRED' });
  // A Bot DM takes no message without its Bot, with or without a file.
  const second = await upload(picture, { conversationId: botChat });
  await assert.rejects(send([second.uploadId], { conversationId: botChat }), { code: 'INVALID_BOT_TARGET' });
  // The request counts against the quotas as before; a message of files alone counts against none.
  const used = async () => (await db.collection(`teams/${teamId}/requestQuotas`).get()).docs.map(doc => doc.data().used).sort();
  assert.deepEqual(await used(), [1, 1, 1]);
  await send([(await upload(picture)).uploadId]);
  assert.deepEqual(await used(), [1, 1, 1]);
});

test('attachments: a finished task records the files its model was given, as far as the service stands behind them, and the reply shows them (L2)', options, async () => {
  await execute('publishSharedBot', publish(), owner); await execute('heartbeatDeployment', { ...host, ready: true }, owner);
  await execute('createConversation', { conversationId: botChat, kind: 'bot_dm', title: 'Travel', participantUids: [member.uid], sharedBotIds: [botId] }, member);
  const picture = png(4096), paper = pdf(2048);
  const first = await upload(picture, { conversationId: botChat, name: 'ticket.png' }), second = await upload(paper, { conversationId: botChat, name: 'itinerary.pdf', mime: 'application/pdf' });
  const elsewhere = await upload(picture, { name: 'elsewhere.png' }); await send([elsewhere.uploadId]);
  const loose = await upload(picture, { conversationId: botChat, name: 'never-sent.png' });
  const asked = await send([first.uploadId, second.uploadId], { conversationId: botChat, text: 'When do we leave?', targets: [botId] }), taskId = asked.tasks[0].taskId;
  const lastChangeSeq = async () => (await chatData(botChat)).lastChangeSeq;
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq: await lastChangeSeq() }, owner);
  assert.equal(started.execute, true);
  const result = more => ({ ...host, taskId, permitId: started.permitId, outcome: 'completed', text: 'At 18:30.', finishedAt: now,
    inputGrantIds: started.inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' }, ...more });
  const claimed = [{ attachmentId: first.uploadId, sha256: sha(picture) }, { attachmentId: second.uploadId, sha256: sha(paper) },
    { attachmentId: first.uploadId, sha256: sha(picture) },                 // named twice
    { attachmentId: elsewhere.uploadId, sha256: sha(picture) },             // a file of another conversation
    { attachmentId: loose.uploadId, sha256: sha(picture) }];                // checked, but no message carries it
  await assert.rejects(execute('completeTask', result({ readFiles: [...claimed, { attachmentId: 'unknown_file_01', sha256: sha('x') }] }), owner), { name: 'ZodError' }, 'more than five');
  await assert.rejects(execute('completeTask', result({ readFiles: [] }), owner), { name: 'ZodError' });
  const done = await execute('completeTask', result({ readFiles: claimed }), owner, 'command_complete_files');
  assert.equal(done.state, 'completed');
  const reply = await messageData(done.replyId, botChat), task = (await db.doc(`teams/${teamId}/tasks/${taskId}`).get()).data();
  assert.deepEqual(reply.readFiles, [{ attachmentId: first.uploadId, name: 'ticket.png' }, { attachmentId: second.uploadId, name: 'itinerary.pdf' }]);
  assert.deepEqual(task.readFiles, [{ attachmentId: first.uploadId, sha256: sha(picture) }, { attachmentId: second.uploadId, sha256: sha(paper) }]);
  assert.equal('attachments' in reply, false, 'the reply shows its sources; it carries no file of its own');
  // The same delivery again is the same result. A file taken back afterwards stays in the record: the Bot did read it.
  assert.deepEqual(await execute('completeTask', result({ readFiles: claimed }), owner, 'command_complete_files'), done);
  await execute('revokeAttachment', { attachmentId: second.uploadId, changeId: `change_${++serial}` });
  assert.equal((await messageData(done.replyId, botChat)).readFiles.length, 2);
  // A file with another digest is not one the service checked.
  const next = await send([(await upload(picture, { conversationId: botChat, name: 'again.png' })).uploadId], { conversationId: botChat, text: 'And this?', targets: [botId] });
  const again = await execute('startTask', { ...host, taskId: next.tasks[0].taskId, expectedLastChangeSeq: await lastChangeSeq() }, owner);
  const plain = await execute('completeTask', { ...result({ readFiles: [{ attachmentId: first.uploadId, sha256: sha('other bytes') }] }), taskId: next.tasks[0].taskId, permitId: again.permitId }, owner);
  const second_reply = await messageData(plain.replyId, botChat);
  assert.equal('readFiles' in second_reply, false);
  // A failed run claims nothing, whatever the host sends.
  const third = await send([(await upload(picture, { conversationId: botChat, name: 'third.png' })).uploadId], { conversationId: botChat, text: 'Once more', targets: [botId] });
  const failing = await execute('startTask', { ...host, taskId: third.tasks[0].taskId, expectedLastChangeSeq: await lastChangeSeq() }, owner);
  const failed = await execute('completeTask', { ...result({ outcome: 'failed', readFiles: [{ attachmentId: first.uploadId, sha256: sha(picture) }] }), taskId: third.tasks[0].taskId, permitId: failing.permitId }, owner);
  assert.equal('readFiles' in await messageData(failed.replyId, botChat), false);
  // A file taken back while the Bot works changes the request under it: that run publishes nothing, as after any change of its request.
  const changing = await send([(await upload(picture, { conversationId: botChat, name: 'changing.png' })).uploadId], { conversationId: botChat, text: 'And this one?', targets: [botId] });
  const begun = await execute('startTask', { ...host, taskId: changing.tasks[0].taskId, expectedLastChangeSeq: await lastChangeSeq() }, owner);
  await execute('revokeAttachment', { attachmentId: (await messageData(changing.messageId, botChat)).attachments[0].attachmentId, changeId: `change_${++serial}` });
  await assert.rejects(execute('completeTask', { ...result(), taskId: changing.tasks[0].taskId, permitId: begun.permitId }, owner), { code: 'TASK_REVOKED' });
});

test('media: accepts mixed attachments, retries idempotently, checks readers and revokes bytes', options, async () => {
  const conversationId = 'chat_channel_media';
  await messages.execute(owner, { action: 'create', teamId, generation: 1, conversationId, kind: 'channel', title: 'Media', participantUids: [owner.uid, member.uid] });
  const { wav } = await import('./support/team-media-fixtures.mjs');
  const voice = wav(16_000);
  const recording = await upload(voice, { conversationId, channelGeneration: 1, name: 'voice.wav', mime: 'audio/wav' });
  const document = await upload(pdf(2048), { conversationId, channelGeneration: 1, name: 'notes.pdf', mime: 'application/pdf' });
  assert.equal(recording.result.state, 'verified');
  const id = ++serial;
  const args = [recording.uploadId, document.uploadId];
  const sent = await send(args, { conversationId, channelGeneration: 1 }, member, id);
  assert.deepEqual(await send(args, { conversationId, channelGeneration: 1 }, member, id), sent);
  const message = await messageData(sent.messageId, conversationId);
  assert.deepEqual(message.attachments.map(file => file.name), ['voice.wav', 'notes.pdf']);
  assert.deepEqual(await download(recording.uploadId, owner), voice);
  const messageRef = db.doc(`teams/${teamId}/conversations/${conversationId}/messages/${sent.messageId}`);
  await messageRef.update({ attachments: message.attachments.slice(1) });
  await assert.rejects(download(recording.uploadId, owner), { code: 'ATTACHMENT_REVOKED' });
  await messageRef.update({ attachments: message.attachments });
  await assert.rejects(download(recording.uploadId, { uid: 'stranger' }), { code: 'MEMBERSHIP_REQUIRED' });
  // Losing conversation access also forbids fetching another part.
  const ref = db.doc(`teams/${teamId}/conversations/${conversationId}`);
  const stored = await chatData(conversationId);
  await ref.update({ memberUids: stored.memberUids.filter(uid => uid !== owner.uid) });
  await assert.rejects(download(recording.uploadId, owner), { code: 'CONVERSATION_REQUIRED' });
  await ref.update({ memberUids: stored.memberUids });
  await execute('revokeAttachment', { attachmentId: recording.uploadId, changeId: 'revoke_voice', channelGeneration: 1 });
  await assert.rejects(download(recording.uploadId, member), { code: 'ATTACHMENT_REVOKED' });
  await sweepUploads(db, now);
  assert.equal(await partCount(recording.uploadId), 0);
  assert.equal((await chatData(conversationId)).lastMessage.preview, 'notes.pdf');
  assert.equal((await messageData(sent.messageId, conversationId)).attachments[0].revoked, true);
});

test('media: recall at the video size limit seals all shards and concurrent sweeps reclaim them', options, async () => {
  const conversationId = 'chat_channel_limit';
  const { playableVideo } = await import('./support/team-media-fixtures.mjs');
  await messages.execute(owner, { action: 'create', teamId, generation: 1, conversationId, kind: 'channel', title: 'Video', participantUids: [owner.uid, member.uid] });
  const clip = playableVideo(), video = Buffer.alloc(attachmentLimits.fileBytes);
  clip.copy(video);
  video.writeUInt32BE(video.length - clip.length, clip.length);
  video.write('free', clip.length + 4);
  const handle = createTeamsHandler({ store: teams, verifyToken: async token => ({ uid: token }) });
  const post = (body, actor) => handle(new Request('https://fixture.invalid/v1/teams/messages', {
    method: 'POST', headers: { Authorization: `Bearer ${actor.uid}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const requests = [];
  const call = async (action, payload, actor) => {
    requests.push(action);
    const response = await post(command(action, payload), actor), body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body.error ?? {}));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return body;
  };
  const tooLong = await post(command('finalizeUpload', { uploadId: 'x'.repeat(1024 * 1024) }), member);
  assert.deepEqual([tooLong.status, (await tooLong.json()).error?.code], [413, 'REQUEST_TOO_LARGE']);
  const file = await upload(video, { conversationId, channelGeneration: 1, name: 'limit.mp4', mime: 'video/mp4' }, member, call);
  assert.equal(file.result.state, 'verified');
  const sent = await send([file.uploadId], { conversationId, channelGeneration: 1 });
  assert.equal(sha(await download(file.uploadId, owner, call)), sha(video));
  assert.deepEqual(requests, ['createUpload', ...Array(5).fill('putUploadParts'), 'finalizeUpload', ...Array(3).fill('readAttachmentParts')]);
  await messages.execute(member, { action: 'mutate', teamId, generation: 1, conversationId,
    channelGeneration: 1, messageId: sent.messageId, changeId: 'change_recall_limit', operation: 'recall', text: '' });
  assert.equal((await uploadData(file.uploadId)).state, 'revoked');
  await assert.rejects(execute('readAttachmentParts', { attachmentId: file.uploadId, index: 5 }, owner), { code: 'ATTACHMENT_REVOKED' });
  assert.equal(await partCount(file.uploadId), file.result.parts);
  await Promise.all([sweepUploads(db, now), sweepUploads(db, now)]);
  assert.equal(await partCount(file.uploadId), 0);
  assert.equal((await uploadData(file.uploadId)).expiresAt, undefined);
  assert.equal((await chatData(conversationId)).lastMessage.recalled, true);
});

test('media: a damaged video sample is refused and its upload parts are removed', options, async () => {
  const conversationId = 'chat_channel_video';
  await messages.execute(owner, { action: 'create', teamId, generation: 1, conversationId, kind: 'channel', title: 'Video', participantUids: [owner.uid, member.uid] });
  const { playableVideo } = await import('./support/team-media-fixtures.mjs');
  const video = playableVideo(), broken = Buffer.from(video);
  broken.writeUInt32BE(0xffffffff, broken.indexOf('mdat') + 4);
  const metadata = { conversationId, channelGeneration: 1, name: 'clip.mp4', mime: 'video/mp4' };
  assert.equal((await upload(video, metadata)).result.state, 'verified');
  const rejected = await upload(broken, metadata);
  assert.equal(rejected.result.code, 'UPLOAD_TYPE_MISMATCH');
  await sweepUploads(db, now);
  assert.equal(await partCount(rejected.uploadId), 0);
});

test('media: an explicit Channel Bot task records only audio and video on its source message', options, async () => {
  const conversationId = 'chat_channel_files';
  await execute('publishSharedBot', publish(), owner);
  await execute('heartbeatDeployment', { ...host, ready: true }, owner);
  await execute('createConversation', { conversationId, kind: 'channel', title: 'Media',
    participantUids: [owner.uid, member.uid], sharedBotIds: [botId] }, owner);
  const { wav, playableVideo } = await import('./support/team-media-fixtures.mjs');
  const old = await upload(wav(16), { conversationId, channelGeneration: 1, name: 'earlier.wav', mime: 'audio/wav' });
  await send([old.uploadId], { conversationId, channelGeneration: 1 });
  const current = await upload(playableVideo(), { conversationId, channelGeneration: 1, name: 'current.mp4', mime: 'video/mp4' });
  const taskId = (await send([current.uploadId], { conversationId, channelGeneration: 1, text: 'Describe the clip', targets: [botId] })).tasks[0].taskId;
  const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq: (await chatData(conversationId)).lastChangeSeq }, owner);
  const result = await execute('completeTask', { ...host, taskId, permitId: started.permitId,
    outcome: 'completed', text: 'There are two frames.', finishedAt: now,
    readFiles: [old, current].map(file => ({ attachmentId: file.uploadId, sha256: file.sha256 })),
    inputGrantIds: started.inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' },
  }, owner);
  assert.deepEqual((await messageData(result.replyId, conversationId)).readFiles, [
    { attachmentId: current.uploadId, name: 'current.mp4' },
  ]);
});

test('media: Bot DM follows host readiness and reports distinct input statuses', options, async () => {
  await execute('publishSharedBot', publish(), owner);
  await execute('heartbeatDeployment', { ...host, ready: true }, owner);
  await execute('createConversation', { conversationId: botChat, kind: 'bot_dm', title: 'Bot', participantUids: [member.uid], sharedBotIds: [botId] });
  const { wav } = await import('./support/team-media-fixtures.mjs');
  const recording = await upload(wav(16), { conversationId: botChat, name: 'voice.wav', mime: 'audio/wav' });
  const id = ++serial;
  assert.equal((await uploadData(recording.uploadId)).state, 'verified');
  await execute('heartbeatDeployment', { ...host, ready: false }, owner);
  await assert.rejects(send([recording.uploadId], { conversationId: botChat, targets: [botId] }, member, id), { code: 'HOST_UNAVAILABLE' });
  await execute('heartbeatDeployment', { ...host, ready: true }, owner);
  const second = await upload(wav(16), { conversationId: botChat, name: 'voice.wav', mime: 'audio/wav' });
  for (const [sourceId, messageNumber, reason] of [
    [recording.uploadId, id, 'mediaUnsupported'],
    [second.uploadId, ++serial, 'fileInputLimited'],
  ]) {
    const sent = await send([sourceId], { conversationId: botChat, targets: [botId] }, member, messageNumber);
    assert.equal(sent.tasks.length, 1);
    assert.equal((await messageData(sent.messageId, botChat)).attachments[0].mime, 'audio/wav');
    const { taskId } = sent.tasks[0];
    const started = await execute('startTask', { ...host, taskId, expectedLastChangeSeq: (await chatData(botChat)).lastChangeSeq }, owner);
    assert.equal(started.execute, true);
    const finished = await execute('completeTask', { ...host, taskId, permitId: started.permitId,
      outcome: 'failed', text: '', finishedAt: now, [reason]: true,
      inputGrantIds: started.inputs.map(grant => grant.grantId), outputAudience: { mode: 'published_inputs' }, usage: { status: 'missing' },
    }, owner);
    assert.equal(finished.replyId, null);
    assert.equal((await db.doc(`teams/${teamId}/tasks/${taskId}`).get()).data()[reason], true);
  }
});

test('channel discovery and pending approval grant attachment access only after a valid approval', options, async () => {
  const room = 'attachment-review';
  const settings = (actor, op, fields = {}) => messages.execute(actor, { action: 'channelSettings', teamId, generation: 1,
    request: { op, conversationId: room, ...fields } });
  await messages.execute(owner, { action: 'create', teamId, generation: 1, conversationId: room,
    kind: 'channel', title: 'Attachment review', participantUids: [owner.uid, member.uid] });
  const bytes = Buffer.from('Review notes for newly admitted members');
  const file = await upload(bytes, { conversationId: room, name: 'notes.txt', mime: 'text/plain', channelGeneration: 1 }, owner);
  await send([file.uploadId], { conversationId: room, text: 'Notes', channelGeneration: 1, channelMode: 'chat' }, owner);
  await settings(owner, 'access', { actorChannelGeneration: 1, visibility: 'directory', admission: 'approval' });
  await settings(other, 'join', { requestId: 'attachment-request', channelGeneration: 0 });
  await assert.rejects(download(file.uploadId, other), { code: 'CONVERSATION_REQUIRED' });
  const [row] = (await settings(owner, 'applications')).applications;
  await settings(owner, 'decide', { uid: other.uid, applicationId: row.id, approve: true, actorChannelGeneration: 1 });
  assert.deepEqual(await download(file.uploadId, other), bytes);
});

test('an incomplete channel upload cannot resume, seal or attach in the first admission', options, async () => {
  const conversationId = 'chat_file_admission', channel = { conversationId, channelGeneration: 1 };
  await messages.execute(owner, { action: 'create', teamId, generation: 1, conversationId, kind: 'channel',
    title: 'Files', participantUids: [owner.uid, member.uid] });
  const file = facts(png(100), channel);
  const { uploadId } = file;
  await execute('createUpload', file);
  const ref = db.doc(`teams/${teamId}/uploads/${uploadId}`);
  await ref.update({ channelGeneration: FieldValue.delete() });
  const code = 'STALE_CHANNEL_MEMBERSHIP';
  await assert.rejects(execute('createUpload', file), { code });
  await assert.rejects(execute('putUploadParts', { uploadId, index: 0, data: slices(png(100)) }), { code });
  await assert.rejects(execute('finalizeUpload', { uploadId }), { code });
  const complete = await upload(png(100), channel);
  await db.doc(`teams/${teamId}/uploads/${complete.uploadId}`).update({ channelGeneration: FieldValue.delete() });
  await assert.rejects(send([complete.uploadId], channel), { code });
});

test('large text preview is authorized, bound to the verified prefix, and independent of full saves', options, async () => {
  const bytes = Buffer.alloc(attachmentLimits.fileBytes, 0x61);
  const size = 256 * 1024 - 2;
  bytes.write('😀', size);
  const file = await upload(bytes, { name: 'large.log', mime: 'text/plain' });
  assert.equal(file.result.state, 'verified');
  const attachmentId = file.uploadId;
  await send([attachmentId]);
  const request = { attachmentId, index: 0, previewOnly: true };
  const preview = (actor = owner) => execute('readAttachmentParts', request, actor);
  const result = await preview();
  assert.equal(result.sha256, sha(bytes));
  assert.equal(result.preview.sha256, sha(bytes.subarray(0, size)));
  assert.deepEqual(Buffer.from(result.preview.data, 'base64'), bytes.subarray(0, size));
  assert.ok(JSON.stringify(result).length < 350_000);
  await assert.rejects(preview(other), { code: 'CONVERSATION_REQUIRED' });
  await assert.rejects(execute('readAttachmentParts', { ...request, index: 1 }), { name: 'ZodError' });
  await assert.rejects(execute('readAttachmentParts', { ...request, metadataOnly: true }), { name: 'ZodError' });
  assert.deepEqual(await download(attachmentId, owner), bytes);
  const ref = db.doc('teams/' + teamId + '/uploads/' + attachmentId);
  await ref.update({ 'preview.sha256': sha('tampered') });
  await assert.rejects(preview(), { code: 'ATTACHMENT_DAMAGED' });
  await ref.update({ preview: FieldValue.delete() });
  assert.equal((await preview()).preview, null);
  await execute('revokeAttachment', { attachmentId, changeId: 'revoke_preview' });
  await assert.rejects(preview(), { code: 'ATTACHMENT_REVOKED' });
});

test('pair attachment batches reuse one verified root per attempt and recheck membership, kind and recall', options, async t => {
  const { traceReads } = await import('./transaction-reads.mjs');
  const { PAIR_CONVERSATION_ID: conversationId } = await import('../src/team-paths.mjs');
  const team = db.doc('teams/' + teamId);
  await team.update({ kind: 'pair' });
  await team.collection('conversations').doc(conversationId).set({ ...await chatData(), kind: 'dm', conversationId });
  const attempts = traceReads(t, db);
  async function checked(...args) {
    const first = attempts.length;
    try { return await execute(...args); }
    finally {
      assert.ok(attempts.length > first);
      for (const paths of attempts.slice(first)) assert.equal(paths.filter(path => path === team.path).length, 1);
    }
  }
  const bytes = png(attachmentLimits.fileBytes);
  const { uploadId: attachmentId } = await upload(bytes, { conversationId }, member, checked);
  await send([attachmentId], { conversationId });
  assert.equal(sha(await download(attachmentId, owner, checked)), sha(bytes));
  const part = { attachmentId, index: 0 };
  await assert.rejects(checked('readAttachmentParts', part, owner, undefined, 2), { code: 'STALE_MEMBERSHIP' });
  await team.update({ kind: 'team' });
  await assert.rejects(checked('readAttachmentParts', part, owner), { code: 'FRIEND_REQUIRED' });
  await team.update({ kind: 'pair' });
  await checked('revokeAttachment', { attachmentId, changeId: 'change_revoke' }, member);
  await assert.rejects(checked('readAttachmentParts', part, owner), { code: 'ATTACHMENT_REVOKED' });
});
