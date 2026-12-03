import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement, type ReactElement } from 'react';
import { JsxEmit, ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import * as intent from '../src/teams/invite-intent';
import type { User } from 'firebase/auth';
import type TeamsPageType from '../src/pages/TeamsPage';
import type { MessageCommand } from '../../../packages/teams/messages';
import { FakeTeams, conversation, team, until } from './support/fakeTeams';
import { FakeFriends, offer } from './support/fakeFriends';
import { TeamsWorkspace } from '../../../packages/teams/workspace';
import { loadTeamsModule } from './support/loadTeamsModule';
import { fakeAuthHook } from './support/fakeAuthHook';
import { editorNode, hostNode, reactTestRenderer, scenario, settle, textOf, withDom } from './support/workspacePage';

const { TeamsWorkspaceView } = loadTeamsModule<typeof import('../src/teams/TeamsWorkspaceView')>(new URL('../src/teams/TeamsWorkspaceView', import.meta.url).pathname);
const { SignInCard } = loadTeamsModule<typeof import('../src/teams/SignInCard')>(new URL('../src/teams/SignInCard', import.meta.url).pathname);
const { ChannelJoinDialog } = loadTeamsModule<typeof import('../../../packages/teams/ChannelManagement')>('ChannelManagement');
const i18n = loadTeamsModule<typeof import('../../../packages/teams/i18n')>('i18n');
const code = 'a'.repeat(32), intentKey = 'lingxi.teams.inviteIntent.1';
const store = () => { const values = new Map<string, string>(); return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } }; };

/** Keep the real page, invitation helper and workspace UI; only Firebase/network boundaries are mocked. */
function pageFixture(workspaceUnavailable = false) {
  const fake = new FakeTeams('alice'), friends = new FakeFriends(), listeners = new Set<(user: User | null) => void>();
  let workspaceRequests = 0;
  const source = new URL('../src/pages/TeamsPage.tsx', import.meta.url);
  const require = createRequire(source);
  const compiled = transpileModule(readFileSync(source, 'utf8'), { fileName: source.pathname, compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2020, jsx: JsxEmit.ReactJSX, esModuleInterop: true } });
  const auth = { app: { options: { projectId: 'lingxi-5e4b2' } } }, module = { exports: {} as { default: typeof TeamsPageType } };
  const mocks: Record<string, unknown> = {
    'firebase/auth': { onAuthStateChanged(_auth: unknown, next: (user: User | null) => void) { listeners.add(next); next(null); return () => { listeners.delete(next); }; } },
    '../app/firebase': { auth }, '../teams/firestore': { teamsDatabase: () => ({}) }, '../teams/invite-intent': intent,
    '../teams/api': { webTeamsApi: () => ({ ...fake.api, close() {} }) }, '../friends/api': { webFriendsApi: () => ({ ...friends.api, close() {} }) }, '../teams/TeamsWorkspaceView': { TeamsWorkspaceView }, '../teams/SignInCard': { SignInCard },
    '../teams/teams-web.css': {},
    '../../../../packages/teams/i18n': i18n, // The test renderer cannot portal into the page's topbar slot: the page provides no slot, so the views keep their headers inline.
    '../../../../packages/teams/ChatTopbar': { ...loadTeamsModule<Record<string, unknown>>('ChatTopbar'), ChatTopbarTarget: { Provider: ({ children }: { children: unknown }) => children } },
  };
  mocks['../app/useAuthUser'] = fakeAuthHook(mocks['firebase/auth'] as Parameters<typeof fakeAuthHook>[0]);
  new Function('require', 'module', 'exports', compiled.outputText)((id: string) => {
    if (id === '../teams/TeamsWorkspaceView') {
      workspaceRequests++;
      if (workspaceUnavailable) throw new Error('Workspace chunk unavailable');
    }
    return id in mocks ? mocks[id] : require(id);
  }, module, module.exports);
  return { Page: module.exports.default, fake, friends, get workspaceRequests() { return workspaceRequests; },
    signIn() { const user = { uid: 'alice', email: 'fixture@example.invalid' } as User; listeners.forEach(next => next(user)); } };
}

