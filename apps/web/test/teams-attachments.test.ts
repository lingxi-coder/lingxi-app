// M3-4: files in a Team message on Web and Desktop — choosing, uploading, sending, showing and taking back (L2–L4, client side).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { TeamsWorkspace } from '../../../packages/teams/workspace';
import type { MessageCommand, TeamMessage } from '../../../packages/teams/messages';
import { ATTACHMENT_FILE_BYTES, ATTACHMENT_PART_BYTES, ATTACHMENT_READ_PARTS, admitFiles, attachmentName, attachmentType, downloadAttachment, previewAttachment, fileSize, uploadAttachment, type MessageAttachment } from '../../../packages/teams/attachments';
import { isMemberExecutionCommand } from '../../../packages/teams/execution-validation';
import { firestoreMessage } from '../../../packages/teams/firestore';
import { FakeTeams, conversation, memoryStorage, message, team, until } from './support/fakeTeams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { classes, editorNode, hostNode, mount, scenario, textOf, withDom } from './support/workspacePage';
const { TeamConversationView } = loadTeamsModule<typeof import('../../../packages/teams/TeamConversationView')>('TeamConversationView');
const { MessageFiles } = loadTeamsModule<typeof import('../../../packages/teams/MessageFiles')>('MessageFiles');

const scope = { teamId: 'team-test', generation: 1 };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytesOf = (size: number, seed = 1) => Uint8Array.from({ length: size }, (_, index) => (index * 31 + seed) % 251);
const picked = (name: string, type: string, bytes: Uint8Array) => ({ name, type, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
const attachment = (name: string, mime: MessageAttachment['mime'], bytes: Uint8Array, more: Partial<MessageAttachment> = {}): MessageAttachment =>
  ({ attachmentId: `file-${name}`.replace(/[^A-Za-z0-9_-]/gu, '-').padEnd(8, '0'), name, mime, byteLength: bytes.length, sha256: sha(bytes), ...more });
/** The upload half of the service, kept in memory: what was created, which parts arrived, and every command it saw. */
function uploads(more: { before?(command: Extract<MessageCommand, { schemaVersion: 1 }>): void | Promise<void> } = {}) {
  const files = new Map<string, { facts: Record<string, unknown>; parts: Map<number, Uint8Array>; state: string }>(), seen: Extract<MessageCommand, { schemaVersion: 1 }>[] = [];
  const handle = async (command: MessageCommand): Promise<unknown> => {
    if (!('schemaVersion' in command)) return {};
    assert.ok(isMemberExecutionCommand(command), `the client validates ${command.action}`);
    seen.push(structuredClone(command)); await more.before?.(command);
    const p = command.payload as Record<string, never>;
    if (command.action === 'createUpload') {
      if (!files.has(p.uploadId)) files.set(p.uploadId, { facts: p, parts: new Map(), state: 'uploading' });
      const file = files.get(p.uploadId)!;
      return { uploadId: p.uploadId, state: file.state, parts: Math.ceil(p.byteLength / ATTACHMENT_PART_BYTES), partBytes: ATTACHMENT_PART_BYTES, received: [...file.parts.keys()] };
    }
    if (command.action === 'putUploadParts') {
      const { uploadId, index, data } = command.payload;
      for (const [offset, part] of data.entries()) files.get(uploadId)!.parts.set(index + offset, Buffer.from(part, 'base64'));
      return { index };
    }
    if (command.action === 'finalizeUpload') { files.get(p.uploadId)!.state = 'verified'; return { uploadId: p.uploadId, state: 'verified', parts: files.get(p.uploadId)!.parts.size, partBytes: ATTACHMENT_PART_BYTES }; }
    if (command.action === 'cancelUpload') { files.delete(p.uploadId); return { uploadId: p.uploadId, state: 'cancelled' }; }
    return {};
  };
  const whole = (uploadId: string) => Buffer.concat([...files.get(uploadId)!.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, part]) => part));
  return { files, seen, handle, whole };
}
/** The read half: files by id, cut into parts as the service cuts them. */
const reader = (stored: Map<string, Uint8Array>, calls: string[] = []) => async (command: MessageCommand): Promise<unknown> => {
  if (!('schemaVersion' in command) || command.action !== 'readAttachmentParts') return undefined;
  const bytes = stored.get(command.payload.attachmentId); calls.push(`${command.payload.attachmentId}:${command.payload.index}`);
  if (!bytes) throw new Error('ATTACHMENT_REVOKED');
  const { attachmentId, index } = command.payload;
  const parts = Math.ceil(bytes.length / ATTACHMENT_PART_BYTES);
  return { attachmentId, index, parts, data: Array.from({ length: Math.min(ATTACHMENT_READ_PARTS, parts - index) }, (_, offset) => {
    const start = (index + offset) * ATTACHMENT_PART_BYTES;
    return Buffer.from(bytes.subarray(start, start + ATTACHMENT_PART_BYTES)).toString('base64');
  }) };
};

test('attachments: what kind a file is sent as comes from its type, else its name; other kinds are not taken', () => {
  assert.deepEqual([attachmentType('a.png', 'image/png'), attachmentType('a', 'image/jpeg'), attachmentType('a.JPG', ''), attachmentType('a', 'image/jpg'), attachmentType('doc.pdf', 'application/pdf'),
    attachmentType('notes.md', 'text/markdown'), attachmentType('notes.md', ''), attachmentType('data.csv', 'text/csv'), attachmentType('a.txt', 'text/plain; charset=utf-8')],
  ['image/png', 'image/jpeg', 'image/jpeg', 'image/jpeg', 'application/pdf', 'text/plain', 'text/plain', 'text/plain', 'text/plain']);
  for (const [name, type] of [['a.gif', 'image/gif'], ['a.zip', 'application/zip'], ['a.png', 'image/webp'], ['a.docx', ''], ['a', ''], ['a.html', 'text/html'], ['a.heic', 'image/heic']]) assert.equal(attachmentType(name!, type!), undefined, name);
  assert.deepEqual([attachmentName('/Users/a/Desktop/photo.png'), attachmentName('C:\\tmp\\a b.txt'), attachmentName('  行程\u0000.pdf '), attachmentName('..'), attachmentName('')], ['photo.png', 'a b.txt', '行程.pdf', 'file', 'file']);
  const long = attachmentName(`${'长'.repeat(200)}.pdf`), astral = attachmentName(`${'😀'.repeat(100)}.png`);
  assert.deepEqual([long.length, long.endsWith('.pdf'), astral.length <= 120, astral.endsWith('.png'), /[\ud800-\udbff]$/u.test(astral.slice(0, -4))], [120, true, true, true, false]);
  assert.deepEqual([fileSize(12), fileSize(320 * 1024), fileSize(1.44 * 1024 * 1024)], ['12 B', '320 KB', '1.4 MB']);
});

