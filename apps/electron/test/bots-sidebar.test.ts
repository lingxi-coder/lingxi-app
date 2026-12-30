import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DragDropProvider } from '@dnd-kit/react';
import type { SessionRowDto } from '@lingxi/bridge-client';

import type { BotUi } from '../src/shared/bots';
import { BotsController, type BotsState } from '../src/renderer/bridge/botsStore';
import { BotSessionsController } from '../src/renderer/bridge/botSessionsStore';
import { pendingBotPath } from '../src/renderer/bridge/botSession';
import { agentAvatarIndex } from '../src/renderer/components/AgentAvatar';
import { renderTeamAvatar } from '../src/renderer/components/TeamAvatar';
import { tr } from '../src/renderer/i18n/locale';
import { BotChatList, BotsSidebar, MenuItems, type BotsSidebarProps, type MenuTarget } from '../src/renderer/components/BotsSidebar';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import { pinEnglish } from './bot-ui-helpers';

(globalThis as { React?: typeof React }).React = React;
pinEnglish();

const noop = () => undefined;
const MINUTES = 60_000;
const NOW = Date.now();

function render(element: React.ReactElement): string {
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) error(...args); };
  try {
    return renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, React.createElement(DragDropProvider, null, element)));
  } finally {
    console.error = error;
  }
}

function bot(botId: string, overrides: Partial<BotUi> = {}): BotUi {
  return { botId, name: botId, description: '', createdAt: NOW - 600 * MINUTES, updatedAt: NOW, revision: 1, workspaces: [], sandbox: { enabled: true, allowedDomains: [] }, ...overrides };
}

function chat(uuid: string, minutesAgo: number, title = uuid): SessionRowDto {
  return { uuid, title, modified_rfc3339: new Date(NOW - minutesAgo * MINUTES).toISOString(), message_count: 2, mode: 'code', path: `/transcripts/${uuid}.jsonl` } as SessionRowDto;
}

function botsState(change: Partial<BotsState> = {}): BotsState {
  return { availability: { available: true, sandbox: { available: true } }, bots: [], loading: false, error: undefined, ...change };
}

/** The chats of Bots, read the way the sidebar reads them. */
async function sessionsOf(chats: Record<string, SessionRowDto[] | Error>): Promise<BotSessionsController> {
  const controller = new BotSessionsController({
    listSessions: async (botId) => {
      const answer = chats[botId];
      if (answer instanceof Error) throw answer;
      return { sessions: answer ?? [] };
    },
    onPromptSent: () => noop,
    onSessionShown: () => noop,
  });
  controller.show(Object.keys(chats));
  await new Promise<void>((resolve) => setImmediate(resolve));
  return controller;
}

function bridgeStub(overrides: Record<string, unknown> = {}, expanded: string[] = []): BotsSidebarProps['bridge'] {
  return {
    bootstrap: { runtimes: [], settings: { sidebar: { expandedBots: expanded } } },
    activeBotId: undefined,
    activeSession: undefined,
    sessionLoading: false,
    sessionRuntimeStatus: () => undefined,
    openBotSession: async () => ({ botId: '', projectPath: '', sessionId: '' }),
    updateSidebarPreferences: async () => undefined,
    ...overrides,
  } as unknown as BotsSidebarProps['bridge'];
}

async function sidebar(options: {
  bots?: BotUi[];
  state?: Partial<BotsState>;
  chats?: Record<string, SessionRowDto[] | Error>;
  expanded?: string[];
  bridge?: Record<string, unknown>;
  query?: string;
  chatVisible?: boolean;
} = {}): Promise<string> {
  const state = botsState({ bots: options.bots ?? [], ...options.state });
  const sessions = await sessionsOf(options.chats ?? {});
  const bots = { controller: new BotsController(undefined), state };
  return render(React.createElement(BotsSidebar, {
    bots, sessions, bridge: bridgeStub(options.bridge, options.expanded), query: options.query ?? '', chatVisible: options.chatVisible ?? true,
    onOpenChat: noop, onLeave: (go: () => void) => go(), onOpenBot: noop, onCreateBot: noop,
  }));
}

test('navigation and rendered chats use one title projection per expanded Bot', async () => {
  let reads = 0;
  const rows = Array.from({ length: 400 }, (_, index) => ({
    ...chat('s' + index, index), get title() { reads++; return 'Title ' + index; },
  }));
  const html = await sidebar({ bots: [bot('a')], chats: { a: rows }, expanded: ['a'] });
  assert.match(html, /Title 0/);
  assert.doesNotMatch(html, /Title 12/);
  assert.equal(reads, rows.length);
});

