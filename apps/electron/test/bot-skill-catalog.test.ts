import assert from 'node:assert/strict';
import test from 'node:test';

import { collectBotSkills } from '../src/main/bots/skillCatalog.js';
import { BotSkillsController, customSkills, selectedSkills } from '../src/renderer/bridge/botSkills';
import type { BotSkillCatalog } from '../src/shared/bots.js';

const entry = (name: string, loaded: boolean | null) => ({
  id: `bundled/${name}`, name, loaded, description: name, source: 'bundled', chat: false, code: true,
});
const read = (...rows: unknown[]) => async () => JSON.stringify({ botSkills: rows });

test('colliding workspace skills retain stable individual switches in either session order', async () => {
  const first = { ...entry('notes', true), source: 'project', id: 'project/first/notes', workspace: 'A', description: 'First' };
  const second = { ...first, id: 'project/second/notes', workspace: 'B', description: 'Second', loaded: false };
  const collect = (reverse: boolean) => collectBotSkills(read(first, second), reverse
    ? [read(second), read(first)] : [read(first), read(second)]);
  const { entries } = await collect(false);
  assert.deepEqual(entries, (await collect(true)).entries);
  assert.deepEqual(entries.map(row => [row.workspace, row.description, row.loaded]), [['A', 'First', 1], ['B', 'Second', 0]]);
  const base = selectedSkills({ mode: 'code' }, entries);
  assert.deepEqual(customSkills(base, first.id), { mode: 'custom', enabled: [second.id] });
  assert.deepEqual(selectedSkills({ mode: 'custom', enabled: ['notes'] }, entries), base);
});

test('settings observe completion from their Bot only and unsubscribe when closed', async () => {
  let publish: ((id: string) => void) | undefined;
  let reads = 0;
  const controller = new BotSkillsController({
    create: async (_, { name, description }) => ({ name, description }),
    list: async () => [], listImportable: async () => [], delete: async () => {}, importFromUser: async (_, name) => ({ name }),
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

test('only explicitly chosen account prompts and no manual commands are selected by the editor', async () => {
  const ordinary = { ...entry('daily', false), loaded: 0, chat: true };
  const account = { ...ordinary, id: 'account/a/lingxi-skills:daily', name: 'lingxi-skills:daily', source: 'account' };
  const manual = { ...ordinary, id: 'bundled/debug', name: 'debug', manualOnly: true };
  const rows = [ordinary, account, manual];
  assert.deepEqual([...selectedSkills({ mode: 'custom', enabled: [manual.id, 'debug', 'offline'] }, rows)], ['offline']);
  for (const mode of ['chat', 'code'] as const) {
    const selected = selectedSkills({ mode }, rows);
    assert.deepEqual([...selected], [ordinary.id]);
    assert.deepEqual(customSkills(selected, account.id), { mode: 'custom', enabled: [account.id, ordinary.id] });
  }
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
    list: async () => [{ name: 'file' }], listImportable: async () => [], delete: async () => {},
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
