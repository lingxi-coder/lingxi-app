import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayProfile, readKeyProfile } from '../src/main/provider-identity';

test('profile projection discards credential echoes, internal identifiers and bidi spoofing', () => {
  for (const value of ['access-secret', 'Person sk-example', 'ghp_something', 'Ada\u202eBob', 'x.y.z', 'Ada\nBob', 'subject-id']) {
    assert.deepEqual(displayProfile(value, 'access-secret@example.org', ['access-secret', 'subject-id']), {});
  }
  assert.deepEqual(displayProfile('Ada', 'not an email', []), { name: 'Ada' });
});

test('GitHub uses authenticated user login only for user tokens, never a Copilot session credential', async () => {
  const urls: string[] = [];
  const fetcher: typeof fetch = async url => {
    urls.push(String(url));
    return Response.json({ type: 'User', name: 'Ada', login: 'ada', email: 'hidden@example.org', id: 41 });
  };
  assert.deepEqual(await readKeyProfile('github-copilot', 'copilot-session', fetcher), {});
  assert.deepEqual(await readKeyProfile('other', 'gho_example', fetcher), {});
  assert.deepEqual(await readKeyProfile('github-copilot', 'gho_example', fetcher), { name: 'Ada', login: '@ada' });
  assert.deepEqual(urls, ['https://api.github.com/user']);
});
