import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { BotReachUi, BotScopeUi, BotUi, BotsApi } from '../src/shared/bots';
import {
  BOT_SCOPE_MAX, botChanges, botCreateRequest, botDraftProblems, draftFromBot, emptyBotDraft, saveBot, sameScope, type BotDraft,
} from '../src/renderer/bridge/botForm';
import {
  BotScopeChoicesController, desktopScopeSources, scopeView, withApp, withDataset, withDatasetAccess,
  type BotScopeChoices, type BotScopeSources, type VisibleDataSet,
} from '../src/renderer/bridge/botScope';
import { problemText } from '../src/renderer/components/BotFields';
import { BotScopeField } from '../src/renderer/components/BotScopeField';
import { BotReachView } from '../src/renderer/components/BotReachList';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import { pinEnglish } from './bot-ui-helpers';

(globalThis as { React?: typeof React }).React = React;
pinEnglish();

const noop = () => undefined;

function bot(overrides: Partial<BotUi> = {}): BotUi {
  return { botId: 'b1', name: 'Scribe', description: '', createdAt: 1_000, updatedAt: 1_000, revision: 3, workspaces: [], sandbox: { enabled: true, allowedDomains: [] }, scope: { localApps: [], datasets: [] }, autoReply: { policy: '', keywords: [], cooldownSec: 0, thresholds: { decline: 0.3, run: 0.75 }, approval: 'never' }, ...overrides };
}

const ORDERS = { dataset: 'orders', write: false, reportReview: false };
const REFUNDS = { dataset: 'refunds', write: true, reportReview: false };

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, element));
}

// ---- The draft and what saving it sends ----

test('a new Bot starts with nothing in its scope and is made without one; a saved Bot\'s draft is its own copy of the scope', () => {
  assert.deepEqual(emptyBotDraft().scope, { localApps: [], datasets: [] });
  assert.ok(!('scope' in botCreateRequest({ ...emptyBotDraft(), name: 'New', scope: { localApps: ['sales'], datasets: [ORDERS] } })), 'the form that makes a Bot has no Scope tab');
  const saved = bot({ scope: { localApps: ['sales'], datasets: [ORDERS] } });
  const draft = draftFromBot(saved, '');
  assert.deepEqual(draft.scope, saved.scope);
  draft.scope.localApps.push('notes');
  draft.scope.datasets[0]!.write = true;
  assert.deepEqual(saved.scope, { localApps: ['sales'], datasets: [ORDERS] }, 'changing the draft does not change the Bot it came from');
});

test('what is in the scope is a change, in whatever order; going back to what was saved is not', () => {
  const saved = bot({ scope: { localApps: ['sales', 'notes'], datasets: [ORDERS, REFUNDS] } });
  const draft = (scope: BotScopeUi): BotDraft => ({ ...draftFromBot(saved, ''), scope });
  assert.deepEqual(botChanges(saved, '', draftFromBot(saved, '')).patch, {});
  assert.deepEqual(botChanges(saved, '', draft({ localApps: ['notes', 'sales'], datasets: [REFUNDS, ORDERS] })).patch, {}, 'the same entries in another order');
  assert.deepEqual(botChanges(saved, '', draft({ localApps: ['sales'], datasets: [ORDERS, REFUNDS] })).patch, { scope: { localApps: ['sales'], datasets: [ORDERS, REFUNDS] } });
  assert.deepEqual(botChanges(saved, '', draft({ localApps: ['sales', 'notes'], datasets: [ORDERS, { ...REFUNDS, write: false }] })).patch,
    { scope: { localApps: ['sales', 'notes'], datasets: [ORDERS, { ...REFUNDS, write: false }] } }, 'what is allowed in a dataset is part of the scope');
  assert.deepEqual(botChanges(saved, '', draft({ localApps: [], datasets: [] })).patch, { scope: { localApps: [], datasets: [] } }, 'an emptied scope is sent: the Bot may reach nothing');
  assert.deepEqual(botChanges(bot(), '', draftFromBot(bot(), '')).patch, {}, 'none saved, none chosen');
});

