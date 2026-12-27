import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  activeSlashCommand,
  filterSlashCommands,
  moveSlashSelectionIndex,
  reconcileSlashSelectionIndex,
  renderDesktopSlashHelp,
  slashCommandText,
  slashMessagePlacement,
  slashMenuLabel,
  slashNavigationDirection,
} from '../src/renderer/bridge/slashCommands';
import { DESKTOP_UNAVAILABLE_BUILTIN_COMMANDS } from '../src/renderer/bridge/desktopCommands';
import { FUSION_AVAILABLE } from '../src/shared/fusionAvailability';
import { emptyDesktopState, reduceDesktopEvent } from '../src/renderer/bridge/desktopState';
import { seedDesktopFromCache, updateSharedDesktopCache } from '../src/renderer/bridge/bridgeRuntimeState';

const commands = [
  { name: 'model', description: 'Switch the active model', source: 'builtin' },
  { name: 'mcp', description: 'Inspect MCP servers', source: 'builtin' },
  { name: 'review-pr', description: 'Review the current pull request', source: 'project' },
  { name: 'commit', description: 'Create a git commit', source: 'plugin' },
];

test('old engine catalogs cannot surface a disabled Fusion command or agent', () => {
  const old = [...commands, { name: 'fusion', description: 'Fusion', source: 'builtin' }];
  for (const type of ['slash_command_catalog', 'commands_changed'] as const) {
    const state = reduceDesktopEvent(emptyDesktopState(), { type, commands: old });
    assert.deepEqual(state.slashCommands, FUSION_AVAILABLE ? old : commands);
    const cache = updateSharedDesktopCache(undefined, { type, commands: old })!;
    assert.deepEqual(cache.slashCommands, state.slashCommands);
    assert.deepEqual(seedDesktopFromCache(emptyDesktopState(), { ...cache, slashCommands: old }).slashCommands, state.slashCommands);
  }
  const agents = [{ name: 'fusion', description: 'Fusion', tools_allowed: [] }];
  assert.deepEqual(reduceDesktopEvent(emptyDesktopState(), { type: 'agents', agents }).agents, FUSION_AVAILABLE ? agents : []);
  assert.equal(renderDesktopSlashHelp(old).includes('/fusion'), FUSION_AVAILABLE);
  assert.equal(filterSlashCommands(old, 'fusion').length, Number(FUSION_AVAILABLE));
});

test('a stale Fusion task is hidden without losing ordinary tasks', () => {
  const task = { task_id: 'a', task_type: 'local_agent', status: { type: 'running' }, description: 'Existing task' } as const;
  const state = reduceDesktopEvent(emptyDesktopState(), { type: 'task_row', task });
  const next = reduceDesktopEvent(state, { type: 'task_row', task: { ...task, task_id: 'f', task_type: 'local_fusion' } });
  assert.deepEqual(Object.keys(next.tasks), FUSION_AVAILABLE ? ['a', 'f'] : ['a']);
  assert.deepEqual(Object.keys(state.tasks), ['a']);
});