test('attachments: a draft takes five files of up to 10 MiB and 20 MiB together, and says why each of the others stays out (L3)', () => {
  const file = (name: string, size: number, type = 'image/png') => ({ name, type, size });
  const first = admitFiles([], [file('a.png', 100), file('b.gif', 100, 'image/gif'), file('empty.txt', 0, 'text/plain'), file('huge.pdf', ATTACHMENT_FILE_BYTES + 1, 'application/pdf'), file('max.pdf', ATTACHMENT_FILE_BYTES, 'application/pdf')]);
  assert.deepEqual(first.accepted.map(item => [item.name, item.mime]), [['a.png', 'image/png'], ['max.pdf', 'application/pdf']]);
  assert.deepEqual(first.refused, [{ name: 'b.gif', code: 'ATTACHMENT_TYPE' }, { name: 'empty.txt', code: 'ATTACHMENT_EMPTY' }, { name: 'huge.pdf', code: 'ATTACHMENT_TOO_LARGE', byteLength: ATTACHMENT_FILE_BYTES + 1 }]);
  // Counted with what the draft already holds, in the order chosen.
  const six = admitFiles([{ byteLength: 1 }, { byteLength: 1 }, { byteLength: 1 }], [file('4.png', 1), file('5.png', 1), file('6.png', 1)]);
  assert.deepEqual([six.accepted.map(item => item.name), six.refused], [['4.png', '5.png'], [{ name: '6.png', code: 'ATTACHMENT_COUNT' }]]);
  const heavy = admitFiles([{ byteLength: ATTACHMENT_FILE_BYTES }], [file('second.pdf', ATTACHMENT_FILE_BYTES, 'application/pdf'), file('third.png', 1), file('fourth.txt', 5, 'text/plain')]);
  assert.deepEqual([heavy.accepted.map(item => item.name), heavy.refused], [['second.pdf'], [
    { name: 'third.png', code: 'ATTACHMENT_TOTAL', byteLength: 2 * ATTACHMENT_FILE_BYTES + 1 },
    { name: 'fourth.txt', code: 'ATTACHMENT_TOTAL', byteLength: 2 * ATTACHMENT_FILE_BYTES + 5 },
  ]]);
});

test('attachments: an upload goes in parts under stable command ids, so a step repeated after a lost answer is the same step (L3)', async () => {
  const bytes = bytesOf(ATTACHMENT_PART_BYTES * 3 + 77), service = uploads(), progress: number[] = [];
  let lose = 2;
  const api = { messages: async <T>(command: MessageCommand) => { const answer = await service.handle(command);
    if ('schemaVersion' in command && command.action === 'putUploadParts' && command.payload.index === 3 && lose-- > 0) throw new Error('SERVICE_UNAVAILABLE');
    return answer as T; } };
  await uploadAttachment(api, scope, 'test-chat', 'upload-0001', { name: 'photo.png', mime: 'image/png', bytes }, { onProgress: sent => progress.push(sent), wait: async () => {} });
  assert.deepEqual(service.seen.map(command => command.commandId), ['upload-0001_c', 'upload-0001_p0', 'upload-0001_p3', 'upload-0001_p3', 'upload-0001_p3', 'upload-0001_f']);
  assert.deepEqual(service.seen[0]!.payload, { conversationId: 'test-chat', uploadId: 'upload-0001', name: 'photo.png', mime: 'image/png', byteLength: bytes.length, sha256: sha(bytes) });
  assert.equal(sha(service.whole('upload-0001')), sha(bytes));
  assert.deepEqual(progress, [ATTACHMENT_PART_BYTES * 3, bytes.length]);
  // Started again with the same id after it was checked: nothing is sent twice.
  const before = service.seen.length;
  await uploadAttachment(api, scope, 'test-chat', 'upload-0001', { name: 'photo.png', mime: 'image/png', bytes }, { wait: async () => {} });
  assert.deepEqual(service.seen.slice(before).map(command => command.action), ['createUpload']);
  const partial = uploads({ before: command => {
    if (command.action === 'putUploadParts' && command.payload.index === 3) throw new Error('SERVICE_UNAVAILABLE');
  } });
  const resume = (handle: typeof service.handle) => uploadAttachment({ messages: async <T>(command: MessageCommand) => await handle(command) as T },
    scope, 'test-chat', 'upload_resume', { name: 'photo.png', mime: 'image/png', bytes }, { wait: async () => {} });
  await assert.rejects(resume(partial.handle), /SERVICE_UNAVAILABLE/);
  const resumed = uploads();
  resumed.files.set('upload_resume', partial.files.get('upload_resume')!);
  await resume(resumed.handle);
  assert.deepEqual(resumed.seen.map(command => command.commandId), ['upload_resume_c', 'upload_resume_p3', 'upload_resume_f']);
  assert.equal(sha(resumed.whole('upload_resume')), sha(bytes));
  // A refusal is final and is not asked again; a stopped upload sends nothing more.
  let asked = 0;
  await assert.rejects(uploadAttachment({ messages: async () => { asked += 1; throw new Error('UPLOAD_QUOTA_EXCEEDED'); } }, scope, 'test-chat', 'upload-0002', { name: 'a.png', mime: 'image/png', bytes }, { wait: async () => {} }), /UPLOAD_QUOTA_EXCEEDED/);
  assert.equal(asked, 1);
  const refused = { messages: async <T>(command: MessageCommand) => ('schemaVersion' in command && command.action === 'finalizeUpload' ? { state: 'failed', code: 'UPLOAD_TYPE_MISMATCH' } : await service.handle(command)) as T };
  await assert.rejects(uploadAttachment(refused, scope, 'test-chat', 'upload-0003', { name: 'a.png', mime: 'image/png', bytes: bytesOf(10) }), /UPLOAD_TYPE_MISMATCH/);
  const stop = new AbortController(), stopped = uploads({ before: command => { if (command.action === 'putUploadParts') stop.abort(); } });
  await assert.rejects(uploadAttachment({ messages: async <T>(command: MessageCommand) => await stopped.handle(command) as T }, scope, 'test-chat', 'upload-0004', { name: 'a.png', mime: 'image/png', bytes }, { signal: stop.signal }));
  assert.deepEqual(stopped.seen.map(command => command.action), ['createUpload', 'putUploadParts']);
});

test('only an explicitly recorded WAV carries voice origin through upload and retries', async () => {
  const { voiceWav } = await import('../../../packages/teams/voice-capture.js');
  const bytes = new Uint8Array(await voiceWav([new Float32Array(160)], 16000).arrayBuffer());
  const service = uploads();
  const api = { messages: async <T>(command: MessageCommand) => await service.handle(command) as T };
  const clip = { name: 'clip.wav', mime: 'audio/wav' as const, bytes };
  await uploadAttachment(api, scope, 'test-chat', 'recorded-001', clip, { voiceMessage: true });
  await uploadAttachment(api, scope, 'test-chat', 'imported-001', clip);
  assert.equal(service.files.get('recorded-001')?.facts.voiceMessage, true);
  assert.equal(service.files.get('imported-001')?.facts.voiceMessage, undefined);
  assert.deepEqual(service.whole('recorded-001'), service.whole('imported-001'));
  await assert.rejects(uploadAttachment(api, scope, 'test-chat', 'invalid-001', { ...clip, mime: 'text/plain' },
    { voiceMessage: true }), /ATTACHMENT_VOICE_FORMAT/);
  assert.equal(service.files.has('invalid-001'), false);
});