test('only the four things of a dataset are sent, and a scope with the same entries twice is not the same as one without', () => {
  const saved = bot({ scope: { localApps: [], datasets: [ORDERS] } });
  const extra = { ...ORDERS, dataset: 'extra', label: 'left over from somewhere' } as typeof ORDERS;
  const { patch } = botChanges(saved, '', { ...draftFromBot(saved, ''), scope: { localApps: [], datasets: [ORDERS, extra] } });
  assert.deepEqual(patch, { scope: { localApps: [], datasets: [ORDERS, { dataset: 'extra', write: false, reportReview: false }] } });
  assert.ok(!sameScope({ localApps: [], datasets: [ORDERS, ORDERS] }, { localApps: [], datasets: [ORDERS, REFUNDS] }));
  assert.ok(!sameScope({ localApps: [], datasets: [ORDERS, REFUNDS] }, { localApps: [], datasets: [ORDERS, ORDERS] }));
  assert.ok(sameScope({ localApps: ['a'], datasets: [] }, { localApps: ['a'], datasets: [] }));
  assert.ok(!sameScope({ localApps: ['a'], datasets: [] }, { localApps: ['b'], datasets: [] }));
});

test('too many Local Apps or too many datasets is a problem; the most there may be is not', () => {
  const apps = (count: number) => Array.from({ length: count }, (_, n) => `app-${n}`);
  const datasets = (count: number) => Array.from({ length: count }, (_, n) => ({ dataset: `d${n}`, write: false, reportReview: false }));
  const draft = (scope: BotScopeUi): BotDraft => ({ ...emptyBotDraft(), name: 'Me', scope });
  assert.equal(BOT_SCOPE_MAX, 64);
  assert.deepEqual(botDraftProblems(draft({ localApps: apps(64), datasets: datasets(64) })), {});
  assert.deepEqual(botDraftProblems(draft({ localApps: apps(65), datasets: [] })), { scope: 'scope_too_many' });
  assert.deepEqual(botDraftProblems(draft({ localApps: [], datasets: datasets(65) })), { scope: 'scope_too_many' });
  assert.equal(problemText('scope_too_many'), 'At most 64 Local Apps and 64 datasets can be chosen.');
});

test('saving sends the scope with the revision the Bot was read at, and a scope that is too big is not sent', async () => {
  const updates: unknown[] = [];
  const api = {
    async update(botId: string, revision: number, patch: Record<string, unknown>) { updates.push([botId, revision, patch]); return bot({ revision: 4 }); },
    persona: { async set() { /* unused */ } },
  } as unknown as Pick<BotsApi, 'update' | 'persona'>;
  const saved = bot();
  const scope: BotScopeUi = { localApps: ['sales'], datasets: [ORDERS] };
  assert.equal((await saveBot(api, saved, '', { ...draftFromBot(saved, ''), scope })).ok, true);
  assert.deepEqual(updates, [['b1', 3, { scope }]]);
  const tooMany = { localApps: Array.from({ length: 65 }, (_, n) => `app-${n}`), datasets: [] };
  assert.equal((await saveBot(api, saved, '', { ...draftFromBot(saved, ''), scope: tooMany })).ok, false);
  assert.equal(updates.length, 1, 'nothing was sent');
});

// ---- The changes the page makes to the scope ----

test('an app is added once and taken away, and nothing else of the scope moves', () => {
  const scope: BotScopeUi = { localApps: ['sales'], datasets: [ORDERS] };
  assert.deepEqual(withApp(scope, 'notes', true), { localApps: ['sales', 'notes'], datasets: [ORDERS] });
  assert.equal(withApp(scope, 'sales', true), scope, 'already there: no change');
  assert.deepEqual(withApp(scope, 'sales', false), { localApps: [], datasets: [ORDERS] });
  assert.deepEqual(withApp(scope, 'other', false), scope);
  assert.deepEqual(scope, { localApps: ['sales'], datasets: [ORDERS] }, 'the scope it was given is not changed');
});

