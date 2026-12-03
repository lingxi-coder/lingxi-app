import assert from 'node:assert/strict';
import test from 'node:test';
import { retainPostPages, updatePost, type CachedPostPage } from '../../../packages/teams/post-history';
import { message } from './support/fakeTeams';

test('closed discussion cache releases reply bodies and keeps visible orphan roots and open discussions', () => {
  const pages = new Map<string, CachedPostPage>();
  for (let post = 0; post < 30; post++) {
    const root = message(post * 51 + 1, { channelPost: true });
    const replies = Array.from({ length: 50 }, (_, i) => message(root.seq + i + 1, { postId: root.id }));
    pages.set(root.id, { root, replies, next: null });
  }
  const [first, open, focused] = [...pages.values()];
  const transcript = [first!.replies[0]!];
  const visible = new Set([open!.root.id]);
  const trimmed = retainPostPages(pages, visible, transcript, focused!.root.id);
  assert.equal(pages.size, 30);
  assert.equal(trimmed.get(open!.root.id), open);
  assert.equal(trimmed.get(focused!.root.id), focused);
  assert.deepEqual(trimmed.get(first!.root.id), { root: first!.root, replies: [], next: null, rootOnly: true });
  assert.deepEqual([...trimmed.values()].slice(-3), [...pages.values()].slice(-3), 'recent closed pages stay warm');
  assert.equal([...trimmed.values()].reduce((n, page) => n + page.replies.length, 0), 250, '150 closed replies plus both visible threads');
  const stub = trimmed.get(first!.root.id)!;
  assert.equal(updatePost(stub, new Map([[transcript[0]!.id, transcript[0]!]])), stub);
  const edited = { ...first!.root, text: 'updated', changeSeq: 2000 };
  assert.equal(updatePost(stub, new Map([[edited.id, edited]]))?.root, edited);
  assert.equal(updatePost(stub, new Map([[edited.id, null]])), undefined);
  assert.equal(retainPostPages(trimmed, visible, [], focused!.root.id).has(edited.id), false);
});

test('unrelated channel changes reuse a loaded thread without reading its reply bodies', () => {
  const root = message(1, { channelPost: true });
  const page = { root, get replies(): never { throw new Error('unrelated history was traversed'); }, next: null };
  const unrelated = message(2);
  assert.equal(updatePost(page, new Map([[unrelated.id, unrelated]])), page);
});