test('voice status belongs to a visible Bot reply. Restricted and recalled messages have no playable file', () => {
  const stored = { seq: 2, author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01', displayName: 'Bot' }, kind: 'text',
    taskId: 'task_0001', text: 'ok', changeSeq: 2, changeId: 'change_0002', createdAt: { toMillis: () => 1 },
    attachments: [attachment('clip.wav', 'audio/wav', bytesOf(128))], voiceReply: { state: 'ready', privateValue: 'discard' } };
  const project = (fields = {}) => firestoreMessage('reply_0001', { ...stored, ...fields });
  assert.deepEqual(project().voiceReply, { state: 'ready' });
  assert.equal(project().attachments?.length, 1);
  for (const fields of [{ recalled: true }, { restrictedReply: true }]) {
    assert.equal(project(fields).voiceReply, undefined);
    assert.equal(project(fields).attachments, undefined);
  }
  assert.equal(project({ author: { kind: 'user', uid: 'simulated' } }).voiceReply, undefined);
  assert.equal(project({ voiceReply: { state: 'unknown' } }).voiceReply, undefined);
  assert.deepEqual(project({ voiceReply: { state: 'pending', expiresAt: 2500, retryUntil: 'bad' } }).voiceReply,
    { state: 'pending', expiresAt: 2500 });
});

test('media: nonconforming WAV is refused before the upload creates a draft on the server', async () => {
  const { voiceWav } = await import('../../../packages/teams/voice-capture.js');
  const bytes = new Uint8Array(await voiceWav([new Float32Array(16)], 16_000).arrayBuffer());
  new DataView(bytes.buffer).setUint16(22, 2, true);
  let calls = 0;
  await assert.rejects(uploadAttachment({ messages: async () => { calls++; throw new Error('UNEXPECTED'); } },
    scope, 'test-chat', 'upload-0001', { name: 'stereo.wav', mime: 'audio/wav', bytes }), /ATTACHMENT_VOICE_FORMAT/);
  assert.equal(calls, 0);
});

test('a channel file upload sends its captured admission only when creating the upload', async () => {
  const service = uploads();
  await uploadAttachment({ messages: async <T>(command: MessageCommand) => await service.handle(command) as T },
    scope, 'test-chat', 'channel-file', { name: 'photo.png', mime: 'image/png', bytes: bytesOf(10) }, { channelGeneration: 7 });
  assert.deepEqual(service.seen.map(command => 'channelGeneration' in command.payload ? command.payload.channelGeneration : undefined),
    [7, undefined, undefined]);
  let tried = 0;
  await assert.rejects(uploadAttachment({ messages: async () => { tried++; throw new Error('STALE_CHANNEL_MEMBERSHIP'); } },
    scope, 'test-chat', 'stale-channel-file', { name: 'photo.png', mime: 'image/png', bytes: bytesOf(10) },
    { channelGeneration: 6, wait: async () => {} }), /STALE_CHANNEL_MEMBERSHIP/);
  assert.equal(tried, 1, 'an old upload is never reopened with current authority');
});

test('attachments: a file is read back whole and must be the bytes its message names (L2)', async () => {
  const bytes = bytesOf(ATTACHMENT_FILE_BYTES), file = attachment('photo.png', 'image/png', bytes), calls: string[] = [];
  const read = reader(new Map([[file.attachmentId, bytes]]), calls), api = { messages: async <T>(command: MessageCommand) => await read(command) as T };
  assert.equal(sha(await downloadAttachment(api, scope, file)), sha(bytes));
  assert.deepEqual(calls, [`${file.attachmentId}:0`, `${file.attachmentId}:5`, `${file.attachmentId}:10`]);
  await assert.rejects(downloadAttachment(api, scope, { ...file, sha256: sha(bytesOf(3)) }), /ATTACHMENT_DAMAGED/);
  await assert.rejects(downloadAttachment(api, scope, { ...file, attachmentId: 'file-gone-0' }), /ATTACHMENT_REVOKED/);
});

test('attachments: a message document gives its files; an entry that is not a file is left out', () => {
  const value = { seq: 1, author: { kind: 'user', uid: 'bob' }, kind: 'text', text: '', changeSeq: 1, changeId: 'change-1', createdAt: null,
    attachments: [{ attachmentId: 'file-00001', name: 'a.png', mime: 'image/png', byteLength: 3, sha256: 'a'.repeat(64) }, { attachmentId: 'file-00002', name: 'b.exe', mime: 'application/x-msdownload', byteLength: 3, sha256: 'b'.repeat(64) },
      { attachmentId: 'file-00003', name: 'c.txt', mime: 'text/plain', byteLength: 9, sha256: 'c'.repeat(64), revoked: true }, 'nonsense'] };
  assert.deepEqual(firestoreMessage('message-1', value).attachments, [{ attachmentId: 'file-00001', name: 'a.png', mime: 'image/png', byteLength: 3, sha256: 'a'.repeat(64) },
    { attachmentId: 'file-00003', name: 'c.txt', mime: 'text/plain', byteLength: 9, sha256: 'c'.repeat(64), revoked: true }]);
  assert.equal('attachments' in firestoreMessage('message-1', { ...value, attachments: undefined }), false);
});

async function openGroup(context: Parameters<Parameters<typeof scenario>[1]>[0], thread: TeamMessage[] = [], handle: (command: MessageCommand) => unknown | Promise<unknown> = () => undefined) {
  withDom(context);
  const fake = new FakeTeams('alice'); fake.teams = [team('team-test', { role: 'owner' })]; const sent: MessageCommand[] = [], service = uploads();
  fake.messages = async <T>(command: MessageCommand) => {
    sent.push(structuredClone(command));
    if (command.action === 'listTasks') return { tasks: [] } as T;
    if (command.action === 'listSharedBots') return { bots: [] } as T;
    return (await handle(command) ?? await service.handle(command)) as T;
  };
  fake.conversations.set('team-test', [conversation('test-chat', { kind: 'group', lastSeq: thread.length }), conversation('other-chat', { kind: 'group' })]);
  fake.threads.set('test-chat', thread);
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() }); context.after(() => workspace.close());
  await workspace.refresh(); workspace.selectConversation('test-chat');
  await until(() => workspace.getSnapshot().selectedConversationId === 'test-chat' && workspace.getSnapshot().messages.length === thread.length && workspace.getSnapshot().botsLoaded, 'the chat');
  const pickerClicks: string[] = [];
  const audioPauses: string[] = [];
  const page = await mount(workspace, snapshot => createElement(TeamConversationView, { workspace, snapshot, locale: 'en' }),
    element => element.props.contentEditable ? editorNode() : element.type === 'audio' ? {
      ...hostNode(), paused: true, pause() { audioPauses.push(element.props.src); },
    } : {
      ...hostNode(), click() { if (element.props.type === 'file') pickerClicks.push(element.props.accept); },
    });
  context.after(() => page.unmount());
  const choose = (...files: ReturnType<typeof picked>[]) => page.during(() => page.find(n => n.type === 'input' && n.props.type === 'file')[0].props.onChange({ currentTarget: { files, value: 'x' } }));
  const chips = () => page.find(n => n.type === 'li' && classes(n).includes('tw-file')).map(n => textOf(n));
  const sendButton = () => page.oneByLabel('Send');
  const submits = () => sent.filter((command): command is Extract<MessageCommand, { action: 'submit' }> => 'schemaVersion' in command && command.action === 'submit');
  return { fake, workspace, page, sent, service, choose, chips, sendButton, submits, pickerClicks, audioPauses, box: page.messageEditor };
}

