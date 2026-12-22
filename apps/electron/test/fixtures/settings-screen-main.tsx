import { fixtureAccountSnapshot, providerAccountsMock } from './provider-accounts-mock';
import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { useI18n } from '../../src/renderer/i18n/useI18n';
import { LANGUAGE_STORAGE_KEY, invalidateLanguagePreference } from '../../src/renderer/i18n/locale';
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import '../../src/renderer/global.css';

import { SettingsScreen } from '../../src/renderer/components/settings/SettingsScreen';
import type { ConfigurationOperationEvent, SettingsSnapshotEvent } from '../../src/renderer/bridge/bridgeTypes.js';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';

// Module-scope (not `useCallback`) so these are referentially stable across
// Fixture re-renders with zero effort — none of them close over any
// component state, they only exist so the Task 16 pages have something
// callable instead of `undefined`.
async function noopAsyncVoid(): Promise<void> {}
async function noopAsyncNull(): Promise<null> { return null; }
let logReads = 0;
async function readDiagnostics() {
  return [{ timestamp: '12:00', level: 'info' as const, source: 'host' as const, message: `fixture-log-${++logReads}` }];
}

// Exercise the actual account form without contacting an identity provider.
let accountSkills = { owner: 'fixture-account', enabled: false, busy: false, lastChecked: null as number | null,
  revision: null as string | null, skills: [] as import('../../src/shared/accountSkills').AccountSkill[] };
Object.assign(window, { lingxi: { accountSkills: {
  async request(command: import('../../src/shared/accountSkills').AccountSkillsRequest) {
    if (command.type === 'configure') accountSkills = { ...accountSkills, enabled: command.enabled, lastChecked: Date.now() };
    if (command.type === 'save') accountSkills = { ...accountSkills, revision: 'one', skills: [command.skill] };
    return accountSkills;
  },
  onChanged: () => () => {},
}, account: {
  request: async () => ({ user: null, busy: false, persistence: 'secure', error: null }),
  onChanged: () => () => {},
} } });

