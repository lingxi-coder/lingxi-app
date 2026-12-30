import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';

import { collectBotSkills } from '../src/main/bots/skillCatalog.js';
import { BotSkillsController, customSkills, selectedSkills } from '../src/renderer/bridge/botSkills';
import { parseSkillProfile } from '../src/main/bots/store.js';
import { skillProfileTooLarge } from '../src/shared/bots.js';
import { createHash } from 'node:crypto';
import type { BotSkillCatalog } from '../src/shared/bots.js';

const entry = (name: string, loaded: boolean | null) => ({
  id: `bundled/${name}`, name, loaded, description: name, source: 'bundled', chat: false, code: true,
});
const projectId = (index: number, name: string) => `project/${index.toString(16).padStart(24, '0')}/${name}`;
const read = (...rows: unknown[]) => async () => JSON.stringify({ botSkills: rows });

test('nested rows with matching package paths retain their distinct bound workspace labels', async () => {
  const folders = ['Alpha', 'Beta'].map(label => ({ path: '/repo/' + label, label }));
  const rows = folders.map(({ path }, i) => read({
    ...entry('daily', true), id: projectId(i, 'daily'), source: 'project', workspace: 'web',
    workspaceRootKey: createHash('sha256').update(path).digest('hex').slice(0, 24),
    workspaceRelative: 'packages/web',
  }));
  const result = await collectBotSkills(read(), rows, folders);
  assert.deepEqual(result.entries.map(s => s.workspace).sort(), ['Alpha · packages/web', 'Beta · packages/web']);
});

test('same-name workspace switches preserve only exact file grants across offline edits', async () => {
  const first = { ...entry('notes', true), source: 'project', id: projectId(1, 'notes'), workspace: 'A', description: 'First' };
  const second = { ...first, id: projectId(2, 'notes'), workspace: 'B', description: 'Second', loaded: false };
  const collect = (reverse: boolean) => collectBotSkills(read(first, second), reverse
    ? [read(second), read(first)] : [read(first), read(second)]);
  const { entries } = await collect(false);
  assert.deepEqual(entries, (await collect(true)).entries);
  assert.deepEqual(entries.map(row => [row.workspace, row.description, row.loaded]), [['A', 'First', 1], ['B', 'Second', 0]]);
  const base = selectedSkills({ mode: 'code' }, entries);
  assert.deepEqual(customSkills(base, first.id), { mode: 'custom', enabled: [second.id] });
  const partial = selectedSkills({ mode: 'custom', enabled: [second.id] }, [entries[0]!]);
  const changed = customSkills(partial, 'bundled/simplify');
  assert.deepEqual(selectedSkills(changed, entries), new Set([second.id, 'bundled/simplify']));
  for (const id of ['project/notes', 'notes', 'project/first/notes', projectId(1, 'packages/web:notes'),
    'account/lingxi-skills:notes', 'unknown/notes']) {
    const profile = { mode: 'custom' as const, enabled: [id] };
    assert.throws(() => parseSkillProfile(profile), /invalid skill profile/);
    assert.deepEqual(selectedSkills(profile, entries), new Set());
  }
});

test('custom Bot grants never transfer between a plugin skill and a same-name command', async () => {
  const name = 'demo:report';
  const skill = 'plugin-skill/' + name;
  const command = 'plugin-command/' + name;
  const { entries } = await collectBotSkills(read({ ...entry(name, false), source: 'plugin', id: skill }), []);
  assert.equal(entries[0]?.id, skill);
  const untyped = { mode: 'custom' as const, enabled: ['plugin/' + name] };
  assert.throws(() => parseSkillProfile(untyped), /invalid skill profile/);
  assert.deepEqual(selectedSkills(untyped, entries), new Set());
  const profile = parseSkillProfile({ mode: 'custom', enabled: [command] });
  const selected = selectedSkills(profile, entries);
  assert.deepEqual(selected, new Set([command]));
  const edited = parseSkillProfile(customSkills(selected, skill));
  assert.deepEqual(selectedSkills(edited, entries), new Set([command, skill]));
});

test('settings observe completion from their Bot only and unsubscribe when closed', async () => {
  let publish: ((id: string) => void) | undefined;
  let reads = 0;
  const controller = new BotSkillsController({
    create: async (_, { name, description }) => ({ name, description }),
    list: async () => [], inventory: async () => ({ skills: [], pluginsUnavailable: false }), delete: async () => {}, importFromUser: async (_, name) => ({ name }),
    catalog: async () => ({ sessions: ++reads, entries: [], incomplete: false }),
    onChanged: next => { publish = next; return () => { publish = undefined; }; },
  }, 'one');
  const unsubscribe = controller.watch();
  publish!('two');
  assert.equal(reads, 0);
  publish!('one');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(controller.getSnapshot().catalog?.sessions, 1);
  unsubscribe!();
  assert.equal(publish, undefined);
});