scenario('Files are chosen, upload at once, and go out with the message; what cannot be sent says why (L2, L3)', async context => {
  const { workspace, page, service, choose, chips, sendButton, submits, pickerClicks, box } = await openGroup(context);
  await page.click(page.oneByLabel('Add to message'));
  assert.equal(page.button('Choose Files').props.role, 'menuitem');
  assert.equal(page.button('Photo Library').props.role, 'menuitem');
  assert.equal(sendButton().props.disabled, true);
  const photo = bytesOf(5000, 3), notes = new TextEncoder().encode('Gate 12, 13:05');
  const photos = page.find(node => node.type === 'input' && node.props.accept === 'image/png,image/jpeg,.png,.jpg,.jpeg')[0];
  assert.ok(photos.props.multiple);
  await page.click(page.button('Photo Library'));
  assert.deepEqual(pickerClicks, [photos.props.accept]);
  assert.equal(page.byLabel('Add to message')[0].props['aria-expanded'], false);
  await page.during(() => photos.props.onChange({ currentTarget: { files: [picked('photo.png', 'image/png', photo)], value: 'x' } }));
  await choose(picked('clip.mov', 'video/quicktime', bytesOf(10)), picked('notes.txt', 'text/plain', notes));
  await until(() => workspace.getSnapshot().draftFiles.every(file => file.state === 'ready') && workspace.getSnapshot().draftFiles.length === 2, 'both uploads');
  await page.during(() => {});
  assert.deepEqual(chips(), ['photo.png5 KB', 'notes.txt14 B']);
  assert.match(textOf(page.oneByClass('tw-file-refusals')), /clip\.mov: This file format is unsupported here/);
  // Files alone are a message: nothing is typed.
  assert.equal(sendButton().props.disabled, false);
  await page.type(box(), 'Boarding passes'); await page.submit();
  await until(() => submits().length === 1, 'the message');
  const ids = workspace.getSnapshot().draftFiles.map(file => file.uploadId); assert.deepEqual(ids, [], 'the files left the draft');
  const payload = submits()[0]!.payload;
  assert.deepEqual([payload.text, payload.targets, payload.attachments?.length], ['Boarding passes', [], 2]);
  assert.deepEqual(payload.attachments!.map(id => service.files.get(id)!.state), ['verified', 'verified']);
  assert.deepEqual([sha(service.whole(payload.attachments![0]!)), new TextDecoder().decode(service.whole(payload.attachments![1]!))], [sha(photo), 'Gate 12, 13:05']);
  assert.equal(page.byClass('tw-file-refusals').length, 0);
  assert.equal(page.editorText(), '');
});

scenario('A message waits for its files, a file can be taken out again, and a failed one must be removed before sending (L3)', async context => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let fail = '';
  const { workspace, page, sent, choose, chips, sendButton, submits, box } = await openGroup(context, [], async command => {
    if (!('schemaVersion' in command)) return undefined;
    if (command.action === 'putUploadParts') await held;
    if (command.action === 'finalizeUpload' && fail) return { state: 'failed', code: fail };
    return undefined;
  });
  await choose(picked('a.png', 'image/png', bytesOf(100)), picked('b.png', 'image/png', bytesOf(200)));
  await page.type(box(), 'With two pictures');
  assert.deepEqual(chips(), ['a.pngUploading… 0%', 'b.pngUploading… 0%']);
  assert.equal(sendButton().props.disabled, true, 'not before the files have arrived');
  assert.match(page.text(), /You can send once the files have uploaded/);
  await page.submit(); assert.equal(submits().length, 0, 'Enter does not send it either');
  // One is taken out while it uploads: it is given up at the service too, and never sent.
  const removed = workspace.getSnapshot().draftFiles[0]!.uploadId;
  await page.click(page.oneByLabel('Remove a.png'));
  assert.deepEqual(chips(), ['b.pngUploading… 0%']);
  await until(() => sent.some(command => 'schemaVersion' in command && command.action === 'cancelUpload' && command.payload.uploadId === removed), 'the cancel');
  release();
  await until(() => workspace.getSnapshot().draftFiles[0]?.state === 'ready', 'the other upload'); await page.during(() => {});
  assert.equal(sendButton().props.disabled, false);
  // A file the service refuses stays in the draft with the reason, and holds the message back until it is removed.
  fail = 'UPLOAD_TYPE_MISMATCH';
  await choose(picked('fake.png', 'image/png', bytesOf(50)));
  await until(() => workspace.getSnapshot().draftFiles.some(file => file.state === 'failed'), 'the refusal'); await page.during(() => {});
  assert.match(chips()[1]!, /fake\.pngThis file format is unsupported here/);
  assert.equal(sendButton().props.disabled, true); assert.match(page.text(), /Remove the file that could not be uploaded to send/);
  await page.click(page.oneByLabel('Remove fake.png'));
  await page.submit(); await until(() => submits().length === 1, 'the message');
  assert.deepEqual([submits()[0]!.payload.attachments?.length, submits()[0]!.payload.attachments!.includes(removed)], [1, false]);
});

scenario('A file belongs to the conversation it was added in: switching while it uploads sends nothing elsewhere (L3)', async context => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const { workspace, page, service, sent, choose, submits, box } = await openGroup(context, [], async command => { if ('schemaVersion' in command && command.action === 'putUploadParts') await held; return undefined; });
  await choose(picked('a.png', 'image/png', bytesOf(100)));
  await page.during(() => workspace.selectConversation('other-chat'));
  await until(() => workspace.getSnapshot().selectedConversationId === 'other-chat', 'the other chat'); await page.during(() => {});
  assert.deepEqual(workspace.getSnapshot().draftFiles, [], 'the other conversation has no file');
  release(); await until(() => [...service.files.values()].every(file => file.state === 'verified'), 'the upload finishing in the background');
  await page.type(box(), 'Hello there'); await page.submit();
  await until(() => sent.some(command => command.action === 'mutate'), 'the plain message');
  const plain = sent.find((command): command is Extract<MessageCommand, { action: 'mutate' }> => command.action === 'mutate')!;
  assert.deepEqual([plain.conversationId, plain.text, 'attachments' in plain], ['other-chat', 'Hello there', false]);
  assert.equal(submits().length, 0, 'a message without a file or a Bot is an ordinary message');
  assert.deepEqual([...service.files.values()].map(file => file.facts.conversationId), ['test-chat']);
  // Back where it was added, the file is still in the draft, uploaded.
  await page.during(() => workspace.selectConversation('test-chat'));
  await until(() => workspace.getSnapshot().selectedConversationId === 'test-chat', 'back'); await page.during(() => {});
  assert.deepEqual(workspace.getSnapshot().draftFiles.map(file => [file.name, file.state]), [['a.png', 'ready']]);
  // Closing the workspace (another account, sign-out) ends every upload and forgets every draft.
  workspace.close();
});