function browserTabs(context: TestContext, persistent: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  withDom(context);
  const names = ['location', 'history', 'localStorage', 'sessionStorage'] as const;
  const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  context.after(() => { for (const [name, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); } });
  return (search: string, pathname = '/teams', transient = store()) => {
    const location = { pathname, search, hash: '' };
    Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
    Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState(_data: unknown, _title: string, next: string) {
      const url = new URL(next, 'https://lingxios.net'); location.search = url.search; location.hash = url.hash;
    } } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: persistent });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: transient });
    return location;
  };
}

scenario('a failed workspace chunk preserves the signed-in invitation page for an explicit retry', async context => {
  const persistent = store(), fixture = pageFixture(true), tab = browserTabs(context, persistent);
  const { create, act } = reactTestRenderer();
  let tree: ReturnType<typeof create>;
  context.after(async () => act(async () => tree?.unmount()));
  let retries = 0;
  Object.assign(tab(`?code=${code}`, '/teams/join'), { reload() { retries++; } });
  await act(async () => { tree = create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  assert.equal(fixture.workspaceRequests, 0);
  const saved = persistent.getItem(intentKey);
  assert.equal(JSON.parse(saved!).code, code);
  await act(async () => { fixture.signIn(); await settle(); });
  assert.equal(fixture.workspaceRequests, 1);
  assert.match(textOf(tree!.root.findByProps({ role: 'alert' })), /Check your connection and try again/);
  assert.equal(retries, 0);
  assert.equal(fixture.fake.teamCommands.length, 0);
  const retry = tree!.root.findAllByType('button').find((node: unknown) => textOf(node) === 'Retry');
  assert.ok(retry);
  await act(async () => retry.props.onClick());
  assert.equal(retries, 1);
  assert.equal(persistent.getItem(intentKey), saved);
});

scenario('a channel invitation waits for sign-in and explicit confirmation', async context => {
  const fixture = pageFixture(), { create, act } = reactTestRenderer();
  let tree: ReturnType<typeof create>;
  context.after(async () => act(async () => tree?.unmount()));
  const tab = browserTabs(context, store());
  const teamId = 'team-aaaa', conversationId = 'room-aaaa';
  const location = tab(`?channelTeam=${teamId}&channel=${conversationId}&channelCode=${code}`, '/teams/join');
  fixture.fake.teams = [team(teamId)];
  const fallback = fixture.fake.messages;
  fixture.fake.messages = async <T>(command: MessageCommand) => {
    if (command.action !== 'channelSettings') return fallback<T>(command);
    if (command.request.op === 'preview') return { channel: { id: conversationId, title: 'Join channel', description: '', visibility: 'invite', admission: 'direct' } } as T;
    if (command.request.op !== 'join') return fallback<T>(command);
    fixture.fake.commands.push(command);
    fixture.fake.conversations.set(teamId, [conversation(conversationId, { title: 'Morning Meeting' })]);
    return { conversationId, status: 'joined' } as T;
  };
  await act(async () => {
    tree = create(createElement(fixture.Page, { locale: 'en' }), {
      createNodeMock: (element: ReactElement) => element.props.contentEditable ? editorNode() : hostNode(),
    });
    await settle();
  });
  assert.match(textOf(tree!.toJSON()), /Sign in to review and confirm the invitation/);
  await act(async () => { fixture.signIn(); await settle(); });
  assert.equal(fixture.fake.commands.some(command => command.action === 'channelSettings'), false);
  const confirm = tree!.root.findAllByType('button').find((button: unknown) => textOf(button) === 'Join channel');
  assert.ok(confirm);
  await act(async () => { confirm.props.onClick(); await settle(); });
  const join = fixture.fake.commands.find(command => command.action === 'channelSettings');
  assert.equal(join?.action, 'channelSettings');
  assert.deepEqual(join && 'request' in join ? { ...join.request, requestId: 'fixture-id' } : null,
    { op: 'join', conversationId, code, requestId: 'fixture-id', channelGeneration: 0 });
  assert.equal(location.search, '');
  assert.match(textOf(tree!.toJSON()), /Morning Meeting/);
});

scenario('a nonmember can resume the exact channel invitation after following a separate team link', async context => {
  const fixture = pageFixture(), { create, act } = reactTestRenderer(), tab = browserTabs(context, store()), session = store();
  const teamId = 'team-aaaa', conversationId = 'room-aaaa', teamCode = 'b'.repeat(32);
  let tree: ReturnType<typeof create>;
  let previewed = false;
  const render = () => create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode });
  context.after(async () => act(async () => tree?.unmount()));
  tab(`?channelTeam=${teamId}&channel=${conversationId}&channelCode=${code}`, '/teams/join', session);
  await act(async () => { tree = render(); await settle(); fixture.signIn(); await settle(); });
  const button = (label: string) => tree!.root.findAllByType('button').find((node: unknown) => textOf(node) === label);
  await until(() => !!button('Confirm and join'), 'the separate Team invitation form');
  await act(async () => { button('Close')!.props.onClick(); await settle(); });
  assert.ok(button('Review channel invitation'));
  await act(async () => { tree!.unmount(); });
  tab(`?code=${teamCode}`, '/teams/join', session);
  fixture.fake.execute = async command => {
    fixture.fake.teamCommands.push(command);
    fixture.fake.teams = [team(teamId)];
    return { teamId, generation: 1 };
  };
  const fallback = fixture.fake.messages;
  fixture.fake.messages = async <T>(command: MessageCommand) => {
    if (command.action === 'channelSettings' && command.request.op === 'preview') {
      previewed = command.request.code === code && command.request.conversationId === conversationId;
      return { channel: { id: conversationId, title: 'Original channel', visibility: 'invite', admission: 'approval', channelGeneration: 4 } } as T;
    }
    return fallback<T>(command);
  };
  await act(async () => { tree = render(); await settle(); fixture.signIn(); await settle(); });
  await until(() => !!button('Confirm and join'), 'the prefilled Team invitation');
  const dialog = tree!.root.findByType('dialog');
  assert.equal(dialog.findByType('input').props.value, teamCode);
  await act(async () => { dialog.findByType('form').props.onSubmit({ preventDefault() {} }); await settle(); });
  await until(() => !!button('Request to join'), 'the original Channel invitation');
  assert.equal(previewed, true);
  assert.deepEqual(fixture.fake.teamCommands.map(command => command.action === 'join' ? [command.code, command.expectedTeamId] : command.action), [[teamCode, teamId]]);
  assert.equal(fixture.fake.commands.some(command => command.action === 'channelSettings' && command.request.op === 'join'), false);
});