test('template edits keep unavailable selections and exclude account and manual prompts until explicitly chosen', () => {
  const ordinary = { ...entry('daily', false), id: 'user/daily', source: 'user', loaded: 0, chat: true };
  const codeOnly = { ...entry('local-app', true), loaded: 1 };
  const account = { ...ordinary, id: 'account/a/lingxi-skills:daily', name: 'lingxi-skills:daily', source: 'account' };
  const manual = { ...ordinary, id: 'bundled/debug', name: 'debug', manualOnly: true };
  const rows = [ordinary, codeOnly, account, manual];
  const chat = selectedSkills({ mode: 'chat' }, rows);
  const code = selectedSkills({ mode: 'code' }, rows);
  assert.deepEqual(chat, new Set([ordinary.id]));
  assert.deepEqual(code, new Set([ordinary.id, codeOnly.id]));
  assert.deepEqual(customSkills(chat, codeOnly.id), { mode: 'custom', enabled: [codeOnly.id, ordinary.id] });
  assert.deepEqual(customSkills(chat, account.id), { mode: 'custom', enabled: [account.id, ordinary.id] });
  assert.deepEqual(customSkills(chat, ordinary.id), { mode: 'custom', enabled: [] });
  const saved = selectedSkills({ mode: 'custom', enabled: [manual.id, ordinary.id, 'user/offline'] }, rows);
  assert.deepEqual(customSkills(saved, ordinary.id), { mode: 'custom', enabled: ['user/offline'] });
});

test('live skill status counts each responding session once, including runtime-only and disabled entries', async () => {
  const catalog = await collectBotSkills(
    read(entry('simplify', null), entry('media', null)),
    [read(entry('simplify', true), entry('simplify', true), entry('plugin:extra', true)), read(entry('simplify', false), entry('plugin:extra', true))],
  );
  assert.deepEqual(catalog, {
    sessions: 2, incomplete: false,
    entries: [entry('media', null), entry('plugin:extra', null), entry('simplify', null)].map((skill, index) =>
      ({ ...skill, loaded: [0, 2, 1][index] })),
  });
});

test('availability does not imply live loading and failed registries are not counted as unloaded', async () => {
  const missing = async () => { throw new Error('offline'); };
  const catalog = await collectBotSkills(read(entry('simplify', true)), [missing, read(entry('malformed', null))]);
  assert.equal(catalog.incomplete, true);
  assert.equal(catalog.sessions, 0);
  assert.equal(catalog.entries[0]?.loaded, 0);
  const liveOnly = await collectBotSkills(missing, [read(entry('extra', true))]);
  assert.equal(liveOnly.incomplete, true);
  assert.equal(liveOnly.entries[0]?.loaded, 1);
  await assert.rejects(collectBotSkills(missing, [missing]), /offline/);
});

test('a stale catalog cannot overwrite refresh and a failed catalog leaves the Bot files manageable', async () => {
  const old = Promise.withResolvers<BotSkillCatalog>();
  let counter = 0;
  const controller = new BotSkillsController({
    create: async (_, { name, description }) => ({ name, description }),
    list: async () => [{ name: 'file' }], inventory: async () => ({ skills: [], pluginsUnavailable: false }), delete: async () => {},
    importFromUser: async (_, name) => ({ name }),
    catalog: async () => {
      if (++counter === 1) return old.promise;
      if (counter === 2) return collectBotSkills(read(entry('new', null)), []);
      throw new Error('catalog unavailable');
    },
  }, 'owner');
  const first = controller.load();
  await controller.load();
  old.resolve(await collectBotSkills(read(entry('old', null)), []));
  await first;
  assert.equal(controller.getSnapshot().catalog?.entries[0]?.name, 'new');
  await controller.load();
  assert.equal(controller.getSnapshot().catalogError, 'catalog unavailable');
  assert.deepEqual(controller.getSnapshot().skills, [{ name: 'file' }]);
});

