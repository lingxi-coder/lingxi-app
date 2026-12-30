import { assertPrivateMode } from './private-file-permissions.js';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BOT_PERMISSION_TIMEOUT_SECS,
  DiagnosticBuffer,
  MAX_DIAGNOSTICS,
  MAX_PINNED_SESSIONS,
  MAX_PROJECTS,
  REMOTE_PERMISSION_TIMEOUT_SECS,
  buildBridgeArguments,
  buildBridgeEnvironment,
  buildCredentialEnvelope,
  canonicalWorkspace,
  defaultSettings,
  diagnosticEvent,
  parseSettings,
  publicSettings,
  resolveModBunExecutable,
  sanitizeDiagnostic,
  setWorkspaceTrust,
  withActiveProject,
  withAddedProject,
  withoutProject,
  withSessionPinned,
  workspaceFingerprint,
  workspaceTrust,
  type VoicePreferences,
} from '../src/main/host-utils';
import { defaultVoicePreferences } from '../src/shared/voicePreferences';
import { SettingsStore } from '../src/main/settings';

const temporaryDirectories: string[] = [];
function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'lingxi-electron-test-'));
  temporaryDirectories.push(path);
  return path;
}
afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

test('settings parser fails closed and reads only the current project fields', () => {
  assert.deepEqual(parseSettings({ version: 999, lastWorkspace: '/unsafe' }), defaultSettings());
  const parsed = parseSettings({
    version: 1,
    projects: ['/p/0', '/p/active'],
    activeProject: '/p/active',
    lastWorkspace: '/obsolete/active',
    recentWorkspaces: ['/obsolete/0', '/obsolete/active'],
  });
  assert.deepEqual(parsed.projects, ['/p/0', '/p/active']);
  assert.equal(parsed.activeProject, '/p/active');
  assert.deepEqual(parsed.pinnedSessions, []);

  const removedFieldsOnly = parseSettings({
    version: 1,
    lastWorkspace: '/obsolete/should-not-return',
    recentWorkspaces: ['/obsolete/should-not-return'],
  });
  assert.deepEqual(removedFieldsOnly.projects, []);
  assert.equal(removedFieldsOnly.activeProject, undefined);
});

test('local Insights policy defaults enabled and only accepts booleans', () => {
  assert.equal(defaultSettings().allowInsights, true);
  assert.equal(parseSettings({ version: 1 }).allowInsights, true);
  assert.equal(parseSettings({ version: 1, allowInsights: false }).allowInsights, false);
  assert.equal(parseSettings({ version: 1, allowInsights: 'false' }).allowInsights, true);
});

test('local team-onboarding policy defaults enabled and only accepts booleans', () => {
  assert.equal(defaultSettings().allowTeamOnboarding, true);
  assert.equal(parseSettings({ version: 1 }).allowTeamOnboarding, true);
  assert.equal(parseSettings({ version: 1, allowTeamOnboarding: false }).allowTeamOnboarding, false);
  assert.equal(parseSettings({ version: 1, allowTeamOnboarding: 'false' }).allowTeamOnboarding, true);
});

test('SettingsStore exposes the local Insights policy without publishing it to renderer settings', () => {
  const userData = temporaryDirectory();
  assert.equal(new SettingsStore(userData).getInsightsAllowed(), true);
  writeFileSync(join(userData, 'settings.v1.json'), JSON.stringify({ version: 1, allowInsights: false }));
  const store = new SettingsStore(userData);
  assert.equal(store.getInsightsAllowed(), false);
  assert.equal('allowInsights' in store.getPublic(), false);
});

test('SettingsStore exposes the local team-onboarding policy only to the host', () => {
  const userData = temporaryDirectory();
  assert.equal(new SettingsStore(userData).getTeamOnboardingAllowed(), true);
  writeFileSync(join(userData, 'settings.v1.json'), JSON.stringify({ version: 1, allowTeamOnboarding: false }));
  const store = new SettingsStore(userData);
  assert.equal(store.getTeamOnboardingAllowed(), false);
  assert.equal('allowTeamOnboarding' in store.getPublic(), false);
});

test("parseSettings keeps 'system' and still rejects garbage", () => {
  assert.equal(parseSettings({ version: 1, theme: 'system', projects: [] }).theme, 'system');
  assert.equal(parseSettings({ version: 1, theme: 'dark', projects: [] }).theme, 'dark');
  assert.equal(
    parseSettings({ version: 1, theme: 'chartreuse', projects: [] }).theme, undefined,
    'an unknown theme must still be dropped, not passed through',
  );
});

test('sidebar preferences persist only valid manual session orders', () => {
  const project = '/project';
  const sessionId = '123e4567-e89b-42d3-a456-426614174000';
  const settings = parseSettings({
    version: 1,
    projects: [project],
    sidebar: {
      organization: 'list',
      chatSort: 'manual',
      manualSessionOrder: {
        [project]: [sessionId, sessionId, 'not-a-session-id'],
        '/not-in-projects': [sessionId],
      },
    },
  });
  assert.deepEqual(settings.sidebar, {
    organization: 'list',
    chatSort: 'manual',
    manualSessionOrder: { [project]: [sessionId] },
    mode: 'home',
  });
  const publicCopy = publicSettings(settings);
  publicCopy.sidebar!.manualSessionOrder[project].push('123e4567-e89b-42d3-a456-426614174001');
  assert.deepEqual(settings.sidebar!.manualSessionOrder[project], [sessionId]);
});

test('Chats keep separate orders across spaces and reload without registering any project', () => {
  const userData = temporaryDirectory();
  const store = new SettingsStore(userData);
  const first = '123e4567-e89b-42d3-a456-426614174000';
  const second = '123e4567-e89b-42d3-a456-426614174001';
  store.update({ sidebar: { chatSort: 'manual', manualSessionOrder: {
    'global:chat': [second, first, first, 'invalid'],
    'global:code': [first, second],
    'global:unknown': [first],
    '/unknown': [second],
  } } });
  store.update({ sidebar: { mode: 'bots' } });
  const saved = new SettingsStore(userData).getPublic();
  assert.deepEqual(saved.projects, []);
  assert.deepEqual(saved.sidebar?.manualSessionOrder, { 'global:chat': [second, first], 'global:code': [first, second] });
  assert.equal(saved.sidebar?.chatSort, 'manual');
});

