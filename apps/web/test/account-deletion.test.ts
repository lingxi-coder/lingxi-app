import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import ts from 'typescript';
import * as api from '../src/pages/deletionApi';
import { resolveRoute, securityZone } from '../src/app/router';
import { reactTestRenderer, textOf } from './support/workspacePage';

const local = createRequire(import.meta.url);
const { create, act } = reactTestRenderer();

function loadPage(name: string, mocks: Record<string, unknown>) {
  const source = readFileSync(new URL(`../src/pages/${name}.tsx`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const loaded: any = {};
  new Function('require', 'exports', outputText)((id: string) => {
    if (id === 'react' || id === 'react/jsx-runtime') return local(id);
    if (id === './deletionApi') return api;
    assert.ok(Object.prototype.hasOwnProperty.call(mocks, id), id);
    return mocks[id];
  }, loaded);
  return loaded;
}

test('public terms, privacy and deletion routes work in both languages without requiring auth', async () => {
  for (const route of ['/terms', '/privacy', '/data-deletion']) assert.equal(resolveRoute(route + '/'), route);
  assert.notEqual(securityZone('/data-deletion'), securityZone('/privacy'));
  const pages = loadPage('PrivacyPage', {
    '../components/RouteLink': { RouteLink: 'a' }, './privacy.css': {}, './SafetyReportForm': { SafetyReportForm: 'form' }, './DeletionEntry': { DeletionEntry: 'div' },
  });
  for (const locale of ['zh', 'en']) {
    for (const name of ['TermsPage', 'PrivacyPage', 'DataDeletionPage']) {
      let tree: any;
      await act(() => { tree = create(createElement(pages[name], { locale })); });
      const links = tree.root.findAllByType('a').map((node: any) => node.props.href);
      assert.ok(links.some((url: string) => url.startsWith('mailto:support.lingxi@gmail.com')));
      if (name === 'PrivacyPage') {
        assert.ok(links.includes('/data-deletion') && links.includes('/terms'));
        assert.match(textOf(tree.root), /Crashlytics/u);
        assert.match(textOf(tree.root), /FCM/u);
      }
      if (name === 'TermsPage') assert.match(textOf(tree.root), /举报|Reports/u);
      await act(() => tree.unmount());
    }
  }
});

test('receipt lookup is private, bounded and fails closed on unexpected replies', async context => {
  const receipt = crypto.randomUUID();
  const fetch = context.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed' }));
  await assert.rejects(api.deletionRequest({ receipt: 'bad' }), /invalid_receipt/u);
  assert.equal(fetch.mock.calls.length, 0);
  assert.equal((await api.deletionRequest({ receipt })).status, 'completed');
  const [url, init] = fetch.mock.calls[0]!.arguments as unknown as [string, RequestInit];
  assert.equal(url, '/v1/account/deletion');
  assert.equal(init.method, 'GET');
  assert.equal(init.body, undefined);
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(new Headers(init.headers).get('Authorization'), 'DeletionReceipt ' + receipt);
  fetch.mock.mockImplementation(async () => Response.json({ status: 'toString' }));
  await assert.rejects(api.deletionRequest({ receipt }), /temporarily_unavailable/u);
  fetch.mock.mockImplementation(async () => Response.json({ status: 'none' }));
  await assert.rejects(api.deletionRequest({ token: 'fake', submit: { requestId: receipt } }), /temporarily_unavailable/u);
});

async function account(context: TestContext, providers: string[], existing = 'none') {
  const user = { uid: 'a', email: 'a@example.test', providerData: providers.map(providerId => ({ providerId })),
    getIdToken: async (refresh = false) => refresh ? 'fresh' : 'initial' };
  const auth = { currentUser: user };
  const events: string[] = [];
  const posts: any[] = [];
  let fail = false;
  context.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    events.push(`${init.method} ${new Headers(init.headers).get('Authorization')}`);
    if (init.method === 'GET') return Response.json({ status: existing });
    posts.push(JSON.parse(String(init.body)));
    return fail ? Response.json({ error: 'recent_login_required' }, { status: 401 }) : Response.json({ status: 'pending' });
  });
  const provider = class {
    constructor(public providerId = 'google.com') {}
    addScope() {}
    static credentialFromResult() { return { accessToken: 'apple-verification' }; }
  };
  const firebase = {
    GoogleAuthProvider: provider, OAuthProvider: provider,
    EmailAuthProvider: { credential: (email: string, password: string) => ({ email, password }) },
    reauthenticateWithCredential: async (_: unknown, credential: { password: string }) => { events.push('password'); if (credential.password !== 'correct') throw Error(); },
    reauthenticateWithPopup: async (_: unknown, p: { providerId: string }) => { events.push(p.providerId); },
    signOut: async () => { events.push('signout'); },
  };
  const page = loadPage('DeletionAccount', {
    '../app/firebase': { auth }, '../app/useAuthUser': { useAuthUser: () => auth.currentUser }, 'firebase/auth': firebase,
  }).default;
  let tree: any;
  await act(async () => { tree = create(createElement(page, { locale: 'en' })); });
  context.after(() => act(() => tree.unmount()));
  const checkbox = () => tree.root.findByProps({ type: 'checkbox' });
  return {
    tree, events, posts, auth, firebase,
    fail: (value: boolean) => { fail = value; },
    confirm: () => act(() => checkbox().props.onChange({ target: { checked: true } })),
    submit: () => act(async () => { tree.root.findByType('form').props.onSubmit({ preventDefault() {} }); }),
    password: (value: string) => act(() => tree.root.findByProps({ type: 'password' }).props.onChange({ target: { value } })),
    action: () => tree.root.findByProps({ className: 'button primary deletion-submit' }),
  };
}

