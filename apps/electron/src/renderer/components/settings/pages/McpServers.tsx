import { currentLocale, tr } from '../../../i18n/locale';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { McpStatusDto, WritableScopeDto } from '@lingxi/bridge-client';
import { ExtensionGlyph } from './ExtensionHubIcons';
import { useSettingsDraftGuard } from '../useSettingsDraftGuard';
import { Row } from '../rows';
import { useT } from '../../../theme/ThemeContext';
import type { PageContentProps } from '../SettingsScreen';
import { parseJsonObjectInput } from '../jsonInput';
import { publicExtensionItems, publicExtensionText, type PublicExtensionItem } from '../../../../shared/publicExtensionDirectory';
import { mcpPrepareRequest } from '../../../../shared/mcpPrepare';
import { ghostButtonStyle, inputStyle } from './ghostButton';
import { ExtensionCatalogTabs, ExtensionHubLayout, ExtensionHubHeader, ExtensionRecommendationCard, ExtensionRecommendationGroups, useExtensionCategoryFilter, useExtensionCatalogView, useExtensionHubNavigation } from './ExtensionHub';
import { ExtensionDetails, ExtensionRemovalConfirmation } from './ExtensionDetails';
import {
  adminRecordCommand,
  asRecord,
  asString,
  asStringArray,
  DomainOperationBanner,
  Field,
  managerDetailStyle,
  nextConfigurationOperationId,
  noteStyle,
  parseEventEnvelope,
  prettyJson,
  secondaryMetaStyle,
  SourcePill,
  textareaStyle,
} from './configurationAdmin';

export { parseJsonObjectInput };

const MCP_SCOPE_DESCRIPTIONS: Record<WritableScopeDto, string> = {
  user: 'mcp_scope_user_desc',
  local: 'mcp_scope_local_desc',
  project: 'mcp_scope_project_desc',
};

const DESKTOP_PLATFORMS = new Set(['macos', 'windows', 'linux']);
const DEFAULT_MCP_CONFIG = { command: 'npx', args: ['-y', 'package-name'] };
type PublicDirectoryText = (typeof publicExtensionItems)[number]['description'];
type McpRuntimeStatusDto = McpStatusDto | 'connected' | 'disconnected';

function localizedDirectoryText(value?: PublicDirectoryText): string {
  return value ? publicExtensionText(value, currentLocale()) : '';
}

function mcpScopeLabel(scope: WritableScopeDto): string {
  return tr(scope === 'user' ? 'settings_parity_user_layer' : scope === 'project' ? 'cron_run_project_label' : 'settings_parity_local_layer');
}

function directorySearchText(item: (typeof publicExtensionItems)[number]): string {
  return [
    item.name,
    item.publisher,
    tr(`extension_directory_category_${item.category}`),
    localizedDirectoryText(item.description),
    localizedDirectoryText(item.requirements),
    item.sourceUrl,
    item.documentationUrl,
  ].filter(Boolean).join(' ').toLowerCase();
}

export function matchesPublicMcpDirectoryEntry(
  entry: Pick<McpEntry, 'name' | 'config'>,
  item: PublicExtensionItem,
): boolean {
  if (!item.mcp || entry.name !== item.mcp.name) return false;
  return mcpConnectionIdentityMatches(entry.config, item.mcp.config);
}

function mcpConnectionIdentityMatches(left: Record<string, unknown>, right: Readonly<Record<string, unknown>>): boolean {
  const identityFields = ['command', 'args', 'url', 'type', 'transport'] as const;
  const fields = identityFields.filter((field) => (
    Object.prototype.hasOwnProperty.call(left, field) || Object.prototype.hasOwnProperty.call(right, field)
  ));
  return fields.length > 0 && fields.every((field) => (
    Object.prototype.hasOwnProperty.call(left, field)
    && Object.prototype.hasOwnProperty.call(right, field)
    && JSON.stringify(left[field]) === JSON.stringify(right[field])
  ));
}

export type PublicMcpDirectoryAction =
  | { kind: 'configured'; entry: McpEntry }
  | { kind: 'configure'; conflicts: McpEntry[] }
  | { kind: 'documentation' };

export function decidePublicMcpDirectoryAction(
  item: PublicExtensionItem,
  entries: readonly McpEntry[],
  preferredScope: WritableScopeDto,
): PublicMcpDirectoryAction {
  if (!item.mcp) return { kind: 'documentation' };
  const matching = entries.filter((entry) => matchesPublicMcpDirectoryEntry(entry, item));
  if (matching.length > 0) {
    return { kind: 'configured', entry: matching.find((entry) => entry.scope === preferredScope) ?? matching[0]! };
  }
  return { kind: 'configure', conflicts: entries.filter((entry) => entry.name === item.mcp!.name) };
}

export function mcpRuntimeStatusLabel(status: unknown): string | null {
  if (status === 'connected') return tr('desktop_extension_mcp_status_connected');
  if (status === 'disconnected') return tr('desktop_extension_mcp_status_disconnected');
  const statusRecord = asRecord(status);
  if (statusRecord.type === 'connected') return tr('desktop_extension_mcp_status_connected');
  if (statusRecord.type === 'disconnected') return tr('desktop_extension_mcp_status_disconnected');
  if (statusRecord.type === 'error') {
    const reason = asString(statusRecord.reason);
    return reason ? tr('desktop_extension_mcp_status_error', reason) : tr('desktop_extension_mcp_status_error_unknown');
  }
  return null;
}

interface ScopeSnapshot {
  scope: WritableScopeDto;
  path: string;
  revision_sha256: string;
  raw_json: string;
}

interface McpRuntimeServer {
  name: string;
  status: McpRuntimeStatusDto;
  transport?: string;
  source?: string;
  writable?: boolean;
  read_only_reason?: string;
}

interface McpSnapshotEnvelope {
  scopes?: ScopeSnapshot[];
  runtime_servers?: McpRuntimeServer[];
  approval?: {
    enabled_servers?: string[];
    disabled_servers?: string[];
    enable_all_project_servers?: boolean;
    revision_sha256?: string;
  };
}