test('a dataset is given read-only, and taken away again', () => {
  const scope: BotScopeUi = { localApps: [], datasets: [REFUNDS] };
  const added = withDataset(scope, 'orders', true);
  assert.deepEqual(added.datasets, [REFUNDS, ORDERS], 'nothing is allowed beyond reading until the owner says so');
  assert.equal(withDataset(added, 'orders', true), added, 'already there: no change, and what was allowed in it is kept');
  assert.deepEqual(withDataset(added, 'refunds', false).datasets, [ORDERS]);
  assert.deepEqual(withDataset(added, 'nothing-there', false).datasets, added.datasets);
});

test('opening review cases is writing: allowing the one allows the other, and stopping the writing stops the cases', () => {
  const scope: BotScopeUi = { localApps: [], datasets: [ORDERS, REFUNDS] };
  const reviewing = withDatasetAccess(scope, 'orders', { reportReview: true });
  assert.deepEqual(reviewing.datasets[0], { ...ORDERS, write: true, reportReview: true });
  assert.deepEqual(reviewing.datasets[1], scope.datasets[1], 'the other dataset is as it was');
  const stopped = withDatasetAccess(reviewing, 'orders', { write: false });
  assert.deepEqual(stopped.datasets[0], ORDERS);
  const writing = withDatasetAccess(reviewing, 'orders', { reportReview: false });
  assert.deepEqual(writing.datasets[0], { ...ORDERS, write: true, reportReview: false }, 'cases can be stopped and the writing kept');
  assert.deepEqual(withDatasetAccess(scope, 'nothing-there', { write: true }), scope);
});

// ---- What the page shows ----

const ready = (overrides: Partial<BotScopeChoices> = {}): BotScopeChoices => ({
  apps: [{ id: 'sales', name: 'Sales Board' }, { id: 'notes', name: 'Notes' }],
  appsError: undefined,
  data: 'ready',
  datasets: [{ dataset: 'orders', access: 'edit' }, { dataset: 'refunds', access: 'read' }],
  ...overrides,
});

test('the installed apps are marked with the ones the Bot was given, and the given ones that are not installed are told apart from the ones that cannot be told', () => {
  const scope: BotScopeUi = { localApps: ['notes', 'ghost'], datasets: [] };
  const view = scopeView(ready(), scope);
  assert.deepEqual(view.apps, [{ id: 'sales', name: 'Sales Board', chosen: false }, { id: 'notes', name: 'Notes', chosen: true }]);
  assert.deepEqual(view.otherApps, [{ id: 'ghost', status: 'missing' }], 'it is not dropped: the owner removes it');
  const unknown = scopeView(ready({ apps: undefined, appsError: 'unavailable' }), scope);
  assert.deepEqual(unknown.apps, []);
  assert.deepEqual(unknown.otherApps, [{ id: 'notes', status: 'unverified' }, { id: 'ghost', status: 'unverified' }], 'with the list not read nothing is said to be missing');
});

test('the datasets are marked with the Bot\'s choices; what the Bot has that the owner lacks is gone', () => {
  const gone = { dataset: 'archived', write: true, reportReview: false };
  const view = scopeView(ready(), { localApps: [], datasets: [REFUNDS, gone] });
  assert.deepEqual(view.datasets, [
    { dataset: 'orders', access: 'edit', chosen: false, write: false, reportReview: false, gone: false },
    { dataset: 'refunds', access: 'read', chosen: true, write: true, reportReview: false, gone: false },
    { dataset: 'archived', access: undefined, chosen: true, write: true, reportReview: false, gone: true },
  ]);
});