scenario('Retrying a draft attachment after reconnect uses the same upload and part commands', async context => {
  let offline = true;
  const { workspace, page, service, choose, sent } = await openGroup(context, [], command => {
    if (offline && command.action === 'putUploadParts') throw new Error('SERVICE_UNAVAILABLE');
  });
  const content = bytesOf(23);
  await choose(picked('retry.png', 'image/png', content));
  await new Promise(resolve => setTimeout(resolve, 3_500));
  await until(() => workspace.getSnapshot().draftFiles[0]?.retryable === true, 'the upload is retryable');
  await page.during(() => {});
  const id = workspace.getSnapshot().draftFiles[0]!.uploadId;
  offline = false;
  await page.click(page.button('Retry'));
  await until(() => workspace.getSnapshot().draftFiles[0]?.state === 'ready', 'the same draft is ready');
  assert.deepEqual([...service.files.keys()], [id]);
  assert.equal(sha(service.whole(id)), sha(content));
  assert.equal(new Set(sent.filter(c => c.action === 'putUploadParts').map(c => 'commandId' in c ? c.commandId : '')).size, 1);
});

scenario('A voice draft can still be previewed after switching conversations', async context => {
  const { workspace, page, audioPauses } = await openGroup(context, []);
  const { voiceWav } = await import('../../../packages/teams/voice-capture.js');
  const voice = new File([voiceWav([new Float32Array(16)], 16_000)], 'voice.wav', { type: 'audio/wav' });
  await page.during(() => { workspace.addFiles('test-chat', [voice]); });
  const firstPreview = page.find(n => n.type === 'audio')[0]!.props.src;
  await page.during(() => workspace.selectConversation('other-chat'));
  await until(() => workspace.getSnapshot().selectedConversationId === 'other-chat', 'the other chat');
  assert.deepEqual(audioPauses, [firstPreview]);
  assert.deepEqual(workspace.getSnapshot().draftFiles, []);
  await page.during(() => workspace.selectConversation('test-chat'));
  await until(() => workspace.getSnapshot().selectedConversationId === 'test-chat', 'back');
  const draft = workspace.getSnapshot().draftFiles[0]!;
  assert.equal(draft.voicePreview, voice);
  const restoredPreview = page.find(n => n.type === 'audio')[0]!.props.src;
  await page.during(() => workspace.removeFile('test-chat', draft.uploadId));
  assert.deepEqual(audioPauses, [firstPreview, restoredPreview]);
  assert.deepEqual(workspace.getSnapshot().draftFiles, []);
  workspace.close();
});

scenario('A message shows its files: a picture in place, a document to open and save, a file that was taken back, and nothing of a recalled message (L2, L4)', async context => {
  const photo = bytesOf(4000, 5), notes = new TextEncoder().encode('Flight CA 981\nGate 12'), stored = new Map<string, Uint8Array>(), calls: string[] = [];
  const picture = attachment('photo.png', 'image/png', photo), text = attachment('notes.txt', 'text/plain', notes), gone = attachment('old.pdf', 'application/pdf', bytesOf(30), { revoked: true });
  const mine = attachment('mine.pdf', 'application/pdf', bytesOf(60, 9));
  stored.set(picture.attachmentId, photo); stored.set(text.attachmentId, notes); stored.set(mine.attachmentId, bytesOf(60, 9));
  const read = reader(stored, calls);
  const { fake, page, sent } = await openGroup(context, [
    message(1, { text: 'Tickets', attachments: [picture, text, gone] }),
    message(2, { text: '', author: { kind: 'user', uid: 'alice' }, attachments: [mine] }),
    message(3, { text: '', recalled: true, attachments: [attachment('secret.png', 'image/png', bytesOf(9))] }),
  ], command => read(command));
  await until(() => calls.includes(`${picture.attachmentId}:0`), 'the picture being read'); await page.during(() => {});
  assert.match(page.text(), /Loading/);
  await page.during(() => page.find(n => n.type === 'img' && n.props.alt === 'photo.png')[0].props.onLoad());
  const rows = page.find(n => n.type === 'li' && classes(n).includes('tw-file'));
  assert.deepEqual(rows.map(n => textOf(n).replace(/\s+/gu, ' ')), ['photo.png4 KB', 'notes.txt21 BOpen', 'old.pdfTaken back by its sender', 'mine.pdf60 B']);
  assert.equal(page.find(n => n.type === 'img' && n.props.alt === 'photo.png' && String(n.props.src).startsWith('blob:')).length, 1, 'the picture itself');
  assert.doesNotMatch(page.text(), /secret\.png/); assert.match(page.text(), /Message recalled/);
  assert.equal(calls.filter(call => call.startsWith(text.attachmentId)).length, 0, 'a document is read when it is opened');
  // Reading a text file here.
  await page.click(page.button('Open')); await until(() => /Flight CA 981/.test(page.text()), 'the text');
  assert.equal(textOf(page.find(n => n.type === 'pre')[0]), 'Flight CA 981\nGate 12');
  await page.click(page.oneByLabel('Close'));
  assert.equal(page.find(n => n.type === 'dialog').length, 0, 'the text preview has a named Close button');
  await page.click(page.oneByLabel('View photo.png'));
  await page.click(page.oneByLabel('Close'));
  assert.equal(page.find(n => n.type === 'dialog').length, 0, 'the image preview has the same accessible dismissal');
  // Only the sender is offered to take a file back; it is one change to the message.
  assert.deepEqual(page.find(n => n.type === 'button' && /^Take back /u.test(String(n.props['aria-label'] ?? ''))).map(n => n.props['aria-label']), ['Take back mine.pdf']);
  await page.click(page.oneByLabel('Take back mine.pdf'));
  assert.match(page.text(), /Nobody will be able to open or save it from this conversation any more/);
  assert.equal(sent.some(command => 'schemaVersion' in command && command.action === 'revokeAttachment'), false);
  await page.click(page.button('Take back'));
  const revoke = sent.filter((command): command is Extract<MessageCommand, { action: 'revokeAttachment' }> => 'schemaVersion' in command && command.action === 'revokeAttachment');
  assert.deepEqual([revoke.length, revoke[0]!.payload.attachmentId], [1, mine.attachmentId]);
  // The message as the service then has it.
  await page.during(() => { for (const watch of fake.open('team-test', 'test-chat')) fake.emit(watch, { kind: 'messages', conversationId: 'test-chat', replace: false, messages: [message(2, { text: '', author: { kind: 'user', uid: 'alice' }, changeSeq: 4, attachments: [{ ...mine, revoked: true }] })] }); });
  assert.match(page.text(), /mine\.pdfTaken back by its sender/);
  assert.equal(page.byLabel('Take back mine.pdf').length, 0);
});

