import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDeepLink, parseDeepLink } from '../../../packages/deep-links';
import { inviteCode, inviteLink, teamsTransport } from '../../../packages/teams';
import { channelInviteLink } from '../../../packages/teams/channel-settings';
import { resolveRoute, securityZone } from '../src/app/router';

test('Team invitations roundtrip without folding case or automatically joining', () => {
  const code = 'AbCdEfGhIjKlMnOpQrStUvWxYz_12345';
  assert.equal(code.length, 32);
  const target = { route: 'team/join', params: { code } };
  assert.deepEqual(parseDeepLink(buildDeepLink(target)), target);
  assert.deepEqual(parseDeepLink(buildDeepLink(target, 'scheme')), target);
  assert.equal(inviteCode(inviteLink(code)), code);
  assert.equal(inviteCode(`lingxi://team/join?code=${code}`), code);
  assert.equal(inviteCode(`https://lingxios.net/teams/join?code=${code}`), code);
  assert.equal(resolveRoute('/teams/join'), '/teams/join');
  assert.equal(securityZone('/teams'), 'workspace');
  assert.notEqual(securityZone('/teams'), securityZone('/remote'));
});
test('Team invitations reject ambiguous or credential-bearing links', () => {
  const code = 'a'.repeat(32);
  for (const raw of [
    'lingxi://team/join', `lingxi://team/join?code=${code}&code=${code}`,
    `lingxi://team/join?code=${code}&workspace=project.secret`, `lingxi://team/join?code=${code}#payload=x`,
    `lingxi://session/abc?code=${code}`, `https://lingxios.net.evil/open/team/join?code=${code}`,
    `https://user:password@lingxios.net/open/team/join?code=${code}`, 'lingxi://team/join?code=short',
  ]) { assert.throws(() => parseDeepLink(raw)); assert.equal(inviteCode(raw), null, raw); }
});
test('shared Team and Channel invitations stay in their issuing project through copy and open', () => {
  const stage = 'lxi-data-https-stg-261119-e3d7', code = 'A'.repeat(32);
  for (const project of [undefined, stage]) {
    const origin = project ? `https://${project}.web.app` : 'https://lingxios.net';
    const opposite = project ? undefined : stage;
    const team = inviteLink(code, project);
    const channel = channelInviteLink({ teamId: 'team1234', conversationId: 'chan1234', code }, project);
    assert.equal(new URL(team).origin, origin);
    assert.equal(inviteCode(team, project), code);
    assert.equal(inviteCode(team, opposite), null);
    assert.equal(new URL(channel).origin, origin);
    for (const share of [team, channel]) {
      const target = parseDeepLink(share, project);
      assert.deepEqual(parseDeepLink(buildDeepLink(target, 'https', project), project), target);
      assert.throws(() => parseDeepLink(share, opposite));
      assert.throws(() => parseDeepLink(share.replace(origin, origin + '.invalid'), project));
    }
  }
  assert.throws(() => parseDeepLink(`https://${stage}.web.app/open/new`, stage));
});
test('Teams transport never redirects credentials and preserves server errors', async () => {
  let options: RequestInit | undefined;
  const request = teamsTransport('https://fixture.invalid', async () => 'synthetic-token', async (url, input) => {
    assert.equal(url, 'https://fixture.invalid/v1/teams'); options = input;
    return Response.json({ error: { code: 'STALE_MEMBERSHIP' } }, { status: 409 });
  });
  await assert.rejects(request('', { action: 'leave' }), { code: 'STALE_MEMBERSHIP', status: 409 });
  assert.equal(options?.redirect, 'error'); assert.equal(options?.cache, 'no-store');
});

test('Teams cancellation during credential lookup releases the request before the provider settles', async () => {
  const controller = new AbortController(), cancellation = new Error('Preview closed');
  let credentials = 0, fetched = 0;
  let finish!: (value: string) => void;
  const request = teamsTransport('https://fixture.invalid', () => {
    credentials++;
    return new Promise(resolve => { finish = resolve; });
  }, async () => { fetched++; return Response.json({}); });
  const pending = request('/messages', { action: 'readAttachmentParts' }, controller.signal);
  assert.equal(credentials, 1);
  controller.abort(cancellation);
  await assert.rejects(pending, error => error === cancellation);
  finish('late-token');
  await assert.rejects(request('', undefined, controller.signal), error => error === cancellation);
  assert.equal(credentials, 1, 'a previously aborted request skips credential lookup');
  assert.equal(fetched, 0);
});

test('Teams starts the route deadline before credentials and keeps it for the HTTP request', async context => {
  const budgets: number[] = [], deadlines: AbortController[] = [];
  context.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    budgets.push(milliseconds);
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  const deadlineError = new DOMException('Deadline elapsed', 'TimeoutError');
  const stalled = teamsTransport('https://fixture.invalid', () => new Promise(() => {}), async () => {
    throw new Error('Credential timeout must occur before fetch');
  });
  const waiting = stalled();
  assert.deepEqual(budgets, [20_000]);
  deadlines[0]!.abort(deadlineError);
  await assert.rejects(waiting, error => error === deadlineError);

  const ready = teamsTransport('https://fixture.invalid', async () => 'attachment-token', async (_url, options) => {
    assert.equal(options?.signal, deadlines[1]!.signal);
    return Response.json({ complete: true });
  });
  assert.deepEqual(await ready('/messages', { action: 'readAttachmentParts' }), { complete: true });
  assert.deepEqual(budgets, [20_000, 90_000]);
});