test('the Bots are listed most recently used first under a heading that makes a new one, and a closed Bot lists no chats', async () => {
  const html = await sidebar({
    bots: [bot('a', { name: 'Alpha', lastActivityAt: NOW - 5 * MINUTES }), bot('b', { name: 'Beta', lastActivityAt: NOW - MINUTES }), bot('c', { name: 'Gamma' })],
    chats: { a: [chat('s1', 5)] },
    expanded: [],
  });
  assert.match(html, /<h2[^>]*>Bots<\/h2>/);
  assert.match(html, /aria-label="New Bot" title="New Bot"/);
  assert.ok(html.indexOf('Beta') < html.indexOf('Alpha') && html.indexOf('Alpha') < html.indexOf('Gamma'), 'by use');
  assert.equal([...html.matchAll(/aria-expanded="false"/g)].length >= 3, true, 'each Bot is a group that is closed');
  assert.ok(!html.includes('bot-chats-'), 'no chats are listed');
  assert.ok(!html.includes('data-session-id'));
});

const avatarsOf = (html: string) => [...html.matchAll(/data-agent-avatar="(\d+)"/g)].map((match) => Number(match[1]));

test('each Bot wears the avatar of its id, the one the Teams views draw for it whether they name it by its id or by its key', async () => {
  const ids = ['alpha', 'k3Qw9ZxLmN8vTb5RpYc2Ud'];
  const html = await sidebar({ bots: ids.map((id) => bot(id)), expanded: [] });
  assert.deepEqual(avatarsOf(html).sort((left, right) => left - right), ids.map(agentAvatarIndex).sort((left, right) => left - right));
  const drawn = (identity: Parameters<typeof renderTeamAvatar>[0]) => avatarsOf(render(React.createElement(React.Fragment, null, renderTeamAvatar(identity, 20))));
  for (const id of ids) {
    assert.deepEqual(drawn({ kind: 'bot', id, name: id }), [agentAvatarIndex(id)], 'by id');
    assert.deepEqual(drawn({ kind: 'bot', id: `bot:owner:${'h'.repeat(22)}:${id}`, name: id }), [agentAvatarIndex(id)], 'by key');
  }
  assert.equal(renderTeamAvatar({ kind: 'user', id: 'alice', name: 'Alice' }, 20), undefined, 'people get their initials');
});

test('an open Bot lists its chats, newest first, five to begin with and the rest behind Show more', async () => {
  const chats = [chat('s1', 50, 'Oldest'), chat('s2', 10, 'Second'), chat('s3', 1, 'Newest'), chat('s4', 20, 'Fourth'), chat('s5', 30, 'Fifth'), chat('s6', 40, 'Sixth'), chat('s7', 60, 'Seventh')];
  const html = await sidebar({ bots: [bot('a', { name: 'Alpha' })], chats: { a: chats }, expanded: ['a'] });
  assert.match(html, /aria-expanded="true" aria-controls="bot-chats-a"/);
  assert.match(html, /id="bot-chats-a"/);
  const shown = ['Newest', 'Second', 'Fourth', 'Fifth', 'Sixth'];
  const positions = shown.map((title) => html.indexOf(`>${title}<`));
  assert.ok(positions.every((position) => position >= 0), 'the five newest are there');
  assert.deepEqual([...positions].sort((left, right) => left - right), positions, 'in the order of time, not of the order read');
  assert.ok(!html.includes('>Oldest<') && !html.includes('>Seventh<'), 'the rest are not');
  assert.ok(html.includes(tr('desktop_chat_show_more', 2)));
  assert.ok(!html.includes(tr('chat_tool_show_less')));
});

test('every chat is listed when all are asked for, with the way to fold them again', async () => {
  const chats = Array.from({ length: 7 }, (_, index) => chat(`s${index}`, index + 1, `Chat ${index}`));
  const sessions = await sessionsOf({ a: chats });
  const entry = sessions.getSnapshot().entries.a;
  const props = { bot: bot('a'), entry, query: '', matches: () => true, visibleChat: undefined, opening: undefined, bridge: bridgeStub(), onOpen: noop, onMenu: noop, onToggleAll: noop, onRetry: noop };
  const all = render(React.createElement(BotChatList, { ...props, all: true }));
  for (let index = 0; index < 7; index++) assert.ok(all.includes(`>Chat ${index}<`), `Chat ${index}`);
  assert.ok(all.includes(tr('chat_tool_show_less')));
  assert.ok(!all.includes(tr('desktop_chat_show_more', 2)));
  const some = render(React.createElement(BotChatList, { ...props, all: false }));
  assert.ok(!some.includes('>Chat 6<'));
  const few = render(React.createElement(BotChatList, { ...props, entry: { ...entry!, sessions: entry!.sessions!.slice(0, 5) }, all: false }));
  assert.ok(!few.includes(tr('chat_tool_show_less')) && !few.includes('Show more'), 'five need no fold');
});

test('the chat on screen is the marked row, and only while the chat view is the page', async () => {
  const active = { activeBotId: 'a', activeSession: { projectPath: '/data/bots/a/workspace', sessionId: 's2' } };
  const options = { bots: [bot('a')], chats: { a: [chat('s1', 5, 'First'), chat('s2', 1, 'Second')] }, expanded: ['a'], bridge: active };
  const shown = await sidebar({ ...options, chatVisible: true });
  assert.equal([...shown.matchAll(/aria-current="page"/g)].length, 1);
  assert.match(shown, /data-session-id="s2"[^>]*aria-current="page"|aria-current="page"[^>]*data-session-id="s2"/);
  const elsewhere = await sidebar({ ...options, chatVisible: false });
  assert.ok(!elsewhere.includes('aria-current="page"'), 'the Apps page is not a chat');
  const otherBot = await sidebar({ ...options, bots: [bot('a'), bot('z')], bridge: { activeBotId: 'z', activeSession: { projectPath: '/data/bots/z/workspace', sessionId: 's2' } } });
  assert.ok(!otherBot.includes('aria-current="page"'), 'a chat of another Bot does not mark this one\'s');
});