interface McpEntry {
  id: string;
  scope: WritableScopeDto;
  name: string;
  config: Record<string, unknown>;
  path: string;
  revision_sha256: string;
}

type Selection = { kind: 'list' } | { kind: 'directory'; id: string } | { kind: 'server'; id: string } | { kind: 'create'; scope: WritableScopeDto; directoryItemId?: string; importId?: string | number };

function callMcpAdmin(bridge: PageContentProps['bridge'], command: unknown) {
  const admin = (bridge as { mcpAdmin?: (payload: unknown) => Promise<unknown> }).mcpAdmin;
  return typeof admin === 'function' ? admin(command as never) : Promise.resolve();
}

function parseSnapshot(bridge: PageContentProps['bridge']): McpSnapshotEnvelope {
  return parseEventEnvelope<McpSnapshotEnvelope>(bridge.mcpConfigurationSnapshotEvent?.snapshot_json, {
    scopes: [],
    runtime_servers: (bridge.mcpServersEvent?.servers ?? []).map((server) => ({
      name: server.name,
      status: server.status,
      transport: server.transport,
    })),
    approval: {},
  });
}

// A successful save may reorder object keys on the way through the bridge.
function canonicalConfig(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

function parseEntries(snapshot: McpSnapshotEnvelope): McpEntry[] {
  return (snapshot.scopes ?? []).flatMap((scope) => {
    try {
      const parsed = JSON.parse(scope.raw_json) as Record<string, unknown>;
      const servers = asRecord(parsed.mcpServers ?? (scope.scope === 'project' ? parsed : {}));
      return Object.entries(servers).map(([name, config]) => ({
        id: `${scope.scope}:${name}`,
        scope: scope.scope,
        name,
        config: asRecord(config),
        path: scope.path,
        revision_sha256: scope.revision_sha256,
      }));
    } catch {
      return [];
    }
  });
}

function inferTransport(config: Record<string, unknown>): string {
  if (asString(config.type)) return asString(config.type);
  if (asString(config.transport)) return asString(config.transport);
  if (asString(config.url)) return 'http';
  if (asString(config.command)) return 'stdio';
  return 'custom';
}

function JsonPropertyEditor({
  t,
  label,
  value,
  raw,
  onEdit,
}: {
  t: ReturnType<typeof useT>;
  label: string;
  value: unknown;
  raw: string | undefined;
  onEdit: (text: string) => void;
}) {
  const text = raw ?? prettyJson(value);
  let error: string | null = null;
  try {
    JSON.parse(text);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : tr('desktop_extension_invalid_json');
  }
  return (
    <Field t={t} label={label}>
      <textarea
        value={text}
        onChange={(event) => onEdit(event.target.value)}
        rows={5}
        style={textareaStyle(t, 5)}
        aria-label={`mcp-${label}`}
      />
      {error && <div role="alert" style={secondaryMetaStyle(t)}>{error}</div>}
    </Field>
  );
}

export function McpServers({ bridge, editingLayer, extensionScopes, onNavigate, onRegisterNavigationRequest, onClose, onRegisterCloseRequest, linkRequest }: PageContentProps) {
  const t = useT();
  const adminAvailable = typeof (bridge as { mcpAdmin?: unknown }).mcpAdmin === 'function';
  const snapshot = useMemo(() => parseSnapshot(bridge), [bridge.mcpConfigurationSnapshotEvent?.snapshot_json, bridge.mcpServersEvent?.servers]);
  const operation = bridge.configurationOperations?.mcp ?? null;
  const entries = useMemo(() => parseEntries(snapshot), [snapshot]);
  const scopes = snapshot.scopes ?? [];
  const approval = snapshot.approval ?? {};
  const { enabled, disabled, byName } = useMemo(() => {
    const byName = new Map<string, McpRuntimeServer>();
    for (const row of snapshot.runtime_servers ?? []) {
      if (!byName.has(row.name)) byName.set(row.name, row);
    }
    return { byName, enabled: new Set(asStringArray(snapshot.approval?.enabled_servers)),
      disabled: new Set(asStringArray(snapshot.approval?.disabled_servers)) };
  }, [snapshot]);
  const appliedLink = useRef<string>();
  const [selection, setSelection] = useState<Selection>({ kind: 'list' });
  const [catalogTab, setCatalogTab] = useExtensionCatalogView(extensionScopes, 'public');
  const [search, setSearch] = useState('');
  const [draftScope, setDraftScope] = useState<WritableScopeDto>(editingLayer === 'project' ? 'project' : 'user');
  const [creating, setCreating] = useState<{ id: string; operation: number; config: string; text: string; before: string } | null>(null);
  const [jsonFields, setJsonFields] = useState<Record<string, string>>({});
  const invalidFields = Object.values(jsonFields).some((text) => {
    try { JSON.parse(text); return false; } catch { return true; }
  });
  const [baseline, setBaseline] = useState<McpEntry | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftConfigText, setDraftConfigText] = useState(prettyJson(DEFAULT_MCP_CONFIG));
  const [argumentRows, setArgumentRows] = useState<string[]>(['-y', 'package-name']);
  const [environmentRows, setEnvironmentRows] = useState<Array<{ key: string; value: string }>>([{ key: '', value: '' }]);
  const [pageError, setPageError] = useState<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState<Selection | null>(null);
  const [pendingHubPage, setPendingHubPage] = useState<{ pageId: string; pluginId?: string } | null>(null);
  const [removingEntry, setRemovingEntry] = useState<McpEntry | null>(null);
  const [removing, setRemoving] = useState(false);
  /** The server whose npx/uvx package is being installed before it is saved. */
  const [preparing, setPreparing] = useState<string | null>(null);

  useEffect(() => {
    if (adminAvailable) void callMcpAdmin(bridge, adminRecordCommand('get_snapshot'))
      .catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_refresh_tools_failed')));
    else void bridge.refreshMcpServers();
  }, [adminAvailable, bridge.mcpAdmin, bridge.refreshMcpServers]);

  useEffect(() => {
    if (selection.kind === 'server' && !entries.some((entry) => entry.id === selection.id)) {
      if (baseline?.id === selection.id && (invalidFields || draftConfigText !== prettyJson(baseline.config))) return;
      setSelection({ kind: 'list' });
    }
  }, [entries, selection]);

  useEffect(() => {
    if (!creating || operation?.operation_id !== creating.operation) return;
    if (operation.status === 'failed' || selection.kind !== 'create') {
      setCreating(null);
      return;
    }
    const saved = entries.find(entry => entry.id === creating.id);
    if (operation.status !== 'succeeded' || !saved || saved.revision_sha256 === creating.before) return;
    setCreating(null);
    if (saved.scope === draftScope && saved.name === draftName.trim() &&
        canonicalConfig(saved.config) === creating.config && creating.text === draftConfigText && !invalidFields) {
      setSelection({ kind: 'server', id: saved.id });
    }
  }, [creating, operation, entries, selection, draftScope, draftName, draftConfigText, invalidFields]);

  const incoming = selection.kind === 'server' ? entries.find((entry) => entry.id === selection.id) : undefined;
  const selected = incoming ?? (selection.kind === 'server' && baseline?.id === selection.id ? baseline : null);
  const publicMcpItems = useMemo(() => publicExtensionItems.filter((item) => (
    item.kind === 'mcp' && item.platforms.some((platform) => DESKTOP_PLATFORMS.has(platform))
  )), []);
  const selectedDirectoryItem = selection.kind === 'create' && selection.directoryItemId
    ? publicMcpItems.find((item) => item.id === selection.directoryItemId) ?? null
    : null;
  const initialCreateName = selectedDirectoryItem?.mcp?.name ?? '';
  const initialCreateConfigText = prettyJson(selectedDirectoryItem?.mcp?.config ?? DEFAULT_MCP_CONFIG);
  const newServerScope = editingLayer === 'project' ? 'project' : 'user';
  const currentScope = selected?.scope ?? (selection.kind === 'create' ? selection.scope : draftScope);

  function replaceDraft(text: string) {
    setJsonFields({});
    setDraftConfigText(text);
    let config: Record<string, unknown>;
    try {
      config = asRecord(JSON.parse(text));
    } catch {
      // Keep incomplete JSON editable. Structured controls require valid JSON.
      return;
    }
    setArgumentRows(Array.isArray(config.args) ? config.args.map(String) : []);
    const env = Object.entries(asRecord(config.env)).map(([key, value]) => ({ key, value: asString(value) }));
    setEnvironmentRows(env.length ? env : [{ key: '', value: '' }]);
  }

  useEffect(() => {
    if (incoming) {
      // Keep the original revision while dirty, including across approval snapshots.
      if (baseline?.id === incoming.id && (invalidFields || (draftConfigText !== prettyJson(baseline.config)
          && draftConfigText !== prettyJson(incoming.config)))) return;
      setBaseline(incoming);
      setDraftName(incoming.name);
      replaceDraft(prettyJson(incoming.config));
      return;
    }
    if (selection.kind !== 'server') setBaseline(null);
    if (selection.kind === 'create') {
      if (selection.importId !== undefined && linkRequest?.kind === 'mcp' &&
          selection.importId === linkRequest.requestId && linkRequest.payload) {
        const payload = linkRequest.payload;
        setDraftName(asString(payload.name));
        replaceDraft(prettyJson(asRecord(payload.config ?? payload.server ?? payload)));
        return;
      }
      setDraftName(selectedDirectoryItem?.mcp?.name ?? '');
      replaceDraft(prettyJson(selectedDirectoryItem?.mcp?.config ?? DEFAULT_MCP_CONFIG));
    }
  }, [incoming, selection.kind, selectedDirectoryItem, selection.kind === 'create' ? selection.importId : undefined]);

  useEffect(() => {
    if (selected) setDraftScope(selected.scope);
    else if (selection.kind === 'create') setDraftScope(selection.scope);
  }, [selected?.scope, selection.kind, selection.kind === 'create' ? selection.scope : undefined]);

  useEffect(() => {
    if (linkRequest?.kind !== 'mcp' || appliedLink.current === linkRequest.requestId) return;
    if (linkRequest.payload) {
      appliedLink.current = linkRequest.requestId;
      setSelection({ kind: 'create', importId: linkRequest.requestId, scope: linkRequest.scope === 'project' || linkRequest.scope === 'local' ? linkRequest.scope : 'user' });
    } else if (scopes.length) {
      appliedLink.current = linkRequest.requestId;
      const matches = entries.filter(entry => (entry.id === linkRequest.id || entry.name === linkRequest.id) && (!linkRequest.scope || entry.scope === linkRequest.scope));
      if (matches.length === 1) setSelection({ kind: 'server', id: matches[0]!.id });
      else setPageError(matches.length ? tr('desktop_extension_mcp_ambiguous') : tr('desktop_extension_mcp_unavailable'));
    }
  }, [linkRequest, entries, scopes.length]);
  const dirty = (selection.kind === 'server' || selection.kind === 'create') && (invalidFields || (selected
    ? draftConfigText !== prettyJson((baseline?.id === selected.id ? baseline : selected).config)
    : draftName.trim() !== initialCreateName || draftConfigText !== initialCreateConfigText));
  const closePrompt = useSettingsDraftGuard({ onClose, onNavigate, onRegisterCloseRequest }, dirty);
  const requestHubNavigation = (pageId: string, pluginId?: string) => {
    if (dirty) {
      setPendingHubPage({ pageId, pluginId });
      return;
    }
    onNavigate(pageId, pluginId);
  };
  useExtensionHubNavigation(onRegisterNavigationRequest, requestHubNavigation);
  const discardAndNavigate = () => {
    if (!pendingHubPage) return;
    setPendingSelection(null);
    setSelection({ kind: 'list' });
    setDraftScope('user');
    setDraftName('');
    replaceDraft(prettyJson(DEFAULT_MCP_CONFIG));
    onNavigate(pendingHubPage.pageId, pendingHubPage.pluginId);
    setPendingHubPage(null);
  };
  const navigationPrompt = pendingHubPage && (
    <div role="alert" style={noteStyle(t, 'warn')}>
      {tr('desktop_extension_unsaved_mcp')} <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button type="button" onClick={discardAndNavigate} style={ghostButtonStyle(t)}>{tr('desktop_extension_discard_switch')}</button>
        <button type="button" onClick={() => setPendingHubPage(null)} style={ghostButtonStyle(t, false, true)}>{tr('desktop_extension_continue_editing')}</button>
      </div>
    </div>
  );
  const draftConfig = useMemo(() => {
    try {
      const parsed = JSON.parse(draftConfigText) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }, [draftConfigText]);
  const publicMcpConflicts = selectedDirectoryItem?.mcp && draftConfig
    ? entries.filter((entry) => entry.name === draftName.trim() && !mcpConnectionIdentityMatches(entry.config, draftConfig))
    : [];
  const sameScopePublicMcpConflict = publicMcpConflicts.find((entry) => entry.scope === draftScope);
  const otherScopeConflictLabels = [...new Set(publicMcpConflicts.filter((entry) => entry.scope !== draftScope).map((entry) => mcpScopeLabel(entry.scope)))];
  const updateConfig = (key: string, value: unknown) => {
    if (!draftConfig) {
      setPageError(tr('desktop_extension_fix_json'));
      return;
    }
    const next = { ...draftConfig };
    if (value === undefined) delete next[key];
    else next[key] = value;
    setDraftConfigText(prettyJson(next));
    setPageError(null);
  };
  const editJson = (key: string, text: string) => {
    setJsonFields((fields) => ({ ...fields, [key]: text }));
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return; }
    updateConfig(key, parsed);
  };
  const transport = draftConfig ? inferTransport(draftConfig) : 'custom';
  const setTransport = (nextTransport: string) => {
    if (invalidFields) { setPageError(tr('desktop_extension_fix_json')); return; }
    setJsonFields({});
    if (!draftConfig) return;
    const next = { ...draftConfig };
    if (nextTransport === 'stdio') {
      delete next.type;
      delete next.transport;
      delete next.url;
      delete next.headers;
      delete next.headersHelper;
      delete next.oauth;
      delete next.discoveryCache;
      next.command = asString(next.command, 'npx');
      next.args = argumentRows;
    } else {
      next.type = nextTransport;
      next.url = asString(next.url);
      delete next.command;
      delete next.args;
      delete next.env;
      setArgumentRows([]);
      setEnvironmentRows([{ key: '', value: '' }]);
      if (!['http', 'streamable-http', 'sse'].includes(nextTransport)) delete next.discoveryCache;
    }
    setDraftConfigText(prettyJson(next));
    setPageError(null);
  };

  const updateArgument = (index: number, value: string) => {
    const next = [...argumentRows];
    next[index] = value;
    setArgumentRows(next);
    updateConfig('args', next);
  };
  const addArgument = () => updateArgument(argumentRows.length, '');
  const removeArgument = (index: number) => {
    const next = argumentRows.filter((_, rowIndex) => rowIndex !== index);
    setArgumentRows(next);
    updateConfig('args', next);
  };
  const updateEnvironment = (index: number, field: 'key' | 'value', value: string) => {
    const next = environmentRows.map((row, rowIndex) => rowIndex === index ? { ...row, [field]: value } : row);
    setEnvironmentRows(next);
    updateConfig('env', Object.fromEntries(next.filter((row) => row.key.trim()).map(({ key, value: envValue }) => [key, envValue])));
  };
  const addEnvironment = () => setEnvironmentRows((rows) => [...rows, { key: '', value: '' }]);
  const removeEnvironment = (index: number) => {
    const next = environmentRows.filter((_, rowIndex) => rowIndex !== index);
    setEnvironmentRows(next.length > 0 ? next : [{ key: '', value: '' }]);
    updateConfig('env', Object.fromEntries(next.filter((row) => row.key.trim()).map(({ key, value: envValue }) => [key, envValue])));
  };

  const requestSelection = (next: Selection) => {
    if (dirty) {
      setPendingSelection(next);
      return;
    }
    setPendingSelection(null);
    setSelection(next);
    setPageError(null);
  };

  // Both project settings files belong to the current project. Keep legacy local entries manageable there.
  const scopedEntries = entries.filter(entry => editingLayer === 'project' ? entry.scope !== 'user' : entry.scope === 'user');
  const filtered = search.trim()
    ? scopedEntries.filter((entry) => `${entry.scope} ${entry.name} ${entry.path}`.toLowerCase().includes(search.trim().toLowerCase()))
    : scopedEntries;
  const categoryFilter = useExtensionCategoryFilter(publicMcpItems);
  const filteredPublicMcpItems = search.trim()
    ? categoryFilter.items.filter((item) => directorySearchText(item).includes(search.trim().toLowerCase()))
    : categoryFilter.items;
  const save = async () => {
    if (preparing !== null || invalidFields) return;
    const parsed = parseJsonObjectInput(draftConfigText, tr('mcp_section_configuration'));
    if ('error' in parsed) {
      setPageError(parsed.error);
      return;
    }
    const scopeSnapshot = scopes.find((scope) => scope.scope === draftScope);
    if (!scopeSnapshot) {
      setPageError(tr('desktop_extension_no_scope_snapshot'));
      return;
    }
    if (!draftName.trim()) {
      setPageError(tr('desktop_extension_server_name_required'));
      return;
    }
    setPageError(null);
    const name = draftName.trim();
    // The runtime allows a new server 30 seconds, less than a first npx/uvx install can take. A project server
    // waits for its approval before anything starts it. The save goes ahead whatever the outcome; the runtime
    // reports a server that cannot start.
    const prepare = draftScope === 'project' ? null : mcpPrepareRequest(parsed.config);
    const prepareApi = window.lingxi?.mcpPrepare;
    if (prepare && prepareApi) {
      setPreparing(name);
      await prepareApi.prepare(prepare).catch(() => undefined);
      setPreparing(null);
    }
    const operationId = nextConfigurationOperationId();
    const createOnly = !selected && !sameScopePublicMcpConflict;
    if (!selected) setCreating({ id: draftScope + ':' + name, operation: operationId, config: canonicalConfig(parsed.config), text: draftConfigText, before: scopeSnapshot.revision_sha256 });
    void callMcpAdmin(bridge, adminRecordCommand('save_server', {
      operation_id: operationId,
      scope: draftScope,
      revision: selected && baseline?.id === selected.id ? baseline.revision_sha256 : scopeSnapshot.revision_sha256,
      payload_json: JSON.stringify({ scope: draftScope, name, config: parsed.config, create_only: createOnly }),
    })).catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_mcp_save_failed')));
  };

  const removeServer = (entry: McpEntry) => {
    if (removing) return;
    setPageError(null);
    setRemoving(true);
    void callMcpAdmin(bridge, adminRecordCommand('remove_server', {
      operation_id: nextConfigurationOperationId(),
      scope: entry.scope,
      revision: entry.revision_sha256,
      payload_json: JSON.stringify({ scope: entry.scope, name: entry.name }),
    })).then(() => setRemovingEntry(null)).catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_mcp_remove_failed'))).finally(() => setRemoving(false));
  };
  const remove = () => { if (selected) setRemovingEntry(selected); };

  const setApproval = (name: string, decision: 'approve' | 'reject' | 'clear' | 'approve_all') => {
    if (!approval.revision_sha256 || !name) return;
    setPageError(null);
    void callMcpAdmin(bridge, adminRecordCommand('set_approval', {
      operation_id: nextConfigurationOperationId(),
      scope: 'local',
      revision: approval.revision_sha256,
      payload_json: JSON.stringify({ name, decision }),
    })).catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_approval_failed')));
  };

  const directoryItem = selection.kind === 'directory' ? publicMcpItems.find((item) => item.id === selection.id) : undefined;
  const removalDialog = removingEntry && <ExtensionRemovalConfirmation name={`${removingEntry.name} · ${mcpScopeLabel(removingEntry.scope)}`} busy={removing} error={pageError} onCancel={() => setRemovingEntry(null)} onConfirm={() => removeServer(removingEntry)} />;
  if (directoryItem) {
    const action = decidePublicMcpDirectoryAction(directoryItem, entries, newServerScope);
    const configured = action.kind === 'configured' ? action.entry : undefined;
    return <ExtensionHubLayout>{closePrompt}<ExtensionDetails item={directoryItem} breadcrumb={tr('settings_mcp_servers')} onBack={() => requestSelection({ kind: 'list' })} status={configured ? `${tr('desktop_extension_configured')} · ${mcpScopeLabel(configured.scope)}` : undefined} actions={<>
      {action.kind !== 'documentation' && <button type="button" className="extension-hub-primary" disabled={!adminAvailable || removing} onClick={() => requestSelection(configured ? { kind: 'server', id: configured.id } : { kind: 'create', scope: newServerScope, directoryItemId: directoryItem.id })}><ExtensionGlyph name={configured ? 'cog' : 'plus'} size={16} />{tr(configured ? 'desktop_extension_configuration' : 'workspace_confirm_add')}</button>}
      {configured && <button type="button" className="extension-hub-danger" disabled={!adminAvailable || removing} onClick={() => setRemovingEntry(configured)}><ExtensionGlyph name="trash" size={16} />{tr('desktop_extension_remove')}</button>}
    </>}><DomainOperationBanner t={t} operation={operation} fallbackDomainLabel="MCP" />{pageError && <div role="alert" style={noteStyle(t, 'danger')}>{pageError}</div>}{navigationPrompt}</ExtensionDetails>{removalDialog}</ExtensionHubLayout>;
  }

  return (
    <ExtensionHubLayout>
      {closePrompt}
      {removalDialog}
      {linkRequest?.payload && selection.kind === 'create' && <p role="status">{tr('desktop_extension_mcp_import')}</p>}
        <ExtensionHubHeader filter={catalogTab === 'public' && selection.kind === 'list' ? categoryFilter : undefined} title={tr('settings_mcp_servers')} search={search} onSearch={setSearch} actions={<>
          <button type="button" aria-label={tr('desktop_extension_refresh_mcp')} onClick={() => void (adminAvailable ? callMcpAdmin(bridge, adminRecordCommand('get_snapshot')) : bridge.refreshMcpServers()).catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_refresh_tools_failed')))} className="extension-hub-icon-button"><ExtensionGlyph name="refresh" size={16} /></button>
          <button type="button" onClick={() => requestSelection({ kind: 'create', scope: newServerScope })} className="extension-hub-primary"><ExtensionGlyph name="plus" size={14} />{tr('extension_directory_add_mcp')}</button>
        </>} />
        {selection.kind === 'list' && <ExtensionCatalogTabs scopes={extensionScopes} locked={dirty} label={tr('desktop_extension_mcp_catalog')} value={catalogTab} onChange={setCatalogTab} />}
        <div className="configuration-page">
          {selection.kind === 'list' ? <div className="configuration-list">
            <DomainOperationBanner t={t} operation={operation} fallbackDomainLabel="MCP" />
            {navigationPrompt}
            {pageError && <div role="alert" style={noteStyle(t, 'danger')}>{pageError}</div>}
            {catalogTab === 'public' ? <>
              <ExtensionRecommendationGroups items={filteredPublicMcpItems}>{(item) => {
                const action = decidePublicMcpDirectoryAction(item, entries, newServerScope);
                const configured = action.kind === 'configured' ? action.entry : undefined;
                const runtime = configured && byName.get(configured.name);
                const status = configured ? [tr('desktop_extension_configured'), runtime && (mcpRuntimeStatusLabel(runtime.status) ?? tr('desktop_extension_mcp_status_unknown'))].filter(Boolean).join(' · ') : undefined;
                return <ExtensionRecommendationCard key={item.id} item={item} status={status}
                  onOpen={() => requestSelection({ kind: 'directory', id: item.id })}
                  action={action.kind === 'documentation'
                    ? <a href={item.documentationUrl} target="_blank" rel="noopener noreferrer" className="extension-hub-icon-text">
                      {tr('extension_directory_documentation')}<ExtensionGlyph name="chevronR" size={14} />
                    </a>
                    : <button type="button" className="extension-hub-icon-text" aria-label={tr('desktop_extension_configure_named', item.name)}
                      onClick={() => requestSelection(configured ? { kind: 'server', id: configured.id } : { kind: 'create', scope: newServerScope, directoryItemId: item.id })}>
                      <ExtensionGlyph name={configured ? 'cog' : 'plus'} size={14} />{tr(configured ? 'desktop_extension_configuration' : 'public_extensions_use_template')}
                    </button>} />;
              }}</ExtensionRecommendationGroups>
              {!filteredPublicMcpItems.length && <div className="extension-hub-empty">{tr(search ? 'desktop_extension_no_public_mcp_search' : 'desktop_extension_no_public_mcp')}</div>}
            </> : <>
              <div className="extension-hub-group-title">{tr('desktop_extension_servers')}</div>
              <div className="extension-hub-list">
                {filtered.map((entry) => {
                  const rejected = disabled.has(entry.name);
                  const approved = approval.enable_all_project_servers || enabled.has(entry.name);
                  const allowed = approved && !rejected;
                  const runtime = byName.get(entry.name);
                  return <div key={entry.id} className="extension-hub-row configuration-entry">
                    <span className="extension-hub-icon"><ExtensionGlyph name="mcp" size={18} color={t.text3} /></span>
                    <button type="button" className="extension-hub-row-copy extension-hub-row-open" onClick={() => requestSelection({ kind: 'server', id: entry.id })}>
                      <span className="extension-hub-row-title">{entry.name}</span>
                      <span className="extension-hub-row-description">{inferTransport(entry.config)} · {runtime ? mcpRuntimeStatusLabel(runtime.status) ?? tr('desktop_extension_mcp_status_unknown') : entry.path}</span>
                    </button>
                    <div className="extension-hub-row-side">
                      <span className="extension-hub-row-scope">{entry.scope === 'user' ? tr('desktop_personal') : entry.scope === 'project' ? tr('cron_run_project_label') : tr('settings_parity_local_layer')}</span>
                      <button type="button" className="extension-hub-icon-button" aria-label={tr('desktop_extension_configure_named', entry.name)} onClick={() => requestSelection({ kind: 'server', id: entry.id })}><ExtensionGlyph name="cog" size={16} /></button>
                      {entry.scope === 'project' && <button type="button" className="extension-hub-toggle" role="switch" aria-checked={allowed} aria-label={tr(allowed ? 'desktop_extension_disable_named' : 'desktop_extension_approve_named', entry.name)} disabled={!approval.revision_sha256} onClick={() => setApproval(entry.name, allowed ? 'reject' : 'approve')} />}
                    </div>
                  </div>;
                })}
                {filtered.length === 0 && <div className="extension-hub-empty">{tr('desktop_extension_no_servers')}</div>}
              </div>
            </>}
          </div> : <div className="configuration-detail mcp-editor" style={{ ...managerDetailStyle(), '--mcp-border': t.border, '--mcp-muted': t.text3, '--mcp-text': t.text, '--mcp-surface': t.surface, '--mcp-hover': t.surfaceHover } as CSSProperties}>
            <button type="button" className="configuration-back" onClick={() => requestSelection({ kind: 'list' })} style={ghostButtonStyle(t)}>{tr('desktop_extension_back_servers')}</button>
            <DomainOperationBanner t={t} operation={operation} fallbackDomainLabel="MCP" />
            {pendingSelection && (
              <div style={noteStyle(t, 'warn')}>
                {tr('desktop_extension_unsaved_draft')} <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button type="button" onClick={() => { setPendingSelection(null); setJsonFields({}); setCreating(null); setSelection(pendingSelection); setPageError(null); }} style={ghostButtonStyle(t)}>{tr('desktop_extension_discard_switch')}</button>
                  <button type="button" onClick={() => setPendingSelection(null)} style={ghostButtonStyle(t, false, true)}>{tr('desktop_extension_continue_editing')}</button>
                </div>
              </div>
            )}
            {pageError && <div role="alert" style={noteStyle(t, 'danger')}>{pageError}</div>}
            {navigationPrompt}
            <div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
                <div style={{ fontSize: 18, fontWeight: 650, color: t.text }}>{selected?.name || selectedDirectoryItem?.mcp?.name || tr('desktop_extension_custom_mcp')}</div>
                <SourcePill t={t} label={currentScope} />
                {selected && <SourcePill t={t} label={inferTransport(selected.config)} />}
              </div>
              {selected && <div className="mono" style={secondaryMetaStyle(t)}>{selected.path}</div>}
            </div>
            {selectedDirectoryItem && <div style={noteStyle(t)}>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>{selectedDirectoryItem.name} · {selectedDirectoryItem.publisher}</div>
              <div style={secondaryMetaStyle(t)}>{localizedDirectoryText(selectedDirectoryItem.description)}</div>
              {selectedDirectoryItem.requirements && <div style={{ ...secondaryMetaStyle(t), marginTop: 6 }}>{tr('desktop_extension_requirements')}: {localizedDirectoryText(selectedDirectoryItem.requirements)}</div>}
              <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
                <a href={selectedDirectoryItem.documentationUrl} target="_blank" rel="noopener noreferrer" style={{ color: t.accent, fontSize: 12 }}>{tr('desktop_extension_open_documentation')}</a>
                <a href={selectedDirectoryItem.sourceUrl} target="_blank" rel="noopener noreferrer" style={{ color: t.accent, fontSize: 12 }}>{tr('desktop_extension_open_source')}</a>
              </div>
            </div>}
            {publicMcpConflicts.length > 0 && <div role="alert" style={noteStyle(t, 'warn')}>
              {sameScopePublicMcpConflict
                ? tr('desktop_extension_mcp_replace_conflict', draftName.trim(), mcpScopeLabel(draftScope))
                : tr('desktop_extension_mcp_other_scope_conflict', draftName.trim(), otherScopeConflictLabels.join(', '), mcpScopeLabel(draftScope))}
            </div>}
            <section className="mcp-connection mcp-identity-card">
              <Field t={t} label={tr('onboarding_done_row_name')}>
                <input value={draftName} onChange={(event) => setDraftName(event.target.value)} disabled={Boolean(selected)} style={{ ...inputStyle(t), opacity: selected ? 0.65 : 1 }} aria-label={tr('desktop_extension_mcp_name')} placeholder={tr('desktop_extension_mcp_name')} />
              </Field>
              <div className="mcp-type-row">
                <span>{tr('desktop_extension_type')}</span>
                <div className="mcp-type-selector" role="group" aria-label={tr('desktop_extension_transport_type')}>
                  <button type="button" aria-pressed={transport === 'stdio'} onClick={() => setTransport('stdio')} disabled={!draftConfig}>STDIO</button>
                  <button type="button" aria-pressed={transport !== 'stdio'} onClick={() => setTransport('streamable-http')} disabled={!draftConfig}>Streamable HTTP</button>
                </div>
              </div>
              <details className="mcp-options">
                <summary>{tr('desktop_extension_scope_storage')} <span>{currentScope}</span></summary>
                <Field t={t} label={tr('cron_scope_label')}>
                  <select data-testid="mcp-storage-scope" value={draftScope} onChange={(event) => { const next = event.target.value as WritableScopeDto; setDraftScope(next); setSelection((current) => (current.kind === 'create' ? { ...current, scope: next } : { kind: 'create', scope: next })); }} style={inputStyle(t)} aria-label={tr('cron_scope_label')} disabled={Boolean(selected)}>
                    <option value="user">{tr('settings_parity_user_layer')}</option>
                    {draftScope === 'local' && <option value="local" disabled>{tr('settings_parity_local_layer')}</option>}
                    <option value="project">{tr('cron_run_project_label')}</option>
                  </select>
                  <div data-testid="mcp-scope-description" style={{ marginTop: 6, fontSize: 11.5, color: t.text3, lineHeight: 1.6 }}>
                    {tr(MCP_SCOPE_DESCRIPTIONS[draftScope])}
                  </div>
                </Field>
              </details>
            </section>
            <section className="mcp-connection">
              {transport === 'stdio' ? (
                <>
                  <Field t={t} label={tr('mcp_command')}>
                    <input value={asString(draftConfig?.command)} onChange={(event) => updateConfig('command', event.target.value)} style={inputStyle(t)} aria-label={tr('mcp_command')} />
                  </Field>
                  <div className="mcp-repeater">
                    <div className="mcp-repeater-label">{tr('mcp_arguments')}</div>
                    {argumentRows.map((argument, index) => (
                      <div className="mcp-repeater-row" key={`arg-${index}`}>
                        <input value={argument} onChange={(event) => updateArgument(index, event.target.value)} style={inputStyle(t)} aria-label={`mcp-argument-${index}`} />
                        <button type="button" className="extension-hub-icon-button" aria-label={tr('desktop_extension_remove_argument', index + 1)} onClick={() => removeArgument(index)}><ExtensionGlyph name="trash" size={15} /></button>
                      </div>
                    ))}
                    <button type="button" className="mcp-add-row" onClick={addArgument}><ExtensionGlyph name="plus" size={14} /> {tr('desktop_extension_add_argument')}</button>
                  </div>
                  <div className="mcp-repeater">
                    <div className="mcp-repeater-label">{tr('desktop_extension_environment')}</div>
                    {environmentRows.map((row, index) => (
                      <div className="mcp-repeater-row mcp-env-row" key={`env-${index}`}>
                        <input value={row.key} onChange={(event) => updateEnvironment(index, 'key', event.target.value)} style={inputStyle(t)} aria-label={`mcp-env-key-${index}`} placeholder={tr('desktop_extension_key')} />
                        <input value={row.value} onChange={(event) => updateEnvironment(index, 'value', event.target.value)} style={inputStyle(t)} aria-label={`mcp-env-value-${index}`} placeholder={tr('desktop_extension_value')} />
                        <button type="button" className="extension-hub-icon-button" aria-label={tr('desktop_extension_remove_environment', index + 1)} onClick={() => removeEnvironment(index)}><ExtensionGlyph name="trash" size={15} /></button>
                      </div>
                    ))}
                    <button type="button" className="mcp-add-row" onClick={addEnvironment}><ExtensionGlyph name="plus" size={14} /> {tr('desktop_extension_add_environment')}</button>
                  </div>
                </>
              ) : transport !== 'custom' ? (
                <>
                  <Field t={t} label="URL">
                    <input value={asString(draftConfig?.url)} onChange={(event) => updateConfig('url', event.target.value)} style={inputStyle(t)} aria-label="mcp-url" />
                  </Field>
                  <JsonPropertyEditor t={t} label={tr('desktop_extension_headers_json')} value={draftConfig?.headers ?? {}} raw={jsonFields.headers} onEdit={(text) => editJson('headers', text)} />
                  <Field t={t} label={tr('desktop_extension_headers_helper')}>
                    <input value={asString(draftConfig?.headersHelper)} onChange={(event) => updateConfig('headersHelper', event.target.value || undefined)} style={inputStyle(t)} aria-label={tr('desktop_extension_headers_helper')} />
                  </Field>
                  <JsonPropertyEditor t={t} label="OAuth JSON" value={draftConfig?.oauth ?? {}} raw={jsonFields.oauth} onEdit={(text) => editJson('oauth', text)} />
                </>
              ) : null}
              <details className="mcp-options"><summary>{tr('desktop_extension_advanced_connection')}</summary>
                <div className="mcp-editor-grid">
                  <Field t={t} label={tr('mcp_transport_mode')}>
                    <select value={transport} onChange={(event) => setTransport(event.target.value)} disabled={!draftConfig} style={inputStyle(t)} aria-label={tr('mcp_transport_mode')}>
                      <option value="stdio">stdio</option>
                      <option value="http">http</option>
                      <option value="streamable-http">streamable-http</option>
                      <option value="sse">sse</option>
                      <option value="ws">ws</option>
                      {transport === 'custom' && <option value="custom">{tr('desktop_extension_internal_custom')}</option>}
                    </select>
                  </Field>
                  <Field t={t} label={tr('desktop_extension_timeout')}>
                    <input type="number" min={1} value={typeof draftConfig?.timeout === 'number' ? draftConfig.timeout : ''} onChange={(event) => updateConfig('timeout', event.target.value ? Number(event.target.value) : undefined)} style={inputStyle(t)} aria-label={tr('desktop_extension_timeout')} />
                  </Field>
                </div>
              </details>
              <details className="mcp-options"><summary>{tr('desktop_extension_loading_options')} <span>{tr('desktop_extension_optional')}</span></summary>
              <div className="mcp-editor-grid">
                <Field t={t} label={tr('desktop_extension_always_load')}>
                  <select value={draftConfig?.alwaysLoad === undefined ? '' : draftConfig.alwaysLoad ? 'true' : 'false'} onChange={(event) => updateConfig('alwaysLoad', event.target.value === '' ? undefined : event.target.value === 'true')} style={inputStyle(t)} aria-label={tr('desktop_extension_always_load')}>
                    <option value="">{tr('settings_badge_default')}</option><option value="true">{tr('settings_status_on')}</option><option value="false">{tr('settings_status_off')}</option>
                  </select>
                </Field>
                {['http', 'streamable-http', 'sse'].includes(transport) && (
                  <Field t={t} label={tr('desktop_extension_discovery_cache')}>
                    <select value={draftConfig?.discoveryCache === undefined ? '' : draftConfig.discoveryCache ? 'true' : 'false'} onChange={(event) => updateConfig('discoveryCache', event.target.value === '' ? undefined : event.target.value === 'true')} style={inputStyle(t)} aria-label={tr('desktop_extension_discovery_cache')}>
                      <option value="">{tr('settings_badge_default')}</option><option value="true">{tr('settings_status_on')}</option><option value="false">{tr('settings_status_off')}</option>
                    </select>
                  </Field>
                )}
              </div>
              <JsonPropertyEditor t={t} label="tools JSON" value={draftConfig?.tools ?? []} raw={jsonFields.tools} onEdit={(text) => editJson('tools', text)} />
              <JsonPropertyEditor t={t} label="toolPermissions JSON" value={draftConfig?.toolPermissions ?? {}} raw={jsonFields.toolPermissions} onEdit={(text) => editJson('toolPermissions', text)} />
              </details>
            </section>
            <details className="mcp-options mcp-raw-config">
              <summary style={{ cursor: 'pointer', color: t.text3, fontSize: 12.5, fontWeight: 700 }}>{tr('desktop_extension_advanced_json')}</summary>
              <Field t={t} label={tr('desktop_extension_full_server_configuration')}>
                <textarea value={draftConfigText} onChange={(event) => replaceDraft(event.target.value)} rows={16} style={textareaStyle(t, 16)} aria-label={tr('desktop_extension_full_server_configuration')} />
              </Field>
            </details>
            {selected?.scope === 'project' && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button type="button" onClick={() => setApproval(selected.name, 'approve')} style={ghostButtonStyle(t)}>{tr('desktop_extension_approve')}</button>
                <button type="button" onClick={() => setApproval(selected.name, 'reject')} style={ghostButtonStyle(t, false, true)}>{tr('permission_deny')}</button>
                <button type="button" onClick={() => setApproval(selected.name, 'clear')} style={ghostButtonStyle(t)}>{tr('desktop_extension_revoke')}</button>
                <button type="button" onClick={() => setApproval(selected.name, 'approve_all')} style={ghostButtonStyle(t)}>{tr('desktop_extension_approve_all')}</button>
              </div>
            )}
            <div className="mcp-editor-actions">
              <button type="button" onClick={() => void save()} disabled={preparing !== null || invalidFields} style={{ ...ghostButtonStyle(t), background: t.text, color: t.surface, borderColor: t.text, ...(preparing !== null ? { opacity: 0.65, cursor: 'progress' } : {}) }}>{preparing !== null ? tr('desktop_extension_mcp_preparing') : linkRequest?.payload && selection.kind === 'create' ? tr('desktop_extension_confirm_mcp_import') : sameScopePublicMcpConflict ? tr('desktop_extension_mcp_replace_configuration') : tr('settings_save')}</button>
              {selected && <button type="button" onClick={remove} style={ghostButtonStyle(t, false, true)}>{tr('desktop_extension_remove')}</button>}
            </div>
            {preparing !== null && <div role="status" style={secondaryMetaStyle(t)}>{tr('desktop_extension_mcp_preparing_note', preparing)}</div>}
            <div style={noteStyle(t)}>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>{tr('desktop_extension_project_approvals')}</div>
              <div style={secondaryMetaStyle(t)}>{tr('desktop_extension_approved')}{asStringArray(approval.enabled_servers).join(', ') || tr('desktop_extension_none')}</div>
              <div style={secondaryMetaStyle(t)}>{tr('desktop_extension_rejected')}{asStringArray(approval.disabled_servers).join(', ') || tr('desktop_extension_none')}</div>
              <div style={secondaryMetaStyle(t)}>{tr('desktop_extension_approved_all')}{approval.enable_all_project_servers ? tr('settings_status_on') : tr('settings_status_off')}</div>
            </div>
          </div>}
        </div>
        {selection.kind === 'list' && <details className="extension-hub-runtime">
          <summary>{tr('desktop_extension_connection_status')} · {(snapshot.runtime_servers ?? []).length}</summary>
          {(snapshot.runtime_servers ?? []).length === 0 && <div style={{ padding: '14px 18px', color: t.text4, fontSize: 12.5 }}>{tr('desktop_extension_no_running_servers')}</div>}
          {(snapshot.runtime_servers ?? []).map((server) => (
            <Row
              key={`${server.source ?? 'runtime'}:${server.name}`}
              title={server.name}
              desc={`${asString(server.transport, 'transport?')} · ${mcpRuntimeStatusLabel(server.status) ?? tr('desktop_extension_mcp_status_unknown')}${server.read_only_reason ? ` · ${server.read_only_reason}` : ''}`}
              align="center"
            >
              <SourcePill t={t} label={server.source ?? (server.writable ? 'config' : 'runtime')} />
            </Row>
          ))}
        </details>}
    </ExtensionHubLayout>
  );
}