test('skill profile byte limits agree in renderer and host, including multibyte IDs', () => {
  const profile = (count: number) => ({ mode: 'custom' as const,
    enabled: Array.from({ length: count }, (_, i) => projectId(i, '测'.repeat(240))) });
  assert.equal(skillProfileTooLarge(profile(1300)), false);
  assert.doesNotThrow(() => parseSkillProfile(profile(1300)));
  assert.equal(skillProfileTooLarge(profile(1600)), true);
  assert.throws(() => parseSkillProfile(profile(1600)), /1 MiB/);
});

test('same workspace basenames use short disambiguating suffixes until labeled', async () => {
  const workspaces = ['one', 'two'].map(prefix => ({ path: '/tmp/test/' + prefix + '/repo' }));
  const preview = read(...workspaces.map(({ path }, index) => ({
    ...entry('notes', null), source: 'project', id: projectId(index, 'notes'), workspace: 'repo',
    workspaceKey: createHash('sha256').update(path).digest('hex').slice(0, 24),
  })));
  const result = await collectBotSkills(preview, [], workspaces);
  assert.deepEqual(result.entries.map(row => row.workspace), ['one/repo', 'two/repo']);
  assert.ok(!JSON.stringify(result).includes('/tmp/test'));
});

test('opening settings waits for a superseding session refresh and shares plugin discovery', async () => {
  const next = Promise.withResolvers<BotSkillCatalog>();
  let publish: ((id: string) => void) | undefined;
  let reads = 0;
  let discoveries = 0;
  const panel = new BotSkillsController({
    create: async (_, { name }) => ({ name }), delete: async () => {}, list: async () => [],
    inventory: async () => { discoveries++; return { skills: [{ name: 'daily' }], pluginsUnavailable: false }; },
    importFromUser: async (_, name) => ({ name }),
    catalog: async () => ++reads === 1 ? { sessions: 0, incomplete: false, entries: [] } : next.promise,
    onChanged: callback => { publish = callback; return () => { publish = undefined; }; },
  }, 'owner');
  const stop = panel.watch();
  let completed = false;
  const first = panel.load().then(() => { completed = true; });
  publish!('owner');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  next.resolve({ sessions: 1, incomplete: false, entries: [] });
  await first;
  assert.equal(panel.getSnapshot().catalog?.sessions, 1);
  assert.deepEqual(panel.getSnapshot().available, [{ name: 'daily' }]);
  assert.equal(discoveries, 1);
  stop?.();
});

test('counts registry, listing and name-only separately and keeps host policy visible', async () => {
  const base = entry('notes', true);
  const result = await collectBotSkills(async () => JSON.stringify({ botSkills: [], managedOnly: true }),
    [read({ ...base, listed: false }), read({ ...base, listed: true, nameOnly: true })]);
  assert.equal(result.managedOnly, true);
  const item = result.entries[0]!;
  assert.deepEqual([item.loaded, item.listed, item.nameOnly], [2, 1, 1]);
});

test('Bot-owned names and plugin identity remain distinct across draft and account refresh', async () => {
  let notify: ((id: string | null) => void) | undefined;
  let scans = 0, fileReads = 0;
  const reads: boolean[] = [];
  const plugin = { name: 'demo-weekly', originalName: 'demo:weekly', origin: 'plugin' as const, importKey: 'desktop:' + '1'.repeat(64) };
  const panel = new BotSkillsController({
    list: async () => { fileReads++; return [{ name: 'demo-weekly' }]; },
    inventory: async () => { scans++; return { skills: [plugin], pluginsUnavailable: false }; },
    catalog: async (_, folders, accountOnly) => {
      assert.equal(folders?.[0]?.path, '/new');
      reads.push(!!accountOnly);
      return { entries: [], sessions: 0, incomplete: false };
    },
    onChanged: callback => { notify = callback; return () => { notify = undefined; }; },
    create: async (_, { name }) => ({ name }), delete: async () => {}, importFromUser: async (_, name) => ({ name }),
  }, 'bot');
  panel.setDraftFolders([{ path: '/new', mode: 'read' }]);
  const stop = panel.watch();
  await panel.load();
  notify!(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [false, true]);
  assert.deepEqual([scans, fileReads], [1, 1]);
  assert.deepEqual(panel.getSnapshot().available, [{ ...plugin, name: 'my-demo-weekly' }]);
  stop?.();
});