test('the Bot whose chat is on screen is open even when it has not been opened before', async () => {
  const html = await sidebar({
    bots: [bot('a')], chats: { a: [chat('s1', 5, 'First')] }, expanded: undefined as unknown as string[],
    bridge: { bootstrap: { runtimes: [], settings: { sidebar: {} } }, activeBotId: 'a', activeSession: { projectPath: '/data/bots/a/workspace', sessionId: 's1' } },
  });
  assert.match(html, /aria-expanded="true" aria-controls="bot-chats-a"/);
  assert.ok(html.includes('>First<'));
});

test('a chat just started, which the transcripts do not have yet, stands in its Bot\'s list', async () => {
  const active = { activeBotId: 'a', activeSession: { projectPath: pendingBotPath('a'), sessionId: 'fresh' } };
  const html = await sidebar({ bots: [bot('a')], chats: { a: [chat('s1', 5, 'First')] }, expanded: ['a'], bridge: active });
  assert.match(html, /data-session-id="fresh"/);
  assert.ok(html.indexOf('data-session-id="fresh"') < html.indexOf('data-session-id="s1"'), 'at the top');
  assert.match(html, />New chat</);
  assert.match(html, />just now</);

  const starting = await sidebar({ bots: [bot('a')], chats: { a: [chat('s1', 5, 'First')] }, expanded: ['a'], bridge: { activeBotId: 'a', activeSession: { projectPath: pendingBotPath('a'), sessionId: 'pending-new:4' } } });
  assert.ok(!starting.includes('pending-new'), 'a chat that has no id yet is not listed');
});

test('chats that have not been read, cannot be read, or are none are each said in words', async () => {
  const bots = [bot('a', { name: 'Alpha' })];
  const unread = await sidebar({ bots, chats: {}, expanded: ['a'] });
  assert.match(unread, /role="status"[^>]*>Loading chats…/);

  const failed = await sidebar({ bots, chats: { a: new Error('The Bot folder is missing.') }, expanded: ['a'] });
  assert.match(failed, /role="alert"[^>]*>Chats could not be loaded: The Bot folder is missing\./);
  assert.match(failed, />Retry</);
  assert.ok(!failed.includes('No chats yet'));

  const none = await sidebar({ bots, chats: { a: [] }, expanded: ['a'] });
  assert.match(none, />No chats yet</);
  assert.ok(!none.includes('Loading chats'));
});

test('with no Bots the sidebar invites the owner to make one; before the host answers it says it is loading; a list that failed says why', async () => {
  const none = await sidebar({ bots: [] });
  assert.match(none, /No Bots yet/);
  assert.match(none, />Create your first Bot</);
  assert.ok(!none.includes('Loading Bots'));

  const loading = await sidebar({ bots: [], state: { availability: undefined } });
  assert.match(loading, /role="status"[^>]*>Loading Bots…/);
  assert.ok(!loading.includes('No Bots yet'), 'not mistaken for an empty list');

  const failed = await sidebar({ bots: [], state: { error: 'The Bots folder cannot be read.' } });
  assert.match(failed, /role="alert"[^>]*>\s*Bots could not be loaded\. The Bots folder cannot be read\./);
  assert.match(failed, />Retry</);
  assert.ok(!failed.includes('No Bots yet'));
});

test('searching keeps the Bots whose name matches, and the open Bots with a chat whose title does', async () => {
  const bots = [bot('a', { name: 'Alpha' }), bot('b', { name: 'Beta' }), bot('c', { name: 'Gamma' })];
  const chats = { a: [chat('a1', 5, 'Plan the launch'), chat('a2', 6, 'Weekly notes')], b: [chat('b1', 5, 'Launch party')], c: [chat('c1', 5, 'Lunch')] };

  const byName = await sidebar({ bots, chats, expanded: ['a', 'b'], query: 'alp' });
  assert.ok(byName.includes('Alpha') && !byName.includes('Beta') && !byName.includes('Gamma'));
  assert.ok(byName.includes('>Plan the launch<') && byName.includes('>Weekly notes<'), 'a Bot that matches by name shows its chats');

  const byChat = await sidebar({ bots, chats, expanded: ['a', 'b'], query: 'launch' });
  assert.ok(byChat.includes('Alpha') && byChat.includes('Beta') && !byChat.includes('Gamma'));
  assert.ok(byChat.includes('>Plan the launch<') && byChat.includes('>Launch party<'));
  assert.ok(!byChat.includes('>Weekly notes<'), 'only the chats that match');
  assert.ok(!byChat.includes(tr('desktop_chat_show_more', 1)), 'a search lists every match');

  const closed = await sidebar({ bots, chats, expanded: [], query: 'launch' });
  assert.ok(!closed.includes('Alpha'), 'the chats of a closed Bot are not searched');

  const nothing = await sidebar({ bots, chats, expanded: ['a'], query: 'zzz' });
  assert.match(nothing, /No matching Bots or chats\./);
  assert.ok(!nothing.includes('Alpha'));
  assert.ok(!(await sidebar({ bots, chats, expanded: ['a'], query: '' })).includes('No matching'));
});