test('dataset grants are indexed once and missing status waits for a complete catalog', () => {
  const catalog = Array.from({ length: 1000 }, (_, index) => ({ dataset: 'd' + index, access: 'edit' as const }));
  for (const data of ['ready', 'partial'] as const) {
    let reads = 0;
    const datasets = Array.from({ length: 64 }, (_, index) => ({
      get dataset() { reads++; return 'd' + (938 + index); }, write: index % 2 === 0, reportReview: index % 4 === 0,
    }));
    const rows = scopeView(ready({ data, datasets: catalog }), { localApps: [], datasets }).datasets;
    assert.ok(reads <= 3 * datasets.length, 'ID reads must not depend on the length of the catalog');
    assert.deepEqual(rows.map(row => row.dataset), Array.from({ length: 1002 }, (_, index) => 'd' + index));
    assert.equal(rows.filter(row => row.chosen).length, 64);
    assert.deepEqual(rows.slice(938, 940).map(row => [row.write, row.reportReview]), [[true, true], [false, false]]);
    assert.deepEqual(rows.slice(-2).map(row => [row.access, row.write, row.gone]), [[undefined, true, data === 'ready'], [undefined, false, data === 'ready']]);
  }
  const duplicates = scopeView(ready(), { localApps: [], datasets: [ORDERS, { ...ORDERS, write: true }] });
  assert.equal(duplicates.datasets[0]?.write, false, 'the first saved grant still wins');
});

test('while the datasets cannot be read, what the Bot has is shown as it is and none of it is gone', () => {
  for (const data of ['idle', 'loading', 'unavailable'] as const) {
    const unknown = scopeView(ready({ data, datasets: [] }), { localApps: [], datasets: [ORDERS] });
    assert.deepEqual(unknown.datasets, [{ dataset: 'orders', access: undefined, chosen: true, write: false, reportReview: false, gone: false }], data);
  }
});

// ---- Reading what the owner has ----

function fakeSources(overrides: Partial<{ apps: () => Promise<Array<{ id: string; name: string }>>; datasets: () => Promise<VisibleDataSet[]> }> = {}) {
  const sources: BotScopeSources = {
    localApps: overrides.apps ?? (async () => [{ id: 'sales', name: 'Sales Board' }]),
    data: { datasets: async () => ({
      items: overrides.datasets ? await overrides.datasets() : [{ dataset: 'orders', access: 'edit' }], complete: true,
    }) },
  };
  return { sources };
}

test('opening the tab reads the apps and the datasets', async () => {
  const { sources } = fakeSources();
  const controller = new BotScopeChoicesController(() => sources);
  assert.equal(controller.getSnapshot().data, 'idle');
  const loading = controller.load();
  assert.equal(controller.getSnapshot().data, 'loading');
  await loading;
  const state = controller.getSnapshot();
  assert.deepEqual(state.apps, [{ id: 'sales', name: 'Sales Board' }]);
  assert.equal(state.data, 'ready');
  assert.deepEqual(state.datasets, [{ dataset: 'orders', access: 'edit' }]);
});

test('datasets that cannot be read are unavailable and the apps do not depend on them', async () => {
  const failing = fakeSources({ datasets: async () => { throw new Error('no service'); } });
  const broken = new BotScopeChoicesController(() => failing.sources);
  await broken.load();
  assert.equal(broken.getSnapshot().data, 'unavailable');
  assert.deepEqual(broken.getSnapshot().datasets, []);
  assert.deepEqual(broken.getSnapshot().apps, [{ id: 'sales', name: 'Sales Board' }], 'the apps do not depend on it');
});

test('without an account there are no datasets to read, and apps that cannot be read are unknown, not none', async () => {
  const withoutAccount = new BotScopeChoicesController(() => ({ localApps: async () => [{ id: 'sales', name: 'Sales Board' }] }));
  await withoutAccount.load();
  assert.equal(withoutAccount.getSnapshot().data, 'unavailable');

  const noApps = new BotScopeChoicesController(() => ({ localApps: async () => { throw new Error('Error invoking remote method: host is down'); } }));
  await noApps.load();
  assert.equal(noApps.getSnapshot().apps, undefined);
  assert.ok(noApps.getSnapshot().appsError, 'it says it failed');
});