scenario('a direct Team offer can be accepted before independently confirming a channel invitation', async context => {
  const fixture = pageFixture(), { create, act } = reactTestRenderer(), tab = browserTabs(context, store());
  const teamId = 'team-aaaa', conversationId = 'room-aaaa';
  let tree: ReturnType<typeof create>;
  context.after(async () => act(async () => tree?.unmount()));
  tab(`?channelTeam=${teamId}&channel=${conversationId}&channelCode=${code}`, '/teams/join');
  fixture.friends.offers = [offer('elsewhere', Date.now() + 60_000), offer(teamId, Date.now() + 60_000, { teamName: 'Acme', version: 'offer-1' })];
  fixture.friends.replies.set('acceptOffer', () => {
    fixture.fake.teams = [team(teamId)];
    return { teamId, generation: 1, alreadyMember: false };
  });
  const fallback = fixture.fake.messages;
  fixture.fake.messages = async <T>(command: MessageCommand) => {
    if (command.action === 'channelSettings' && command.request.op === 'preview') {
      assert.equal(command.request.code, code);
      return { channel: { id: conversationId, title: 'Original channel', visibility: 'invite', admission: 'direct', channelGeneration: 0 } } as T;
    }
    return fallback<T>(command);
  };
  await act(async () => { tree = create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); fixture.signIn(); await settle(); });
  const inDialog = (label: string) => tree!.root.findByType('dialog').findAllByType('button').find((node: unknown) => textOf(node) === label);
  await until(() => !!inDialog('Join'), 'the matching direct offer');
  assert.match(textOf(tree!.root.findByType('dialog')), /invitation to Acme from Bob/);
  assert.equal(fixture.friends.commands.length, 0);
  await act(async () => { inDialog('Join')!.props.onClick(); await settle(); });
  await until(() => !!inDialog('Join channel'), 'the original channel confirmation');
  assert.deepEqual(fixture.friends.commands.map(command => command.action === 'acceptOffer' ? [command.offerId, command.expectedVersion] : command.action), [[teamId, 'offer-1']]);
  assert.equal(fixture.fake.commands.some(command => command.action === 'channelSettings' && command.request.op === 'join'), false);
});