// Keep the pre-existing interaction scenarios deterministic across developer locales.
if (!localStorage.getItem(LANGUAGE_STORAGE_KEY)) localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-Hans');
invalidateLanguagePreference();
function Fixture() {
  useI18n();
  const fixtureTheme = new URLSearchParams(window.location.search).get('theme') === 'dark' ? 'dark' : 'light';
  const [open, setOpen] = useState(true);
  const [hasProject, setHasProject] = useState(false);
  const [connected, setConnected] = useState(true);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState('session-a');
  const [settingsSnapshotEvent, setSettingsSnapshotEvent] = useState<SettingsSnapshotEvent | null>(null);
  const [refreshCalls, setRefreshCalls] = useState(0);
  const [closeCalls, setCloseCalls] = useState(0);
  const [lastPermissionRuleCall, setLastPermissionRuleCall] = useState<unknown>(null);
  const [lastEngineSettingsPatch, setLastEngineSettingsPatch] = useState<unknown>(null);
  const [lastProviderSettingsPatch, setLastProviderSettingsPatch] = useState<Record<string, unknown> | null>(null);
  const [providerSettings, setProviderSettings] = useState<Record<string, unknown>>({ providers: {}, routing: {} });
  const [providerSettingsApplyPending, setProviderSettingsApplyPending] = useState(false);
  const failProviderApply = useRef(false);
  const [providerAccountSnapshot, setProviderAccountSnapshot] = useState(() => fixtureAccountSnapshot([]));
  const [credentialWrites, setCredentialWrites] = useState<string[]>([]);
  const [projectList, setProjectList] = useState<string[]>([]);
  const [projectCatalogs, setProjectCatalogs] = useState<Record<string, { sessions: Array<{ uuid: string; title: string; modified_rfc3339: string; message_count: number }> }>>({});
  // Ref, not state: `state()` reads it and a state update here would have to
  // join the reporter effect's dep list just to be observable.
  const projectReads = useRef<string[]>([]);
  const heldScope = useRef<{ path: string; resume?: () => void }>();
  const failProjectMcp = useRef(false);
  const projectSettings = useCallback<import('../../src/shared/projectSettings').ProjectSettingsRequest>(async (path, cmd) => {
    projectReads.current.push(path + ':' + cmd.type);
    if (cmd.type === 'mcp_admin') {
      if (heldScope.current?.path === path) {
        await new Promise<void>(resolve => { heldScope.current!.resume = resolve; });
      }
      if (failProjectMcp.current) {
        failProjectMcp.current = false;
        throw new Error('Project MCP read failed');
      }
      return [{ type: 'mcp_configuration_snapshot', snapshot_json: JSON.stringify({ scopes: [
        { scope: 'project', path: path + '/.mcp.json', revision_sha256: 'b'.repeat(64), raw_json: JSON.stringify({ mcpServers: {
          [path.split('/').pop() + '-only']: { type: 'http', url: 'https://example.org/mcp' },
        } }) },
      ] }) }];
    }
    return [{ type: 'settings_snapshot', effective_json: '{}', provenance_json: '{}',
      files_json: JSON.stringify([{ layer: 'project', path: path + '/.lingxi/settings.json' }]), layers_json: '{"project":{}}' }];
  }, []);
  const navCalls = useRef<string[]>([]);
  const [pendingMessagePriority, setPendingMessagePriority] = useState<'now' | 'next' | 'later'>();
  const extensionCalls = useRef<Array<{ domain: string; command: Record<string, unknown> }>>([]);
  const [hookOperation, setHookOperation] = useState<ConfigurationOperationEvent>();
  const [extensionCatalogs, setExtensionCatalogs] = useState<{ plugins?: object | null; skills?: object; document?: object; mcp?: object }>({});
  const pluginAdmin = useCallback(async (command: Record<string, unknown>) => {
    extensionCalls.current.push({ domain: 'plugin', command });
    const payload = typeof command.payload_json === 'string' ? JSON.parse(command.payload_json) : {};
    if (command.action === 'preview_operation' && payload.action === 'marketplace_add') {
      if (payload.source === 'denied/marketplace') throw new Error('Marketplace source is blocked.');
      return { details_json: JSON.stringify({ action: payload.action, target: payload.source, requiresConfirmation: true }) };
    }
    if (command.action === 'apply_operation' && payload.action === 'uninstall') return { details_json: JSON.stringify({ credentialCleanup: { pluginId: payload.plugin, lastScopeRemoved: true } }) };
  }, []);
  const mcpAdmin = useCallback(async (command: Record<string, unknown>) => { extensionCalls.current.push({ domain: 'mcp', command }); }, []);
  const skillAdmin = useCallback(async (command: Record<string, unknown>) => { extensionCalls.current.push({ domain: 'skill', command }); }, []);
  const hookAdmin = useCallback(async (command: { action: string; scope?: string }) => {
    if (command.action !== 'get_document') throw new Error(`Unsupported hook admin fixture action: ${command.action}`);
    // The host returns get_document through a configuration_operation event,
    // not as a command return value. Mirror its current details_json envelope.
    const parseRecord = (raw: string | undefined): Record<string, unknown> => {
      try {
        const value: unknown = JSON.parse(raw ?? '{}');
        return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
      } catch { return {}; }
    };
    const layers = parseRecord(settingsSnapshotEvent?.layers_json);
    const own = parseRecord(typeof layers[command.scope ?? 'local'] === 'string'
      ? layers[command.scope ?? 'local'] as string
      : JSON.stringify(layers[command.scope ?? 'local']));
    const effective = parseRecord(settingsSnapshotEvent?.effective_json);
    const ownHooks = own.hooks && typeof own.hooks === 'object' && !Array.isArray(own.hooks) ? own.hooks : {};
    const effectiveHooks = effective.hooks && typeof effective.hooks === 'object' && !Array.isArray(effective.hooks) ? effective.hooks : {};
    setHookOperation({
      type: 'configuration_operation', domain: 'hook', operation_id: 0,
      status: 'succeeded', effect: 'not_applicable', message: 'Hook document loaded.',
      details_json: JSON.stringify({
        scope: command.scope ?? 'local', revision_sha256: 'a'.repeat(64),
        own_json: JSON.stringify(ownHooks, null, 2), effective_json: JSON.stringify(effectiveHooks, null, 2),
      }),
    });
  }, [settingsSnapshotEvent]);
  const failNextCredential = useRef(false);
  const holdSettingsWrite = useRef(false);
  const releaseSettingsWrite = useRef<(() => void) | null>(null);

  // `useCallback` with empty deps keeps these referentially stable across
  // Fixture re-renders — `SettingsScreen` depends on `bridge.refreshSettingsSnapshot`'s
  // identity in an effect, and a fresh function every render would refire it forever.
  const refreshSettingsSnapshot = useCallback(async () => {
    setRefreshCalls((n) => n + 1);
    setSettingsSnapshotEvent((previous) => previous ?? {
      type: 'settings_snapshot', effective_json: '{}', provenance_json: '{}',
      active_json: '{}', layers_json: '{"user":{},"project":{},"local":{}}',
    } as SettingsSnapshotEvent);
  }, []);
  // Task 18 fix round 1, Important: records its call so a scenario can
  // prove `Permissions.tsx` dispatches through `capturePermissionEdit`'s
  // exact shape end-to-end, not just that the pure function itself
  // returns the right thing in isolation.
  const updatePermissionRules = useCallback(async (destination: string, behavior: string, add: string[], remove: string[]) => {
    setLastPermissionRuleCall({ destination, behavior, add, remove });
  }, []);
  // Task 18 fix round 2: records its call so a scenario can prove WHICH
  // layer a write actually targets and WHAT value it carries — the
  // `PluginToggleRow` ref-across-layer-switch regression this round fixes
  // is only visible by inspecting the patch's VALUE, not just that a write
  // happened.
  const updateEngineSettings = useCallback(async (destination: string, patch: Record<string, unknown>) => {
    if (holdSettingsWrite.current) await new Promise<void>((resolve) => { releaseSettingsWrite.current = resolve; });
    setLastEngineSettingsPatch({ destination, patch });
    setSettingsSnapshotEvent((previous) => {
      const layers = JSON.parse(previous?.layers_json ?? '{}');
      layers[destination] = { ...layers[destination], ...patch };
      const effective = Object.assign({}, ...Object.values(layers));
      return {
        type: 'settings_snapshot', effective_json: JSON.stringify(effective),
        provenance_json: '{}', active_json: JSON.stringify(effective), layers_json: JSON.stringify(layers),
      } as SettingsSnapshotEvent;
    });
  }, []);
  const updateProviderSettings = useCallback(async (patch: Record<string, unknown>) => {
    if (holdSettingsWrite.current) await new Promise<void>((resolve) => { releaseSettingsWrite.current = resolve; });
    setLastProviderSettingsPatch(patch);
    setProviderSettings((previous) => ({ ...previous, ...patch }));
    if (failProviderApply.current) {
      failProviderApply.current = false;
      setProviderSettingsApplyPending(true);
      throw new Error('Provider settings were saved but could not be applied');
    }
    setProviderSettingsApplyPending(false);
  }, []);

  const providerAccounts = useMemo(() => ({ ...providerAccountsMock({ changed: setProviderAccountSnapshot, write: async providerId => {
    if (failNextCredential.current) { failNextCredential.current = false; throw new Error('Simulated credential storage failure'); }
    setCredentialWrites(values => [...values, providerId]);
  } }), queryUsage: async (query: import('../../../../packages/usage/model').ReportQuery) => {
    if (query.provider !== 'anthropic' || query.managementCredential !== 'usage-test' || query.apiKeyId !== 'key_fixture') throw new Error('Unexpected report request');
    return { state: 'available' as const, scope: 'api_key' as const, scopeId: query.apiKeyId, observedAt: Date.now(),
      days: [{day: new Date().toISOString().slice(0,10), provider: query.provider, input: 881, output: 12, cacheRead: 51, cacheWrite: 7}] };
  }, usage: async () => {
    const now = Date.now(), day = 86_400_000;
    const providers = ['openai', 'anthropic', 'local'].map((id, p) => ({
      id, name: ['OpenAI', 'Anthropic', 'Local'][p]!, reporting: p < 2 ? 'admin' as const : null,
      ...(p < 2 ? { history: { state: 'available' as const, scope: 'organization' as const, observedAt: now,
        days: Array.from({ length: 12 }, (_, i) => {
          const n = (1 + (i * 7 + p * 3) % 11) * 1000;
          return { day: new Date(now - i * day).toISOString().slice(0, 10), provider: id,
            input: n * 4, output: n / 2, cacheRead: n * 2, cacheWrite: p ? n / 4 : null };
        }) } } : {}),
    }));
    return { observedAt: now, providers: [...providers, { id:'archive', name:'Archived report', reporting:null,
      history:{state:'available' as const,scope:'project' as const,observedAt:now-12*day,coveredFrom:now-25*day,coveredUntil:now-12*day,
        days:[{day:new Date(now-13*day).toISOString().slice(0,10),provider:'archive',input:null,output:731,cacheRead:null,cacheWrite:null}]}
    }],
      accounts: [{ id: 'pro', provider: 'OpenAI', name: 'ChatGPT Pro', state: 'ready' as const,
        week: { usedPercent: 68, resetsAt: now + 2 * day }, month: { usedPercent: 31, resetsAt: now + 12 * day } }],
    };
  } }), []);
  const bridge = {
    projectSettings,
    activeSession: activeSessionId ? { projectPath: '/test/project', sessionId: activeSessionId } : undefined,
    providerSettings, providerSettingsApplyPending,
    bootstrap: {
      // `settings`/`runtimes`/`versions` below only matter to
      // the Task 16 pages (General/Projects/Diagnostics/About), which the
      // "general" (default) and "diagnostics" page ids in these scenarios
      // now render for real instead of a placeholder — a bootstrap this
      // thin would otherwise throw reading `.settings.theme` etc.
      settings: { version: 1 as const, projects: projectList, pinnedSessions: [] as never[], pendingMessagePriority },
      conversationSpaces: fixtureConversationSpaces({ mode: 'code', projects: projectList,
        selectedProject: hasProject ? '/test/project' : null, activeSession: { projectPath: '/test/project', sessionId: activeSessionId } }),
      projectCatalogs,
      providerAccountSnapshot,
      workspace: hasProject ? { path: '/test/project', trusted: true } : { trusted: false },
      runtimes: [] as never[],
      versions: { app: 'test-app', electron: 'test-electron' },
    },
    desktop: {
      sessions: [],
      activeSessionId: 'session-a',
      models: [],
      modelDetails: [],
      currentModel: 'openai/gpt-5.4',
      providerModelCatalog: [{
        provider_id: 'deepseek', provider_label: 'DeepSeek', models: [],
        definition: { base_url: 'https://api.deepseek.com', protocol: 'open_ai_chat', auth: 'api_key', credential_env: null, default_model_id: 'deepseek-flash', description: 'V4' },
      }],
      conversationControls: null,
      fastMode: false,
      permissionMode: 'default',
      slashCommands: [],
      tasks: {},
      taskOutput: {},
      status: {
        session_id: 'session-a',
        model: 'openai/gpt-5.4',
        n_messages: 2,
        total_cost_usd: 0.125,
        input_tokens: 120,
        output_tokens: 45,
        n_mcp_connected: 1,
        n_mcp_total: 2,
        n_hooks: 1,
        n_agents: 1,
        started_at: '2026-09-02T00:00:00Z',
        cwd: '/test/project',
        status_line: 'ready',
      },
      doctor: {
        checks: [{ name: 'bridge', status: { type: 'pass' } }],
        summary: { passed: 1, warnings: 0, failed: 0 },
      },
      auth: { type: 'signed_out' as const },
      hooks: [],
      agents: [],
      lastCost: null,
      lastCompaction: null,
      lastPermissionResolution: null,
      lastApiRetry: null,
    },
    authState: { type: 'signed_out' as const },
    hooksCatalog: [],
    agentCatalog: [],
    cost: null,
    lastCompaction: null,
    retryState: null,
    connected: connected && !sessionLoading,
    sessionLoading,
    running: false,
    settingsSnapshotEvent,
    // Task 18 pages: `McpServers`/`Skills` call these on MOUNT (not just on
    // a button click), so — unlike the write-side commands below, which
    // only fire on an explicit click these scenarios never make — they must
    // exist here or selecting either page throws through the render.
    mcpServersEvent: null,
    skillsEvent: null,
    skillCatalogEvent: {
      type: 'skill_catalog' as const,
      catalog_json: JSON.stringify({
        entries: [
          { id: '/test/home/.lingxi/skills/release-notes', name: 'release-notes', source: 'user', rootDir: '/test/home/.lingxi/skills', directory: '/test/home/.lingxi/skills/release-notes', writable: true, description: 'Generate polished release notes.' },
          { id: '/test/project/.lingxi/skills/review', name: 'review', source: 'project', rootDir: '/test/project/.lingxi/skills', directory: '/test/project/.lingxi/skills/review', writable: true, description: 'Review the current project.' },
          { id: '<plugin:design>', name: 'design', source: 'plugin', rootDir: '', directory: '<plugin:design>', writable: false, readonlyReason: 'Provided by plugin design@acme.' },
        ],
        trash: [],
      }),
    },
    skillDocumentEvent: {
      type: 'skill_document' as const,
      document_json: JSON.stringify({
        id: '/test/home/.lingxi/skills/release-notes', name: 'release-notes', source: 'user',
        rootDir: '/test/home/.lingxi/skills', directory: '/test/home/.lingxi/skills/release-notes',
        writable: true, revision: 'a'.repeat(64), markdown: '# Release notes\n\nSummarize changes for users.',
      }),
    },
    mcpConfigurationSnapshotEvent: {
      type: 'mcp_configuration_snapshot' as const,
      snapshot_json: JSON.stringify({
        scopes: [
          { scope: 'user', path: '/test/home/.lingxi.json', revision_sha256: 'a'.repeat(64), raw_json: JSON.stringify({ mcpServers: { context7: { type: 'http', url: 'https://mcp.context7.com/mcp', timeout: 30000, alwaysLoad: true } } }) },
          { scope: 'local', path: '/test/project/.lingxi/settings.local.json', revision_sha256: 'b'.repeat(64), raw_json: '{}' },
          { scope: 'project', path: '/test/project/.mcp.json', revision_sha256: 'c'.repeat(64), raw_json: JSON.stringify({ mcpServers: { project_tools: { command: 'npx', args: ['-y', '@acme/project-tools'] } } }) },
        ],
        runtime_servers: [{ name: 'context7', transport: 'http', status: { type: 'connected' } }],
        approval: { enabled_servers: ['project_tools'], disabled_servers: [], enable_all_project_servers: false, revision_sha256: 'd'.repeat(64) },
      }),
    },
    pluginCatalogEvent: {
      type: 'plugin_catalog' as const,
      catalog_json: JSON.stringify({
        installed: [{ id: 'secure@acme', name: 'secure', display_name: 'Secure Tools', version: '1.2.0', path: '/test/home/.lingxi/plugins/cache/acme/secure/1.2.0', description: 'Project automation with secure configuration.', dependencies: ['shared@acme'], config_schema_json: JSON.stringify({ fields: { TOKEN: { type: 'string', title: 'API token', description: 'Stored in the system credential manager.', sensitive: true, required: true }, REGION: { type: 'string', title: 'Region', description: 'Service region.' } } }), secret_configured: { TOKEN: true } }],
        available: [{ id: 'review@acme', name: 'review', marketplace: 'acme', version: '2.0.0', description: 'Automated review workflows.', installed: false, upgrade_available: false }],
        marketplaces: [{ name: 'acme', source_json: '"acme/plugins"', install_location: '/test/marketplaces/acme' }],
        policies_json: JSON.stringify({ strictKnownMarketplaces: false, allowedMarketplaces: ['acme'] }, null, 2),
        revisions: { user: 'a'.repeat(64), project: 'b'.repeat(64), local: 'c'.repeat(64) },
      }),
    } as { type: 'plugin_catalog'; catalog_json: string } | undefined,
    configurationOperations: hookOperation ? { hook: hookOperation } : {},
    refreshMcpServers: noopAsyncVoid,
    refreshSkills: noopAsyncVoid,
    refreshHooks: noopAsyncVoid,
    refreshAgents: noopAsyncVoid,
    restartBridge: async () => { navCalls.current.push('restart'); },
    refreshSettingsSnapshot,
    refresh: noopAsyncVoid,
    refreshDiagnostics: readDiagnostics,
    copyDiagnostics: noopAsyncVoid,
    exportDiagnostics: noopAsyncNull,
    addProject: noopAsyncNull,
    removeProject: noopAsyncVoid,
    // 记录而不是空实现：设置页的项目切换器必须**既**激活项目**又**真的把引擎
    // 落到那个项目上（`activateProject` 单独用只改元数据，不换引擎进程）。
    // 只有把三个调用都记下来，场景才能证明这件事，而不是只证明「点了没报错」。
    activateProject: async (path: string) => { navCalls.current.push(`activate:${path}`); return { path }; },
    openSession: async (path: string, sessionId: string) => { navCalls.current.push(`open:${path}:${sessionId}`); return true; },
    newSession: async (path?: string) => { navCalls.current.push(`new:${path ?? ''}`); return 'new-session'; },
    listProjectSessions: async (path: string) => { navCalls.current.push(`list:${path}`); return projectCatalogs[path] ?? { sessions: [] }; },
    setThemePreference: noopAsyncVoid,
    setPendingMessagePriority: async (priority: 'now' | 'next' | 'later') => setPendingMessagePriority(priority),
    // `voice` (Task 9 of the desktop-audio-capability plan) joined the
    // `page-content` scenario's list alongside the Task 18 pages — same
    // reasoning as the "write-side commands" block below: no scenario here
    // clicks a voice-preference control yet, but rendering the page reads
    // `bridge.openSystemSettings`/`setVoicePreferences` off this object, so
    // they need to exist or selecting "voice" throws through the render.
    openSystemSettings: noopAsyncVoid,
    setVoicePreferences: noopAsyncVoid,
    // The voice page's microphone row now asks the MAIN process for the OS
    // grant (there is no honest renderer-side source — see
    // `shared/microphoneAccess.ts`). This stub has no main process behind it,
    // so it answers the same thing production answers when the host is
    // unreachable: "cannot determine".
    microphonePermission: async () => 'unavailable' as const,
    sessionRuntimeStatus: () => undefined,
    forceCompact: noopAsyncVoid,
    clearSession: noopAsyncVoid,
    // Write-side commands for Task 18's pages — none of these scenarios
    // click a save/add/remove button on them, but they are here so a future
    // scenario that does doesn't have to rediscover this same crash.
    updateEngineSettings,
    updateProviderSettings,
    providerAccounts,
    refreshModelPicker: noopAsyncVoid,
    setModelPickerVisibility: noopAsyncVoid,
    updatePermissionRules,
    setDefaultPermissionMode: noopAsyncVoid,
    updateWorkspaceDirectories: noopAsyncVoid,
    upsertMcpServer: noopAsyncVoid,
    removeMcpServer: noopAsyncVoid,
    skillAdmin,
    mcpAdmin,
    hookAdmin,
    fusionAdmin: noopAsyncVoid,
    fusionCatalogEvent: { type: 'fusion_catalog' as const, catalog_json: JSON.stringify({
      scopes: ['user', 'project', 'local'].map(scope => ({ scope, path: `/test/${scope}/settings.json`, revision: 'a'.repeat(64), globals: {}, strategies: [] })),
      effective_globals: {}, default_strategy: null, diagnostics: [],
    }) },
    pluginAdmin,
    setPluginSecret: async () => ({ pluginId: 'secure@acme', key: 'TOKEN', configured: true, masked: '••••••••', restartRequired: false }),
    cleanupPluginSecretsAfterUninstall: async (pluginId: string) => { extensionCalls.current.push({ domain: 'credential', command: { action: 'cleanup', pluginId } }); return { status: 'cleared' as const }; },
    clearPluginSecret: async () => ({ pluginId: 'secure@acme', key: 'TOKEN', configured: false, restartRequired: false }),
    runSlashCommand: async (command: string) => { navCalls.current.push(`slash:${command}`); return true; },
  };

  if (extensionCatalogs.plugins === null) bridge.pluginCatalogEvent = undefined;
  else if (extensionCatalogs.plugins && bridge.pluginCatalogEvent) bridge.pluginCatalogEvent.catalog_json = JSON.stringify(extensionCatalogs.plugins);
  if (extensionCatalogs.mcp) bridge.mcpConfigurationSnapshotEvent.snapshot_json = JSON.stringify(extensionCatalogs.mcp);
  if (extensionCatalogs.skills) bridge.skillCatalogEvent.catalog_json = JSON.stringify(extensionCatalogs.skills);
  if (extensionCatalogs.document) bridge.skillDocumentEvent.document_json = JSON.stringify(extensionCatalogs.document);

  useEffect(() => {
    window.__settingsScreenTest = {
      selectPage: async (id: string) => {
        if (!document.querySelector(`[data-nav-page="${id}"]`)) {
          (document.querySelector('[aria-label="All settings"]') as HTMLButtonElement | null)?.click();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        const button = document.querySelector(`[data-nav-page="${id}"]`) as HTMLButtonElement | null;
        if (!button) throw new Error(`Settings navigation item ${id} is missing`);
        button.click();
        // Settings pages load lazily in Electron. The selected title and layer
        // context can render before Suspense mounts the page's actual controls.
        const deadline = performance.now() + 8_000;
        while (performance.now() < deadline) {
          const selected = document.querySelector(`[data-nav-page="${id}"][aria-current="page"]`);
          const content = document.querySelector('.settings-content-inner');
          const body = content && [...content.children].some((child) =>
            !child.matches('.settings-page-header, [data-testid="layer-context"], [data-testid="settings-snapshot-error"]')
            && child.getClientRects().length > 0);
          if (selected && body) return;
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(`Settings page ${id} did not finish rendering`);
      },
      setExtensionCatalogs,
      holdProjectRead: (path: string) => { heldScope.current = { path }; },
      failNextProjectMcp: () => { failProjectMcp.current = true; },
      releaseProjectRead: () => { heldScope.current?.resume?.(); heldScope.current = undefined; },
      setHasProject,
      setConnected,
      setSessionLoading,
      setActiveSession: (sessionId: string) => { setActiveSessionId(sessionId); setSettingsSnapshotEvent(null); },
      failNextCredential: () => { failNextCredential.current = true; },
      failNextProviderApply: () => { failProviderApply.current = true; },
      setProviderSettings,
      holdSettingsWrite: () => { holdSettingsWrite.current = true; },
      releaseSettingsWrite: () => { holdSettingsWrite.current = false; releaseSettingsWrite.current?.(); },
      setSnapshot: (effective: Record<string, unknown>, active: Record<string, unknown>) => {
        setSettingsSnapshotEvent({
          type: 'settings_snapshot',
          effective_json: JSON.stringify(effective),
          provenance_json: JSON.stringify(Object.fromEntries(Object.keys(effective).map((key) => [key, 'user']))),
          active_json: JSON.stringify(active),
        } as SettingsSnapshotEvent);
      },
      // Task 18 fix round 1 (Critical regression test): each layer's OWN
      // raw map, keyed exactly like the wire's `layers_json` — lets a
      // scenario put a DIFFERENT value under the same settings key in two
      // layers, the precondition for reproducing "switching layers doesn't
      // re-seed a page's own draft state" (`ToolsAgent`/`Plugins` both had
      // this bug). `effective` is a naive last-object-wins shallow merge
      // across the given layers — good enough for these scenarios, which
      // only ever care about one key at a time.
      setLayeredSnapshot: (layers: Record<string, Record<string, unknown>>, activeOverride?: Record<string, unknown>) => {
        const effective: Record<string, unknown> = {};
        for (const layerValues of Object.values(layers)) Object.assign(effective, layerValues);
        setSettingsSnapshotEvent({
          type: 'settings_snapshot',
          effective_json: JSON.stringify(effective),
          provenance_json: JSON.stringify(Object.fromEntries(Object.keys(effective).map((key) => [key, 'user']))),
          active_json: JSON.stringify(activeOverride ?? effective),
          layers_json: JSON.stringify(layers),
        } as SettingsSnapshotEvent);
      },
      clickLayerTab: (layer: string) => {
        (document.querySelector(`[data-layer="${layer}"]`) as HTMLButtonElement | null)?.click();
      },
      // React 16+ tracks whether an input's `value` was set through its own
      // patched setter to decide whether to fire its synthetic `onChange` —
      // a plain `el.value = x` followed by a raw `dispatchEvent` is silently
      // ignored. Going through the underlying native setter first is the
      // standard workaround.
      setFieldValue: (selector: string, value: string) => {
        const field = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
        if (!field) return;
        const proto = field.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter?.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      },
      getFieldValue: (selector: string) => (document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? null,
      // Task 18 fix round 2: proves a REMOUNT happened (the DOM node itself
      // was destroyed and recreated), as distinct from an ordinary
      // prop/value update on the SAME node — which is exactly the
      // distinction `key={editingLayer}` (`SettingsScreen.tsx`) exists to
      // draw. An expando property survives React patching an existing DOM
      // node's attributes/value; it does NOT survive React tearing the node
      // down and creating a fresh one for a changed `key`. Deliberately NOT
      // focus-based: clicking the layer-switcher tab to change layers would
      // itself move `document.activeElement` to the tab button regardless
      // of whether the PAGE remounted, so focus can't discriminate here.
      markElement: (selector: string, value: string) => {
        const el = document.querySelector(selector) as (Element & { __lingxiTestMarker?: string }) | null;
        if (el) el.__lingxiTestMarker = value;
      },
      readElementMarker: (selector: string) => {
        const el = document.querySelector(selector) as (Element & { __lingxiTestMarker?: string }) | null;
        return el ? (el.__lingxiTestMarker ?? null) : 'element-not-found';
      },
      setSettingsFiles: (files: unknown[]) => {
        setSettingsSnapshotEvent(previous => ({ type: 'settings_snapshot', effective_json: '{}', provenance_json: '{}', ...previous, files_json: JSON.stringify(files) } as SettingsSnapshotEvent));
      },
      setProjectList: (
        paths: string[],
        catalogs: Record<string, { sessions: Array<{ uuid: string; title: string; modified_rfc3339: string; message_count: number }> }> = {},
      ) => { setProjectList(paths); setProjectCatalogs(catalogs); },
      clickTestId: (testId: string) => {
        (document.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null)?.click();
      },
      clickProjectOption: (path: string) => {
        (document.querySelector(`[data-project-option="${path}"]`) as HTMLButtonElement | null)?.click();
      },
      setMalformedSnapshot: () => {
        setSettingsSnapshotEvent({
          type: 'settings_snapshot',
          effective_json: '{not json',
          provenance_json: '{}',
        } as SettingsSnapshotEvent);
      },
      close: () => setCloseCalls((n) => n + 1),
      openSettings: () => setOpen(true),
      closeSettings: () => setOpen(false),
      focusOpener: () => (document.getElementById('opener') as HTMLButtonElement | null)?.focus(),
      state: () => ({
        settingsSnapshotReady: settingsSnapshotEvent !== null,
        pluginCatalogReady: bridge.pluginCatalogEvent !== undefined,
        hasLayerSwitcher: Boolean(document.querySelector('[data-testid="layer-switcher"]')),
        userDisabled: (document.querySelector('[data-layer="user"]') as HTMLButtonElement | null)?.disabled ?? null,
        projectDisabled: (document.querySelector('[data-layer="project"]') as HTMLButtonElement | null)?.disabled ?? null,
        localDisabled: (document.querySelector('[data-layer="local"]') as HTMLButtonElement | null)?.disabled ?? null,
        layerSwitcherReasonText: document.querySelector('[data-testid="layer-switcher-disabled-reason"]')?.textContent ?? null,
        layerDescriptionText: document.querySelector('[data-testid="layer-description"]')?.textContent ?? null,
        layerProjectName: document.querySelector('[data-testid="layer-project-name"]')?.textContent ?? null,
        layerProjectPath: document.querySelector('[data-testid="layer-project-path"]')?.textContent ?? null,
        layerProjectUnknown: document.querySelector('[data-testid="layer-project-unknown"]')?.textContent ?? null,
        hasProjectPicker: Boolean(document.querySelector('[data-testid="layer-project-picker"]')),
        projectSwitchWarning: document.querySelector('[data-testid="layer-project-switch-warning"]')?.textContent ?? null,
        navCalls: [...navCalls.current],
        projectReads: [...projectReads.current],
        activeChat: activeSessionId,
        extensionCalls: [...extensionCalls.current],
        hasBanner: Boolean(document.querySelector('[data-testid="settings-pending-banner"]')),
        placeholderKind: document.querySelector('[data-testid="page-placeholder"]')?.getAttribute('data-placeholder-kind') ?? null,
        hasSnapshotError: Boolean(document.querySelector('[data-testid="settings-snapshot-error"]')),
        activeElementAriaLabel: document.activeElement instanceof HTMLElement ? document.activeElement.getAttribute('aria-label') : null,
        activeElementId: document.activeElement instanceof HTMLElement ? document.activeElement.id : null,
        dialogPresent: Boolean(document.querySelector('[role="dialog"]')),
        refreshCalls,
        closeCalls,
        lastPermissionRuleCall,
        lastEngineSettingsPatch,
        lastProviderSettingsPatch,
        providerSettings,
        credentialWrites,
        providerAccountSnapshot,
      }),
    };
    return () => { delete window.__settingsScreenTest; };
  }, [activeSessionId, refreshCalls, closeCalls, lastPermissionRuleCall, lastEngineSettingsPatch, lastProviderSettingsPatch, providerSettings, credentialWrites, providerAccountSnapshot, settingsSnapshotEvent, extensionCatalogs]);

  return (
    <Theme.Provider value={tokens(fixtureTheme === 'dark')}>
      <div>
        <button type="button" id="opener">Open settings</button>
        {open && (
          <SettingsScreen
            bridge={bridge as never}
            theme={fixtureTheme}
            onTheme={() => {}}
            onClose={() => { setCloseCalls((n) => n + 1); setOpen(false); }}
          />
        )}
      </div>
    </Theme.Provider>
  );
}

declare global {
  interface Window {
    __settingsScreenTest?: {
      selectPage(id: string): Promise<void>;
      setExtensionCatalogs(catalogs: { plugins?: object | null; skills?: object; document?: object; mcp?: object }): void;
      holdProjectRead(path: string): void;
      failNextProjectMcp(): void;
      releaseProjectRead(): void;
      setHasProject(value: boolean): void;
      setConnected(value: boolean): void;
      setSessionLoading(value: boolean): void;
      setActiveSession(sessionId: string): void;
      failNextCredential(): void;
      failNextProviderApply(): void;
      setProviderSettings(settings: Record<string, unknown>): void;
      holdSettingsWrite(): void;
      releaseSettingsWrite(): void;
      setSnapshot(effective: Record<string, unknown>, active: Record<string, unknown>): void;
      setLayeredSnapshot(layers: Record<string, Record<string, unknown>>, activeOverride?: Record<string, unknown>): void;
      clickLayerTab(layer: string): void;
      setFieldValue(selector: string, value: string): void;
      getFieldValue(selector: string): string | null;
      markElement(selector: string, value: string): void;
      readElementMarker(selector: string): string | null;
      setProjectList(
        paths: string[],
        catalogs?: Record<string, { sessions: Array<{ uuid: string; title: string; modified_rfc3339: string; message_count: number }> }>,
      ): void;
      clickTestId(testId: string): void;
      clickProjectOption(path: string): void;
      setMalformedSnapshot(): void;
      close(): void;
      openSettings(): void;
      closeSettings(): void;
      focusOpener(): void;
      state(): {
        settingsSnapshotReady: boolean;
        hasLayerSwitcher: boolean;
        userDisabled: boolean | null;
        projectDisabled: boolean | null;
        localDisabled: boolean | null;
        layerSwitcherReasonText: string | null;
        layerDescriptionText: string | null;
        layerProjectName: string | null;
        layerProjectPath: string | null;
        layerProjectUnknown: string | null;
        hasProjectPicker: boolean;
        projectSwitchWarning: string | null;
        navCalls: string[];
        projectReads: string[];
        activeChat: string;
        extensionCalls: Array<{ domain: string; command: Record<string, unknown> }>;
        hasBanner: boolean;
        placeholderKind: string | null;
        hasSnapshotError: boolean;
        activeElementAriaLabel: string | null;
        activeElementId: string | null;
        dialogPresent: boolean;
        refreshCalls: number;
        closeCalls: number;
        lastPermissionRuleCall: unknown;
        lastEngineSettingsPatch: unknown;
        lastProviderSettingsPatch: unknown;
        providerSettings: unknown;
        credentialWrites: string[];
        providerAccountSnapshot: unknown;
      };
    };
  }
}

createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>);