test('a read that is overtaken by a newer one does not overwrite it', async () => {
  let release!: (apps: Array<{ id: string; name: string }>) => void;
  const slow = new Promise<Array<{ id: string; name: string }>>((resolve) => { release = resolve; });
  let calls = 0;
  const controller = new BotScopeChoicesController(() => ({ localApps: () => (++calls === 1 ? slow : Promise.resolve([{ id: 'new', name: 'New' }])) }));
  const first = controller.load();
  await controller.load();
  release([{ id: 'old', name: 'Old' }]);
  await first;
  assert.deepEqual(controller.getSnapshot().apps, [{ id: 'new', name: 'New' }]);
});

test('the desktop sources are the Local App host and the datasets of the signed-in account', async () => {
  const calls: unknown[] = [];
  const host = {
    localApps: { list: async () => [{ id: 'sales', name: 'Sales Board', summary: 'x', revision: 2 }] },
    teams: {
      datasets: async (uid: string, request: { command: { after?: string } }) => {
        calls.push(['datasets', uid, request]);
        const dataset = (id: string, access: string) => ({ reference: { kind: 'dataset', dataset: id }, via: null, access, canShare: true });
        return request.command.after === undefined
          ? { resources: [dataset('ds_1', 'edit'), { reference: { kind: 'record', dataset: 'ds_1' }, access: 'pinned' }], cursor: 'next' }
          : { resources: [dataset('ds_2', 'live'), dataset('ds_1', 'live')], cursor: null };
      },
    },
  };
  const sources = desktopScopeSources(host as never, 'u1');
  assert.deepEqual(await sources.localApps(), [{ id: 'sales', name: 'Sales Board' }], 'an id and a name; nothing else leaves the page');
  assert.deepEqual(await sources.data!.datasets(), { items: [{ dataset: 'ds_1', access: 'edit' }, { dataset: 'ds_2', access: 'read' }], complete: true },
    'a person\'s own datasets are Dataset v2\'s, paged to the end');
  assert.deepEqual(calls, [
    ['datasets', 'u1', { protocol: 5, dataset: '', command: { action: 'discover', scope: { kind: 'mine' }, limit: 25 } }],
    ['datasets', 'u1', { protocol: 5, dataset: '', command: { action: 'discover', scope: { kind: 'mine' }, limit: 25, after: 'next' } }],
  ]);

  assert.equal(desktopScopeSources(host as never, undefined).data, undefined, 'no account, no data');
  assert.equal(desktopScopeSources({ localApps: host.localApps } as never, 'u1').data, undefined, 'no data service on this host');
  await assert.rejects(() => desktopScopeSources(undefined, 'u1').localApps(), /unavailable/);
});

