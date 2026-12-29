import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { immutableAssetHeaders } from '../scripts/hosting';
import { appRoutes, remoteBotRoute, remoteSessionRoute } from '../src/app/router';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(path.join(here, '../../../firebase.json'), 'utf8')) as {
  hosting: {
    headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    rewrites: Array<{ source: string; destination?: string; function?: unknown }>;
  };
};
const indexHtml = readFileSync(path.join(here, '../index.html'), 'utf8');

const policyFor = (source: string): string | undefined =>
  config.hosting.headers.find((entry) => entry.source === source)?.headers.find((header) => header.key === 'Content-Security-Policy')?.value;
const directives = (policy: string): Map<string, string[]> =>
  new Map(policy.split(';').map((part) => part.trim().split(/\s+/u)).filter((words) => words[0]).map(([name, ...values]) => [name!, values]));

test('/remote and /remote/** share one strict policy', () => {
  const strict = policyFor('/remote');
  assert.ok(strict, 'no policy for /remote');
  assert.equal(policyFor('/remote/**'), strict);
});

test('the strict policy allows only what the viewer needs', () => {
  const policy = directives(policyFor('/remote')!);
  assert.deepEqual(policy.get('default-src'), ["'none'"]);
  for (const name of ['object-src', 'base-uri', 'form-action', 'frame-src', 'frame-ancestors']) assert.deepEqual(policy.get(name), ["'none'"], name);
  assert.deepEqual(policy.get('style-src'), ["'self'"]);
  assert.deepEqual(policy.get('font-src'), ["'self'"]);
  assert.deepEqual(policy.get('img-src'), ["'self'", 'data:', 'blob:']);
  assert.deepEqual(policy.get('connect-src'), [
    "'self'",
    'https://lingxi-5e4b2-default-rtdb.firebaseio.com',
    'https://identitytoolkit.googleapis.com',
    'https://securetoken.googleapis.com',
  ]);
  for (const [name, values] of policy) {
    assert.ok(!values.includes("'unsafe-inline'") && !values.includes("'unsafe-eval'") && !values.includes('*'), `${name} is too permissive`);
  }
});

test('the one inline script of index.html is allowed by its hash, and nothing else is inline', () => {
  const scripts = [...indexHtml.matchAll(/<script(?<attributes>[^>]*)>(?<body>[\s\S]*?)<\/script>/gu)].filter((match) => !/\bsrc=/u.test(match.groups!.attributes!));
  assert.equal(scripts.length, 1, 'expected exactly one inline script');
  const hash = `'sha256-${createHash('sha256').update(scripts[0]!.groups!.body!, 'utf8').digest('base64')}'`;
  assert.ok(directives(policyFor('/remote')!).get('script-src')!.includes(hash), `the policy does not allow ${hash}; update firebase.json after changing the script`);
  assert.deepEqual(directives(policyFor('/remote')!).get('script-src')!.filter((value) => value.startsWith("'sha256-")), [hash]);
  assert.ok(!/<style[\s>]/u.test(indexHtml) && !/\sstyle=/u.test(indexHtml), 'inline styles would be blocked by style-src');
});

test('the sign-in page has its own, lighter policy and the strict one does not apply to it', () => {
  const light = policyFor('/login/remote');
  assert.ok(light);
  assert.ok(!directives(light).has('default-src'), 'a default-src would block the sign-in popup helpers');
  assert.deepEqual(directives(light).get('frame-ancestors'), ["'none'"]);
});

test('security zones have disjoint policy patterns', () => {
  const withPolicy = config.hosting.headers.filter((entry) => entry.headers.some((header) => header.key === 'Content-Security-Policy')).map((entry) => entry.source);
  assert.deepEqual(withPolicy, ['/data-deletion{,/**}', '/remote', '/remote/**', '/login/remote', WORKSPACE]);
});

