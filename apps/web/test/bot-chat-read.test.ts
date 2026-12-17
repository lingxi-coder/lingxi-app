import assert from 'node:assert/strict';
import test from 'node:test';
import { VisibleReadFrontier } from '../../../packages/inbox/visibility.js';
import { botReadDelivery, mergeConversation, mergeConversationRead } from '../../../packages/teams/messages.js';
import { botReadGaps } from '../../../packages/teams/stream.js';
import { conversation, message } from './support/fakeTeams.js';

const rows = Array.from({ length: 31 }, (_, index) => index % 2 === 0 ? message(index + 1) :
  message(index + 1, { author: { kind: 'shared_bot', sharedBotId: 'fixture', displayName: 'Fixture' } }));
const bot = conversation('fixture', { kind: 'bot_dm', participants: ['user:bob', 'shared_bot:fixture'],
  readers: ['alice', 'bob'], lastSeq: 31, lastChangeSeq: 38, unreadSourceCursor: 31,
  unreadSourceRevision: 38, unreadStateRevision: 5, unreadCount: 31, manualUnreadRevision: 1 });

test('the same 31 rows have independent participant and observer gaps', () => {
  for (const uid of ['alice', 'bob']) {
    const sent: number[] = [];
    const f = new VisibleReadFrontier(0, 1, n => sent.push(n));
    f.setSkippable(botReadGaps(rows, uid));
    assert.deepEqual(sent, []);
    f.confirm(rows.slice(1).map(m => m.seq));
    f.leave();
    assert.deepEqual(sent, uid === 'bob' ? [31] : []);
    f.confirm([1]);
    f.close();
    assert.deepEqual(sent, [31]);
  }
});

test('a recall can unblock existing exposures but a missing row cannot be inferred', () => {
  const sent: number[] = [];
  const f = new VisibleReadFrontier(0, 1, n => sent.push(n));
  f.confirm([3]);
  f.setSkippable(botReadGaps([message(1, { recalled: true })], 'alice'));
  assert.deepEqual(sent, []);
  f.setSkippable(botReadGaps([1, 2].map(seq => message(seq, { recalled: true })), 'alice'));
  f.close();
  assert.deepEqual(sent, [3]);
});

test('only a confirmed receipt covering the personal range clears the count, preserving manual flags and later arrivals', () => {
  const cached = mergeConversationRead(bot, { lastReadSeq: 31 });
  assert.equal(cached.unreadCount, 31);
  const partial = mergeConversationRead(bot, { lastReadSeq: 30, confirmedReadSeq: 30 });
  assert.equal(partial.unreadCount, 31);
  const full = mergeConversationRead({ ...partial, manualUnread: true }, { lastReadSeq: 31, confirmedReadSeq: 31 });
  assert.equal(full.unreadCount, 0);
  assert.equal(full.manualUnread, true);
  assert.equal(mergeConversation(full, bot).unreadCount, 0);
  const newer = mergeConversationRead(full, { lastReadSeq: 31, unreadCount: 1, unreadSourceCursor: 32,
    unreadSourceRevision: 39, unreadStateRevision: 6, manualUnreadRevision: 1 });
  assert.equal(newer.unreadCount, 1);
  assert.equal(mergeConversation(newer, bot).unreadCount, 1);
});

test('failed admission retries without another exposure and stops after admission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const status: boolean[] = [];
  const delivery = botReadDelivery(error => status.push(error));
  let calls = 0;
  delivery.submit(31, async () => { if (++calls === 1) throw new Error('OFFLINE'); });
  await Promise.resolve();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  t.mock.timers.tick(30000);
  assert.equal(calls, 2);
  assert.deepEqual(status, [true, false]);
});

test('a receipt, newer intent, teardown or revoked access prevents stale retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stop of ['receipt', 'replace', 'close', 'STALE_MEMBERSHIP']) {
    const delivery = botReadDelivery(() => {});
    let calls = 0;
    delivery.submit(20, async () => { calls++; throw new Error(stop); });
    await Promise.resolve();
    if (stop === 'receipt') delivery.acknowledge(20);
    if (stop === 'replace') delivery.submit(31, async () => {});
    if (stop === 'close') delivery.cancel();
    t.mock.timers.tick(30000);
    assert.equal(calls, 1, stop);
  }
});

test('legacy Bot counters compare change revisions only with change revisions', () => {
  const legacy = { ...bot, unreadSourceCursor: undefined };
  const receipt = { lastReadSeq: 31, fromCache: false };
  const cleared = mergeConversationRead(legacy, receipt);
  assert.equal(cleared.unreadCount, 0, 'seven edits do not require reading seven extra rows');
  assert.equal(mergeConversationRead(cleared, { ...legacy, unreadCount: 1, unreadSourceRevision: 39 }).unreadCount, 1,
    'a projection ahead of the directory could contain a new message');
});