function observePreview(context: Parameters<Parameters<typeof scenario>[1]>[0]) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  let intersect!: (entries: Array<{ isIntersecting: boolean }>) => void;
  class Observer {
    constructor(callback: typeof intersect) { intersect = callback; }
    observe() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: Observer });
  context.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'IntersectionObserver', descriptor);
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  });
  return (isIntersecting: boolean) => intersect([{ isIntersecting }]);
}

scenario('An inline preview aborts when the still-mounted row leaves and reads anew on return', async context => {
  withDom(context);
  const intersect = observePreview(context);
  const requests: AbortSignal[] = [];
  const api = { messages: <T,>(_command: MessageCommand, signal?: AbortSignal) => {
    if (signal) requests.push(signal);
    return new Promise<T>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } };
  const file = attachment('inline.png', 'image/png', bytesOf(10));
  const store = { subscribe: () => () => {}, getSnapshot: () => 0 };
  const page = await mount(store, () => createElement(MessageFiles, { api, scope, files: [file], locale: 'en' }));
  const frame = page.oneByLabel('View inline.png');
  assert.equal(page.byClass('tw-file-placeholder').length, 1, 'the frame exists before the observer runs');
  assert.equal(requests.length, 0);
  await page.during(() => intersect(true));
  assert.equal(page.oneByClass('tw-file-picture'), frame);
  assert.equal(frame.props['aria-busy'], true);
  assert.equal(requests[0]?.aborted, false);
  await page.during(() => intersect(false));
  assert.equal(requests[0]?.aborted, true);
  assert.equal(page.oneByClass('tw-file-picture'), frame);
  assert.match(page.text(), /inline\.png/);
  await page.during(() => intersect(true));
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.aborted, false);
  await page.unmount();
  assert.equal(requests[1]?.aborted, true);
});

scenario('a large picture keeps its frame through explicit loading and a failed download retry', async context => {
  withDom(context);
  const intersect = observePreview(context);
  const bytes = new Uint8Array(3 * 1024 * 1024 + 1);
  const file = attachment('large.png', 'image/png', bytes);
  const calls: string[] = [], stored = new Map<string, Uint8Array>();
  const read = reader(stored, calls);
  const api = { messages: async <T>(command: MessageCommand) => await read(command) as T };
  const store = { subscribe: () => () => {}, getSnapshot: () => 0 };
  const page = await mount(store, () => createElement(MessageFiles, { api, scope, files: [file], locale: 'en' }));
  context.after(() => page.unmount());
  await page.during(() => intersect(true));
  const frame = page.oneByLabel('Show picture');
  assert.deepEqual(calls, [], 'a large image does not download automatically');
  await page.click(frame);
  assert.equal(page.oneByLabel('Retry · large.png'), frame);
  assert.equal(page.find(node => node.props.role === 'alert').length, 1);
  stored.set(file.attachmentId, bytes);
  await page.click(frame);
  await until(() => page.find(node => node.type === 'img').length === 1, 'large image retry');
  assert.equal(frame.props['aria-busy'], true);
  const image = () => page.find(node => node.type === 'img')[0]!;
  await page.during(() => image().props.onError());
  assert.equal(page.oneByLabel('Retry · large.png'), frame);
  assert.equal(page.find(n => n.props.role === 'alert').length, 1);
  await page.click(frame);
  await until(() => page.find(n => n.type === 'img').length === 1);
  await page.during(() => image().props.onLoad());
  assert.equal(frame.props['aria-busy'], false);
  assert.equal(page.byClass('tw-file-placeholder').length, 0);
  assert.equal(page.oneByLabel('View large.png'), frame);
  assert.equal(page.find(node => node.type === 'dialog').length, 0);
  assert.equal(calls.length, 3);
});

scenario('A loaded preview releases its URL offscreen and preserves the same accessible, sized slot', async context => {
  withDom(context);
  const intersect = observePreview(context);
  const bytes = bytesOf(16), file = attachment('album.png', 'image/png', bytes);
  const calls: string[] = [], read = reader(new Map([[file.attachmentId, bytes]]), calls);
  const api = { messages: async <T>(command: MessageCommand) => await read(command) as T };
  const live = new Set<string>();
  let serial = 0;
  context.mock.method(URL, 'createObjectURL', () => {
    const url = `blob:album-${++serial}`;
    live.add(url);
    return url;
  });
  context.mock.method(URL, 'revokeObjectURL', (url: string) => { live.delete(url); });
  const store = { subscribe: () => () => {}, getSnapshot: () => 0 };
  const page = await mount(store, () => createElement(MessageFiles, { api, scope, files: [file], locale: 'en', layout: 'gallery' }));
  context.after(() => page.unmount());
  const tile = page.oneByLabel('View album.png');
  await page.during(() => intersect(true));
  assert.deepEqual([...live], ['blob:album-1']);
  assert.equal(page.find(node => node.type === 'img')[0]!.props.src, 'blob:album-1');
  await page.during(() => intersect(false));
  assert.deepEqual([...live], []);
  assert.equal(page.oneByLabel('View album.png'), tile);
  assert.equal(page.byClass('tw-file-placeholder').length, 1);
  assert.equal(page.find(node => node.type === 'img').length, 0, 'no image bytes retained by the placeholder');

  await page.click(tile);
  assert.deepEqual([...live], ['blob:album-2']);
  assert.equal(page.oneByClass('tw-post-image-full').props.src, 'blob:album-2');
  assert.equal(calls.length, 2);
  await page.during(() => intersect(true));
  await page.during(() => intersect(false));
  assert.deepEqual([...live], ['blob:album-2'], 'the focused preview retains its source offscreen');
  await page.click(page.button('Close'));
  assert.deepEqual([...live], []);
});