test('the workspace alone gets Firestore connectivity and invitation and friend links suppress referrers', () => {
  // Chat, Messages, Notifications, Projects, Teams, Friends and Bot services share one policy: the router moves
  // between them with pushState, so a document keeps the policy it was first loaded with. Never cached, and never leaking
  // a conversation, team or friend id in a referrer (D1).
  const teamPolicy = policyFor(WORKSPACE);
  assert.ok(teamPolicy);
  for (const route of ['/chat', '/chat/team/a/b', '/inbox', '/notifications', '/notifications/' + 'a'.repeat(64),
    '/projects/x', '/teams', '/teams/t', '/friends', '/friends/requests', '/services', '/services/s'])
    assert.ok(matches(WORKSPACE, route), route);
  assert.ok(!matches(WORKSPACE, '/chatter') && !matches(WORKSPACE, '/remote'));
  assert.ok(directives(teamPolicy).get('connect-src')!.includes('https://firestore.googleapis.com'));
  assert.ok(!directives(policyFor('/remote')!).get('connect-src')!.includes('https://firestore.googleapis.com'));
  assert.ok(directives(teamPolicy).get('connect-src')!.includes('https://us-central1-lingxi-5e4b2.cloudfunctions.net'), 'the model proxy is reachable from the workspace');
  assert.ok(!directives(policyFor('/remote')!).get('connect-src')!.includes('https://us-central1-lingxi-5e4b2.cloudfunctions.net'));
  // Hosting applies every matching header rule in order, so these must come after the catch-all `**`, which sets a laxer referrer policy.
  const catchAll = config.hosting.headers.findIndex(entry => entry.source === '**');
  for (const source of [WORKSPACE, '/open/team/join', '/open/friend/add']) {
    assert.ok(config.hosting.headers.findIndex(entry => entry.source === source) > catchAll, `${source} after **`);
    const headers = config.hosting.headers.find(entry => entry.source === source)?.headers;
    assert.equal(headers?.find(header => header.key === 'Referrer-Policy')?.value, 'no-referrer', source);
    assert.equal(headers?.find(header => header.key === 'Cache-Control')?.value, 'no-store', source);
  }
});

const WORKSPACE = '/{chat,inbox,notifications,projects,teams,friends,services}{,/**}';
const matches = (source: string, route: string): boolean => path.posix.matchesGlob(route, source);
const rewriteFor = (route: string) => config.hosting.rewrites.find(entry => matches(entry.source, route));
const cacheFor = (route: string, rules = config.hosting.headers) => rules
  .filter(entry => matches(entry.source, route))
  .flatMap(entry => entry.headers)
  .filter(header => header.key === 'Cache-Control')
  .at(-1)?.value;

test('membership and friend requests reach teamsApi before the general catalog rewrite', () => {
  for (const route of ['/v1/teams', '/v1/teams/session', '/v1/teams/team-test', '/v1/friends', '/v1/friends/profile', '/v1/services']) {
    assert.deepEqual(rewriteFor(route)?.function,
      { functionId: 'teamsApi', region: 'us-central1' });
  }
});

test('model provider and chat calls reach llmApi before the general catalog rewrite', () => {
  for (const route of ['/v1/llm', '/v1/llm/providers', '/v1/llm/chat']) {
    assert.deepEqual(config.hosting.rewrites.find(entry => matches(entry.source, route))?.function, { functionId: 'llmApi', region: 'us-central1' }, route);
  }
  assert.deepEqual(config.hosting.rewrites.find(entry => matches(entry.source, '/v1/model-catalog'))?.function, { functionId: 'catalogApi', region: 'us-central1' });
});

test('the globs of firebase.json are read as Hosting reads them', () => {
  assert.ok(matches('/remote/**', '/remote/a/b/c') && matches('/remote/**', '/remote/a'));
  assert.ok(!matches('/remote/**', '/remote') && !matches('/remote', '/remote/a') && !matches('/remote/**', '/remote-control/a'));
  assert.ok(matches('**', '/') && matches('**', '/anything/at/all'));
  assert.ok(matches('/chat{,/**}', '/chat') && matches('/chat{,/**}', '/chat/team/a/b') && !matches('/chat{,/**}', '/chatter'));
  assert.ok(matches('/assets/*', '/assets/a.js') && !matches('/assets/*', '/assets/a/b.js'));
});