test('password deletion requires explicit confirmation, fresh auth and a stable receipt across retries', async context => {
  const panel = await account(context, ['password']);
  const requestId = textOf(panel.tree.root.findByType('code'));
  await panel.password('incorrect');
  assert.ok(panel.action().props.disabled);
  await panel.submit();
  assert.deepEqual(panel.events, ['GET Bearer initial']);
  await panel.confirm();
  await panel.submit();
  assert.deepEqual(panel.events, ['GET Bearer initial', 'password']);
  assert.equal(panel.posts.length, 0);
  panel.fail(true);
  await panel.password('correct');
  await panel.confirm();
  await panel.submit();
  assert.match(textOf(panel.tree.root), /Sign in again/u);
  assert.ok(panel.action().props.disabled);
  panel.fail(false);
  await panel.password('correct');
  await panel.confirm();
  await panel.submit();
  assert.deepEqual(panel.posts, Array(2).fill({ confirm: true, requestId }));
  assert.deepEqual(panel.events.slice(-3), ['password', 'POST Bearer fresh', 'signout']);
  assert.match(textOf(panel.tree.root), /Deletion is pending/u);
  assert.equal(panel.tree.root.findAllByType('form').length, 0);
});

for (const method of ['apple.com', 'google.com']) {
  test(`${method} reauth submits once and only Apple sends the revocation token`, async context => {
    const panel = await account(context, method === 'apple.com' ? ['apple.com', 'google.com', 'password'] : [method]);
    assert.ok(panel.action().props.disabled);
    await panel.confirm();
    await act(async () => { panel.action().props.onClick(); panel.action().props.onClick(); });
    assert.deepEqual(panel.events, ['GET Bearer initial', method, 'POST Bearer fresh', 'signout']);
    assert.equal(panel.posts.length, 1);
    assert.equal(panel.posts[0].appleAccessToken, method === 'apple.com' ? 'apple-verification' : undefined);
    assert.doesNotMatch(textOf(panel.tree.root), /apple-verification/u);
  });
}

test('an account change during proof of identity prevents submission', async context => {
  const panel = await account(context, ['google.com']);
  panel.firebase.reauthenticateWithPopup = async () => { panel.auth.currentUser = { ...panel.auth.currentUser, uid: 'b' }; };
  await panel.confirm();
  await act(async () => { panel.action().props.onClick(); });
  assert.equal(panel.posts.length, 0);
  assert.doesNotMatch(panel.events.join(' '), /signout/u);
});

test('a request already under review cannot be submitted again', async context => {
  const panel = await account(context, ['password'], 'review_required');
  assert.match(textOf(panel.tree.root), /manual review/u);
  assert.equal(panel.tree.root.findAllByType('input').length, 0);
  assert.equal(panel.posts.length, 0);
});