test('each Bot has a hover button for a new chat and one for its menu, and the chats under it have neither pin nor archive', async () => {
  const html = await sidebar({ bots: [bot('a', { name: 'Alpha' })], chats: { a: [chat('s1', 5, 'First')] }, expanded: ['a'] });
  assert.match(html, /class="sidebar-row-action"[^>]*aria-label="New chat with Alpha"/);
  assert.match(html, /class="sidebar-row-action"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*aria-label="Actions for Alpha"/);
  assert.equal([...html.matchAll(/class="sidebar-row-action"/g)].length, 2, 'two on the Bot and none on the chat');
  assert.ok(!html.includes('Pin ') && !html.includes('Archive'), 'a chat of a Bot is not the owner\'s to pin or archive from here');
});

test('while a chat is being opened no other can be started from the sidebar', async () => {
  const html = await sidebar({ bots: [bot('a', { name: 'Alpha' })], chats: {}, bridge: { sessionLoading: true } });
  assert.match(html, /class="sidebar-row-action"[^>]*disabled=""[^>]*aria-label="New chat with Alpha"/);
});

test('a Bot at work or waiting for the owner is marked, and a Bot at rest is not', async () => {
  const runtime = (sessionId: string, botId: string, turnActive: boolean, pendingInteractions = 0) => ({ sessionId, botId, projectPath: `/data/bots/${botId}/workspace`, turnActive, pendingInteractions, pendingAskUserQuestions: 0 });
  const html = await sidebar({
    bots: [bot('a', { name: 'Alpha' }), bot('b', { name: 'Beta' }), bot('c', { name: 'Gamma' })],
    bridge: { bootstrap: { runtimes: [runtime('r-a', 'a', true), runtime('r-b', 'b', false, 1)], settings: { sidebar: { expandedBots: [] } } } },
  });
  assert.match(html, /Alpha[\s\S]*?role="img" aria-label="Working"/);
  assert.match(html, /Beta[\s\S]*?role="img" aria-label="Needs you"/);
  assert.equal([...html.matchAll(/role="img"/g)].length, 2, 'Gamma is at rest');
  // The words are on the marks, and the marks differ in shape (below) and not only in color.
  assert.match(html, /<span role="img" aria-label="Working" title="Working" data-state="working" class="bots-sidebar-activity"><\/span>/);
  assert.match(html, /<span role="img" aria-label="Needs you" title="Needs you" data-state="waiting" class="bots-sidebar-activity"><\/span>/);
});