test('only the current hashed bundle files get immutable caching, and missing assets never reach the SPA', () => {
  const assets = immutableAssetHeaders([
    'assets/index-ab12_X-y.js', 'assets/app-Cd345678.css', 'assets/logo.svg',
    'assets/unsafe*-Cd345678.js', 'index.html', 'other/index-ab12_X-y.js',
  ]);
  assert.deepEqual(assets.map(entry => entry.source), ['/assets/app-Cd345678.css', '/assets/index-ab12_X-y.js']);
  const rules = [...config.hosting.headers, ...assets];
  for (const { source } of assets) assert.equal(cacheFor(source, rules), 'public,max-age=31536000,immutable');
  for (const route of ['/assets', '/assets/', '/assets/index-ab12_X-z.js', '/assets/logo.svg', '/assets/icons/missing.png']) {
    assert.equal(rewriteFor(route), undefined, route);
    assert.equal(cacheFor(route, rules), 'no-cache', route);
  }
  assert.equal(rewriteFor('/assets-other/page')?.destination, '/index.html');
});

test('SPA entry points revalidate while private pages, API routes and update metadata keep their own policies', () => {
  for (const route of [...appRoutes, '/index.html', '/docs/api-reference', '/remote/host/session', '/open/team/join', '/open/friend/add']) {
    assert.equal(rewriteFor(route)?.destination, '/index.html', route);
    const privatePage = /^\/(admin|data-deletion|chat|inbox|notifications|projects|teams|friends|services|open)(\/|$)/u.test(route);
    assert.equal(cacheFor(route), privatePage ? 'no-store' : 'no-cache', route);
  }
  assert.equal(cacheFor('/desktop-updates.json'), 'public,max-age=300');
  assert.equal(cacheFor('/.well-known/assetlinks.json'), 'public,max-age=300');
  for (const [route, functionId] of [['/v1/inbox', 'inboxApi'], ['/v1/models', 'catalogApi']]) {
    assert.deepEqual(rewriteFor(route)?.function, { functionId, region: 'us-central1' });
    assert.equal(cacheFor(route), undefined);
  }
});

test('a Bot page is served the app and the strict policy, the same as a session page', () => {
  const botPage = remoteBotRoute('AbC_-xYz0123456789AAAA', 'bot:a/b 1');
  const sessionPage = remoteSessionRoute('AbC_-xYz0123456789AAAA', 'sess:a/b 1');
  for (const route of [botPage, sessionPage]) {
    const withPolicy = config.hosting.headers
      .filter((entry) => matches(entry.source, route) && entry.headers.some((header) => header.key === 'Content-Security-Policy'))
      .map((entry) => entry.source);
    assert.deepEqual(withPolicy, ['/remote/**'], route);
    assert.equal(rewriteFor(route)?.destination, '/index.html', route);
  }
});

test('deletion has a separate, non-embeddable document and a dedicated API', () => {
  const source = '/data-deletion{,/**}';
  const policy = directives(policyFor(source)!);
  assert.deepEqual(policy.get('frame-ancestors'), ["'none'"]);
  const headers = config.hosting.headers.find(entry => entry.source === source)!.headers;
  assert.equal(headers.find(entry => entry.key === 'Referrer-Policy')?.value, 'no-referrer');
  assert.equal(cacheFor('/data-deletion/'), 'no-store');
  assert.deepEqual(rewriteFor('/v1/account/deletion')?.function, { functionId: 'accountsApi', region: 'us-central1' });
});

test('safety reports reach the dedicated backend before the catalog rewrite', () => {
  assert.deepEqual(rewriteFor('/v1/safety/reports')?.function, { functionId: 'safetyApi', region: 'us-central1' });
});