test('Scope requests only the personal directory and owned dataset descriptions, falling back to IDs', async () => {
  const requests: string[] = [];
  const host = {
    localApps: { list: async () => [] },
    teams: {
      async datasets(uid: string, request: { dataset: string; command: { action: string; scope?: unknown } }) {
        assert.equal(uid, 'owner');
        const { dataset, command } = request;
        requests.push(command.action + '/' + dataset);
        if (command.action === 'discover') {
          assert.deepEqual(command.scope, { kind: 'mine' });
          return { cursor: null, resources: [
            { reference: { kind: 'dataset', dataset: 'orders' }, access: 'edit', via: null },
            { reference: { kind: 'dataset', dataset: 'refunds' }, access: 'live', mode: 'live', provider: { id: 'store', name: 'Store', plane: 'desktop' } },
            { reference: { kind: 'dataset', dataset: 'shared' }, access: 'edit', via: 'chat-grant' },
            { reference: { kind: 'report', dataset: 'fixed' }, access: 'pinned' },
          ] };
        }
        if (dataset === 'orders') return { reference: { kind: 'dataset', dataset }, schema: { title: 'Orders by week' } };
        throw new Error('title unavailable');
      },
    },
  };
  const controller = new BotScopeChoicesController(() => desktopScopeSources(host as never, 'owner'));
  await controller.load();
  assert.deepEqual(requests, ['discover/', 'describe/orders', 'describe/refunds']);
  const choices = controller.getSnapshot();
  assert.deepEqual(choices.datasets, [
    { dataset: 'orders', title: 'Orders by week', access: 'edit' },
    { dataset: 'refunds', provider: 'Store', access: 'read' },
  ]);
  const html = field({ localApps: [], datasets: [] }, choices);
  assert.match(html, /Orders by week/);
  assert.match(html, /refunds · Store/);
  assert.ok(!html.includes('chat-grant'));
  assert.deepEqual(withDataset({ localApps: [], datasets: [] }, 'orders', true).datasets, [ORDERS]);
});

test('malformed pages, broken cursors and partial reads never mean empty or deleted', async () => {
  for (const answer of [{}, { resources: [] }, { resources: null, cursor: null }, { resources: [{}], cursor: null },
    { resources: [{ reference: { kind: 'dataset' } }], cursor: null }, { resources: [], cursor: 'loop' }]) {
    const host = { localApps: { list: async () => [] }, teams: { datasets: async () => answer } };
    const controller = new BotScopeChoicesController(() => desktopScopeSources(host as never, 'owner'));
    await controller.load();
    const choices = controller.getSnapshot();
    assert.equal(choices.data, 'unavailable');
    const scope = { localApps: [], datasets: [ORDERS, REFUNDS] };
    const html = field(scope, choices);
    assert.ok(!html.includes('data-gone') && !html.includes('No personal datasets'));
    const flags = switches(html).filter(s => s.label.startsWith('May '));
    assert.deepEqual(flags.map(s => [s.on, s.disabled]), [[false, true], [false, true], [true, false], [false, true]],
      'unverified access can only be reduced');
  }
});