scenario('a deliberately renewed channel application gets one new ID and retries keep it', async context => {
  withDom(context);
  const fake = new FakeTeams('alice'), teamId = 'team-aaaa', conversationId = 'room-aaaa';
  const { create, act } = reactTestRenderer();
  fake.teams = [team(teamId)];
  const original = fake.messages, requests: { requestId: string; channelGeneration: number }[] = [];
  let status = '';
  fake.messages = async <T>(command: MessageCommand) => {
    if (command.action !== 'channelSettings') return original<T>(command);
    if (command.request.op === 'preview') return { channel: { title: 'Original channel', admission: 'approval', channelGeneration: 3 }, status } as T;
    if (command.request.op === 'join') {
      requests.push(command.request);
      if (requests.length === 2) throw Error('SERVICE_UNAVAILABLE');
      return { status: 'pending' } as T;
    }
    return original<T>(command);
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice');
  let tree: ReturnType<typeof create>;
  context.after(async () => { await act(async () => tree?.unmount()); workspace.close(); });
  await until(() => workspace.getSnapshot().teams.length === 1, 'membership');
  await act(async () => {
    tree = create(createElement(ChannelJoinDialog, { workspace, snapshot: workspace.getSnapshot(), locale: 'en', invite: { teamId, conversationId, code }, onClose() {} }), { createNodeMock: hostNode });
    await settle();
  });
  const press = async (label: string) => {
    await act(async () => { tree!.root.findAllByType('button').find((node: unknown) => textOf(node) === label)!.props.onClick(); await settle(); });
  };
  await press('Request to join');
  status = 'rejected';
  await press('Refresh');
  await press('Request to join');
  await press('Request to join');
  assert.deepEqual(requests.map(request => request.channelGeneration), [3, 3, 3]);
  assert.notEqual(requests[0]?.requestId, requests[1]?.requestId);
  assert.equal(requests[1]?.requestId, requests[2]?.requestId);
});

scenario('a direct policy supersedes pending approval and a stale membership can explicitly refresh and retry', async context => {
  withDom(context);
  const fake = new FakeTeams('alice'), teamId = 'team-aaaa', conversationId = 'room-aaaa';
  const { create, act } = reactTestRenderer();
  const focus = new EventTarget();
  window.addEventListener = focus.addEventListener.bind(focus);
  window.removeEventListener = focus.removeEventListener.bind(focus);
  fake.teams = [team(teamId)];
  const original = fake.messages, requests: { requestId: string; channelGeneration: number }[] = [];
  let admission = 'approval', status = '', generation = 3;
  fake.messages = async <T>(command: MessageCommand) => {
    if (command.action !== 'channelSettings') return original<T>(command);
    if (command.request.op === 'preview') return { channel: { title: 'Review room', admission, channelGeneration: generation }, status } as T;
    if (command.request.op !== 'join') return original<T>(command);
    requests.push(command.request);
    if (requests.length === 1) return { status: 'pending' } as T;
    if (requests.length === 2) { generation = 5; throw Error('STALE_CHANNEL_MEMBERSHIP'); }
    if (requests.length === 3) throw Error('SERVICE_UNAVAILABLE');
    return { status: 'joined', channelGeneration: 6 } as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice');
  let tree: ReturnType<typeof create>, joined = false;
  context.after(async () => { await act(async () => tree?.unmount()); workspace.close(); });
  await until(() => workspace.getSnapshot().teams.length === 1, 'membership');
  await act(async () => {
    tree = create(createElement(ChannelJoinDialog, { workspace, snapshot: workspace.getSnapshot(), locale: 'en',
      invite: { teamId, conversationId, code }, onClose() {}, onJoined() { joined = true; } }), { createNodeMock: hostNode });
    await settle();
  });
  const press = async (label: string) => {
    await act(async () => {
      const button = tree!.root.findAllByType('button').find((node: unknown) => textOf(node) === label);
      assert.ok(button && !button.props.disabled, label);
      button.props.onClick(); await settle();
    });
  };
  await press('Request to join');
  admission = 'direct'; status = 'invalid';
  await act(async () => { focus.dispatchEvent(new Event('focus')); await settle(); });
  await press('Join channel');
  await press('Refresh');
  await press('Join channel');
  await press('Join channel');
  assert.equal(joined, true);
  assert.deepEqual(requests.map(request => request.channelGeneration), [3, 3, 5, 5]);
  assert.notEqual(requests[0]?.requestId, requests[1]?.requestId, 'obsolete approval starts a new explicit attempt');
  assert.notEqual(requests[1]?.requestId, requests[2]?.requestId, 'a new membership generation starts a new attempt');
  assert.equal(requests[2]?.requestId, requests[3]?.requestId, 'a same-generation transport retry keeps the receipt');
});

for (const beforeCommit of [false, true]) {
  scenario(`a completed channel join cannot close or navigate away from a replacement invitation ${beforeCommit ? 'before' : 'after'} render`, async context => {
    withDom(context);
    const fake = new FakeTeams('alice'), teamId = 'team-aaaa';
    fake.teams = [team(teamId)];
    const original = fake.messages;
    let finish: () => void = () => {};
    fake.messages = async <T>(command: MessageCommand) => {
      if (command.action !== 'channelSettings') return original<T>(command);
      if (command.request.op === 'preview') return { channel: { id: command.request.conversationId, title: command.request.conversationId,
        description: '', visibility: 'invite', admission: 'direct' } } as T;
      return new Promise<T>(resolve => { finish = () => resolve({ status: 'joined' } as T); });
    };
    const workspace = new TeamsWorkspace(fake.api, 'alice');
    let navigations = 0, dismissals = 0;
    let currentConversation = 'room-first';
    workspace.openConversation = () => { navigations++; };
    const { create, act } = reactTestRenderer();
    let tree: ReturnType<typeof create>;
    context.after(async () => { await act(async () => tree?.unmount()); workspace.close(); });
    await until(() => workspace.getSnapshot().teams.length === 1, 'membership');
    const dialog = (conversationId: string, code: string) => createElement(ChannelJoinDialog, {
      workspace, snapshot: workspace.getSnapshot(), locale: 'en', invite: { teamId, conversationId, code },
      onClose: () => { dismissals++; }, isCurrent: beforeCommit ? () => currentConversation === conversationId : undefined,
    });
    await act(async () => { tree = create(dialog('room-first', code), { createNodeMock: hostNode }); await settle(); });
    const button = () => tree.root.findAllByType('button').find((node: any) => textOf(node) === 'Join channel');
    await act(async () => { button()!.props.onClick(); await settle(); });
    currentConversation = 'room-replacement';
    const replace = () => act(async () => { tree.update(dialog(currentConversation, 'b'.repeat(32))); await settle(); });
    if (!beforeCommit) await replace();
    await act(async () => { finish(); await settle(); });
    if (beforeCommit) await replace();
    assert.match(textOf(tree!.toJSON()), /room-replacement/);
    assert.deepEqual([navigations, dismissals], [0, 0]);
  });
}

scenario('closing an invitation tab and reopening Teams retains bounded intent until an explicit join', async context => {
  const persistent = store(), fixture = pageFixture(), tab = browserTabs(context, persistent);
  const { create, act } = reactTestRenderer(); let first: any, reopened: any;
  context.after(async () => { await act(async () => { first?.unmount(); reopened?.unmount(); }); });
  tab(`?code=${code}`, '/teams/join');
  await act(async () => { first = create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  assert.match(textOf(first.toJSON()), /Sign in to review and confirm the invitation/);
  const original = persistent.getItem(intentKey);
  await act(async () => { first.unmount(); first = undefined; });
  tab('');
  await act(async () => { reopened = create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  assert.match(textOf(reopened.toJSON()), /Sign in to review and confirm the invitation/);
  assert.equal(persistent.getItem(intentKey), original, 'reopening does not renew the invitation lifetime');
  assert.equal(fixture.fake.teamCommands.length, 0);
  await act(async () => { fixture.signIn(); await settle(); });
  assert.equal(reopened.root.findAll((node: any) => node.type === 'input' && node.props.value === code).length, 1);
  assert.equal(fixture.fake.teamCommands.length, 0, 'sign-in and reopening never auto-join');
  fixture.fake.execute = async command => { fixture.fake.teamCommands.push(command); fixture.fake.teams = [team('team-aaaa')]; return { teamId: 'team-aaaa', generation: 1 }; };
  await act(async () => { reopened.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }); await settle(); });
  await until(() => fixture.fake.teamCommands.length === 1 && persistent.getItem(intentKey) === null);
  assert.equal(fixture.fake.teamCommands[0]?.action, 'join');
});

scenario('session-only pending invitation is neither read nor migrated into the persistent store', async context => {
  const persistent = store(), transient = store(), fixture = pageFixture(), tab = browserTabs(context, persistent);
  const saved = JSON.stringify({ code, expiresAt: Date.now() + 86400000 }); transient.setItem(intentKey, saved); tab('', '/teams', transient);
  const { create, act } = reactTestRenderer(); let tree: any;
  context.after(async () => { await act(async () => tree?.unmount()); });
  await act(async () => { tree = create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  assert.doesNotMatch(textOf(tree.toJSON()), /Sign in to review and confirm the invitation/);
  assert.match(textOf(tree.toJSON()), /Create or join a team with your LingXi account/);
  assert.equal(persistent.values.size, 0); assert.equal(transient.getItem(intentKey), saved); assert.equal(fixture.fake.teamCommands.length, 0);
});

scenario('denied persistent storage keeps the canonical invitation URL available for a reload', async context => {
  const denied = { getItem(): string | null { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const fixture = pageFixture(), tab = browserTabs(context, denied), location = tab(`?code=${code}`, '/teams/join');
  const { create, act } = reactTestRenderer(); let tree: any;
  context.after(async () => { await act(async () => tree?.unmount()); });
  await act(async () => { tree = create(createElement(fixture.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  assert.match(textOf(tree.toJSON()), /Sign in to review and confirm the invitation/);
  assert.equal(location.search, `?code=${code}`, 'the link is stripped only after the intent is retained');
  assert.equal(fixture.fake.teamCommands.length, 0);
});

for (const resolve of ['cancel', 'join'] as const) {
  scenario(`an older tab's ${resolve} preserves the newer tab's invitation`, async context => {
    const persistent = store(), first = pageFixture(), second = pageFixture(), tab = browserTabs(context, persistent);
    const newerCode = 'b'.repeat(32), { create, act } = reactTestRenderer(); let older: any, newer: any;
    context.after(async () => { await act(async () => { older?.unmount(); newer?.unmount(); }); });
    tab(`?code=${code}`, '/teams/join');
    await act(async () => { older = create(createElement(first.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
    await act(async () => { first.signIn(); await settle(); });
    assert.equal(older.root.findAll((node: any) => node.type === 'input' && node.props.value === code).length, 1);
    tab(`?code=${newerCode}`, '/teams/join');
    await act(async () => { newer = create(createElement(second.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
    const saved = persistent.getItem(intentKey); assert.equal(JSON.parse(saved!).code, newerCode);
    if (resolve === 'join') first.fake.execute = async command => { first.fake.teamCommands.push(command); first.fake.teams = [team('team-aaaa')]; return { teamId: 'team-aaaa', generation: 1 }; };
    await act(async () => {
      if (resolve === 'cancel') older.root.findAllByType('button').find((node: any) => textOf(node) === 'Cancel').props.onClick();
      else older.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} });
      await settle();
    });
    assert.equal(persistent.getItem(intentKey), saved, 'resolving A must preserve the complete newer B record');
    assert.equal(first.fake.teamCommands.length, resolve === 'join' ? 1 : 0);
    await act(async () => { second.signIn(); await settle(); });
    assert.equal(newer.root.findAll((node: any) => node.type === 'input' && node.props.value === newerCode).length, 1);
    assert.equal(second.fake.teamCommands.length, 0, 'the newer invitation still requires explicit confirmation');
  });
}

scenario('closing an unrelated manual join dialog preserves another tab\'s pending invitation', async context => {
  const persistent = store(), first = pageFixture(), second = pageFixture(), tab = browserTabs(context, persistent);
  const { create, act } = reactTestRenderer(); let manual: any, incoming: any;
  context.after(async () => { await act(async () => { manual?.unmount(); incoming?.unmount(); }); });
  tab('');
  await act(async () => { manual = create(createElement(first.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  await act(async () => { first.signIn(); await settle(); });
  await act(async () => { manual.root.findAllByType('button').find((node: any) => textOf(node) === 'Join with an invite').props.onClick(); await settle(); });
  tab(`?code=${code}`, '/teams/join');
  await act(async () => { incoming = create(createElement(second.Page, { locale: 'en' }), { createNodeMock: hostNode }); await settle(); });
  const saved = persistent.getItem(intentKey); assert.ok(saved);
  await act(async () => { manual.root.findAllByType('button').find((node: any) => textOf(node) === 'Cancel').props.onClick(); await settle(); });
  assert.equal(persistent.getItem(intentKey), saved);
  assert.equal(first.fake.teamCommands.length + second.fake.teamCommands.length, 0);
});