scenario('Saving a file reads it through the service each time it is needed, and a refusal is said in words (L4)', async context => {
  withDom(context);
  const bytes = bytesOf(120, 4), file = attachment('tickets.pdf', 'application/pdf', bytes), stored = new Map([[file.attachmentId, bytes]]), calls: string[] = [], saved: [string, string][] = [];
  const read = reader(stored, calls), api = { messages: async <T>(command: MessageCommand) => await read(command) as T };
  const store = { subscribe: () => () => {}, getSnapshot: () => 0 };
  const other = { ...file, attachmentId: 'file-other-1', name: 'other.pdf' };
  const page = await mount(store, () => createElement(MessageFiles, { api, scope: { teamId: 'team-save', generation: 1 }, files: [file, other], locale: 'en', save: (target, value) => { saved.push([target.name, sha(value)]); } }));
  context.after(() => page.unmount());
  assert.deepEqual(calls, [], 'nothing is read before it is asked for');
  await page.click(page.oneByLabel('Save tickets.pdf')); await until(() => saved.length === 1, 'the save');
  assert.deepEqual(saved, [['tickets.pdf', sha(bytes)]]);
  // The other file was taken back at the service meanwhile.
  await page.click(page.oneByLabel('Save other.pdf')); await until(() => /taken back and can no longer be opened/.test(page.text()), 'the refusal');
  assert.equal(saved.length, 1);
});