test('a later account cannot receive titles that resolved after the switch', async () => {
  let finish!: (title: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  let current: BotScopeSources = {
    localApps: async () => [],
    data: { datasets: async () => ({ items: [{ dataset: 'orders', access: 'read' }], complete: true }), title: async () => pending },
  };
  const controller = new BotScopeChoicesController(() => current);
  const before = controller.load();
  await Promise.resolve();
  assert.equal(controller.getSnapshot().data, 'ready');
  current = { localApps: async () => [] };
  await controller.load();
  finish('Private title');
  await before;
  assert.equal(controller.getSnapshot().data, 'unavailable');
  assert.deepEqual(controller.getSnapshot().datasets, []);
});

test('a capped directory keeps the known entries without marking a saved dataset on a later page as gone', async () => {
  let count = 0;
  const host = { localApps: { list: async () => [] }, teams: {
    async datasets(_uid: string, { command }: { command: { action: string } }) {
      if (command.action === 'describe') throw new Error('no title');
      return { resources: [{ reference: { kind: 'dataset', dataset: 'orders' }, access: 'edit' }], cursor: 'page' + ++count };
    },
  } };
  const controller = new BotScopeChoicesController(() => desktopScopeSources(host as never, 'owner'));
  await controller.load();
  const choices = controller.getSnapshot();
  assert.equal(choices.data, 'partial');
  const rows = scopeView(choices, { localApps: [], datasets: [REFUNDS] }).datasets;
  assert.deepEqual(rows.map(row => [row.dataset, row.chosen, row.gone, row.access]), [
    ['orders', false, false, 'edit'], ['refunds', true, false, undefined],
  ]);
});

// ---- The page ----

function field(scope: BotScopeUi, choices: BotScopeChoices, extra: { disabled?: boolean; problems?: Record<string, string> } = {}): string {
  const draft: BotDraft = { ...emptyBotDraft(), name: 'Scribe', scope };
  return render(React.createElement(BotScopeField, { draft, problems: (extra.problems ?? {}) as never, choices, disabled: extra.disabled, onChange: noop }));
}

/** Every switch of the markup, in order. */
function switches(html: string): Array<{ label: string; on: boolean; disabled: boolean }> {
  return [...html.matchAll(/<button type="button" role="switch" class="settings-toggle"( disabled="")? aria-checked="(true|false)" aria-label="([^"]*)"/g)]
    .map((match) => ({ label: match[3]!, on: match[2] === 'true', disabled: match[1] !== undefined }));
}

test('the Scope tab lists the installed apps with their first letter and a switch each, on for the ones the Bot was given', () => {
  const html = field({ localApps: ['notes'], datasets: [] }, ready());
  assert.match(html, /Set resource limits for this Bot\./);
  assert.match(html, /<legend class="bots-label">Local Apps<\/legend>/);
  assert.match(html, /<span class="bots-scope-avatar" aria-hidden="true">S<\/span><span class="bots-row-title">Sales Board<\/span>/);
  assert.match(html, /<span class="bots-scope-avatar" aria-hidden="true">N<\/span><span class="bots-row-title">Notes<\/span>/);
  assert.deepEqual(switches(html).filter((entry) => ['Sales Board', 'Notes'].includes(entry.label)).map((entry) => [entry.label, entry.on]), [['Sales Board', false], ['Notes', true]]);
});

test('an app the Bot was given that is not installed is greyed with a way to remove it, and is not a switch', () => {
  const html = field({ localApps: ['ghost-app'], datasets: [] }, ready());
  assert.match(html, /<li class="bots-row" data-gone=""><div class="bots-row-main"><span class="bots-row-title mono">ghost-app<\/span><span class="bots-row-text">Not installed on this computer\.<\/span><\/div>/);
  assert.match(html, /aria-label="Remove ghost-app"/);
  assert.ok(!switches(html).some((entry) => entry.label === 'ghost-app'));
});

test('while the apps cannot be told, the Bot\'s apps are shown as they are, not as missing, and the page says the list has not loaded', () => {
  const html = field({ localApps: ['sales'], datasets: [] }, ready({ apps: undefined }));
  assert.match(html, /The list of Local Apps has not loaded yet\./);
  assert.match(html, /<li class="bots-row"><div class="bots-row-main"><span class="bots-row-title mono">sales<\/span><span class="bots-row-text">Could not check whether it is installed\.<\/span>/);
  assert.ok(!html.includes('data-gone'), 'nothing is greyed on a guess');
  assert.match(field({ localApps: [], datasets: [] }, ready({ apps: [] })), /No Local Apps are installed on this computer\./);
});

test('the page says plainly that the Bot cannot reach the datasets by itself yet, and a dataset taken has what it may do beside it', () => {
  const html = field({ localApps: [], datasets: [{ ...ORDERS, write: true }] }, ready());
  assert.match(html, /<legend class="bots-label">Datasets<\/legend>/);
  assert.match(html, /Local chats have no direct access\. Routines need separate approval\. Team tasks require publishing and a chat grant\./);
  assert.deepEqual(switches(html).filter((entry) => !['Sales Board', 'Notes'].includes(entry.label)).map((entry) => [entry.label, entry.on, entry.disabled]), [
    ['May write: orders', true, false],
    ['May open review cases: orders', false, false],
    ['orders', true, false],
    ['refunds', false, false],
  ], 'only the dataset that was taken has the two things beside it');
});

test('what the owner can only read cannot be written to or opened for review through the Bot, unless it already is', () => {
  const html = field({ localApps: [], datasets: [{ ...REFUNDS, write: false }] }, ready());
  assert.match(html, /You can only read this dataset\./);
  const refunds = switches(html).filter((entry) => entry.label.endsWith(': refunds'));
  assert.deepEqual(refunds.map((entry) => [entry.label, entry.on, entry.disabled]), [['May write: refunds', false, true], ['May open review cases: refunds', false, true]]);
  const already = switches(field({ localApps: [], datasets: [{ ...REFUNDS, write: true, reportReview: true }] }, ready())).filter((entry) => entry.label.endsWith(': refunds'));
  assert.deepEqual(already.map((entry) => entry.disabled), [false, false], 'what is allowed already can be taken back');
});

test('a dataset the owner no longer has is greyed with a way to remove it', () => {
  const html = field({ localApps: [], datasets: [{ dataset: 'archived', write: false, reportReview: false }] }, ready());
  assert.match(html, /<li class="bots-row" data-gone=""><div class="bots-row-main"><span class="bots-row-title">archived<\/span><span class="bots-row-text">Not listed in this account.s personal datasets\. Saved settings kept\.<\/span>/);
  assert.match(html, /aria-label="Remove archived"/);
  assert.ok(!switches(html).some((entry) => entry.label.includes('archived')), 'what is gone has no switches');
});

test('the page says when the datasets are loading, cannot be read or are none, and does not call anything gone on those grounds', () => {
  const given = { localApps: [], datasets: [ORDERS] } as BotScopeUi;
  assert.match(field(given, ready({ data: 'loading', datasets: [] })), /Your datasets are loading\./);
  assert.match(field(given, ready({ data: 'idle', datasets: [] })), /Your datasets are loading\./);
  const unavailable = field(given, ready({ data: 'unavailable', datasets: [] }));
  assert.match(unavailable, /Your datasets could not be read\. What you chose for this Bot is shown as it is\./);
  assert.match(unavailable, /<span class="bots-row-title">orders<\/span><span class="bots-row-text">Could not check whether it still exists\.<\/span>/);
  assert.ok(!unavailable.includes('data-gone'));
  assert.deepEqual(switches(unavailable).filter((entry) => entry.label === 'orders').map((entry) => entry.on), [true], 'it can still be switched off');
  assert.match(field({ localApps: [], datasets: [] }, ready({ datasets: [] })), /No personal datasets to choose from in this account\./);
});

test('too many entries is said as an alert, and while the Bot is saving every control is off', () => {
  assert.match(field({ localApps: [], datasets: [] }, ready(), { problems: { scope: 'scope_too_many' } }), /<p class="bots-problem" role="alert">At most 64 Local Apps and 64 datasets can be chosen\.<\/p>/);
  const saving = field({ localApps: ['sales', 'ghost'], datasets: [ORDERS] }, ready(), { disabled: true });
  assert.equal(saving.match(/<fieldset class="bots-fields bots-scope-section" disabled="">/g)?.length, 2, 'the apps and the datasets');
  assert.ok(switches(saving).every((entry) => entry.disabled));
  assert.ok(!field({ localApps: [], datasets: [] }, ready()).includes('disabled=""'));
});

test('the page of an app or a dataset names the Bots that reach it, and says when there are none', () => {
  const bots: BotReachUi[] = [{ botId: 'a', name: 'Alpha' }, { botId: 'b', name: 'Beta' }];
  const app = render(React.createElement(BotReachView, { target: { kind: 'localApp', appId: 'sales' }, bots }));
  assert.match(app, /<h3 class="bots-reach-title">Bots that can use this app<\/h3><ul class="bots-reach-list"><li>Alpha<\/li><li>Beta<\/li><\/ul>/);
  const none = render(React.createElement(BotReachView, { target: { kind: 'dataset', dataset: 'orders' }, bots: [] }));
  assert.match(none, /<h3 class="bots-reach-title">Bots that can reach this dataset<\/h3><p class="bots-reach-none">No Bot has this in its scope\.<\/p>/);
});