test('the sidebar mode is Home unless it is one of ours, and the open Bots are unset until the owner opens or closes one', () => {
  const sidebar = (value: Record<string, unknown>) => parseSettings({ version: 1, projects: [], sidebar: value }).sidebar;
  const order = { organization: 'list', chatSort: 'manual', manualSessionOrder: {} };

  // Nothing chosen yet: Home, and no key for the open Bots at all, not even as `undefined`.
  assert.deepEqual(sidebar(order), { ...order, mode: 'home' });
  assert.ok(!('expandedBots' in sidebar(order)!));
  assert.equal(parseSettings({ version: 1, projects: [] }).sidebar, undefined, 'and a file the owner never saved a sidebar preference to has no sidebar section');

  assert.deepEqual(sidebar({ ...order, mode: 'bots', expandedBots: ['a', 'b'] }), { ...order, mode: 'bots', expandedBots: ['a', 'b'] });
  for (const mode of ['home', 'bots', 'teams', 'friends']) assert.equal(sidebar({ ...order, mode })!.mode, mode);

  for (const mode of ['settings', 'Bots', '', 1, null, {}, []]) assert.equal(sidebar({ ...order, mode })!.mode, 'home', `mode ${JSON.stringify(mode)}`);
  for (const expanded of ['a', 1, null, {}]) assert.ok(!('expandedBots' in sidebar({ ...order, expandedBots: expanded })!), `expandedBots ${JSON.stringify(expanded)}`);

  assert.deepEqual(sidebar({ ...order, expandedBots: ['a', 'a', '', 7, null, 'x'.repeat(129), 'b', 'y'.repeat(128)] })!.expandedBots, ['a', 'b', 'y'.repeat(128)]);
  assert.deepEqual(sidebar({ ...order, expandedBots: [] })!.expandedBots, [], 'all Bots closed is an answer');
  const many = Array.from({ length: 500 }, (_, index) => `bot-${index}`);
  assert.equal(sidebar({ ...order, expandedBots: many })!.expandedBots!.length, 200);
});

test('a sidebar update leaves the keys it does not mention as saved, and an update that is not an object resets them', () => {
  const userData = temporaryDirectory();
  const store = new SettingsStore(userData);
  const order = { organization: 'list', chatSort: 'manual', manualSessionOrder: {} };
  store.update({ sidebar: order });
  store.update({ sidebar: { mode: 'bots' } });
  assert.deepEqual(store.getPublic().sidebar, { ...order, mode: 'bots' }, 'saving the mode does not forget the order');
  store.update({ sidebar: { expandedBots: ['a'] } });
  assert.deepEqual(store.getPublic().sidebar, { ...order, mode: 'bots', expandedBots: ['a'] }, 'nor the mode');
  store.update({ sidebar: { organization: 'project', chatSort: 'manual', manualSessionOrder: {} } });
  assert.deepEqual(store.getPublic().sidebar, { organization: 'project', chatSort: 'manual', manualSessionOrder: {}, mode: 'bots', expandedBots: ['a'] }, 'and saving the order does not forget the Bots');
  store.update({ sidebar: { mode: 'nonsense' } });
  assert.equal(store.getPublic().sidebar!.mode, 'home', 'a value that is not a mode puts the saved one back to Home');

  assert.deepEqual(new SettingsStore(userData).getPublic().sidebar, store.getPublic().sidebar, 'what was saved is what is read back');
  store.update({ sidebar: 'reset' });
  assert.deepEqual(store.getPublic().sidebar, { organization: 'project', chatSort: 'updated', manualSessionOrder: {}, mode: 'home' }, 'anything else starts over from the defaults');

  const copy = store.getPublic();
  store.update({ sidebar: { expandedBots: ['x'] } });
  const next = store.getPublic();
  next.sidebar!.expandedBots!.push('y');
  assert.deepEqual(store.getPublic().sidebar!.expandedBots, ['x'], 'a copy handed out is not the stored one');
  assert.equal(copy.sidebar!.expandedBots, undefined);
});

test('the width of the Teams details panel is unset until the owner resizes it, kept when it can be a width, and dropped when it cannot', () => {
  const sidebar = (value: Record<string, unknown>) => parseSettings({ version: 1, projects: [], sidebar: value }).sidebar;
  const order = { organization: 'list', chatSort: 'manual', manualSessionOrder: {} };

  // Unset is no key at all, not even `undefined`: the panel draws at its own default width.
  assert.ok(!('teamsDrawerWidth' in sidebar(order)!));
  assert.deepEqual(sidebar({ ...order, teamsDrawerWidth: 360 }), { ...order, mode: 'home', teamsDrawerWidth: 360 });
  assert.equal(sidebar({ ...order, teamsDrawerWidth: 359.6 })!.teamsDrawerWidth, 360, 'a width is whole pixels');
  for (const edge of [200, 480, 1200]) assert.equal(sidebar({ ...order, teamsDrawerWidth: edge })!.teamsDrawerWidth, edge, `${edge}px`);
  // The panel clamps to its own range; the file only turns away what cannot be a width at all.
  for (const width of [0, 199, 1201, -360, Number.NaN, Number.POSITIVE_INFINITY, '360', null, true, {}, []]) {
    assert.ok(!('teamsDrawerWidth' in sidebar({ ...order, teamsDrawerWidth: width })!), `width ${String(width)}`);
  }
});

test('saving the width of the Teams panel leaves the rest of the sidebar as saved, and what is saved is what is read back', () => {
  const userData = temporaryDirectory();
  const store = new SettingsStore(userData);
  const order = { organization: 'list', chatSort: 'manual', manualSessionOrder: {} };
  store.update({ sidebar: order });
  store.update({ sidebar: { mode: 'teams' } });
  store.update({ sidebar: { teamsDrawerWidth: 420 } });
  assert.deepEqual(store.getPublic().sidebar, { ...order, mode: 'teams', teamsDrawerWidth: 420 }, 'saving the width forgets neither the order nor the mode');
  store.update({ sidebar: { mode: 'home' } });
  store.update({ sidebar: { organization: 'project', chatSort: 'manual', manualSessionOrder: {} } });
  assert.deepEqual(store.getPublic().sidebar, { organization: 'project', chatSort: 'manual', manualSessionOrder: {}, mode: 'home', teamsDrawerWidth: 420 }, 'nor does saving the mode or the order forget the width');
  assert.deepEqual(new SettingsStore(userData).getPublic().sidebar, store.getPublic().sidebar, 'what was saved is what is read back');

  const copy = store.getPublic();
  store.update({ sidebar: { teamsDrawerWidth: 300 } });
  assert.equal(copy.sidebar!.teamsDrawerWidth, 420, 'a copy handed out is not the stored one');
  assert.equal(store.getPublic().sidebar!.teamsDrawerWidth, 300);
  store.update({ sidebar: { teamsDrawerWidth: 'wide' } });
  assert.equal(store.getPublic().sidebar!.teamsDrawerWidth, undefined, 'a value that is not a width removes the saved one');
});

