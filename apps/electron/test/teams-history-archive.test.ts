import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { windowsPrivateStorage } from '../src/main/bots/windowsIsolation.js';
import { readBotInput } from '../src/main/teams/historyArchive';
import { TeamPrivateStore } from '../src/main/teams/privateStore';
import type { ChatReadRequest, ChatSourceMessage } from '../../../packages/teams/chat-source';

test('interrupted 64+ MiB catch-up preserves originals, checks edits and delivers the next mention', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'team-catchup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const privateStore = new TeamPrivateStore(dir);
  const scope = { teamId: 'team_00001', sharedBotId: 'shared_bot_01', conversationId: 'chat_00001', sessionEpoch: 1 };
  const scoped = { teamId: scope.teamId, conversationId: scope.conversationId, generation: 2 };
  const initial = { scope, sessionRevision: 1, lastMessageSeq: 5, lastChangeSeq: 5, bootstrapFromSeq: 0 };
  const to = 8260, payload = 'm'.repeat(8192);
  let head = to, interrupted = true, deny = false, changed = false;
  const ranges: number[] = [];
  const row = (seq: number): ChatSourceMessage => ({ seq, changeSeq: seq, messageId: 'message_' + seq, changeId: 'change_' + seq,
    author: { kind: 'user', uid: 'qa', displayName: 'QA' }, createdAt: 1_700_000_000_000 + seq, text: payload });
  const read = async (request: ChatReadRequest) => {
    if (deny) throw new Error('STALE_MEMBERSHIP');
    let messages: ChatSourceMessage[] = [];
    if (request.mode === 'range') {
      if (interrupted && request.fromSeqExclusive === 133) throw new Error('OFFLINE');
      assert.ok(request.toSeqInclusive - request.fromSeqExclusive <= 128);
      ranges.push(request.fromSeqExclusive);
      messages = Array.from({ length: request.toSeqInclusive - request.fromSeqExclusive }, (_, i) => row(request.fromSeqExclusive + i + 1));
    } else if (request.mode === 'changes') {
      if (request.throughChangeSeq !== undefined) {
        assert.ok(request.throughChangeSeq - request.afterChangeSeq <= 128);
        if (request.afterChangeSeq < to + 1 && request.throughChangeSeq >= to + 1)
          messages = [{ ...row(3), changeId: 'edit_00003', changeSeq: to + 1, text: '', recalled: true }];
      }
    } else if (request.mode === 'byId') messages = [row(Number(request.messageId.split('_')[1]))];
    else throw Error('unexpected reader mode');
    return { messages, lastSeq: head, lastChangeSeq: head + 1 + Number(changed && request.mode === 'byId'), hasMore: false };
  };
  const prepare = () => readBotInput(read, (key, task, version) => privateStore.historyStage('owner', key, task, version), scoped, scope, initial,
    'task_00001', 'message_' + to, to, x => x);
  await assert.rejects(prepare(), /OFFLINE/);
  head++; // A new ordinary message arrives while this Bot is disconnected.
  interrupted = false; deny = true;
  await assert.rejects(prepare(), /STALE_MEMBERSHIP/);
  deny = false; changed = true;
  await assert.rejects(prepare(), /CHAT_CHANGED/);
  changed = false;
  const { history, source } = await prepare();
  assert.ok(history?.hasEdits);
  assert.deepEqual(source.messages.map(r => r.seq), [to - 3, to - 2, to - 1, to]);
  // The interrupted attempt resumes its first page. A changed source discards that partial archive.
  assert.equal(ranges.filter(start => start === initial.lastMessageSeq).length, 2);
  const path = join((await privateStore.owner('owner')).runtime, 'source-history', history.key), files = await readdir(path);
  const hash = createHash('sha256');
  let size = 0, next = initial.lastMessageSeq + 1, corrected = false;
  for (const type of ['m', 'c']) {
    for (const name of files.filter(f => f.startsWith(type + '-')).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))) {
      const bytes = await readFile(join(path, name)), rows: ChatSourceMessage[] = JSON.parse(bytes.toString());
      size += bytes.length;
      const page = join(path, name);
      if (process.platform === 'win32') {
        const info = await stat(page, { bigint: true });
        assert.equal(windowsPrivateStorage(page, 'file'), info.dev + ':' + info.ino);
      } else assert.equal((await stat(page)).mode & 0o777, 0o600);
      hash.update(createHash('sha256').update(bytes).digest());
      for (const message of rows) {
        if (type === 'm') { assert.equal(message.seq, next++); assert.equal(message.text, payload); }
        else { assert.equal(message.seq, 3); assert.equal(message.recalled, true); corrected = true; }
      }
    }
  }
  assert.ok(size > 64 * 1024 * 1024);
  assert.ok(corrected);
  assert.equal(next, source.messages[0]!.seq);
  assert.equal(hash.digest('hex'), history.sha256);
  const later = await readBotInput(read, (key, task, version) => privateStore.historyStage('owner', key, task, version), scoped, scope,
    { ...initial, sessionRevision: 2, lastMessageSeq: to, lastChangeSeq: source.lastChangeSeq }, 'task_00002', 'message_' + head, head, x => x);
  assert.equal(later.history, undefined);
  assert.deepEqual(later.source.messages.map(message => message.seq), [head]);
});

test('a long interval that still fits the transport reaches the model in full', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'team-small-input-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const store = new TeamPrivateStore(dir);
  const scope = { teamId:'team_001', sharedBotId:'bot_00001', conversationId:'channel_01', sessionEpoch:1 };
  const scoped = { teamId:scope.teamId, conversationId:scope.conversationId, generation:1 };
  const cursor = { scope, sessionRevision:1, lastMessageSeq:10, lastChangeSeq:10, bootstrapFromSeq:0 };
  const row = (seq: number): ChatSourceMessage => ({ seq, changeSeq:seq, messageId:'message_' + seq, changeId:'changed_' + seq,
    author:{kind:'user', uid:'qa', displayName:'QA'}, createdAt:seq, text:'Short message' });
  const read = async (req: ChatReadRequest) => ({ lastSeq:600, lastChangeSeq:600, hasMore:false,
    messages:req.mode === 'byId' ? [row(600)] : req.mode === 'range' ?
      Array.from({length:req.toSeqInclusive-req.fromSeqExclusive},(_, i) => row(req.fromSeqExclusive+i+1)) : [] });
  const result = await readBotInput(read,(key, task, version) => store.historyStage('owner',key,task,version),scoped,scope,cursor,
    'task_0001','message_600',600,row => row);
  assert.equal(result.history, undefined);
  assert.deepEqual(result.source.messages.map(message => message.seq), Array.from({length:590},(_,i) => 11+i));
  assert.deepEqual(await readdir(join((await store.owner('owner')).runtime,'source-history','.pending')), []);
});