test('a Bot reply names the files it read, and a stored message reads them back', async context => {
  const reply = message(2, { text: 'You leave at 18:30.', author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01', displayName: 'Travel Bot' }, readFiles: [{ attachmentId: 'attachment_01', name: 'ticket.png' }, { attachmentId: 'attachment_02', name: 'itinerary.pdf' }] });
  const { page } = await openGroup(context, [
    message(1, { text: 'When do we leave?', attachments: [attachment('ticket.png', 'image/png', bytesOf(40)), attachment('itinerary.pdf', 'application/pdf', bytesOf(50))] }),
    reply, message(3, { text: 'Thanks', author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01', displayName: 'Travel Bot' } }),
  ], async () => ({ parts: 1, data: '' }));
  const sources = page.find(n => n.type === 'p' && classes(n).includes('tw-msg-sources'));
  assert.deepEqual(sources.map(n => textOf(n).replace(/\s+/gu, ' ').trim()), ['Read ticket.png, itinerary.pdf']);
  assert.equal(sources[0]!.props.title, 'ticket.png\nitinerary.pdf');
  // As the message is stored: entries that do not read as a file are left out, and without any there is no line.
  const stored = { seq: 2, author: { kind: 'shared_bot', sharedBotId: 'sharedbot_01', displayName: 'Bot' }, kind: 'text', text: 'ok', changeSeq: 2, changeId: 'change_0002', createdAt: { toMillis: () => 1 } };
  assert.deepEqual(firestoreMessage('message_0002', { ...stored, readFiles: [{ attachmentId: 'attachment_01', name: 'ticket.png' }, { attachmentId: 7, name: 'x' }, { attachmentId: 'attachment_03', name: '' }, null] }).readFiles,
    [{ attachmentId: 'attachment_01', name: 'ticket.png' }]);
  assert.equal('readFiles' in firestoreMessage('message_0002', { ...stored, readFiles: 'ticket.png' }), false);
});

test('media: size details and scope admission, unified attachment reads, and 60-second WAV output', async () => {
  const { limitTeamVoiceWav, voiceWav } = await import('../../../packages/teams/voice-capture.js');
  const { firestoreMessage } = await import('../../../packages/teams/firestore.js');
  const pcm = new Float32Array(16_000 * 61).fill(0.5);
  const voice = Buffer.from(await voiceWav([pcm], 16_000).arrayBuffer());
  assert.equal(voice.toString('ascii', 0, 4), 'RIFF');
  assert.equal(voice.readUInt32LE(24), 16_000);
  assert.equal(voice.readUInt32LE(40), 16_000 * 60 * 2);
  assert.equal(voice.length, 44 + 16_000 * 60 * 2);
  const lateStop = new Uint8Array(voice.length + 512);
  lateStop.set(voice);
  const header = new DataView(lateStop.buffer);
  header.setUint32(4, lateStop.length - 8, true);
  header.setUint32(40, lateStop.length - 44, true);
  assert.deepEqual(Buffer.from(await limitTeamVoiceWav(lateStop).arrayBuffer()), voice);
  const files = [{ name: 'voice.wav', type: 'audio/x-wav', size: voice.length }, { name: 'movie.mp4', type: '', size: ATTACHMENT_FILE_BYTES + 1 }];
  assert.deepEqual(admitFiles([], files).accepted.map(item => item.mime), ['audio/wav']);
  assert.deepEqual(admitFiles([], files).refused, [{ name: 'movie.mp4', code: 'ATTACHMENT_TOO_LARGE', byteLength: ATTACHMENT_FILE_BYTES + 1 }]);
  assert.equal(admitFiles([], files, false).accepted.length, 0);
  const sound = attachment('voice.wav', 'audio/wav', voice);
  const document = attachment('notes.pdf', 'application/pdf', bytesOf(4));
  const data = { seq: 1, changeSeq: 1, changeId: 'change_01', kind: 'text', text: '', author: { kind: 'user', uid: 'me' }, attachments: [document] };
  assert.deepEqual(firestoreMessage('message_01', { ...data, attachments: [document, sound] }).attachments, [document, sound]);
  assert.deepEqual(firestoreMessage('message_01', data).attachments, [document]);
  assert.equal(firestoreMessage('message_01', { ...data, attachments: [document, sound], recalled: true }).attachments, undefined);
});

test('media: the worklet delivers one transferable recording at stop or at the sample limit', () => {
  type Port = { onmessage: (event: { data: string }) => void; postMessage(data: Float32Array, transfers: ArrayBuffer[]): void };
  type Processor = new (options: { processorOptions: { maxFrames: number } }) => { port: Port; process(inputs: Float32Array[][]): boolean };
  const replies: Float32Array[] = [];
  class FakeWorklet {
    port = { postMessage(data: Float32Array, transfer: ArrayBuffer[]) { replies.push(structuredClone(data, { transfer })); } };
  }
  let Processor!: Processor;
  runInNewContext(readFileSync(new URL('../../../packages/teams/team-voice-worklet.js', import.meta.url), 'utf8'), {
    AudioWorkletProcessor: FakeWorklet, registerProcessor: (_name: string, registered: Processor) => { Processor = registered; },
  });
  const make = (maxFrames: number) => new Processor({ processorOptions: { maxFrames } });
  const early = make(10);
  early.process([[Float32Array.of(.5, -.25)]]);
  early.process([[Float32Array.of(.25)]]);
  assert.deepEqual(replies, []);
  early.port.onmessage({ data: 'stop' });
  early.port.onmessage({ data: 'stop' });
  assert.equal(early.process([[Float32Array.of(.5)]]), false);
  const capped = make(3);
  assert.equal(capped.process([[Float32Array.of(.25, .5), Float32Array.of(.75, -.5)]]), true);
  assert.equal(capped.process([[Float32Array.of(-.25, .5)]]), false);
  capped.port.onmessage({ data: 'stop' });
  assert.deepEqual(replies.map(samples => Array.from(samples)), [[.5, -.25, .25], [.5, 0, -.25]]);
});

scenario('Media downloads when opened and releases the player source when recalled', async context => {
  withDom(context);
  const bytes = bytesOf(60);
  const file = attachment('clip.mp4', 'video/mp4', bytes);
  const calls: string[] = [];
  const read = reader(new Map([[file.attachmentId, bytes]]), calls);
  const api = { messages: async <T>(command: MessageCommand) => await read(command) as T };
  let files: readonly MessageAttachment[] = [file];
  let notify = () => {};
  const store = { subscribe(listener: () => void) { notify = listener; return () => { notify = () => {}; }; }, getSnapshot: () => files };
  const page = await mount(store, files => createElement(MessageFiles, { api, scope, files, locale: 'en' }));
  context.after(() => page.unmount());
  assert.deepEqual(calls, []);
  assert.equal(page.find(node => node.type === 'video').length, 0);
  const view = page.find(node => node.type === 'button' && classes(node).includes('tw-media-placeholder'))[0]!;
  await page.click(view);
  await until(() => page.find(node => node.type === 'video').length === 1, 'downloaded video');
  const video = page.find(node => node.type === 'video')[0]!;
  assert.equal(video.props.controls, true);
  assert.deepEqual([video.props.width, video.props.height], [320, 180]);
  assert.deepEqual(calls, [`${file.attachmentId}:0`]);
  const src = String(video.props.src);
  await page.during(() => { files = [{ ...file, revoked: true }]; notify(); });
  assert.equal(page.find(node => node.type === 'video').length, 0);
  assert.match(page.text(), /Taken back by its sender/);
  await assert.rejects(fetch(src));
});

test('large text previews use one bounded read and reject damaged or revoked data without a full-file fallback', async () => {
  const bytes = Buffer.alloc(ATTACHMENT_FILE_BYTES, 'a'), size = 256 * 1024 - 2;
  bytes.write('😀', size);
  const file = attachment('data.log', 'text/plain', bytes);
  const prefix = bytes.subarray(0, size);
  const preview = { sha256: sha(prefix), data: prefix.toString('base64') };
  const response = { attachmentId: file.attachmentId, byteLength: file.byteLength, sha256: file.sha256, preview };
  let result: unknown = response, calls = 0;
  const pages: string[] = [];
  const read = reader(new Map([[file.attachmentId, bytes]]), pages);
  const api = { messages: async <T>(command: MessageCommand) => {
    assert.ok(isMemberExecutionCommand(command) && command.action === 'readAttachmentParts');
    if (!command.payload.previewOnly) return await read(command) as T;
    assert.equal(command.payload.index, 0);
    assert.ok(!isMemberExecutionCommand({ ...command, payload: { ...command.payload, index: 1 } }));
    assert.ok(!isMemberExecutionCommand({ ...command, payload: { ...command.payload, metadataOnly: true } }));
    calls++;
    if (result instanceof Error) throw result;
    return result as T;
  } };
  assert.equal(sha(await previewAttachment(api, scope, file)), sha(prefix));
  assert.equal(calls, 1);
  for (result of [{ ...response, sha256: 'x' }, { ...response, preview: { ...preview, sha256: 'x' } },
    { ...response, preview: { ...preview, data: 'AA==' } }, { ...response, preview: undefined }, { ...response, preview: null }, null]) {
    await assert.rejects(previewAttachment(api, scope, file), /ATTACHMENT_DAMAGED/u);
  }
  result = new Error('ATTACHMENT_REVOKED');
  await assert.rejects(previewAttachment(api, scope, file), /ATTACHMENT_REVOKED/u);
  assert.deepEqual(pages, []);
  result = new Error('INVALID_INPUT');
  await assert.rejects(previewAttachment(api, scope, file), /INVALID_INPUT/u);
  assert.deepEqual(pages, []);
  // Explicit download remains available independently of preview support.
  assert.equal(sha(await downloadAttachment(api, scope, file)), file.sha256);
  assert.equal(pages.length, 3);
});

test('attachments: immutable picker files are hashed once and uploaded in bounded slices', async () => {
  const size = 3 * ATTACHMENT_PART_BYTES + 17, service = uploads();
  const ranges: [number, number][] = [];
  let reads = 0;
  class ObservedFile extends File {
    override arrayBuffer() { reads++; return super.arrayBuffer(); }
    override slice(start = 0, end = this.size) {
      ranges.push([start, end]);
      return super.slice(start, end);
    }
  }
  const data = new Uint8Array(size).fill(23);
  const blob = new ObservedFile([data], 'a.png', { type: 'image/png' });
  await uploadAttachment({ messages: async <T>(cmd: MessageCommand) => await service.handle(cmd) as T },
    scope, 'test-chat', 'bounded-01', { name: blob.name, mime: 'image/png', blob });
  assert.equal(reads, 1);
  assert.deepEqual(ranges, [[0, size - 17], [size - 17, size]]);
  assert.equal(sha(service.whole('bounded-01')), sha(data));
});

test('attachments: all conversations share read slots and queued removal does no I/O', async t => {
  const fake = new FakeTeams('alice');
  fake.teams = [team('team-test', { role: 'owner' })];
  const ids = ['test-chat', 'other-chat', 'more-chat', 'last-chat'];
  fake.conversations.set('team-test', ids.map(id => conversation(id, { kind: 'group' })));
  const service = uploads();
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  let reads = 0, creates = 0, cancels = 0;
  fake.messages = async <T>(command: MessageCommand) => {
    if (command.action === 'listTasks') return { tasks: [] } as T;
    if (command.action === 'listSharedBots') return { bots: [] } as T;
    if (command.action === 'createUpload') { creates++; await pending; }
    if (command.action === 'cancelUpload') cancels++;
    return await service.handle(command) as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => { resume(); workspace.close(); });
  await workspace.refresh();
  workspace.selectConversation(ids[0]!);
  await until(() => workspace.getSnapshot().selectedConversationId === ids[0], 'first draft');
  class MeasuredFile extends File {
    override arrayBuffer() { reads++; return super.arrayBuffer(); }
  }
  const file = new MeasuredFile([new Uint8Array(5 * 1024 * 1024)], 'attachment.png', { type: 'image/png' });
  for (const id of ids) assert.deepEqual(workspace.addFiles(id, [file, file]), []);
  assert.equal(reads, 2);
  await until(() => creates === 2, 'first pair awaiting creation');
  for (const id of ids) {
    workspace.selectConversation(id);
    await until(() => workspace.getSnapshot().selectedConversationId === id, 'draft');
    const files = workspace.getSnapshot().draftFiles;
    assert.equal(files.length, 2);
    for (const item of files) workspace.removeFile(id, item.uploadId);
  }
  assert.deepEqual([reads, creates, cancels], [2, 2, 0]);
  resume();
  await until(() => cancels === 2, 'only the two in-flight creates require cancellation');
  assert.deepEqual([reads, creates], [2, 2]);
  workspace.addFiles(ids[3]!, [new MeasuredFile(['tiny'], 'tiny.png', { type: 'image/png' })]);
  await until(() => workspace.getSnapshot().draftFiles[0]?.state === 'ready', 'slots released');
  assert.equal(reads, 3);
});