test('thought collapse preference remains optional and rejects invalid stored values', () => {
  assert.equal(new SettingsStore(temporaryDirectory()).getPublic().collapseThoughtsByDefault, undefined);
  for (const value of [undefined, null, 'false', 'true', 0, 1, {}, []]) {
    const userData = temporaryDirectory();
    writeFileSync(join(userData, 'settings.v1.json'), JSON.stringify({
      version: 1, theme: 'light', collapseThoughtsByDefault: value,
    }));
    const settings = new SettingsStore(userData).getPublic();
    assert.equal(settings.collapseThoughtsByDefault, undefined);
    assert.equal(settings.theme, 'light', 'invalid preference must not discard other settings');
  }
});

test('thought collapse preference preserves explicit false and true across restarts and unrelated updates', () => {
  const userData = temporaryDirectory();
  let store = new SettingsStore(userData);
  for (const collapseThoughtsByDefault of [false, true, false]) {
    assert.equal(store.update({ collapseThoughtsByDefault }).collapseThoughtsByDefault, collapseThoughtsByDefault);
    assert.equal(store.update({ theme: 'dark' }).collapseThoughtsByDefault, collapseThoughtsByDefault);
    const persisted = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
    assert.equal(persisted.collapseThoughtsByDefault, collapseThoughtsByDefault);
    store = new SettingsStore(userData);
    assert.equal(store.getPublic().collapseThoughtsByDefault, collapseThoughtsByDefault);
  }
});

test('thought collapse preference rejects non-boolean writes without changing saved state', () => {
  const userData = temporaryDirectory();
  const store = new SettingsStore(userData);
  store.update({ collapseThoughtsByDefault: false, theme: 'light' });
  const saved = readFileSync(store.settingsPath, 'utf8');
  for (const value of [undefined, null, 'false', 'true', 0, 1, {}, []]) {
    assert.throws(() => store.update({
      collapseThoughtsByDefault: value as boolean,
      theme: 'dark',
    }), /invalid collapseThoughtsByDefault/);
    assert.equal(store.getPublic().collapseThoughtsByDefault, false);
    assert.equal(store.getPublic().theme, 'light');
    assert.equal(readFileSync(store.settingsPath, 'utf8'), saved);
  }
});

test('model picker visibility defaults open, dedupes ids, and persists empty allowlists', () => {
  const parsed = parseSettings({
    version: 1,
    projects: [],
    modelPickerVisibility: {
      openai: { visibleModelIds: ['gpt-5.6-sol', 'gpt-5.6-sol', '', 'gpt-5.7-preview'] },
      deepseek: { showInModelPicker: false, visibleModelIds: [] },
    },
  });
  assert.deepEqual(parsed.modelPickerVisibility, {
    openai: { visibleModelIds: ['gpt-5.6-sol', 'gpt-5.7-preview'] },
    deepseek: { showInModelPicker: false, visibleModelIds: [] },
  });
  assert.deepEqual(publicSettings(parsed).modelPickerVisibility, parsed.modelPickerVisibility);

  const userData = temporaryDirectory();
  const store = new SettingsStore(userData);
  store.update({
    modelPickerVisibility: {
      openai: { visibleModelIds: ['gpt-5.6-sol'] },
      anthropic: { showInModelPicker: false, visibleModelIds: [] },
    },
  });
  assert.deepEqual(new SettingsStore(userData).getPublic().modelPickerVisibility, {
    openai: { visibleModelIds: ['gpt-5.6-sol'] },
    anthropic: { showInModelPicker: false, visibleModelIds: [] },
  });
});

test('bypassPermissionsModeAccepted round-trips only for a strict true', () => {
  // Persisted acceptance survives a parse.
  assert.equal(
    parseSettings({ version: 1, bypassPermissionsModeAccepted: true }).bypassPermissionsModeAccepted,
    true,
  );
  // Absent / falsy / non-boolean never fabricates acceptance (fail-closed).
  assert.equal(parseSettings({ version: 1 }).bypassPermissionsModeAccepted, undefined);
  for (const bad of [false, 'true', 1, null]) {
    assert.equal(
      parseSettings({ version: 1, bypassPermissionsModeAccepted: bad }).bypassPermissionsModeAccepted,
      undefined,
      `${JSON.stringify(bad)} must not be read as acceptance`,
    );
  }
});

test('projects are canonical, stable across activation, and new projects are prepended once', () => {
  const first = canonicalWorkspace(join(temporaryDirectory(), '.'));
  const second = canonicalWorkspace(join(temporaryDirectory(), '.'));
  let settings = withAddedProject(defaultSettings(), first);
  settings = withAddedProject(settings, second);
  settings = withActiveProject(settings, first);
  settings = withAddedProject(settings, first);
  assert.equal(settings.activeProject, first);
  assert.deepEqual(settings.projects, [second, first]);
});

test('pin records dedupe by project and session and project removal clears pins and trust', () => {
  const first = temporaryDirectory();
  const second = temporaryDirectory();
  const sessionId = '11111111-1111-4111-8111-111111111111';
  let settings = withAddedProject(defaultSettings(), first);
  settings = withAddedProject(settings, second);
  settings = setWorkspaceTrust(settings, first, true, new Date('2026-01-01T00:00:00Z'));
  settings = withSessionPinned(settings, {
    projectPath: first,
    sessionId,
    title: 'First title',
    pinnedAt: '2026-01-01T00:00:00Z',
  }, true);
  settings = withSessionPinned(settings, {
    projectPath: first,
    sessionId,
    title: 'Updated title',
    pinnedAt: '2026-01-02T00:00:00Z',
  }, true);
  assert.deepEqual(settings.pinnedSessions.map((session) => session.title), ['Updated title']);

  settings = withoutProject(settings, first);
  assert.deepEqual(settings.projects, [second]);
  assert.equal(settings.pinnedSessions.length, 0);
  assert.equal(settings.trustedWorkspaces[first], undefined);
  assert.equal(settings.activeProject, second);
});

