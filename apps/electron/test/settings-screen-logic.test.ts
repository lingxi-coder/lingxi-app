import { FUSION_AVAILABLE } from '../src/shared/fusionAvailability.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  groupedNav,
  layerDisabled,
  parseSettingsSnapshot,
  resolveInitialPage,
} from '../src/renderer/components/settings/SettingsScreen';
import { projectDirFromSnapshot } from '../src/renderer/components/settings/useEngineSettings';
import { createProjectSettings } from '../src/renderer/components/settings/projectSettingsBridge';
import type { SettingsSnapshotEvent } from '../src/renderer/bridge/bridgeTypes.js';

test('a project shares concurrent MCP reads only until a write or completion', async () => {
  const actions: string[] = [];
  const store = createProjectSettings('/project', async (path, command) => {
    assert.equal(path, '/project');
    if (command.type !== 'mcp_admin') throw new Error('Unexpected project read');
    actions.push(command.command.action);
    return [{ type: 'mcp_configuration_snapshot', snapshot_json: JSON.stringify({ version: actions.length }) }];
  });
  const read = () => store.actions.mcpAdmin({ action: 'get_snapshot' });
  const first = read();
  const duplicate = read();
  const write = store.actions.mcpAdmin({ action: 'save_server', operation_id: 1 });
  const afterWrite = read();
  await Promise.all([first, duplicate, write, afterWrite]);
  assert.deepEqual(actions, ['get_snapshot', 'save_server', 'get_snapshot']);
  assert.equal(store.getSnapshot().mcpConfigurationSnapshotEvent?.snapshot_json, '{"version":3}');
  await read();
  assert.equal(actions.length, 4);
});

test('a failed project MCP read can be retried without discarding the last valid snapshot', async () => {
  let attempts = 0;
  const store = createProjectSettings('/project', async () => {
    attempts++;
    return attempts === 2 ? [] : [{ type: 'mcp_configuration_snapshot', snapshot_json: '{"scopes":[]}' }];
  });
  await store.actions.refreshMcpServers();
  const loaded = store.getSnapshot();
  await assert.rejects(store.actions.refreshMcpServers());
  assert.equal(store.getSnapshot(), loaded);
  await store.actions.refreshMcpServers();
  assert.equal(attempts, 3);
});

test('resolveInitialPage opens the provider-credentials deep link when a provider id is given', () => {
  assert.equal(resolveInitialPage(undefined, 'anthropic'), 'provider-credentials');
});

test('resolveInitialPage falls back to the first nav page with no deep link', () => {
  assert.equal(resolveInitialPage(undefined), 'general');
});

test('layerDisabled: user is always editable, project and local need an open project', () => {
  assert.equal(layerDisabled('user', false), false);
  assert.equal(layerDisabled('user', true), false);
  assert.equal(layerDisabled('project', false), true);
  assert.equal(layerDisabled('project', true), false);
  assert.equal(layerDisabled('local', false), true);
  assert.equal(layerDisabled('local', true), false);
});

test('groupedNav lists every group in a fixed order with no query', () => {
  const sections = groupedNav('');
  assert.deepEqual(sections.map((s) => s.group), ['个人', '模型与服务', '编码', '高级']);
  const allIds = sections.flatMap((s) => s.pages.map((p) => p.id));
  assert.equal(allIds.includes('fusion'), FUSION_AVAILABLE);
  assert.equal(new Set(allIds).size, allIds.length);
  assert.equal(allIds.length, FUSION_AVAILABLE ? 22 : 21);
});

test('groupedNav filters to matching pages and drops empty groups', () => {
  const sections = groupedNav('mcp');
  const allIds = sections.flatMap((s) => s.pages.map((p) => p.id));
  assert.deepEqual(allIds, ['mcp']);
});

test('groupedNav with a query matching nothing returns no sections', () => {
  assert.deepEqual(groupedNav('this matches absolutely nothing'), []);
});

function rawSnapshot(overrides: Partial<SettingsSnapshotEvent> = {}): SettingsSnapshotEvent {
  return {
    type: 'settings_snapshot',
    effective_json: JSON.stringify({ model: 'opus' }),
    provenance_json: JSON.stringify({ model: 'user' }),
    ...overrides,
  } as SettingsSnapshotEvent;
}

test('parseSettingsSnapshot is null-safe: no event means no snapshot and no error', () => {
  assert.deepEqual(parseSettingsSnapshot(null), { snapshot: null, error: null });
  assert.deepEqual(parseSettingsSnapshot(undefined), { snapshot: null, error: null });
});

test('parseSettingsSnapshot leaves active settings unknown when active_json is absent', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot());
  assert.equal(error, null);
  assert.deepEqual(snapshot, {
    effective: { model: 'opus' },
    active: undefined,
    provenance: { model: 'user' },
    files: [],
    locked: [],
    layers: {},
    mergedKeys: [],
  });
});

// Fix round 1: `layers_json` is additive (§0.10), same as the other three —
// a producer that predates it must decode to an empty `layers` map, not
// `undefined` (which would make every `providersFromLayer`/`routingFromLayer`
// call in `CustomProviders` throw instead of honestly reporting "this layer
// has nothing").
test('parseSettingsSnapshot defaults a missing layers_json to an empty map, not undefined', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot());
  assert.equal(error, null);
  assert.deepEqual(snapshot?.layers, {});
});