const sidebarCss = readFileSync(new URL('../src/renderer/components/BotsSidebar.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** What the stylesheet declares for a selector, as a map of property to value. */
function declared(selector: string): Map<string, string> {
  const rule = [...sidebarCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((match) => match[1]!.split(',').map((part) => part.trim()).includes(selector));
  assert.ok(rule, `${selector} is styled`);
  return new Map(rule[2]!.split(';').map((declaration) => declaration.split(/:(.*)/s)).filter((pair) => pair.length > 1).map(([name, value]) => [name!.trim(), value!.trim()] as const));
}

test('a working Bot is marked with a filled dot and one that waits for the owner with a ring, the same size, so the two are told apart without color', () => {
  const working = declared(".bots-sidebar-activity[data-state='working']");
  const waiting = declared(".bots-sidebar-activity[data-state='waiting']");
  assert.match(working.get('background') ?? '', /^var\(--bots-sidebar-ok\)$/, 'filled');
  assert.ok(!working.has('border'), 'with no ring');
  assert.match(waiting.get('border') ?? '', /^1\.5px solid var\(--bots-sidebar-warn\)$/, 'a ring of 1.5px');
  assert.ok(!waiting.has('background'), 'and hollow');
  const base = declared('.bots-sidebar-activity');
  assert.equal(base.get('width'), base.get('height'));
  assert.equal(base.get('box-sizing'), 'border-box', 'the ring is inside the same box as the dot');
  assert.equal(base.get('border-radius'), '50%');
  // Where the palette is replaced both keep their shape, in the text color.
  assert.match(sidebarCss, /@media \(forced-colors: active\)/);
});

test('the sidebar is styled by BotsSidebar.css: its elements carry classes, and the one style on them is the theme\'s variables on its root', async () => {
  const runtime = (sessionId: string, botId: string, turnActive: boolean) => ({ sessionId, botId, projectPath: `/data/bots/${botId}/workspace`, turnActive, pendingInteractions: 0, pendingAskUserQuestions: 0 });
  const html = await sidebar({
    bots: [bot('a', { name: 'Alpha' }), bot('b', { name: 'Beta' })], chats: { a: [chat('s1', 5, 'First'), ...Array.from({ length: 6 }, (_, index) => chat(`x${index}`, 10 + index))] }, expanded: ['a'],
    bridge: { bootstrap: { runtimes: [runtime('r-a', 'a', true)], settings: { sidebar: { expandedBots: ['a'] } } } },
  });
  const tags = [...html.matchAll(/<(?:nav|div|button|span|h2|p)\b[^>]*\bclass="[^"]*\bbots-sidebar[\w-]*[^"]*"[^>]*>/g)].map((match) => match[0]);
  assert.ok(tags.length >= 12, `${tags.length} elements of the sidebar`);
  for (const tag of tags) {
    const style = /\bstyle="([^"]*)"/.exec(tag)?.[1];
    if (style !== undefined) assert.ok(style.split(';').every((declaration) => declaration.startsWith('--bots-sidebar-')), tag);
  }
  assert.match(tags[0]!, /^<nav class="no-drag desktop-sidebar-list bots-sidebar" aria-label="Bots" style="--bots-sidebar-text:#f5f5f7;/);
  // Every class the markup uses is in the stylesheet.
  for (const name of new Set(tags.flatMap((tag) => (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ')).filter((name) => name.startsWith('bots-sidebar')))) {
    assert.ok(sidebarCss.includes(`.${name}`), `.${name} is in BotsSidebar.css`);
  }
});

test('no text in the Bots sidebar, nor in the rows of its chats, is below 11px', async () => {
  const sizes = [...sidebarCss.matchAll(/font-size:\s*([\d.]+)px/g)].map((match) => Number(match[1]));
  assert.ok(sizes.length >= 4, 'the stylesheet sets sizes');
  assert.deepEqual(sizes.filter((size) => size < 11), [], 'in the stylesheet');
  const html = await sidebar({ bots: [bot('a', { name: 'Alpha' })], chats: { a: [chat('s1', 5, 'First')] }, expanded: ['a'] });
  const inline = [...html.matchAll(/font-size:([\d.]+)px/g)].map((match) => Number(match[1]));
  assert.deepEqual(inline.filter((size) => size < 11), [], 'in a chat row');
  assert.match(html, /font-size:var\(--ui-label-size\)/);
  assert.match(html, /class="sidebar-session-metadata" style="[^"]*font-size:var\(--ui-caption-size\)/);
  const typography = readFileSync(new URL('../../../packages/chat-ui/typography.css', import.meta.url), 'utf8');
  const rowSizes = [...typography.matchAll(/--ui-(?:label|caption)-size:\s*([\d.]+)rem;/g)];
  assert.equal(rowSizes.length, 2);
  for (const [, rem] of rowSizes) assert.ok(Number(rem) * 16 >= 11, 'chat rows respect the minimum at default zoom');
});

/** The rows of the list the arrow keys move through, in the order they are drawn: what names each, and whether Tab reaches it. */
const rowsOf = (html: string) => [...html.matchAll(/<button\b[^>]*\bdata-row="([^"]+)"[^>]*>/g)].map((match) => ({ row: match[1]!, tabindex: /\btabindex="(-?\d+)"/.exec(match[0])?.[1] }));
const tabindexOf = (html: string, label: string) => new RegExp(`<button\\b[^>]*aria-label="${label}"[^>]*>`).exec(html)?.[0]?.match(/\btabindex="(-?\d+)"/)?.[1];

test('each Bot and each chat under it is a row of one list the arrow keys move through, and Tab reaches only one of them', async () => {
  const bots = [bot('a', { name: 'Alpha', lastActivityAt: NOW - MINUTES }), bot('b', { name: 'Beta', lastActivityAt: NOW - 5 * MINUTES })];
  const chats = { a: [chat('s1', 5, 'First'), chat('s2', 6, 'Second')], b: [chat('t1', 7, 'Third')] };
  const html = await sidebar({ bots, chats, expanded: ['a'] });
  assert.deepEqual(rowsOf(html), [
    { row: 'bot/a', tabindex: '0' }, { row: 'chat/a/s1', tabindex: '-1' }, { row: 'chat/a/s2', tabindex: '-1' }, { row: 'bot/b', tabindex: '-1' },
  ], 'a Bot, its chats, then the next Bot; the first row is the stop');
  assert.match(html, /<button type="button" class="bots-sidebar-toggle" aria-expanded="true" aria-controls="bot-chats-a" data-row="bot\/a" tabindex="0"/);
  // The buttons that show on a Bot's row go with it: Tab reaches them from the row that is the stop and not from the others.
  assert.equal(tabindexOf(html, 'New chat with Alpha'), '0');
  assert.equal(tabindexOf(html, 'Actions for Alpha'), '0');
  assert.equal(tabindexOf(html, 'New chat with Beta'), '-1');
  assert.equal(tabindexOf(html, 'Actions for Beta'), '-1');
});

test('the stop is the chat on screen while the chat view shows one, and the first row otherwise', async () => {
  const options = { bots: [bot('a', { name: 'Alpha' }), bot('b', { name: 'Beta' })], chats: { a: [chat('s1', 5, 'First'), chat('s2', 6, 'Second')] }, expanded: ['a'] };
  const active = { activeBotId: 'a', activeSession: { projectPath: '/data/bots/a/workspace', sessionId: 's2' } };
  const onScreen = rowsOf(await sidebar({ ...options, bridge: active, chatVisible: true }));
  assert.deepEqual(onScreen.filter((row) => row.tabindex === '0').map((row) => row.row), ['chat/a/s2']);
  assert.equal(onScreen.length, 4);
  const elsewhere = rowsOf(await sidebar({ ...options, bridge: active, chatVisible: false }));
  assert.deepEqual(elsewhere.filter((row) => row.tabindex === '0').map((row) => row.row), ['bot/a'], 'a chat that is not on screen is not the stop');
  assert.equal(rowsOf(await sidebar({ bots: [], chats: {} })).length, 0, 'no rows, no stop');
});

test('the rows are the ones that are drawn: a search narrows them, and Show more adds none that are not listed', async () => {
  const bots = [bot('a', { name: 'Alpha' }), bot('b', { name: 'Beta' })];
  const chats = { a: [chat('a1', 5, 'Plan the launch'), chat('a2', 6, 'Weekly notes')], b: [chat('b1', 5, 'Launch party')] };
  const searched = rowsOf(await sidebar({ bots, chats, expanded: ['a', 'b'], query: 'launch' }));
  assert.deepEqual(searched.map((row) => row.row).sort(), ['bot/a', 'bot/b', 'chat/a/a1', 'chat/b/b1']);
  assert.equal(searched.filter((row) => row.tabindex === '0').length, 1);
  const many = Array.from({ length: 8 }, (_, index) => chat(`m${index}`, index + 1, `Chat ${index}`));
  const folded = rowsOf(await sidebar({ bots: [bot('a')], chats: { a: many }, expanded: ['a'] }));
  assert.equal(folded.length, 1 + 5, 'the Bot and the five chats that are listed; the three behind Show more are not rows');
  assert.ok(!folded.some((row) => row.row.endsWith('/m7')));
});

test('a list of chats drawn on its own leaves each row to Tab', async () => {
  const sessions = await sessionsOf({ a: [chat('s1', 5, 'First'), chat('s2', 6, 'Second')] });
  const html = render(React.createElement(BotChatList, {
    bot: bot('a'), entry: sessions.getSnapshot().entries.a, query: '', all: false, matches: () => true, visibleChat: undefined, opening: undefined,
    bridge: bridgeStub(), onOpen: noop, onMenu: noop, onToggleAll: noop, onRetry: noop,
  }));
  assert.ok(html.includes('data-session-id="s1"') && html.includes('data-session-id="s2"'));
  assert.ok(!html.includes('data-row') && !html.includes('tabindex'));
});

test('a Bot\'s menu offers a new chat, its settings and its deletion; a chat\'s offers to open it', () => {
  const bot: MenuTarget = { kind: 'bot', botId: 'a', name: 'Alpha' };
  const chat: MenuTarget = { kind: 'chat', botId: 'a', sessionId: 's1', title: 'First', transcriptPath: '/chosen/s1.jsonl' };
  const items = (target: MenuTarget, busy = false) => render(React.createElement(MenuItems, { target, busy, danger: '#ff453a', onNewChat: noop, onSettings: noop, onDelete: noop, onOpen: noop }));
  const forBot = items(bot);
  const labels = [...forBot.matchAll(/role="menuitem"[^>]*>(?:<svg[\s\S]*?<\/svg>)? ?([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(labels, ['New chat', 'Bot settings', 'Delete Bot…']);
  assert.match(forBot, /role="menuitem" style="color:#ff453a"/, 'the deletion looks like one');
  const forChat = items(chat);
  assert.equal([...forChat.matchAll(/role="menuitem"/g)].length, 1);
  assert.match(forChat, /<\/svg> Open<\/button>/);

  const busy = items(bot, true);
  assert.equal([...busy.matchAll(/disabled=""/g)].length, 1, 'only the new chat waits for the one being opened');
  assert.match(items(chat, true), /disabled=""/);
});

test('the menu\'s deletion asks to delete and deletes nothing itself', () => {
  const calls: unknown[][] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const elements = (element: React.ReactNode): Array<React.ReactElement<{ role?: string; onClick?: () => void; children?: React.ReactNode }>> => {
    const found: Array<React.ReactElement<{ role?: string; onClick?: () => void; children?: React.ReactNode }>> = [];
    React.Children.forEach(element, (child) => {
      if (!React.isValidElement(child)) return;
      const props = child.props as { role?: string; onClick?: () => void; children?: React.ReactNode };
      if (props.role === 'menuitem') found.push(child as never);
      else found.push(...elements(props.children));
    });
    return found;
  };
  const props = { busy: false, danger: 'red', onNewChat: record('new'), onSettings: record('settings'), onDelete: record('delete'), onOpen: record('open') };
  const forBot = elements(MenuItems({ ...props, target: { kind: 'bot', botId: 'a', name: 'Alpha' } }));
  assert.equal(forBot.length, 3);
  forBot[2]!.props.onClick!();
  assert.deepEqual(calls, [['delete', 'a']]);
  forBot[0]!.props.onClick!();
  forBot[1]!.props.onClick!();
  assert.deepEqual(calls.slice(1), [['new', 'a'], ['settings', 'a']]);
  calls.length = 0;
  elements(MenuItems({ ...props, target: { kind: 'chat', botId: 'a', sessionId: 's1', title: 'First', transcriptPath: '/chosen/s1.jsonl' } }))[0]!.props.onClick!();
  assert.deepEqual(calls, [['open', 'a', 's1', '/chosen/s1.jsonl']]);
});

// ---- A Bot that works in folders of the owner's ----

const NOTES = { id: 'wNotes', path: '/work/notes', mode: 'read' as const, addedAt: 1, label: 'Notes' };
const SITE = { id: 'wSite', path: '/work/site', mode: 'write' as const, addedAt: 2 };
/** A chat as the host lists it for a Bot: with the folder it worked in, or the folder it worked in before the Bot lost it. */
const inFolder = (row: SessionRowDto, where: { workspaceId: string } | { removedPath: string }) => ({ ...row, ...where }) as SessionRowDto;

test('a Bot with folders of its own has its chats under a heading for each folder, the Bot\'s own first and the folders it no longer has last', async () => {
  const html = await sidebar({
    bots: [bot('a', { name: 'Alpha', workspaces: [NOTES, SITE] })], expanded: ['a'],
    chats: { a: [
      inFolder(chat('s1', 5, 'In notes'), { workspaceId: 'wNotes' }), inFolder(chat('s2', 6, 'At home'), { workspaceId: 'default' }),
      inFolder(chat('s3', 7, 'In the site'), { workspaceId: 'wSite' }), inFolder(chat('s4', 8, 'Long ago'), { removedPath: '/work/gone' }),
    ] },
  });
  const headings = [...html.matchAll(/<div role="group" aria-label="([^"]*)" class="bots-sidebar-folder" data-kind="(\w+)">/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(headings, [['Own workspace', 'own'], ['Notes', 'folder'], ['site', 'folder'], ['Removed folders', 'removed']], 'a name the owner gave, else the folder\'s own');
  const at = (text: string) => html.indexOf(text);
  assert.ok(at('>Own workspace<') < at('>At home<') && at('>At home<') < at('>Notes<') && at('>Notes<') < at('>In notes<') && at('>In notes<') < at('>site<') && at('>site<') < at('>In the site<') && at('>In the site<') < at('>Removed folders<'));
  assert.match(html, /class="bots-sidebar-folder-name" title="\/work\/notes">Notes</, 'the path is there to read');
  // What can be opened is a row; what the Bot no longer has a folder for is read about, not opened.
  for (const sessionId of ['s1', 's2', 's3']) assert.ok(html.includes(`data-session-id="${sessionId}"`), sessionId);
  assert.ok(!html.includes('data-session-id="s4"'));
  assert.match(html, /class="bots-sidebar-removed-chat" title="This chat worked in \/work\/gone, which is no longer one of the Bot&#x27;s folders\."><span class="bots-sidebar-removed-title">Long ago<\/span><span class="bots-sidebar-removed-folder">gone<\/span>/);
  assert.ok(html.includes('The Bot no longer works in these folders.'));
});

test('each folder\'s heading starts a chat there, and the heading is a row the arrow keys visit before the folder\'s chats', async () => {
  const html = await sidebar({
    bots: [bot('a', { name: 'Alpha', workspaces: [NOTES, SITE] })], expanded: ['a'],
    chats: { a: [inFolder(chat('s1', 5, 'In notes'), { workspaceId: 'wNotes' }), inFolder(chat('s2', 6, 'At home'), { workspaceId: 'default' }), inFolder(chat('s4', 8, 'Long ago'), { removedPath: '/work/gone' })] },
  });
  assert.deepEqual(rowsOf(html).map((row) => row.row), ['bot/a', 'folder/a/default', 'chat/a/s2', 'folder/a/wNotes', 'chat/a/s1', 'folder/a/wSite'], 'no row for the folder that is gone or for its chat');
  assert.equal(rowsOf(html).filter((row) => row.tabindex === '0').length, 1, 'Tab still reaches one');
  for (const name of ['Own workspace', 'Notes', 'site']) assert.ok(html.includes(`aria-label="New chat in ${name}"`), name);
  assert.ok(!html.includes('aria-label="New chat in Removed folders"'), 'a folder that is gone cannot start a chat');
});

test('a Bot with no folders but its own has no headings, and its list is the one it always had', async () => {
  const html = await sidebar({ bots: [bot('a', { name: 'Alpha' })], expanded: ['a'], chats: { a: [chat('s1', 5, 'First')] } });
  assert.ok(!html.includes('bots-sidebar-folder') && !html.includes('role="group"'));
  assert.deepEqual(rowsOf(html).map((row) => row.row), ['bot/a', 'chat/a/s1']);
});

test('the first five chats of each folder are listed, with one Show more for what is left out', async () => {
  const many = Array.from({ length: 7 }, (_, index) => inFolder(chat(`n${index}`, index + 1, `Note ${index}`), { workspaceId: 'wNotes' }));
  const home = Array.from({ length: 6 }, (_, index) => inFolder(chat(`h${index}`, index + 1, `Home ${index}`), { workspaceId: 'default' }));
  const html = await sidebar({ bots: [bot('a', { workspaces: [NOTES] })], expanded: ['a'], chats: { a: [...many, ...home] } });
  assert.equal([...html.matchAll(/data-session-id="n\d"/g)].length, 5);
  assert.equal([...html.matchAll(/data-session-id="h\d"/g)].length, 5);
  assert.ok(html.includes(tr('desktop_chat_show_more', 3)), 'two of the folder\'s and one of the Bot\'s own');
  const unfolded = render(React.createElement(BotChatList, {
    bot: bot('a', { workspaces: [NOTES] }), entry: (await sessionsOf({ a: [...many, ...home] })).getSnapshot().entries.a, query: '', all: true, matches: () => true,
    visibleChat: undefined, opening: undefined, bridge: bridgeStub(), onOpen: noop, onMenu: noop, onToggleAll: noop, onRetry: noop,
  }));
  assert.equal([...unfolded.matchAll(/data-session-id="/g)].length, 13);
  assert.ok(unfolded.includes(tr('chat_tool_show_less')));
});

test('a search leaves out the folders it found nothing in', async () => {
  const chats = { a: [inFolder(chat('s1', 5, 'Plan the launch'), { workspaceId: 'wNotes' }), inFolder(chat('s2', 6, 'Weekly review'), { workspaceId: 'wSite' })] };
  const html = await sidebar({ bots: [bot('a', { name: 'Alpha', workspaces: [NOTES, SITE] })], expanded: ['a'], chats, query: 'launch' });
  assert.deepEqual([...html.matchAll(/<div role="group" aria-label="([^"]*)"/g)].map((match) => match[1]), ['Notes']);
  assert.deepEqual(rowsOf(html).map((row) => row.row), ['bot/a', 'folder/a/wNotes', 'chat/a/s1']);
});

test('a chat that is only just started stands under the folder where it works', async () => {
  const active = { activeBotId: 'a', activeSession: { projectPath: '/work/notes', sessionId: 'fresh-chat' } };
  const html = await sidebar({
    bots: [bot('a', { workspaces: [NOTES, SITE] })], expanded: ['a'], bridge: active,
    chats: { a: [inFolder(chat('s1', 5, 'In notes'), { workspaceId: 'wNotes' })] },
  });
  const at = (text: string) => html.indexOf(text);
  assert.ok(at('aria-label="Notes"') < at('data-session-id="fresh-chat"') && at('data-session-id="fresh-chat"') < at('aria-label="site"'));
});

test('a Bot with folders offers a new chat in each of them from its menu, and one without offers just the new chat', () => {
  const calls: unknown[][] = [];
  const onNewChat = (...args: unknown[]) => { calls.push(args); };
  const target: MenuTarget = { kind: 'bot', botId: 'a', name: 'Alpha', folders: [{ id: 'wNotes', title: 'Notes' }, { id: 'wSite', title: 'site' }] };
  const html = render(React.createElement(MenuItems, { target, busy: false, danger: 'red', onNewChat, onSettings: noop, onDelete: noop, onOpen: noop }));
  const labels = [...html.matchAll(/role="menuitem"[^>]*>(?:<svg[\s\S]*?<\/svg>)? ?([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(labels, ['New chat in Own workspace', 'New chat in Notes', 'New chat in site', 'Bot settings', 'Delete Bot…']);
  const items: Array<React.ReactElement<{ role?: string; onClick?: () => void }>> = [];
  const collect = (element: React.ReactNode) => React.Children.forEach(element, (child) => {
    if (!React.isValidElement(child)) return;
    const props = child.props as { role?: string; children?: React.ReactNode };
    if (props.role === 'menuitem') items.push(child as never); else collect(props.children);
  });
  collect(MenuItems({ target, busy: false, danger: 'red', onNewChat, onSettings: noop, onDelete: noop, onOpen: noop }));
  items[0]!.props.onClick!();
  items[2]!.props.onClick!();
  assert.deepEqual(calls, [['a'], ['a', 'wSite']], 'the Bot\'s own folder is the one a chat starts in when none is named');
  const plain = render(React.createElement(MenuItems, { target: { kind: 'bot', botId: 'a', name: 'Alpha' }, busy: false, danger: 'red', onNewChat: noop, onSettings: noop, onDelete: noop, onOpen: noop }));
  assert.ok(plain.includes('> New chat<') && !plain.includes('New chat in'));
});