test('slash completion opens only for a line-leading command token', () => {
  assert.deepEqual(activeSlashCommand('/', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(activeSlashCommand('  /mo', 5), { start: 2, end: 5, query: 'mo' });
  assert.deepEqual(activeSlashCommand('hello\n/mcp', 10), { start: 6, end: 10, query: 'mcp' });
  assert.equal(activeSlashCommand('hello /mo', 9), null);
  assert.equal(activeSlashCommand('/model opus', 11), null);
});

test('slash completion ranks names before descriptions and deduplicates catalog rows', () => {
  assert.deepEqual(filterSlashCommands(commands, 'm').map((command) => command.name), ['mcp', 'model', 'commit']);
  assert.deepEqual(filterSlashCommands(commands, 'pull').map((command) => command.name), ['review-pr']);
  assert.deepEqual(
    filterSlashCommands([...commands, { ...commands[0]!, source: 'project' }], '').map((command) => command.name),
    ['commit', 'mcp', 'model', 'review-pr'],
  );
});

test('slash command insertion always has one leading slash', () => {
  assert.equal(slashCommandText('model'), '/model');
  assert.equal(slashCommandText('/model'), '/model');
});

test('the unfiltered palette keeps the complete engine catalog', () => {
  const catalog = Array.from({ length: 75 }, (_, index) => ({
    name: `command-${String(index).padStart(2, '0')}`,
    description: `Command ${index}`,
    source: 'builtin',
  }));
  assert.equal(filterSlashCommands(catalog, '').length, catalog.length);
});

const dtoCommands = [
  { name: 'model', description: 'Switch the active model', source: 'builtin' },
  { name: 'usage', description: 'Show usage', source: 'builtin', aliases: ['cost', 'stats'] },
  { name: 'secret', description: 'Hidden helper', source: 'builtin', hidden: true },
  { name: 'compact', description: 'Compact the conversation', source: 'builtin', menu_description: 'Compact', argument_hint: '[instructions]' },
];

test('hidden commands stay out of the bare menu but resolve on an exact name', () => {
  assert.equal(filterSlashCommands(dtoCommands, '').some((c) => c.name === 'secret'), false);
  assert.equal(filterSlashCommands(dtoCommands, 'secret').some((c) => c.name === 'secret'), true);
  // A prefix is not an exact name — still hidden.
  assert.equal(filterSlashCommands(dtoCommands, 'sec').some((c) => c.name === 'secret'), false);
});

test('an alias matches its command', () => {
  assert.deepEqual(filterSlashCommands(dtoCommands, 'cost').map((c) => c.name), ['usage']);
});

test('an exact command wins over even a shorter alias owner in completion', () => {
  const catalog = [
    { name: 'a', source: 'plugin', description: '', aliases: ['review'] },
    { name: 'review', source: 'project', description: '', hidden: true },
  ];
  assert.deepEqual(filterSlashCommands(catalog, 'review').map((c) => c.name), ['review', 'a']);
});

test('the menu label prefers menu_description', () => {
  assert.equal(slashMenuLabel(dtoCommands[3]!), 'Compact');
  assert.equal(slashMenuLabel(dtoCommands[0]!), 'Switch the active model');
});

test('arrow navigation survives keyup reconciliation and clamps at both ends', () => {
  assert.equal(moveSlashSelectionIndex(0, 'next', 4), 1);
  assert.equal(reconcileSlashSelectionIndex(1, 'mod', 'mod', 4), 1);
  assert.equal(moveSlashSelectionIndex(1, 'previous', 4), 0);
  assert.equal(moveSlashSelectionIndex(0, 'previous', 4), 0);
  assert.equal(moveSlashSelectionIndex(3, 'next', 4), 3);
  assert.equal(reconcileSlashSelectionIndex(3, 'mod', 'model', 1), 0);
  assert.equal(slashNavigationDirection('ArrowDown'), 'next');
  assert.equal(slashNavigationDirection('Down'), 'next');
  assert.equal(slashNavigationDirection('ArrowUp'), 'previous');
  assert.equal(slashNavigationDirection('Up'), 'previous');
});

test('Desktop hides unsupported builtins without hiding a project command of the same name', () => {
  // The example has to be a name Desktop still has no implementation for.
  // `rename` used to stand here and graduated to DESKTOP_COMMANDS when Desktop
  // grew its own rename — which is what left this test asserting behavior the
  // product no longer wants. The guard fails loudly if the example goes stale.
  assert.ok('rewind' in DESKTOP_UNAVAILABLE_BUILTIN_COMMANDS, 'the example is still an unavailable builtin');
  const catalog = [
    { name: 'rewind', description: 'Unavailable builtin', source: 'builtin' },
    { name: 'rewind-project', description: 'Project rewind workflow', source: 'project' },
    { name: 'help', description: 'Show help', source: 'builtin' },
  ];
  assert.deepEqual(filterSlashCommands(catalog, '').map((command) => command.name), ['help', 'rewind-project']);
});

test('Desktop help is rendered from the same filtered live catalog as completion', () => {
  const help = renderDesktopSlashHelp([
    { name: 'help', description: 'Show help', source: 'builtin' },
    { name: 'tasks', description: 'Open tasks', source: 'builtin' },
    { name: 'tui', description: 'Terminal renderer', source: 'builtin' },
  ]);
  assert.match(help, /^Commands:/);
  assert.match(help, /\/help\s+Show help/);
  assert.match(help, /\/tasks\s+Open tasks/);
  assert.doesNotMatch(help, /\/tui/);
});

test('menu distinguishes task messages, utility results, and commands whose action determines placement', () => {
  const dto = (name: string, source = 'builtin') => ({ name, source, description: name });
  for (const name of ['compact', 'goal', 'fusion', 'init', 'security-review']) assert.equal(slashMessagePlacement(dto(name)), 'messages');
  for (const name of ['status', 'usage', 'cost', 'recap', 'model', 'help', 'permissions']) assert.equal(slashMessagePlacement(dto(name)), 'temporary');
  for (const name of ['plan', 'btw', 'unknown']) assert.equal(slashMessagePlacement(dto(name)), 'conditional');
  assert.equal(slashMessagePlacement(dto('status', 'plugin')), 'conditional');
});