test('missing live listing stays unknown even when another session has a complete snapshot', async () => {
  const valid = { ...entry('notes', true), listed: true };
  const unavailable = async () => JSON.stringify({ incomplete: true, botSkills: [{ ...entry('notes', true), listingUnknown: true }] });
  const partial = await collectBotSkills(read(valid), [read(valid), unavailable]);
  assert.equal(partial.incomplete, true);
  assert.equal(partial.entries[0]?.listingUnknown, true);
  assert.equal(partial.entries[0]?.listed, 1);
  assert.equal(partial.entries[0]?.loaded, 2);
  const unknown = await collectBotSkills(read(valid), [unavailable]);
  assert.equal(unknown.entries[0]?.listed, undefined);
  const absent = await collectBotSkills(read(valid), [read({ ...valid, listed: false })]);
  assert.equal(absent.entries[0]?.listed, 0);
  assert.equal(absent.entries[0]?.listingUnknown, undefined);
});

test('ancestor projects with identical names still have distinct short labels', async () => {
  const roots = ['alpha', 'beta'].map(name => join('/tmp', name, 'repo'));
  const preview = read(...roots.map((root, index) => ({
    ...entry('notes', null), source: 'project', id: projectId(index, 'notes'), workspace: 'repo',
    workspaceKey: createHash('sha256').update(root).digest('hex').slice(0, 24),
  })));
  const result = await collectBotSkills(preview, [], roots.map(root => ({ path: join(root, 'app') })));
  assert.deepEqual(result.entries.map(row => row.workspace), ['alpha/repo', 'beta/repo']);
  assert.ok(!JSON.stringify(result).includes('tmp'));
});

test('display qualification never transfers a custom grant to a different ID', async () => {
  const id = projectId(1, 'daily');
  const qualifiedId = projectId(1, 'web:daily');
  const plain = read({ ...entry('daily', true), source: 'project', id });
  const qualified = read({ ...entry('web:daily', true), source: 'project', id,
    previousId: qualifiedId, legacyPathId: projectId(1, 'packages/web:daily') });
  for (const order of [[plain, qualified], [qualified, plain]]) {
    const result = await collectBotSkills(read(), order);
    assert.equal(result.entries[0]?.name, 'web:daily');
    assert.ok(!JSON.stringify(result).includes(qualifiedId));
    assert.ok(!JSON.stringify(result).includes('packages/web'));
    assert.deepEqual([...selectedSkills({ mode: 'custom', enabled: [qualifiedId] }, result.entries)], [qualifiedId]);
  }
});

test('account notifications share the in-flight file list after a Bot import', async () => {
  const imported = { name: 'daily', importKey: 'daily' };
  const next = Promise.withResolvers<typeof imported[]>();
  let calls = 0;
  const controller = new BotSkillsController({
    create: async (_, { name }) => ({ name }), delete: async () => {}, importFromUser: async () => imported,
    inventory: async () => ({ skills: [imported], pluginsUnavailable: false }), list: async () => ++calls === 1 ? [] : next.promise,
    catalog: async () => ({ entries: [], sessions: 0, incomplete: false }),
  }, 'bot');
  await controller.load();
  const first = controller.load(true);
  const second = controller.load(true, true);
  next.resolve([imported]);
  await Promise.all([first, second]);
  assert.deepEqual(controller.getSnapshot().skills, [imported]);
  assert.deepEqual(controller.getSnapshot().available, []);
  assert.equal(calls, 2);
});

test('the preview owns invocation metadata when live sessions disagree', async () => {
  const current = { ...entry('report', true), manualOnly: false, description: 'current' };
  const stale = { ...entry('report', false), manualOnly: true, description: 'stale' };
  for (const live of [[read(current), read(stale)], [read(stale), read(current)]]) {
    const { entries } = await collectBotSkills(read(current), live);
    assert.equal(entries[0]?.description, 'current');
    assert.equal(entries[0]?.loaded, 1);
    assert.ok(!entries[0]?.manualOnly);
  }
});

test('an open chooser no longer offers a skill imported in a sibling editor', async () => {
  const item = { name: 'weekly', importKey: 'weekly' };
  let files: typeof item[] = [];
  const controller = new BotSkillsController({
    create: async () => item, delete: async () => {}, importFromUser: async () => item,
    inventory: async () => ({ skills: [item], pluginsUnavailable: false }), list: async () => files,
    catalog: async () => ({ entries: [], sessions: 0, incomplete: false }),
  }, 'bot');
  await controller.load();
  await controller.openImport();
  assert.equal(controller.getSnapshot().importing?.candidates?.length, 1);
  files = [item];
  await controller.load(true);
  assert.deepEqual(controller.getSnapshot().importing?.candidates, []);
});