test('project and pin limits reject additions instead of silently evicting records', () => {
  let settings = defaultSettings();
  for (let index = 0; index < MAX_PROJECTS; index += 1) {
    settings = withAddedProject(settings, `/project/${index}`);
  }
  assert.throws(() => withAddedProject(settings, '/project/overflow'), /Project limit reached/);

  const projectPath = settings.activeProject!;
  settings.pinnedSessions = Array.from({ length: MAX_PINNED_SESSIONS }, (_, index) => ({
    projectPath,
    sessionId: `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
    title: `Session ${index}`,
    pinnedAt: new Date(index).toISOString(),
  }));
  assert.throws(() => withSessionPinned(settings, {
    projectPath,
    sessionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    title: 'Overflow',
    pinnedAt: new Date().toISOString(),
  }, true), /Pinned session limit reached/);
});

test('trust is revoked when project config, agents, plugins, or memory content changes', () => {
  const workspace = temporaryDirectory();
  mkdirSync(join(workspace, '.claude'));
  mkdirSync(join(workspace, '.claude/agents'), { recursive: true });
  mkdirSync(join(workspace, '.lingxi'));
  mkdirSync(join(workspace, '.lingxi/plugins/example'), { recursive: true });
  writeFileSync(join(workspace, '.mcp.json'), '{}');
  writeFileSync(join(workspace, '.claude/settings.json'), '{}');
  writeFileSync(join(workspace, '.lingxi/settings.local.json'), '{}');
  writeFileSync(join(workspace, '.claude/agents/reviewer.md'), '# reviewer\n');
  writeFileSync(join(workspace, '.lingxi/plugins/example/plugin.json'), '{"name":"example"}\n');
  writeFileSync(join(workspace, 'LINGXI.md'), '# memory\n');
  const trusted = setWorkspaceTrust(defaultSettings(), workspace, true, new Date('2026-01-01T00:00:00Z'));
  assert.equal(workspaceTrust(trusted, workspace).trusted, true);

  const before = workspaceFingerprint(workspace);
  writeFileSync(join(workspace, '.claude/agents/reviewer.md'), '# reviewer updated\n');
  writeFileSync(join(workspace, '.lingxi/plugins/example/plugin.json'), '{"name":"example","version":"2"}\n');
  writeFileSync(join(workspace, 'LINGXI.md'), '# memory updated\n');
  assert.notEqual(workspaceFingerprint(workspace), before);
  assert.equal(workspaceTrust(trusted, workspace).trusted, false);
});

test('skill content does not participate in the bounded workspace trust fingerprint', () => {
  const workspace = temporaryDirectory();
  mkdirSync(join(workspace, '.claude/skills/reviewer'), { recursive: true });
  mkdirSync(join(workspace, '.lingxi/skills/reviewer'), { recursive: true });
  writeFileSync(join(workspace, '.claude/skills/reviewer/SKILL.md'), '# reviewer\n');
  writeFileSync(join(workspace, '.lingxi/skills/reviewer/SKILL.md'), '# reviewer\n');

  const before = workspaceFingerprint(workspace);
  writeFileSync(join(workspace, '.claude/skills/reviewer/SKILL.md'), 'x'.repeat(512 * 1024 + 1));
  writeFileSync(join(workspace, '.lingxi/skills/reviewer/SKILL.md'), 'y'.repeat(512 * 1024 + 1));
  assert.equal(workspaceFingerprint(workspace), before);
});

test('trust follows symlink targets and fails closed when executable config exceeds its budget', () => {
  const workspace = temporaryDirectory();
  const target = join(temporaryDirectory(), 'settings-target.json');
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  writeFileSync(target, '{"hooks":{}}');
  symlinkSync(target, join(workspace, '.claude/settings.json'));
  const before = workspaceFingerprint(workspace);
  writeFileSync(target, '{"hooks":{"x":1}}');
  assert.notEqual(workspaceFingerprint(workspace), before);

  writeFileSync(target, 'x'.repeat(512 * 1024 + 1));
  assert.throws(
    () => workspaceFingerprint(workspace),
    /exceeds the safe trust fingerprint limit/,
  );
});

test('bridge environment is allowlisted and never inherits credentials', () => {
  const result = buildBridgeEnvironment({ PATH: '/bin', HOME: '/home/user', ANTHROPIC_API_KEY: 'secret', RANDOM_VAR: 'no' }, 'https://api.example.test');
  assert.deepEqual(result, { HOME: '/home/user', PATH: '/bin', LINGXI_API_BASE_URL: 'https://api.example.test' });
});

test('bridge environment preserves only the explicit engine configuration directory override', () => {
  const source = { HOME: '/home/user', LINGXI_CONFIG_DIR: '/tmp/isolated-lingxi', LINGXI_OTHER_CONFIG: '/private/unrelated', OPENAI_API_KEY: 'never-forward' };
  assert.deepEqual(buildBridgeEnvironment(source), { HOME: '/home/user', LINGXI_CONFIG_DIR: '/tmp/isolated-lingxi' });
  assert.equal(source.HOME, '/home/user', 'config isolation must preserve the real home');
});

test('Mod UI Bun resolution uses the packaged sidecar and otherwise only an explicit development path', () => {
  assert.equal(
    resolveModBunExecutable({ isPackaged: true, resourcesPath: '/app/resources', configuredPath: '/ignored/bun' }),
    join('/app/resources', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'),
  );
  assert.equal(resolveModBunExecutable({ isPackaged: true, resourcesPath: '/app/resources', platform: 'win32' }), join('/app/resources', 'bin', 'bun.exe'));
  assert.equal(resolveModBunExecutable({ isPackaged: true, resourcesPath: '/app/resources', platform: 'darwin' }), join('/app/resources', 'bin', 'bun'));
  assert.equal(resolveModBunExecutable({ isPackaged: false, resourcesPath: '/app/resources', configuredPath: '/custom/bun' }), '/custom/bun');
  assert.equal(resolveModBunExecutable({ isPackaged: false, resourcesPath: '/app/resources' }), undefined, 'undefined keeps Host PATH resolution');
  assert.equal(resolveModBunExecutable({ isPackaged: false, configuredPath: '\0bad' }), undefined);
  assert.throws(() => resolveModBunExecutable({ isPackaged: true }), /resources path is unavailable/);
});

test('bridge arguments carry trust and stdin intent but never credential material', () => {
  const trusted = buildBridgeArguments({
    workspace: '/workspace', bridgeDir: '/private/bridge', model: 'model-id', trusted: true,
  });
  assert.deepEqual(trusted, [
    '--cwd', '/workspace', '--bridge-dir', '/private/bridge', '--model', 'model-id',
    '--trusted-workspace',
  ]);
  assert.equal(trusted.some((argument) => argument.includes('credential-value')), false);
  assert.equal(buildBridgeArguments({ workspace: '/w', bridgeDir: '/b', trusted: false }).includes('--trusted-workspace'), false);
});

test('bridge arguments carry the actual desktop version for catalog filtering', () => {
  const args = buildBridgeArguments({ workspace: '/w', bridgeDir: '/b', trusted: false, appVersion: '0.1.0+desktop.7' });
  assert.equal(args[args.indexOf('--app-version') + 1], '0.1.0+desktop.7');
  assert.equal(args.includes('--api-key-stdin'), false);
});

test('only an owned draft launch requests draft metadata restoration', () => {
  const base = { workspace: '/w', bridgeDir: '/b', sessionId: '11111111-2222-4333-8444-555555555555', hasApiKey: false, trusted: true };
  assert.ok(!buildBridgeArguments(base).includes('--restore-draft'));
  assert.ok(buildBridgeArguments({ ...base, restoreDraft: true }).includes('--restore-draft'));
  assert.ok(!buildBridgeArguments({ ...base, restoreDraft: true, listSessionsJson: true }).includes('--restore-draft'));
});

test('private bridge arguments carry explicit local Insights policy without a user CLI switch', () => {
  const allowed = buildBridgeArguments({ workspace: '/workspace', bridgeDir: '/bridge', trusted: true, allowInsights: true });
  const denied = buildBridgeArguments({ workspace: '/workspace', bridgeDir: '/bridge', trusted: true, allowInsights: false });
  assert.deepEqual(allowed.slice(-2), ['--host-insights-policy-gate', 'true']);
  assert.deepEqual(denied.slice(-2), ['--host-insights-policy-gate', 'false']);
  assert.ok(!buildBridgeArguments({ workspace: '/workspace', bridgeDir: '/bridge', trusted: true }).includes('--host-insights-policy-gate'));
});

test('private bridge arguments preserve an explicit team-onboarding deny', () => {
  const allowed = buildBridgeArguments({ workspace: '/workspace', bridgeDir: '/bridge', trusted: true, allowTeamOnboarding: true });
  const denied = buildBridgeArguments({ workspace: '/workspace', bridgeDir: '/bridge', trusted: true, allowTeamOnboarding: false });
  assert.deepEqual(allowed.slice(-2), ['--host-team-onboarding-policy-gate', 'true']);
  assert.deepEqual(denied.slice(-2), ['--host-team-onboarding-policy-gate', 'false']);
  assert.ok(!buildBridgeArguments({ workspace: '/workspace', bridgeDir: '/bridge', trusted: true }).includes('--host-team-onboarding-policy-gate'));
});

test('packaged bridge arguments enforce stdin-only credentials without embedding secrets', () => {
  const packaged = buildBridgeArguments({
    workspace: '/workspace',
    bridgeDir: '/private/bridge',
    trusted: true,
    packagedCredentialBoundary: true,
  });
  assert.deepEqual(packaged, [
    '--cwd', '/workspace',
    '--bridge-dir', '/private/bridge',
    '--trusted-workspace',
    '--packaged-credential-stdin-only',
  ]);
});

test('provider bridge arguments request a JSON credential envelope without embedding keys', () => {
  const args = buildBridgeArguments({
    workspace: '/workspace', bridgeDir: '/private/bridge', hasCredentialStdin: true, trusted: true, packagedCredentialBoundary: true,
  });
  assert.ok(args.includes('--credential-stdin'));
  assert.equal(args.includes('--api-key-stdin'), false);
  assert.equal(args.join(' ').includes('sk-provider-secret'), false);
});

test('credential envelope keeps plugin secrets on the private channel', () => {
  assert.deepEqual(JSON.parse(buildCredentialEnvelope({ pluginSecrets: { 'weather@official': { API_KEY: 'plugin-secret' } } })), { plugin_secrets: { 'weather@official': { API_KEY: 'plugin-secret' } } });
});

test('deferred accounts retain their Host root and Broker domain without loading a snapshot or keys', () => {
  for (const channel of ['development', 'production'] as const) {
    const envelope = JSON.parse(buildCredentialEnvelope({
      providerAccountHome: '/host/account-root', providerAccountBackend: `desktop-broker:${channel}`,
    }));
    assert.deepEqual(envelope, {
      provider_account_home: '/host/account-root', provider_account_backend: `desktop-broker:${channel}`, plugin_secrets: {},
    });
    assert.equal('provider_accounts' in envelope, false);
    assert.equal('provider_account_credentials' in envelope, false);
  }
});

test('diagnostics redact secrets, strip control characters, truncate, and remain bounded', () => {
  const secret = 'sk-super-secret-value';
  const sanitized = sanitizeDiagnostic(`token=${secret}\u0001 ${'x'.repeat(3_000)}`, [secret]);
  assert.doesNotMatch(sanitized, /super-secret/);
  assert.ok(sanitized.length <= 2_000);
  const buffer = new DiagnosticBuffer();
  for (let i = 0; i < MAX_DIAGNOSTICS + 5; i += 1) buffer.add('info', 'host', i);
  assert.equal(buffer.snapshot().length, MAX_DIAGNOSTICS);
  assert.equal(buffer.snapshot()[0]?.message, '5');
});

test('structured diagnostics redact before escaping and truncate only field values', async () => {
  const path = join(temporaryDirectory(), 'desktop.jsonl');
  const buffer = new DiagnosticBuffer(path);
  const secret = 'dummy-"credential\\value';
  const payload = {
    sessionId: 'fixture',
    projectPath: '/folder/' + secret,
    generation: 1,
    nested: [{ apiKey: 'dummy-api', token: 'dummy-token', password: 'dummy-pass' }],
    message: 'Authorization: Bearer dummy-bearer password="dummy phrase" ' + secret + '\n' + '"\\🙂'.repeat(2_000),
  };
  buffer.addEvent('warn', 'bridge', 'engine_log', payload, [secret]);
  buffer.add('info', 'bridge', diagnosticEvent('engine_log', { ...payload, message: secret + 'x'.repeat(1_900) }), [secret]);
  buffer.addEvent('info', 'bridge', 'engine_log', { message: 'short "\\' });
  await buffer.flush();
  const raw = readFileSync(path, 'utf8');
  assert.doesNotMatch(raw, /dummy|credential|phrase/);
  const records = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 3);
  for (const entry of records.slice(0, 2)) {
    assert.ok(entry.message.length <= 2_000);
    const event = JSON.parse(entry.message);
    assert.equal(event.event, 'engine_log');
    assert.equal(event.sessionId, 'fixture');
    assert.equal(event.generation, 1);
    assert.equal(event.truncated, true);
    assert.ok(event.message.endsWith('…'));
    assert.match(event.projectPath, /REDACTED/);
  }
  assert.deepEqual(JSON.parse(records[2].message), { event: 'engine_log', message: 'short "\\' });
  const restored = new DiagnosticBuffer(path);
  await restored.ready;
  assert.deepEqual(restored.snapshot().map(row => JSON.parse(row.message)), records.map(row => JSON.parse(row.message)));
});

test('sanitized diagnostics persist across host restarts without secret plaintext', async () => {
  const logPath = join(temporaryDirectory(), 'logs', 'desktop.jsonl');
  const secret = 'sk-persisted-secret-value';
  const first = new DiagnosticBuffer(logPath);
  first.add('error', 'bridge', `authorization=${secret}`, [secret]);
  assert.equal(first.snapshot().length, 1, 'snapshots do not wait for persistence');
  assert.equal(existsSync(logPath), false, 'adding diagnostics does not perform synchronous file writes');
  await first.flush();
  const persisted = readFileSync(logPath, 'utf8');
  assert.doesNotMatch(persisted, /persisted-secret/);
  assertPrivateMode(logPath, 0o600);
  assertPrivateMode(`${logPath}.errors`, 0o600);
  const second = new DiagnosticBuffer(logPath);
  await second.ready;
  assert.equal(second.snapshot().length, 1);
  assert.match(second.snapshot()[0]?.message ?? '', /REDACTED/);
});

test('failure diagnostics survive live buffer eviction and rotate with redaction', async () => {
  const logPath = join(temporaryDirectory(), 'desktop.jsonl');
  const buffer = new DiagnosticBuffer(logPath);
  buffer.add('error', 'bridge', 'fusion failed token=private-value', ['private-value']);
  for (let i = 0; i < MAX_DIAGNOSTICS; i++) buffer.add('info', 'bridge', `activity ${i}`);
  assert.equal(buffer.snapshot().some(entry => entry.level === 'error'), false);
  await buffer.flush();
  const saved = readFileSync(`${logPath}.errors`, 'utf8');
  assert.match(saved, /fusion failed/);
  assert.doesNotMatch(saved, /private-value|activity/);
  writeFileSync(`${logPath}.errors`, 'x'.repeat(2_000_000));
  buffer.add('warn', 'bridge', 'next failure');
  await buffer.flush();
  assert.equal(readFileSync(`${logPath}.errors.1`, 'utf8').length, 2_000_000);
  assert.equal(JSON.parse(readFileSync(`${logPath}.errors`, 'utf8')).message, 'next failure');
});

test('diagnostic bursts persist in order across batches and preserve independent failures under overload', async () => {
  const logPath = join(temporaryDirectory(), 'desktop.jsonl');
  const buffer = new DiagnosticBuffer(logPath);
  buffer.add('error', 'bridge', 'first failure token=private-value', ['private-value']);
  for (let i = 0; i < 4_096; i++) buffer.add('info', 'bridge', `activity ${i}`);
  assert.equal(buffer.snapshot()[0]?.message, `activity ${4_096 - MAX_DIAGNOSTICS}`);
  await Promise.all([buffer.flush(), buffer.flush()]);
  const rows = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const marker = JSON.parse(rows[0].message);
  assert.equal(marker.event, 'diagnostic_backlog_dropped');
  assert.equal(marker.queue, 'live');
  assert.ok(marker.count > 0);
  const activities = rows.slice(1).map(row => row.message);
  assert.equal(activities.length + marker.count, 4_097);
  assert.deepEqual(activities, Array.from({ length: activities.length }, (_, index) => `activity ${4_096 - activities.length + index}`));
  const failures = readFileSync(`${logPath}.errors`, 'utf8');
  assert.match(failures, /first failure/);
  assert.doesNotMatch(failures, /private-value|activity|diagnostic_backlog_dropped/);
});

test('diagnostic backlog also bounds encoded bytes and accounts for discarded failure entries', async () => {
  const logPath = join(temporaryDirectory(), 'desktop.jsonl');
  const buffer = new DiagnosticBuffer(logPath);
  for (let i = 0; i < 600; i++) buffer.add('warn', 'host', `${'界'.repeat(1_900)} ${i}`);
  await buffer.flush();
  for (const path of [logPath, `${logPath}.errors`]) {
    const body = readFileSync(path, 'utf8');
    assert.ok(Buffer.byteLength(body) <= 1024 * 1024 + 1024, 'each queued file stays within its byte budget plus the loss marker');
    const rows = body.trim().split('\n').map(line => JSON.parse(line));
    const marker = JSON.parse(rows[0].message);
    assert.equal(marker.event, 'diagnostic_backlog_dropped');
    assert.equal(marker.queue, path === logPath ? 'live' : 'errors');
    assert.equal(rows.length - 1 + marker.count, 600);
    assert.ok(rows.length < 600, 'the byte budget applies before the entry-count limit');
    assert.ok(rows.at(-1).message.endsWith(' 599'));
  }
});

test('live diagnostic rotation includes each in-flight and future entry once', async () => {
  const logPath = join(temporaryDirectory(), 'desktop.jsonl');
  writeFileSync(logPath, 'x'.repeat(2_000_000));
  const buffer = new DiagnosticBuffer(logPath);
  buffer.add('info', 'host', 'before rotation');
  const completion = buffer.flush();
  // The first batch has captured its retained tail before its asynchronous I/O.
  for (let i = 0; i < 100; i++) buffer.add('info', 'host', `during rotation ${i}`);
  await completion;
  const rows = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.message), ['before rotation', ...Array.from({ length: 100 }, (_, i) => `during rotation ${i}`)]);
  assert.equal(readFileSync(`${logPath}.1`, 'utf8').length, 2_000_000);
  const restored = new DiagnosticBuffer(logPath);
  await restored.ready;
  assert.equal(restored.snapshot().length, 101);
  assertPrivateMode(logPath, 0o600);
});

test('unwritable diagnostic targets do not reject flush and can recover on a later batch', async () => {
  const blocker = join(temporaryDirectory(), 'not-a-directory');
  writeFileSync(blocker, 'keep this file');
  const logPath = join(blocker, 'desktop.jsonl');
  const buffer = new DiagnosticBuffer(logPath);
  buffer.add('error', 'host', 'unpersisted failure');
  await assert.doesNotReject(buffer.flush());
  assert.equal(buffer.snapshot()[0]?.message, 'unpersisted failure');
  assert.equal(readFileSync(blocker, 'utf8'), 'keep this file');
  rmSync(blocker);
  buffer.add('warn', 'host', 'storage recovered');
  await buffer.flush();
  assert.equal(JSON.parse(readFileSync(logPath, 'utf8')).message, 'storage recovered');
  assert.equal(JSON.parse(readFileSync(`${logPath}.errors`, 'utf8')).message, 'storage recovered');
});

test('settings reject secret-bearing API URLs and only activate recorded projects', () => {
  const userData = temporaryDirectory();
  writeFileSync(join(userData, 'settings.v1.json'), JSON.stringify({
    version: 1,
    apiBaseUrl: 'https://api.example.test/v1?key=secret',
    recentWorkspaces: [],
    trustedWorkspaces: {},
  }));
  const store = new SettingsStore(userData);
  assert.equal(store.getPublic().apiBaseUrl, undefined);
  assert.equal(store.update({ theme: 'light' }).theme, 'light');
  assert.equal(new SettingsStore(userData).getPublic().theme, 'light');
  assert.throws(() => store.update({ apiBaseUrl: 'https://user:secret@api.example.test/v1' }), /must not contain/);
  assert.throws(() => store.update({ apiBaseUrl: 'https://api.example.test/v1#token' }), /must not contain/);

  const workspace = temporaryDirectory();
  const canonical = canonicalWorkspace(workspace);
  assert.equal(store.hasProject(canonical), false);
  store.addProject(canonical);
  assert.equal(store.hasProject(canonical), true);
  assert.equal(store.getPublic().activeProject, canonical);
  store.activateProject(canonical);
  assert.deepEqual(new SettingsStore(userData).getPublic().projects, [canonical]);
});

test('settings store persists project activation, pins, and recoverable removal', async () => {
  const userData = temporaryDirectory();
  const first = canonicalWorkspace(temporaryDirectory());
  const second = canonicalWorkspace(temporaryDirectory());
  const store = new SettingsStore(userData);
  store.addProject(first);
  store.addProject(second);
  store.activateProject(first);
  store.setTrust(second, true);
  await store.conversationSpaces.addProject(second, 'code');
  await store.conversationSpaces.register({ projectPath: second, projectId: second, mode: 'code', sessionId: '22222222-2222-4222-8222-222222222222' });
  store.setSessionPinned({
    projectPath: second,
    sessionId: '22222222-2222-4222-8222-222222222222',
    title: 'Pinned session',
    pinnedAt: '2026-08-26T00:00:00Z',
  }, true);

  let restored = new SettingsStore(userData);
  assert.equal(restored.getWorkspace(), first);
  assert.deepEqual(restored.getPublic().projects, [second, first]);
  assert.equal(restored.getPublic().pinnedSessions[0]?.title, 'Pinned session');

  restored.removeProject(second);
  restored = new SettingsStore(userData);
  assert.deepEqual(restored.getPublic().projects, [first]);
  assert.deepEqual(restored.getPublic().pinnedSessions, []);
  assert.equal(restored.getTrust(second).trusted, false);
});

test('settings store keeps draft active sessions volatile until committed', () => {
  const userData = temporaryDirectory();
  const first = canonicalWorkspace(temporaryDirectory());
  const second = canonicalWorkspace(temporaryDirectory());
  const firstRef = { projectPath: first, sessionId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa' };
  const secondRef = { projectPath: second, sessionId: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb' };
  const store = new SettingsStore(userData);
  store.addProject(first);
  store.addProject(second);

  store.setActiveSessionDraft(firstRef);
  assert.deepEqual(store.getPublic().activeSession, firstRef);
  assert.equal(JSON.parse(readFileSync(store.settingsPath, 'utf8')).activeSession, undefined);

  store.update({ theme: 'light' });
  assert.deepEqual(store.getPublic().activeSession, firstRef);
  assert.equal(JSON.parse(readFileSync(store.settingsPath, 'utf8')).activeSession, undefined);

  store.setActiveSession(firstRef);
  assert.deepEqual(store.getPublic().activeSession, firstRef);
  assert.deepEqual(JSON.parse(readFileSync(store.settingsPath, 'utf8')).activeSession, firstRef);

  store.setActiveSessionDraft(secondRef);
  assert.deepEqual(store.getPublic().activeSession, secondRef);
  const originalPersist = (store as any).persist;
  (store as any).persist = () => { throw new Error('settings disk is read-only'); };
  assert.throws(() => store.setActiveSession(secondRef), /settings disk is read-only/);
  assert.deepEqual(store.getPublic().activeSession, secondRef);
  (store as any).persist = originalPersist;
  store.removeProject(second);
  assert.deepEqual(store.getPublic().activeSession, firstRef);
  assert.equal(JSON.parse(readFileSync(store.settingsPath, 'utf8')).activeSession.projectPath, first);
});

// ---------------------------------------------------------------------------
// Task 4: voice preferences wired through parseSettings/publicSettings/update,
// on top of the pure-function contract pinned by test/voice-preferences.test.ts.
// ---------------------------------------------------------------------------

test('parseSettings leaves voice absent when never persisted, matching every other optional field', () => {
  const parsed = parseSettings({ version: 1, projects: [], pinnedSessions: [], trustedWorkspaces: {} });
  assert.equal(parsed.voice, undefined);
});

test('publicSettings passes voice through as an independent copy', () => {
  const parsed = parseSettings({
    version: 1, projects: [], pinnedSessions: [], trustedWorkspaces: {},
    voice: { schemaVersion: 4, recognition: { source: 'offline' } },
  });
  const pub1 = publicSettings(parsed);
  assert.deepEqual(pub1.voice, parsed.voice);
  if (pub1.voice) pub1.voice.recognition.source = 'system';
  assert.equal(parsed.voice?.recognition.source, 'offline', 'mutating the returned copy must not affect stored settings');
});

test('SettingsStore.update writes and reloads voice preferences, normalized', () => {
  const userData = temporaryDirectory();
  const store = new SettingsStore(userData);
  assert.equal(store.getPublic().voice, undefined, 'a fresh store has no voice preferences yet');

  const result = store.update({ voice: { schemaVersion: 4, recognition: { source: 'offline' }, language: 'ZH-cn', rate: 0.1 }, voiceRevision: 0 });
  const expected: VoicePreferences = {
    schemaVersion: 4,
    recognition: { source: 'offline', offlineModelId: null, cloud: { binding: 'follow_session', profileId: null, modelId: null } },
    speech: { source: 'automatic', offlineModelId: null, cloud: { binding: 'follow_session', profileId: null, modelId: null }, voice: null },
    conversation: { mode: 'agent', interaction: 'turn_based', cloud: { binding: 'follow_session', profileId: null, modelId: null }, voice: null },
    language: 'ZH-cn',
    rate: 0.5,
    autoPlayReplies: false,
  };
  assert.deepEqual(result.voice, expected);
  assert.equal(result.voiceRevision, 1);
  assert.deepEqual(new SettingsStore(userData).getPublic().voice, expected, 'voice preferences must survive a reload');

  // A later update() replaces the whole snapshot, matching how both mobile
  // platforms persist it (never a partial per-field merge).
  const replaced = store.update({ voice: { schemaVersion: 4, rate: 1.75 }, voiceRevision: 1 });
  assert.deepEqual(replaced.voice, {
    schemaVersion: 4,
    recognition: { source: 'automatic', offlineModelId: null, cloud: { binding: 'follow_session', profileId: null, modelId: null } },
    speech: { source: 'automatic', offlineModelId: null, cloud: { binding: 'follow_session', profileId: null, modelId: null }, voice: null },
    conversation: { mode: 'agent', interaction: 'turn_based', cloud: { binding: 'follow_session', profileId: null, modelId: null }, voice: null },
    language: 'auto',
    rate: 1.75,
    autoPlayReplies: false,
  }, 'the earlier offline/ZH-cn values must be replaced wholesale, not merged into');
});

test('an unreadable existing settings file disables audio and is preserved on save attempts', () => {
  const userData = temporaryDirectory();
  const path = join(userData, 'settings.v1.json');
  const original = '{"version":1,"voice":{"schemaVersion":3,"speech":';
  writeFileSync(path, original, 'utf8');
  const store = new SettingsStore(userData);

  assert.match(store.getAudioConfigurationError() ?? '', /unreadable/i);
  assert.match(store.getPublic().audioConfigurationError ?? '', /Audio is unavailable|audio is unavailable/i);
  assert.throws(() => store.update({ voice: { language: 'fr-FR' }, voiceRevision: 0 }), /unreadable/i);
  assert.equal(readFileSync(path, 'utf8'), original, 'a later audio save must not overwrite the corrupt original');
  assert.equal(new SettingsStore(userData).getPublic().audioConfigurationError !== undefined, true);
});

test('only a controller session asks the engine to run the automation scheduler', () => {
  const base = { workspace: '/w', bridgeDir: '/w/bridge', trusted: true };
  assert.ok(!buildBridgeArguments(base).includes('--scheduled-controller'));
  assert.ok(!buildBridgeArguments({ ...base, scheduledController: false }).includes('--scheduled-controller'));
  assert.ok(buildBridgeArguments({ ...base, scheduledController: true }).includes('--scheduled-controller'));
});

test('old audio configuration and migration markers are discarded on ordinary v4 persistence', () => {
  const userData = temporaryDirectory();
  const settingsPath = join(userData, 'settings.v1.json');
  writeFileSync(settingsPath, JSON.stringify({ version: 1, voice: { schemaVersion: 3, recognition: { source: 'offline', offlineModelId: 'old-stt' }, language: 'fr-FR', rate: 1.75 }, audioConfigMigrationComplete: true, audioConfigRecovery: { old: true } }));
  const parsed = parseSettings(JSON.parse(readFileSync(settingsPath, 'utf8')));
  assert.deepEqual(parsed.voice, defaultVoicePreferences());
  assert.equal('audioConfigRecovery' in parsed, false);
  assert.equal('audioConfigMigrationComplete' in parsed, false);
  const store = new SettingsStore(userData);
  store.update({ voice: store.getPublic().voice, voiceRevision: 0 });
  const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(saved.voice, defaultVoicePreferences());
  assert.equal(saved.audioConfigurationRevision, 1);
  assert.equal('audioConfigRecovery' in saved, false);
  assert.equal('audioConfigMigrationComplete' in saved, false);
});


test('remote-capable runtimes wait for phone approvals while ordinary runtimes keep defaults', () => {
  const base = { workspace: '/workspace', bridgeDir: '/bridge', trusted: true };
  const remote = buildBridgeArguments({ ...base, remoteControlEnabled: true });
  assert.deepEqual(remote.slice(-4), ['--permission-timeout-secs', '1800', '--ask-user-question-timeout', 'never']);
  assert.ok(!buildBridgeArguments(base).includes('--permission-timeout-secs'));
  assert.ok(!buildBridgeArguments({ ...base, remoteControlEnabled: true, listSessionsJson: true }).includes('--permission-timeout-secs'));
});

test('a remote runtime waits half an hour for an answer unless it is told to wait longer, and the longest wait is a day', () => {
  const base = { workspace: '/workspace', bridgeDir: '/bridge', trusted: true, remoteControlEnabled: true };
  assert.equal(REMOTE_PERMISSION_TIMEOUT_SECS, 1800);
  assert.equal(BOT_PERMISSION_TIMEOUT_SECS, 86_400, 'the most bridge-server accepts');
  assert.deepEqual(buildBridgeArguments(base).slice(-4), ['--permission-timeout-secs', '1800', '--ask-user-question-timeout', 'never']);
  assert.deepEqual(buildBridgeArguments({ ...base, permissionTimeoutSecs: BOT_PERMISSION_TIMEOUT_SECS }).slice(-4), ['--permission-timeout-secs', '86400', '--ask-user-question-timeout', 'never'], 'the question timeout stays as it is');
  const longer = buildBridgeArguments({ ...base, permissionTimeoutSecs: BOT_PERMISSION_TIMEOUT_SECS });
  assert.equal(longer.filter((argument) => argument === '--permission-timeout-secs').length, 1, 'the one flag, not a second one');
  assert.deepEqual(longer.filter((argument) => argument === '--ask-user-question-timeout').length, 1);
});

test('a timeout is only a remote runtime\'s: without Remote Control the engine keeps its own defaults, whatever the timeout says', () => {
  const base = { workspace: '/workspace', bridgeDir: '/bridge', trusted: true, permissionTimeoutSecs: BOT_PERMISSION_TIMEOUT_SECS };
  for (const config of [base, { ...base, remoteControlEnabled: false }, { ...base, remoteControlEnabled: true, listSessionsJson: true }]) {
    const args = buildBridgeArguments(config);
    assert.ok(!args.includes('--permission-timeout-secs'), JSON.stringify(config));
    assert.ok(!args.includes('--ask-user-question-timeout'), JSON.stringify(config));
  }
});

test('history restores off the startup path, merges before queued events and survives a broken tail', async () => {
  const path = join(temporaryDirectory(), 'desktop.jsonl');
  const row = (message: string) => JSON.stringify({ timestamp: 'old', message, level: 'info', source: 'host' });
  writeFileSync(path, [row('old token=private'), 'bad', row('last'), '{"partial"'].join('\n'));
  const buffer = new DiagnosticBuffer(path);
  buffer.add('warn', 'bridge', 'during restore');
  assert.deepEqual(buffer.snapshot().map(row => row.message), ['during restore']);
  await Promise.all([buffer.ready, buffer.flush(), buffer.flush()]);
  assert.deepEqual(buffer.snapshot().map(row => row.message), ['old token=[REDACTED]', 'last', 'during restore']);
  const restored = new DiagnosticBuffer(path);
  await restored.ready;
  assert.deepEqual(restored.snapshot(), buffer.snapshot());
  assert.equal(readFileSync(path, 'utf8').match(/during restore/g)?.length, 1);
});

test('diagnostic batches retain receipt time and arrival order across engine and host events', async t => {
  const path = join(temporaryDirectory(), 'events.jsonl');
  const buffer = new DiagnosticBuffer(path);
  await buffer.ready;
  const start = Date.parse('2025-01-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  for (let i = 0; i < 200; i++) buffer.addEvent('info', 'bridge', 'engine_log', { message: String(i) });
  buffer.addEvent('error', 'bridge', 'engine_log', { message: 'provider failure' });
  buffer.add('warn', 'host', 'same tick');
  t.mock.timers.tick(10);
  buffer.addEvent('warn', 'host', 'cleanup', {});
  assert.ok(buffer.pendingCount > 0);
  t.mock.timers.tick(180);
  await buffer.flush();
  assert.equal(buffer.pendingCount, 0);
  const lines = (name: string) => readFileSync(name, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const entries of [buffer.snapshot(), lines(path), lines(path + '.errors')]) {
    const last = entries.slice(-3);
    assert.deepEqual(last.map(row => Date.parse(row.timestamp) - start), [0, 0, 10]);
    assert.match(last[0].message, /provider failure/);
    assert.equal(last[1].message, 'same tick');
    assert.equal(JSON.parse(last[2].message).event, 'cleanup');
  }
});