test('parseSettingsSnapshot decodes layers_json into a per-layer map when present', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot({
    layers_json: JSON.stringify({
      user: { model: 'opus' },
      local: { providers: { mine: { type: 'openai', models: [{ id: 'm' }] } } },
    }),
  }));
  assert.equal(error, null);
  assert.deepEqual(snapshot?.layers, {
    user: { model: 'opus' },
    local: { providers: { mine: { type: 'openai', models: [{ id: 'm' }] } } },
  });
});

test('parseSettingsSnapshot preserves engine active settings separately from effective settings', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot({
    effective_json: JSON.stringify({ model: 'opus', providerRegion: 'china_mainland' }),
    active_json: JSON.stringify({ model: 'sonnet', providerRegion: 'international' }),
  }));
  assert.equal(error, null);
  assert.deepEqual(snapshot?.effective, { model: 'opus', providerRegion: 'china_mainland' });
  assert.deepEqual(snapshot?.active, { model: 'sonnet', providerRegion: 'international' });
});

test('parseSettingsSnapshot decodes the optional fields when present', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot({
    files_json: JSON.stringify([{ layer: 'user', path: '/x', exists: true, parsed: true }]),
    active_json: JSON.stringify({ model: 'sonnet' }),
    locked: ['model'],
    layers_json: JSON.stringify({ user: { model: 'opus' } }),
    merged_keys: ['hooks'],
  }));
  assert.equal(error, null);
  assert.deepEqual(snapshot, {
    effective: { model: 'opus' },
    active: { model: 'sonnet' },
    provenance: { model: 'user' },
    files: [{ layer: 'user', path: '/x', exists: true, parsed: true }],
    locked: ['model'],
    layers: { user: { model: 'opus' } },
    mergedKeys: ['hooks'],
  });
});

// Task 17b: `merged_keys` is additive (§0.10) like the other optional
// fields. An absent one must decode to `[]` — "we don't know of any merged
// key" — and NOT to undefined, which would make `rowState`'s
// `mergedKeys.includes` throw on every row a producer that predates the
// field feeds it.
test('parseSettingsSnapshot defaults a missing merged_keys to an empty list, not undefined', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot());
  assert.equal(error, null);
  assert.deepEqual(snapshot?.mergedKeys, []);
});

test('parseSettingsSnapshot surfaces malformed JSON as an error, not a throw', () => {
  assert.doesNotThrow(() => parseSettingsSnapshot(rawSnapshot({ effective_json: '{not json' })));
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot({ effective_json: '{not json' }));
  assert.equal(snapshot, null);
  assert.ok(error && error.length > 0, 'a malformed payload must produce a non-empty error message');
});

test('parseSettingsSnapshot surfaces a malformed optional field as an error too', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot({ files_json: '[not json' }));
  assert.equal(snapshot, null);
  assert.ok(error);
});

test('parseSettingsSnapshot reports malformed active_json instead of losing activation state', () => {
  const { snapshot, error } = parseSettingsSnapshot(rawSnapshot({ active_json: '{not json' }));
  assert.equal(snapshot, null);
  assert.ok(error);
});

// `projectDirFromSnapshot` 的判据落在 `files_json` 上，而不是渲染端的当前项目
// 状态：引擎的 `project_dir` 在 bridge-server 启动时由 `--cwd` 定死，界面的
// 「当前项目」可以已经指向别处（切换项目只改元数据，不重开引擎）。下面第一个
// 测试就是这条的种雷 —— 快照里的项目和 bootstrap 里的项目故意不同名。
test('projectDirFromSnapshot reads the project layer path the ENGINE reported', () => {
  const { snapshot } = parseSettingsSnapshot(rawSnapshot({
    files_json: JSON.stringify([
      { layer: 'user', path: '/Users/me/.lingxi/settings.json', exists: true, parsed: true },
      { layer: 'project', path: '/Users/me/work/engine-answer/.lingxi/settings.json', exists: true, parsed: true },
      { layer: 'local', path: '/Users/me/work/engine-answer/.lingxi/settings.local.json', exists: false, parsed: true },
    ]),
  }));
  assert.equal(projectDirFromSnapshot(snapshot), '/Users/me/work/engine-answer');
});

test('projectDirFromSnapshot returns null when no project layer was reported', () => {
  const { snapshot } = parseSettingsSnapshot(rawSnapshot({
    files_json: JSON.stringify([
      { layer: 'user', path: '/Users/me/.lingxi/settings.json', exists: true, parsed: true },
    ]),
  }));
  assert.equal(projectDirFromSnapshot(snapshot), null);
});

test('projectDirFromSnapshot returns null rather than guessing when the suffix does not match', () => {
  for (const path of [
    '/Users/me/work/proj/settings.json',
    '/Users/me/work/proj/.claude/settings.json',
    '/Users/me/work/proj/.lingxi/settings.local.json',
    'settings.json',
  ]) {
    const { snapshot } = parseSettingsSnapshot(rawSnapshot({
      files_json: JSON.stringify([{ layer: 'project', path, exists: true, parsed: true }]),
    }));
    assert.equal(projectDirFromSnapshot(snapshot), null, `must not guess a project from ${path}`);
  }
});

test('projectDirFromSnapshot is null-safe and handles Windows separators', () => {
  assert.equal(projectDirFromSnapshot(null), null);
  const { snapshot } = parseSettingsSnapshot(rawSnapshot({
    files_json: JSON.stringify([
      { layer: 'project', path: 'C:\\Users\\me\\proj\\.lingxi\\settings.json', exists: true, parsed: true },
    ]),
  }));
  assert.equal(projectDirFromSnapshot(snapshot), 'C:\\Users\\me\\proj');
});
