import { currentLocale, tr, translate, type DesktopLocale } from '../../../i18n/locale';
import { useSettingsDraftGuard } from '../useSettingsDraftGuard';
import { useEffect, useMemo, useRef, useState } from 'react';
import { publicExtensionFromNavigation, publicExtensionItems, publicExtensionNavigationAction, publicExtensionText, type PublicExtensionItem } from '../../../../shared/publicExtensionDirectory';
import { decidePublicMarketplaceSourceAction, findConflictingPublicMarketplace, findRegisteredPublicMarketplace, githubRepositoryIdentity, publicMarketplacePluginTargetId } from '../../../../shared/publicMarketplace';
import { claudeCodeOfficialMarketplace, type PluginInstallCounts } from '../../../../shared/pluginInstallCounts';
export { decidePublicMarketplaceSourceAction, findConflictingPublicMarketplace, findRegisteredPublicMarketplace, publicMarketplacePluginTargetId } from '../../../../shared/publicMarketplace';
import { ExtensionGlyph } from './ExtensionHubIcons';
import { Card, FieldProvenanceNotice, Row } from '../rows';
import { useT } from '../../../theme/ThemeContext';
import type { EditableLayer, PageContentProps } from '../SettingsScreen';
import { objectFromLayer } from '../layerFields';
import { ghostButtonStyle, inputStyle } from './ghostButton';
import { ExtensionCatalogTabs, ExtensionHubLayout, ExtensionHubHeader, ExtensionIcon, ExtensionRecommendationCard, ExtensionRecommendationGroups, extensionHubStyle, useExtensionHubDialogFocus, useExtensionCategoryFilter, useExtensionCatalogView, useExtensionHubNavigation } from './ExtensionHub';
import { ExtensionDetails } from './ExtensionDetails';
import { MarketplaceAddDialog } from './MarketplaceAddDialog';
import {
  adminRecordCommand,
  asRecord,
  asString,
  DomainOperationBanner,
  EmptyDetail,
  Field,
  nextConfigurationOperationId,
  noteStyle,
  parseEventEnvelope,
  prettyJson,
  secondaryMetaStyle,
  SourcePill,
  textareaStyle,
} from './configurationAdmin';

interface PluginCatalogEnvelope {
  enabled_json?: string;
  installed?: Array<{
    id: string;
    name: string;
    display_name?: string;
    version?: string;
    path?: string;
    default_enabled?: boolean;
    description?: string;
    dependencies?: string[];
    config_schema_json?: string;
    secret_configured?: Record<string, boolean>;
  }>;
  available?: Array<{
    id: string;
    name: string;
    marketplace: string;
    version?: string;
    description?: string;
    installed?: boolean;
    upgrade_available?: boolean;
  }>;
  marketplaces?: Array<{
    name: string;
    source_json?: string;
    install_location?: string;
    last_updated?: string;
  }>;
  policies_json?: string;
  revisions?: Record<string, string>;
}

type PluginSelection =
  | { kind: 'list' }
  | { kind: 'directory'; id: string }
  | { kind: 'plugin'; id: string }
  | { kind: 'available'; id: string }
  | { kind: 'marketplace'; name: string; sourceConflict?: string }
  | { kind: 'marketplace-add'; source?: string; directoryItemId?: string }
  | { kind: 'policies' };

const DESKTOP_PLATFORMS = new Set(['macos', 'windows', 'linux']);
type PublicDirectoryText = (typeof publicExtensionItems)[number]['description'];

function localizedDirectoryText(value?: PublicDirectoryText): string {
  return value ? publicExtensionText(value, currentLocale()) : '';
}

function publicPluginSearchText(item: (typeof publicExtensionItems)[number]): string {
  return [
    item.name,
    item.publisher,
    tr(`extension_directory_category_${item.category}`),
    localizedDirectoryText(item.description),
    localizedDirectoryText(item.requirements),
    item.marketplace?.name,
    item.marketplace?.plugin,
    ...(item.skills ?? []),
    item.sourceUrl,
    item.documentationUrl,
  ].filter(Boolean).join(' ').toLowerCase();
}

interface PreparedPluginOperation {
  payload: Record<string, unknown>;
  summary: string;
  revision: string;
}

interface PluginConfigField {
  type?: 'string' | 'number' | 'boolean' | 'directory' | 'file';
  title?: string;
  description?: string;
  sensitive?: boolean;
  required?: boolean;
  default?: unknown;
  multiple?: boolean;
  min?: number;
  max?: number;
}

export function pluginDependencyCaveat(locale: DesktopLocale = currentLocale()): string {
  return translate('desktop_extension_plugin_dependencies', locale);
}

function pluginActionLabel(action: string): string {
  const keys: Record<string, string> = {
    install: 'plugins_action_install', uninstall: 'plugins_action_uninstall', update: 'plugins_action_update',
    enable: 'settings_provider_enable', disable: 'desktop_extension_disable',
    add_marketplace: 'plugins_marketplace_add', remove_marketplace: 'plugins_marketplace_remove', update_marketplace: 'plugins_marketplace_update',
  };
  return keys[action] ? tr(keys[action]!) : action;
}


export function publicDirectoryPluginSelection(
  item: PublicExtensionItem,
  catalog: Pick<PluginCatalogEnvelope, 'marketplaces' | 'available' | 'installed'>,
): PluginSelection {
  const marketplace = item.marketplace;
  if (!marketplace) return { kind: 'list' };
  const sourceAction = decidePublicMarketplaceSourceAction(marketplace, catalog.marketplaces ?? []);
  if (sourceAction.kind === 'source-conflict') {
    return { kind: 'marketplace', name: sourceAction.marketplace.name, sourceConflict: marketplace.source };
  }
  // Only a validated, registered source can supply the chosen plugin.
  if (sourceAction.kind === 'registered') {
    const id = publicMarketplacePluginTargetId(marketplace, sourceAction);
    if (id && catalog.installed?.some((entry) => entry.id === id)) return { kind: 'plugin', id };
    if (id && catalog.available?.some((entry) => entry.id === id)) return { kind: 'available', id };
    return { kind: 'marketplace', name: sourceAction.marketplace.name };
  }
  return { kind: 'marketplace-add', source: marketplace.source, directoryItemId: item.id };
}

function callPluginAdmin(bridge: PageContentProps['bridge'], command: unknown) {
  const admin = (bridge as { pluginAdmin?: (payload: unknown) => Promise<unknown> }).pluginAdmin;
  return typeof admin === 'function' ? admin(command as never) : Promise.resolve();
}

export function pluginCredentialCleanupFromOperation(result: unknown): { pluginId: string; lastScopeRemoved: boolean } | undefined {
  if (!result || typeof result !== 'object' || !('details_json' in result)) return undefined;
  const details = (result as { details_json?: unknown }).details_json;
  if (typeof details !== 'string') return undefined;
  try {
    const parsed = JSON.parse(details) as { credentialCleanup?: unknown };
    const cleanup = parsed?.credentialCleanup;
    if (!cleanup || typeof cleanup !== 'object' || Array.isArray(cleanup)) return undefined;
    const value = cleanup as { pluginId?: unknown; lastScopeRemoved?: unknown };
    if (typeof value.pluginId !== 'string' || !value.pluginId || typeof value.lastScopeRemoved !== 'boolean') return undefined;
    return { pluginId: value.pluginId, lastScopeRemoved: value.lastScopeRemoved };
  } catch {
    return undefined;
  }
}

function editableMarketplaces(snapshot: PageContentProps['snapshot'], editingLayer: EditableLayer): Record<string, unknown> {
  const layer = snapshot?.layers?.[editingLayer] ?? {};
  if ('extraKnownMarketplaces' in layer) return objectFromLayer(snapshot, editingLayer, 'extraKnownMarketplaces');
  return objectFromLayer(snapshot, editingLayer, 'additionalMarketplaces');
}

export function Plugins({ bridge, extensionScopes, snapshot, editingLayer, onJumpToLayer, onNavigate, onRegisterNavigationRequest, onClose, onRegisterCloseRequest, initialPluginId, linkRequest }: PageContentProps) {
  const t = useT();
  const locale = currentLocale();
  const countFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const adminAvailable = typeof (bridge as { pluginAdmin?: unknown }).pluginAdmin === 'function';
  const catalog = useMemo(() => parseEventEnvelope<PluginCatalogEnvelope>(bridge.pluginCatalogEvent?.catalog_json, { installed: [], revisions: {} }), [bridge.pluginCatalogEvent?.catalog_json]);
  const officialMarketplaceNames = useMemo(() => new Set((catalog.marketplaces ?? [])
    .filter(entry => findRegisteredPublicMarketplace(claudeCodeOfficialMarketplace, [entry]))
    .map(entry => entry.name)), [catalog.marketplaces]);
  const [installCounts, setInstallCounts] = useState<PluginInstallCounts>({});
  useEffect(() => {
    let active = true;
    void window.lingxi?.pluginInstallCounts?.().then(counts => { if (active) setInstallCounts(counts); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const formatInstallCount = (name?: string) => {
    if (!name || !Object.prototype.hasOwnProperty.call(installCounts, name)) return undefined;
    const count = installCounts[name];
    return count === undefined ? undefined : `${tr('desktop_extension_claude_code_install_count')} · ${countFormatter.format(count)}`;
  };
  const catalogInstallCount = (id?: string) => {
    if (!id) return undefined;
    const separator = id.lastIndexOf('@');
    return separator > 0 && officialMarketplaceNames.has(id.slice(separator + 1))
      ? formatInstallCount(id.slice(0, separator)) : undefined;
  };
  const recommendationInstallCount = (item: PublicExtensionItem) => (
    item.marketplace && githubRepositoryIdentity(item.marketplace.source) === claudeCodeOfficialMarketplace.source
      ? formatInstallCount(item.marketplace.plugin) : undefined
  );
  const pluginOperation = bridge.configurationOperations?.plugin ?? null;
  const enabledPlugins = useMemo(() => objectFromLayer(snapshot, editingLayer, 'enabledPlugins'), [editingLayer, snapshot]);
  const pluginConfigs = useMemo(() => objectFromLayer(snapshot, editingLayer, 'pluginConfigs'), [editingLayer, snapshot]);
  const marketplaces = useMemo(() => editableMarketplaces(snapshot, editingLayer), [editingLayer, snapshot]);
  const revision = catalog.revisions?.[editingLayer] ?? '';
  const installed = useMemo(() => {
    const entries = new Map<string, NonNullable<PluginCatalogEnvelope['installed']>[number]>();
    for (const entry of catalog.installed ?? []) {
      const id = entry.id || entry.name;
      if (!entries.has(id)) entries.set(id, entry);
    }
    return entries;
  }, [catalog.installed]);
  const configuredIds = useMemo(() => [...new Set([...Object.keys(enabledPlugins), ...Object.keys(pluginConfigs)])].sort(),
    [enabledPlugins, pluginConfigs]);
  const pluginIds = useMemo(() => [...new Set([...configuredIds, ...installed.keys()])].sort(), [configuredIds, installed]);
  const availablePlugins = catalog.available ?? [];
  const publicDirectoryPlugins = useMemo(() => publicExtensionItems.filter((item) => (
    item.kind === 'plugin' && item.platforms.some((platform) => DESKTOP_PLATFORMS.has(platform))
  )), []);
  const marketplaceNames = [...new Set([...Object.keys(marketplaces), ...(catalog.marketplaces ?? []).map((entry) => entry.name)])].sort();

  const appliedLink = useRef<string>();
  const appliedDirectoryNavigation = useRef<string>();
  const [pendingDirectoryItemId, setPendingDirectoryItemId] = useState<string | null>(null);
  const [selection, setSelection] = useState<PluginSelection>(initialPluginId && !publicExtensionFromNavigation(initialPluginId) ? { kind: 'plugin', id: initialPluginId } : { kind: 'list' });
  const [search, setSearch] = useState('');
  const [draftEnabled, setDraftEnabled] = useState(enabledPlugins);
  const [draftConfigs, setDraftConfigs] = useState(pluginConfigs);
  const [draftMarketplaces, setDraftMarketplaces] = useState(marketplaces);
  const [configText, setConfigText] = useState('{}');
  const [pageError, setPageError] = useState<string | null>(null);
  const [preparedOperation, setPreparedOperation] = useState<PreparedPluginOperation | null>(null);
  const marketplacePreviewId = useRef<number>();
  const [pendingSelection, setPendingSelection] = useState<PluginSelection | null>(null);
  const [marketplaceSource, setMarketplaceSource] = useState('');
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [secretNotice, setSecretNotice] = useState<{ text: string; restartRequired: boolean } | null>(null);
  const [pluginSecretCleanupNotice, setPluginSecretCleanupNotice] = useState<{
    kind: 'done' | 'restart' | 'retained' | 'failed' | 'deferred' | 'unavailable';
    pluginId?: string;
    restartRequired?: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [catalogTab, setCatalogTab] = useExtensionCatalogView(extensionScopes, 'public');
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [pendingHubPage, setPendingHubPage] = useState<{ pageId: string; pluginId?: string } | null>(null);
  const detailPageRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (selection.kind === 'marketplace-add' && selection.source) setMarketplaceSource(selection.source);
  }, [selection]);

  useEffect(() => {
    if (adminAvailable) void callPluginAdmin(bridge, adminRecordCommand('get_catalog'));
  }, [adminAvailable, bridge.pluginAdmin]);

  useEffect(() => {
    const item = publicExtensionFromNavigation(initialPluginId);
    const action = publicExtensionNavigationAction(initialPluginId);
    if (!item || (action !== 'details' && !bridge.pluginCatalogEvent) || appliedDirectoryNavigation.current === initialPluginId) return;
    appliedDirectoryNavigation.current = initialPluginId;
    if (action === 'add') setSelection(publicDirectoryPluginSelection(item, catalog));
    else {
      setSelection({ kind: 'directory', id: item.id });
      const target = publicDirectoryPluginSelection(item, catalog);
      if (action === 'uninstall' && target.kind === 'plugin') previewLifecycle({ action: 'uninstall', plugin: target.id, scope: editingLayer });
    }
  }, [initialPluginId, bridge.pluginCatalogEvent, catalog, pluginIds]);

  useEffect(() => {
    if (!pendingDirectoryItemId || busy) return;
    const item = publicDirectoryPlugins.find((entry) => entry.id === pendingDirectoryItemId);
    if (!item?.marketplace || decidePublicMarketplaceSourceAction(item.marketplace, catalog.marketplaces ?? []).kind === 'add') return;
    setSelection(publicDirectoryPluginSelection(item, catalog));
    setPendingDirectoryItemId(null);
  }, [pendingDirectoryItemId, busy, catalog, publicDirectoryPlugins, pluginIds]);

  useEffect(() => {
    setDraftEnabled(enabledPlugins);
    setDraftConfigs(pluginConfigs);
    setDraftMarketplaces(marketplaces);
  }, [editingLayer, enabledPlugins, marketplaces, pluginConfigs]);

  useEffect(() => {
    if (linkRequest?.kind !== 'plugin' || appliedLink.current === linkRequest.requestId) return;
    if (linkRequest.payload) {
      appliedLink.current = linkRequest.requestId;
      const source = asString(linkRequest.payload.source ?? linkRequest.payload.url);
      const plugin = asString(linkRequest.payload.plugin ?? linkRequest.payload.id);
      if (source) { setMarketplaceSource(source); setSelection({ kind: 'marketplace-add' }); }
      else if (plugin) setSelection({ kind: 'available', id: plugin });
      else setPageError(tr('desktop_extension_plugin_import_missing'));
    } else if (bridge.pluginCatalogEvent) {
      appliedLink.current = linkRequest.requestId;
      if (pluginIds.includes(linkRequest.id!)) setSelection({ kind: 'plugin', id: linkRequest.id! });
      else if (availablePlugins.some(plugin => plugin.id === linkRequest.id)) setSelection({ kind: 'available', id: linkRequest.id! });
      else { setSelection({ kind: 'list' }); setPageError(tr('desktop_extension_plugin_unavailable')); }
    }
  }, [linkRequest, bridge.pluginCatalogEvent, pluginIds, availablePlugins]);
  const selectedPlugin = selection.kind === 'plugin' ? selection.id : null;
  const selectedAvailable = selection.kind === 'available'
    ? availablePlugins.find((entry) => entry.id === selection.id) ?? null
    : null;
  const selectedMarketplace = selection.kind === 'marketplace' ? selection.name : null;
  const selectedMarketplaceConflict = selection.kind === 'marketplace' ? selection.sourceConflict : undefined;
  const selectedMarketplaceConflictRow = selection.kind === 'marketplace' && selection.sourceConflict
    ? findConflictingPublicMarketplace({ name: selection.name, source: selection.sourceConflict }, catalog.marketplaces ?? [])
    : undefined;

  useEffect(() => {
    if (selectedPlugin) setConfigText(prettyJson(asRecord(draftConfigs[selectedPlugin])));
    else if (selectedMarketplace) setConfigText(prettyJson(asRecord(draftMarketplaces[selectedMarketplace])));
  }, [draftConfigs, draftMarketplaces, selectedMarketplace, selectedPlugin]);

  const dirty = JSON.stringify(draftEnabled) !== JSON.stringify(enabledPlugins)
    || JSON.stringify(draftConfigs) !== JSON.stringify(pluginConfigs)
    || JSON.stringify(draftMarketplaces) !== JSON.stringify(marketplaces);

  const guardedDirty = dirty || Boolean(marketplaceSource.trim()) || preparedOperation !== null;
  const closePrompt = useSettingsDraftGuard({ onClose, onNavigate, onRegisterCloseRequest }, guardedDirty);
  const requestHubNavigation = (pageId: string, pluginId?: string) => {
    if (guardedDirty) {
      setPendingHubPage({ pageId, pluginId });
      return;
    }
    if (pageId === 'plugins') requestSelection(pluginId ? { kind: 'plugin', id: pluginId } : { kind: 'list' });
    else onNavigate(pageId, pluginId);
  };
  useExtensionHubNavigation(onRegisterNavigationRequest, requestHubNavigation);
  const discardAndNavigate = () => {
    if (!pendingHubPage) return;
    setDraftEnabled(enabledPlugins);
    setDraftConfigs(pluginConfigs);
    setDraftMarketplaces(marketplaces);
    setPreparedOperation(null);
    setPendingSelection(null);
    setMarketplaceSource('');
    setSelection(pendingHubPage.pageId === 'plugins' && pendingHubPage.pluginId ? { kind: 'plugin', id: pendingHubPage.pluginId } : { kind: 'list' });
    if (pendingHubPage.pageId !== 'plugins') onNavigate(pendingHubPage.pageId, pendingHubPage.pluginId);
    setPendingHubPage(null);
  };
  const navigationPrompt = pendingHubPage && (
    <div role="alert" style={noteStyle(t, 'warn')}>
      {tr('desktop_extension_unsaved_plugin')} <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button type="button" onClick={discardAndNavigate} style={ghostButtonStyle(t)}>{tr('desktop_extension_discard_switch')}</button>
        <button type="button" onClick={() => setPendingHubPage(null)} style={ghostButtonStyle(t, false, true)}>{tr('desktop_extension_continue_editing')}</button>
      </div>
    </div>
  );

  // An install writes enabledPlugins in its scope. The catalog's installed list is a shared cache.
  // Older catalog events can only report that shared list, so retain it in their user view.
  const hasScopedInventory = catalog.enabled_json !== undefined && snapshot?.layers?.[editingLayer] !== undefined;
  const scopedPluginIds = editingLayer !== 'user' || hasScopedInventory ? configuredIds : pluginIds;
  const personalRows = useMemo(() => catalogTab === 'personal' ? scopedPluginIds.map(id => {
    const entry = installed.get(id);
    const text = `${id} ${entry?.name ?? ''} ${entry?.display_name ?? ''} ${entry?.description ?? ''}`.toLowerCase();
    return { id, entry, text };
  }) : [], [catalogTab, scopedPluginIds, installed]);
  const query = search.trim().toLowerCase();
  const filteredPlugins = useMemo(() => query ? personalRows.filter(row => row.text.includes(query)) : personalRows, [query, personalRows]);
  const filteredAvailable = search.trim()
    ? availablePlugins.filter((entry) => `${entry.id} ${entry.name} ${entry.description ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()))
    : availablePlugins;
  const scopedMarketplaces = catalogTab === 'personal' && editingLayer === 'project' ? Object.keys(marketplaces) : marketplaceNames;
  const filteredMarketplaces = search.trim() ? scopedMarketplaces.filter((name) => name.toLowerCase().includes(search.trim().toLowerCase())) : scopedMarketplaces;
  const categoryFilter = useExtensionCategoryFilter(publicDirectoryPlugins);
  const filteredPublicDirectory = search.trim()
    ? categoryFilter.items.filter((entry) => publicPluginSearchText(entry).includes(search.trim().toLowerCase()))
    : categoryFilter.items;
  const hasPublicResults = filteredPublicDirectory.length > 0 || (categoryFilter.value === 'all' && filteredAvailable.length > 0);

  const persistPayload = JSON.stringify({
    scope: editingLayer,
    enabledPlugins: draftEnabled,
    pluginConfigs: draftConfigs,
    extraKnownMarketplaces: draftMarketplaces,
  });

  const requestSelection = (next: PluginSelection) => {
    // A manual choice supersedes an initial recommendation that is still waiting for its catalog.
    appliedDirectoryNavigation.current = initialPluginId;
    if (guardedDirty) {
      setPendingSelection(next);
      return;
    }
    setPendingDirectoryItemId(null);
    setPreparedOperation(null);
    if (selection.kind === 'marketplace-add' || next.kind === 'marketplace-add') setPageError(null);
    setSelection(next);
    setAddMenuOpen(false);
  };

  const discardPendingSelection = () => {
    if (!pendingSelection) return;
    setDraftEnabled(enabledPlugins);
    setDraftConfigs(pluginConfigs);
    setDraftMarketplaces(marketplaces);
    setMarketplaceSource('');
    setPreparedOperation(null);
    setPageError(null);
    setSelection(pendingSelection);
    setPendingSelection(null);
  };

  const isPluginDetail = selection.kind === 'plugin' || selection.kind === 'available' || selection.kind === 'directory';
  const isMarketplaceAdd = selection.kind === 'marketplace-add';
  const dialogRef = useExtensionHubDialogFocus(selection.kind !== 'list' && !isPluginDetail && !isMarketplaceAdd, () => requestSelection({ kind: 'list' }));
  useEffect(() => {
    if (isPluginDetail) detailPageRef.current?.closest('.settings-content-scroll')?.scrollTo({ top: 0 });
  }, [isPluginDetail, selection]);

  const preview = () => {
    setPageError(null);
    void callPluginAdmin(bridge, adminRecordCommand('preview_operation', {
      operation_id: nextConfigurationOperationId(),
      scope: editingLayer,
      revision,
      payload_json: JSON.stringify({
        action: 'save_config',
        scope: editingLayer,
        enabledPlugins: draftEnabled,
        pluginConfigs: draftConfigs,
        extraKnownMarketplaces: draftMarketplaces,
      }),
    }))
      .then((result: unknown) => {
        const details = result && typeof result === 'object' && 'details_json' in result ? asString((result as Record<string, unknown>).details_json) : '';
        setPreparedOperation({
          payload: { action: 'save_config', scope: editingLayer },
          summary: details || tr('desktop_extension_preview_complete'),
          revision,
        });
      })
      .catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_plugin_preview_failed')));
  };

  const save = () => {
    if (!revision) {
      setPageError(tr('desktop_extension_missing_revision'));
      return;
    }
    setPageError(null);
    setBusy(true);
    void callPluginAdmin(bridge, adminRecordCommand('save_config', {
      operation_id: nextConfigurationOperationId(),
      scope: editingLayer,
      revision,
      payload_json: persistPayload,
    }))
      .then(() => setPreparedOperation(null))
      .catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_plugin_save_failed')))
      .finally(() => setBusy(false));
  };

  const attemptPluginSecretCleanup = async (pluginId: string) => {
    const cleanup = (bridge as { cleanupPluginSecretsAfterUninstall?: (id: string, lastScopeRemoved: true) => Promise<{
      status: 'cleared' | 'retained' | 'deferred' | 'partial';
      restartRequired?: boolean;
    }> }).cleanupPluginSecretsAfterUninstall;
    if (typeof cleanup !== 'function') {
      setPluginSecretCleanupNotice({ kind: 'failed', pluginId });
      return;
    }
    try {
      const result = await cleanup(pluginId, true);
      if (result.status === 'cleared') {
        setPluginSecretCleanupNotice({ kind: result.restartRequired ? 'restart' : 'done' });
      } else if (result.status === 'retained') {
        setPluginSecretCleanupNotice({ kind: 'retained' });
      } else {
        setPluginSecretCleanupNotice({
          kind: result.status === 'deferred' ? 'deferred' : 'failed',
          pluginId,
          ...(result.restartRequired ? { restartRequired: true } : {}),
        });
      }
    } catch {
      setPluginSecretCleanupNotice({ kind: 'failed', pluginId });
    }
  };

  const retryPluginSecretCleanup = async () => {
    const pluginId = pluginSecretCleanupNotice?.pluginId;
    if (!pluginId || busy) return;
    setBusy(true);
    await attemptPluginSecretCleanup(pluginId);
    setBusy(false);
  };

  const previewLifecycle = (payload: Record<string, unknown>) => {
    setPageError(null);
    setBusy(true);
    const operationId = nextConfigurationOperationId();
    if (payload.action === 'marketplace_add') marketplacePreviewId.current = operationId;
    void callPluginAdmin(bridge, adminRecordCommand('preview_operation', {
      operation_id: operationId,
      scope: editingLayer,
      payload_json: JSON.stringify(payload),
    }))
      .then((result: unknown) => {
        const details = result && typeof result === 'object' && 'details_json' in result
          ? asString((result as Record<string, unknown>).details_json)
          : '';
        setPreparedOperation({ payload, revision, summary: details || tr('desktop_extension_operation_preview', pluginActionLabel(asString(payload.action))) });
      })
      .catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_operation_preview_failed')))
      .finally(() => setBusy(false));
  };

  const confirmLifecycle = () => {
    if (busy || !preparedOperation || preparedOperation.payload.action === 'save_config' || !preparedOperation.revision) return;
    setPageError(null);
    setBusy(true);
    void callPluginAdmin(bridge, adminRecordCommand('apply_operation', {
      operation_id: nextConfigurationOperationId(),
      scope: asString(preparedOperation.payload.scope, editingLayer),
      revision: preparedOperation.revision,
      payload_json: JSON.stringify({ ...preparedOperation.payload, confirmed: true }),
    }))
      .then(async (result: unknown) => {
        if (preparedOperation.payload.action === 'uninstall') {
          const cleanup = pluginCredentialCleanupFromOperation(result);
          if (cleanup?.lastScopeRemoved) await attemptPluginSecretCleanup(cleanup.pluginId);
          else if (cleanup) setPluginSecretCleanupNotice({ kind: 'retained' });
          else setPluginSecretCleanupNotice({ kind: 'unavailable' });
        }
        const marketplaceAdded = preparedOperation.payload.action === 'marketplace_add';
        const marketplaceRemoved = preparedOperation.payload.action === 'marketplace_remove';
        setPreparedOperation(null);
        setMarketplaceSource('');
        if (marketplaceAdded || marketplaceRemoved) {
          const recommendation = selection.kind === 'marketplace-add'
            ? publicDirectoryPlugins.find((entry) => entry.id === selection.directoryItemId)
            : undefined;
          if (marketplaceAdded && recommendation?.marketplace
            && githubRepositoryIdentity(asString(preparedOperation.payload.source)) === githubRepositoryIdentity(recommendation.marketplace.source)) {
            setPendingDirectoryItemId(recommendation.id);
          }
          setSelection({ kind: 'list' });
          if (marketplaceAdded || selectedMarketplaceConflict) setCatalogTab('public');
          return callPluginAdmin(bridge, adminRecordCommand('get_catalog'));
        }
      })
      .catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_operation_failed')))
      .finally(() => setBusy(false));
  };

  const manifest = selectedPlugin
    ? installed.get(selectedPlugin) ?? null
    : null;
  const configSchema = useMemo(() => parseEventEnvelope<{ fields?: Record<string, PluginConfigField> } | null>(manifest?.config_schema_json, {}) ?? {}, [manifest?.config_schema_json]);
  const selectedConfig = selectedPlugin ? asRecord(draftConfigs[selectedPlugin]) : {};
  const selectedOptions = asRecord(selectedConfig.options);
  const updateOption = (key: string, value: unknown) => {
    if (!selectedPlugin) return;
    setDraftConfigs((current) => {
      const pluginConfig = asRecord(current[selectedPlugin]);
      const options = { ...asRecord(pluginConfig.options) };
      if (value === undefined) delete options[key];
      else options[key] = value;
      return { ...current, [selectedPlugin]: { ...pluginConfig, options } };
    });
  };

  const detailName = selectedPlugin ? manifest?.display_name ?? manifest?.name ?? selectedPlugin : selectedAvailable?.name ?? '';
  const detailDescription = manifest?.description ?? selectedAvailable?.description ?? '';
  const detailInstallCount = catalogInstallCount(selectedPlugin ?? selectedAvailable?.id);
  const publicGroups = [...new Set(filteredAvailable.map((entry) => entry.marketplace))];
  const owner = selectedPlugin ?? selectedAvailable?.id;
  const relatedSkills = useMemo(() => owner ? parseEventEnvelope<{ entries?: Array<{ id: string; name: string; description?: string; pluginOwner?: string }> }>(
    bridge.skillCatalogEvent?.catalog_json, {},
  ).entries?.filter(entry => entry.pluginOwner === owner) ?? [] : [], [owner, bridge.skillCatalogEvent?.catalog_json]);
  const refreshCatalog = () => {
    setPageError(null);
    setBusy(true);
    void callPluginAdmin(bridge, adminRecordCommand('get_catalog'))
      .catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_refresh_plugins_failed')))
      .finally(() => setBusy(false));
  };
  const openPublicDirectoryItem = (item: (typeof publicExtensionItems)[number]) => {
    if (!item.marketplace) return;
    const next = publicDirectoryPluginSelection(item, catalog);
    if (next.kind === 'marketplace' && !next.sourceConflict) refreshCatalog();
    requestSelection(next);
  };

  const directoryItem = selection.kind === 'directory' ? publicDirectoryPlugins.find((item) => item.id === selection.id) : undefined;
  const directoryTarget = directoryItem ? publicDirectoryPluginSelection(directoryItem, catalog) : undefined;
  const directorySource = directoryItem?.marketplace ? decidePublicMarketplaceSourceAction(directoryItem.marketplace, catalog.marketplaces ?? []) : undefined;
  const marketplaceReview = preparedOperation?.payload.action === 'marketplace_add'
    && preparedOperation.payload.source === marketplaceSource.trim()
    && preparedOperation.payload.scope === editingLayer ? preparedOperation : null;
  const reviewingMarketplaceRemoval = preparedOperation?.payload.action === 'marketplace_remove';
  const visiblePluginOperation = pluginOperation?.operation_id === marketplacePreviewId.current ? null : pluginOperation;
  const operationFeedback = <>
    {navigationPrompt}
    <DomainOperationBanner t={t} operation={visiblePluginOperation} fallbackDomainLabel={tr('desktop_extension_plugins')} />
    {pageError && <div role="alert" style={noteStyle(t, 'danger')}>{pageError}</div>}
    {secretNotice && <div role="status" style={noteStyle(t, secretNotice.restartRequired ? 'warn' : 'neutral')}>{secretNotice.text}</div>}
    {pendingSelection && (
      <div style={noteStyle(t, 'warn')}>
        {tr('desktop_extension_unsaved_configuration')} <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button type="button" onClick={discardPendingSelection} style={ghostButtonStyle(t)}>{tr('desktop_extension_discard_switch')}</button>
          <button type="button" onClick={() => setPendingSelection(null)} style={ghostButtonStyle(t, false, true)}>{tr('desktop_extension_continue_editing')}</button>
        </div>
      </div>
    )}
    {preparedOperation && preparedOperation.payload.action !== 'marketplace_add' && (
      <div style={noteStyle(t, 'warn')}>
        {reviewingMarketplaceRemoval ? <>
          <strong>{tr('plugins_marketplace_remove_title_fmt', asString(preparedOperation.payload.name))}</strong>
          <div>{tr('plugins_marketplace_remove_body')}</div>
        </> : <div>{preparedOperation.summary}</div>}
        {preparedOperation.payload.action !== 'save_config' && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button type="button" disabled={busy || !preparedOperation.revision} onClick={confirmLifecycle} style={ghostButtonStyle(t, busy, reviewingMarketplaceRemoval)}>{tr(reviewingMarketplaceRemoval ? 'plugins_marketplace_remove' : 'desktop_extension_confirm_operation')}</button>
            <button type="button" disabled={busy} onClick={() => setPreparedOperation(null)} style={ghostButtonStyle(t, busy, !reviewingMarketplaceRemoval)}>{tr('common_cancel')}</button>
          </div>
        )}
      </div>
    )}
  </>;

  return (
    <ExtensionHubLayout>
      {closePrompt}
      {pluginSecretCleanupNotice && <div
        role={pluginSecretCleanupNotice.kind === 'failed' || pluginSecretCleanupNotice.kind === 'deferred' || pluginSecretCleanupNotice.kind === 'unavailable' ? 'alert' : 'status'}
        style={noteStyle(t, pluginSecretCleanupNotice.kind === 'failed' || pluginSecretCleanupNotice.kind === 'deferred' || pluginSecretCleanupNotice.kind === 'unavailable' ? 'danger' : 'neutral')}
      >
        <span>{tr({
          done: 'desktop_extension_plugin_secret_cleanup_done',
          restart: 'desktop_extension_plugin_secret_cleanup_restart',
          retained: 'desktop_extension_plugin_secret_cleanup_retained',
          failed: 'desktop_extension_plugin_secret_cleanup_failed',
          deferred: 'desktop_extension_plugin_secret_cleanup_deferred',
          unavailable: 'desktop_extension_plugin_secret_cleanup_unavailable',
        }[pluginSecretCleanupNotice.kind])}</span>
        {pluginSecretCleanupNotice.restartRequired && <span>{tr('desktop_extension_plugin_secret_cleanup_restart_pending')}</span>}
        {(pluginSecretCleanupNotice.kind === 'failed' || pluginSecretCleanupNotice.kind === 'deferred') && pluginSecretCleanupNotice.pluginId && (
          <button type="button" disabled={busy} onClick={() => { void retryPluginSecretCleanup(); }} style={ghostButtonStyle(t, busy)}>
            {tr('desktop_extension_plugin_secret_cleanup_retry')}
          </button>
        )}
      </div>}
      {linkRequest?.payload && <p role="status">{tr('desktop_extension_plugin_import')}</p>}
      {!isPluginDetail && <>
        <ExtensionHubHeader filter={catalogTab === 'public' ? categoryFilter : undefined} title={tr('desktop_extension_plugins')} search={search} onSearch={setSearch} actions={<>
          <button type="button" onClick={refreshCatalog} disabled={busy} className="extension-hub-icon-button" aria-label={tr('desktop_extension_refresh_plugins')}><ExtensionGlyph name="refresh" size={16} /></button>
          <button type="button" onClick={() => requestSelection({ kind: 'policies' })} className="extension-hub-icon-button" aria-label={tr('desktop_extension_plugin_settings')}><ExtensionGlyph name="cog" size={16} /></button>
          <details className="extension-hub-menu" open={addMenuOpen} onToggle={(event) => setAddMenuOpen(event.currentTarget.open)}>
            <summary className="extension-hub-primary">{tr('workspace_confirm_add')} <ExtensionGlyph name="chevron" size={13} /></summary>
            <div className="extension-hub-menu-popover">
              <button type="button" onClick={() => { setCatalogTab('public'); setAddMenuOpen(false); }}>{tr('desktop_extension_browse_plugins')}</button>
              <button type="button" onClick={(event) => {
                event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                requestSelection({ kind: 'marketplace-add' });
              }}>{tr('desktop_extension_add_marketplace')}</button>
            </div>
          </details>
        </>} />
        {navigationPrompt}
        {!isMarketplaceAdd && <DomainOperationBanner t={t} operation={visiblePluginOperation} fallbackDomainLabel={tr('desktop_extension_plugins')} />}
        {!isMarketplaceAdd && pageError && <div role="alert" style={noteStyle(t, 'danger')}>{pageError}</div>}
        <ExtensionCatalogTabs scopes={extensionScopes} locked={guardedDirty || busy} label={tr('desktop_extension_plugin_catalog')} value={catalogTab} onChange={setCatalogTab} />
        {scopedMarketplaces.length > 0 && <details className="extension-hub-marketplaces plugin-marketplace-list">
          <summary>{tr('desktop_extension_marketplaces_count', scopedMarketplaces.length)}</summary>
          <div className="extension-hub-list">{filteredMarketplaces.map((name) => <button key={name} type="button" className="extension-hub-row extension-hub-row-open" onClick={() => requestSelection({ kind: 'marketplace', name })}><ExtensionIcon /><span className="extension-hub-row-copy"><span className="extension-hub-row-title">{name}</span><span className="extension-hub-row-description">{asString(asRecord(draftMarketplaces[name]).source, tr('settings_parity_marketplace_source'))}</span></span></button>)}</div>
        </details>}
        {catalogTab === 'public' && <ExtensionRecommendationGroups items={filteredPublicDirectory}>{(entry) => {
          const target = publicDirectoryPluginSelection(entry, catalog);
          const conflict = target.kind === 'marketplace' && Boolean(target.sourceConflict);
          const status = target.kind === 'plugin' ? tr('apps_installed')
            : conflict ? tr('desktop_extension_marketplace_source_conflict_short')
            : target.kind === 'marketplace' || target.kind === 'available' ? tr('desktop_extension_marketplace_added') : undefined;
          const actionKey = target.kind === 'plugin' ? 'project_page_manage' : target.kind === 'available' ? 'plugins_action_install'
            : conflict ? 'extension_directory_review_conflict' : target.kind === 'marketplace' ? 'desktop_extension_browse_plugins' : 'extension_directory_add_marketplace';
          return <ExtensionRecommendationCard key={entry.id} item={entry} status={status}
            installCount={conflict ? undefined : recommendationInstallCount(entry)}
            onOpen={() => requestSelection({ kind: 'directory', id: entry.id })}
            action={entry.marketplace
              ? <button type="button" className="extension-hub-icon-text" onClick={() => openPublicDirectoryItem(entry)}>
                <ExtensionGlyph name={target.kind === 'available' || target.kind === 'marketplace-add' ? 'plus' : 'chevronR'} size={14} />
                {tr(actionKey)}
              </button>
              : <a className="extension-hub-icon-text" href={entry.documentationUrl} target="_blank" rel="noopener noreferrer">
                {tr('extension_directory_documentation')}<ExtensionGlyph name="chevronR" size={14} />
              </a>} />;
        }}</ExtensionRecommendationGroups>}
        {catalogTab === 'public' && categoryFilter.value === 'all' && publicGroups.map((marketplace) => <section className="extension-catalog-section" key={marketplace}>
          <h2 className="extension-hub-group-title">{marketplace} <ExtensionGlyph name="chevronR" size={14} /></h2>
          <div className="extension-hub-list">
            {filteredAvailable.filter((entry) => entry.marketplace === marketplace).map((entry) => {
              const installCount = catalogInstallCount(entry.id);
              return <div key={entry.id} className={`extension-hub-row${entry.installed ? ' is-installed' : ''}`}>
                <ExtensionIcon />
                <button type="button" className="extension-hub-row-copy extension-hub-row-open" onClick={() => requestSelection({ kind: pluginIds.includes(entry.id) ? 'plugin' : 'available', id: entry.id })}>
                  <span className="extension-hub-row-title">{entry.name}</span><span className="extension-hub-row-description">{entry.description || entry.name}</span>
                  {installCount && <span className="extension-hub-row-description plugin-install-count">{installCount}</span>}
                </button>
                <button type="button" className="extension-hub-icon-button" aria-label={tr(entry.installed ? 'desktop_extension_manage_named' : 'desktop_extension_install_named', entry.name)} onClick={() => requestSelection({ kind: pluginIds.includes(entry.id) ? 'plugin' : 'available', id: entry.id })}><ExtensionGlyph name={entry.installed ? 'more' : 'plus'} size={20} /></button>
              </div>;
            })}
          </div>
        </section>)}
        {catalogTab === 'personal' && <section className="extension-catalog-section">
          <h2 className="extension-hub-group-title">{tr('apps_installed')}</h2>
          <div className="extension-hub-list">
            {filteredPlugins.map(({ id, entry }) => {
              return <div key={id} className="extension-hub-row configuration-entry">
                <ExtensionIcon />
                <button type="button" className="extension-hub-row-copy extension-hub-row-open" onClick={() => requestSelection({ kind: 'plugin', id })}>
                  <span className="extension-hub-row-title">{entry?.display_name ?? entry?.name ?? id}</span><span className="extension-hub-row-description">{entry?.description ?? tr('desktop_extension_installed_plugin')}</span>
                </button>
                <button type="button" className="extension-hub-icon-button" aria-label={tr('desktop_extension_configure_named', entry?.display_name ?? id)} onClick={() => requestSelection({ kind: 'plugin', id })}><ExtensionGlyph name="more" size={16} /></button>
              </div>;
            })}
          </div>
          {!filteredPlugins.length && <div className="extension-hub-empty">{search ? tr('desktop_extension_no_plugins_search') : tr('desktop_extension_no_plugins')}</div>}
        </section>}
        {catalogTab === 'public' && search && !hasPublicResults && <div className="extension-hub-empty">{tr('desktop_extension_no_public_plugins_search')}</div>}
        {catalogTab === 'public' && !hasPublicResults && !search && <button type="button" className="extension-see-more" onClick={() => requestSelection({ kind: 'marketplace-add' })}>{tr('desktop_extension_discover_plugins')} <ExtensionGlyph name="chevronR" size={14} /></button>}
      </>}
      {directoryItem && <ExtensionDetails item={directoryItem} breadcrumb={tr('desktop_extension_plugins')} onBack={() => requestSelection({ kind: 'list' })} status={directoryTarget?.kind === 'plugin' ? tr('apps_installed') : directorySource?.kind === 'registered' ? tr('desktop_extension_marketplace_added') : undefined}
        installCount={directorySource?.kind === 'source-conflict' ? undefined : recommendationInstallCount(directoryItem)} actions={<>
        {directoryTarget?.kind === 'plugin' ? <>
          <button type="button" className="extension-hub-icon-text" disabled={busy} onClick={() => requestSelection(directoryTarget)}>{tr('desktop_extension_configuration')}</button>
          <button type="button" className="extension-hub-danger" disabled={busy || !adminAvailable} onClick={() => previewLifecycle({ action: 'uninstall', plugin: directoryTarget.id, scope: editingLayer })}><ExtensionGlyph name="trash" size={16} />{tr('plugins_action_uninstall')}</button>
        </> : directoryTarget?.kind === 'available' ? <button type="button" className="extension-hub-primary" disabled={busy || !adminAvailable || !bridge.pluginCatalogEvent} onClick={() => previewLifecycle({ action: 'install', plugin: directoryTarget.id, scope: editingLayer })}><ExtensionGlyph name="plus" size={16} />{tr('desktop_extension_install_plugin')}</button> : directoryItem.marketplace && <button type="button" className="extension-hub-primary" disabled={busy || !adminAvailable || !bridge.pluginCatalogEvent} onClick={() => openPublicDirectoryItem(directoryItem)}>{directorySource?.kind === 'source-conflict' ? tr('desktop_extension_resolve_marketplace_conflict_named', directoryItem.name) : tr(directorySource?.kind === 'registered' ? 'desktop_extension_browse_plugins' : 'desktop_extension_add_marketplace')}</button>}
        {directorySource?.kind === 'registered' && directoryTarget?.kind !== 'plugin' && <button type="button" className="extension-hub-danger" disabled={busy || !adminAvailable} onClick={() => previewLifecycle({ action: 'marketplace_remove', name: directorySource.marketplace.name, scope: editingLayer })}>{tr('desktop_extension_remove_source')}</button>}
      </>}>{operationFeedback}</ExtensionDetails>}
      {isMarketplaceAdd && <MarketplaceAddDialog
        source={marketplaceSource}
        reviewed={marketplaceReview !== null}
        canConfirm={Boolean(marketplaceReview?.revision)}
        adminAvailable={adminAvailable}
        busy={busy}
        error={pageError}
        hasUnsavedChanges={guardedDirty}
        discardPending={pendingSelection !== null}
        onChangeSource={(source) => { setMarketplaceSource(source); setPageError(null); setPreparedOperation(null); }}
        onPreview={() => {
          setPreparedOperation(null);
          previewLifecycle({ action: 'marketplace_add', source: marketplaceSource.trim(), scope: editingLayer });
        }}
        onConfirm={confirmLifecycle}
        onEdit={() => { setPreparedOperation(null); setPageError(null); }}
        onClose={() => requestSelection({ kind: 'list' })}
        onKeepEditing={() => setPendingSelection(null)}
        onDiscard={discardPendingSelection}
      />}
        {selection.kind !== 'list' && selection.kind !== 'directory' && selection.kind !== 'marketplace-add' && <div className={isPluginDetail ? "extension-plugin-detail" : "extension-detail-backdrop"} onMouseDown={(event) => { if (!isPluginDetail && event.target === event.currentTarget) requestSelection({ kind: 'list' }); }}>
          <section ref={isPluginDetail ? detailPageRef : dialogRef} tabIndex={-1} className={isPluginDetail ? "extension-plugin-page" : "extension-detail-dialog"} role={isPluginDetail ? undefined : "dialog"} aria-modal={isPluginDetail ? undefined : true} aria-label={tr('plugins_detail_title')} style={extensionHubStyle(t)}>
            {isPluginDetail ? <>
              <nav className="extension-breadcrumb" aria-label={tr('desktop_extension_breadcrumb')}><button type="button" onClick={() => requestSelection({ kind: 'list' })}>{tr('desktop_extension_plugins')}</button><ExtensionGlyph name="chevronR" size={15} /><span>{detailName}</span></nav>
              <header className="extension-plugin-hero">
                <ExtensionIcon large />
                <div className="extension-plugin-title-row"><h1>{detailName}</h1><div className="extension-hub-toolbar-actions">
                  {selectedPlugin && <button type="button" className="extension-hub-danger" disabled={busy || !adminAvailable} onClick={() => previewLifecycle({ action: 'uninstall', plugin: selectedPlugin, scope: editingLayer })}><ExtensionGlyph name="trash" size={16} />{tr('plugins_action_uninstall')}</button>}
                  {selectedPlugin ? <button type="button" className="extension-hub-toggle" role="switch" aria-checked={draftEnabled[selectedPlugin] !== false} aria-label={tr(draftEnabled[selectedPlugin] !== false ? 'desktop_extension_disable_named' : 'desktop_extension_enable_named', detailName)} disabled={busy} onClick={() => previewLifecycle({ action: draftEnabled[selectedPlugin] !== false ? 'disable' : 'enable', plugin: selectedPlugin, scope: editingLayer })} /> : <button type="button" disabled={busy || !adminAvailable} className="extension-hub-primary" onClick={() => selectedAvailable && previewLifecycle({ action: selectedAvailable.installed ? 'update' : 'install', plugin: selectedAvailable.id, scope: editingLayer })}><ExtensionGlyph name="plus" size={16} />{selectedAvailable?.installed ? tr('desktop_extension_update_plugin') : tr('desktop_extension_install_plugin')}</button>}
                </div></div>
                <p>{detailDescription}</p>
                {detailInstallCount && <p className="plugin-install-count">{detailInstallCount}</p>}
              </header>
            </> : <header className="extension-detail-head">
              <span className="extension-hub-icon"><ExtensionGlyph name="plugin" size={20} color={t.text3} /></span>
              <div className="extension-detail-head-copy">
                <div className="extension-detail-title-line">
                  <span className="extension-detail-title">{selectedMarketplace ?? tr('desktop_extension_plugin_policies')}</span>
                  <span className="extension-detail-kind">{tr('settings_title_main')}</span>
                </div>
              </div>
              <button type="button" className="extension-hub-icon-button" data-dialog-initial-focus aria-label={tr('desktop_extension_close_details')} onClick={() => requestSelection({ kind: 'list' })}><ExtensionGlyph name="x" size={16} /></button>
            </header>}
            <div className="extension-detail-content">
            {operationFeedback}
            {isPluginDetail && <>
              <div className="extension-plugin-showcase"><ExtensionIcon large /><div><strong>{detailName}</strong><p>{detailDescription || tr('desktop_extension_plugin_fallback')}</p></div></div>
              {relatedSkills.length > 0 && <section><h2 className="extension-detail-section-title">{tr('settings_title_skills')} <span>{relatedSkills.length}</span></h2>{relatedSkills.map((skill) => <button type="button" key={skill.id} className="extension-hub-row extension-hub-row-open" onClick={() => requestHubNavigation('skills')}><ExtensionIcon kind="skill" /><span className="extension-hub-row-copy"><span className="extension-hub-row-title">{skill.name}</span><span className="extension-hub-row-description">{skill.description}</span></span><ExtensionGlyph name="chevronR" size={16} /></button>)}</section>}
              <section><h2 className="extension-detail-section-title">{tr('desktop_extension_information')}</h2><dl className="extension-plugin-information">
                <dt>{tr('settings_linux_version')}</dt><dd>{manifest?.version ?? selectedAvailable?.version ?? '—'}</dd>
                <dt>{tr('audio_source_title')}</dt><dd>{selectedAvailable?.marketplace ?? tr('desktop_extension_installed_local')}</dd>
                <dt>{tr('session_details_status')}</dt><dd>{selectedPlugin ? draftEnabled[selectedPlugin] === false ? tr('settings_badge_disabled') : tr('plugins_enabled') : selectedAvailable?.installed ? tr('apps_installed') : tr('desktop_extension_available_install')}</dd>
                {manifest?.path && <><dt>{tr('desktop_extension_location')}</dt><dd>{manifest.path}</dd></>}
              </dl></section>
            </>}
            {selection.kind === 'plugin' && selectedPlugin && (
              <details className="extension-plugin-configuration">
                <summary>{tr('desktop_extension_configuration')} <ExtensionGlyph name="chevron" size={14} /></summary>
                <div className="extension-plugin-config-body">
                <Row title={tr('desktop_extension_runtime_status')} desc={pluginDependencyCaveat()} align="center">
                  <button type="button" disabled={busy} onClick={() => previewLifecycle({ action: draftEnabled[selectedPlugin] === false ? 'enable' : 'disable', plugin: selectedPlugin, scope: editingLayer })} style={ghostButtonStyle(t, busy)}>
                    {tr(draftEnabled[selectedPlugin] === false ? 'desktop_extension_preview_enable' : 'desktop_extension_preview_disable')}
                  </button>
                </Row>
                {(manifest?.dependencies?.length ?? 0) > 0 && (
                  <div style={noteStyle(t)}>{tr('desktop_extension_dependencies')}{manifest?.dependencies?.join('、')}</div>
                )}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" disabled={busy} onClick={() => previewLifecycle({ action: 'update', plugin: selectedPlugin, scope: editingLayer })} style={ghostButtonStyle(t, busy)}>{tr('desktop_extension_preview_upgrade')}</button>
                  <button type="button" disabled={busy} onClick={() => previewLifecycle({ action: 'uninstall', plugin: selectedPlugin, scope: editingLayer })} style={ghostButtonStyle(t, busy, true)}>{tr('desktop_extension_preview_uninstall')}</button>
                </div>
                {Object.entries(configSchema.fields ?? {}).filter(([, field]) => !field.sensitive).map(([key, field]) => {
                  const currentValue = selectedOptions[key] ?? field.default;
                  const label = `${field.title ?? key}${field.required ? ' *' : ''}`;
                  if (field.multiple) {
                    const values = Array.isArray(currentValue) ? currentValue : [];
                    return (
                      <Field key={key} t={t} label={label}>
                        <textarea
                          value={values.map(String).join('\n')}
                          onChange={(event) => {
                            const values = event.target.value
                              .split('\n')
                              .map((value) => value.trim())
                              .filter(Boolean)
                              .map((value) => field.type === 'number' ? Number(value) : field.type === 'boolean' ? value === 'true' : value);
                            updateOption(key, values);
                          }}
                          rows={4}
                          style={textareaStyle(t, 4)}
                          aria-label={`${key} option`}
                          placeholder={tr('desktop_extension_one_per_line')}
                        />
                        {field.description && <div style={secondaryMetaStyle(t)}>{field.description}</div>}
                      </Field>
                    );
                  }
                  if (field.type === 'boolean') {
                    return (
                      <Field key={key} t={t} label={label}>
                        <select value={currentValue === undefined ? '' : currentValue ? 'true' : 'false'} onChange={(event) => updateOption(key, event.target.value === '' ? undefined : event.target.value === 'true')} style={inputStyle(t)} aria-label={`${key} option`}>
                          <option value="">{tr('common_unset')}</option>
                          <option value="true">{tr('settings_status_on')}</option>
                          <option value="false">{tr('settings_status_off')}</option>
                        </select>
                        {field.description && <div style={secondaryMetaStyle(t)}>{field.description}</div>}
                      </Field>
                    );
                  }
                  return (
                    <Field key={key} t={t} label={label}>
                      <input
                        type={field.type === 'number' ? 'number' : 'text'}
                        value={currentValue === undefined ? '' : String(currentValue)}
                        min={field.min}
                        max={field.max}
                        onChange={(event) => updateOption(key, event.target.value === '' ? undefined : field.type === 'number' ? Number(event.target.value) : event.target.value)}
                        style={inputStyle(t)}
                        aria-label={`${key} option`}
                        placeholder={field.type === 'directory' ? '/path/to/directory' : field.type === 'file' ? '/path/to/file' : undefined}
                      />
                      {field.description && <div style={secondaryMetaStyle(t)}>{field.description}</div>}
                    </Field>
                  );
                })}
                <Field t={t} label="pluginConfigs JSON">
                  <textarea
                    value={configText}
                    onChange={(event) => {
                      setConfigText(event.target.value);
                      try {
                        const parsed = JSON.parse(event.target.value) as unknown;
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                          setDraftConfigs((current) => ({ ...current, [selectedPlugin]: parsed }));
                        }
                      } catch {}
                    }}
                    rows={14}
                    style={textareaStyle(t, 14)}
                    aria-label={tr('desktop_extension_configuration_named', selectedPlugin)}
                  />
                </Field>
                {Object.entries(configSchema.fields ?? {}).filter(([, field]) => field.sensitive).map(([key, field]) => (
                  <Field key={key} t={t} label={field.title ?? key}>
                    <div style={{ display: 'grid', gap: 6 }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <input type="password" value={secretDrafts[key] ?? ''} onChange={(event) => setSecretDrafts((current) => ({ ...current, [key]: event.target.value }))} placeholder={manifest?.secret_configured?.[key] ? tr('desktop_extension_secret_configured') : tr('desktop_extension_secret_placeholder')} style={{ flex: 1, minWidth: 0 }} aria-label={tr('desktop_extension_secret_named', field.title ?? key)} />
                        <button type="button" disabled={!secretDrafts[key] || busy} onClick={() => { const secret = secretDrafts[key]; if (!secret) return; setBusy(true); setSecretNotice(null); void bridge.setPluginSecret(selectedPlugin, key, secret).then((metadata) => { setSecretDrafts((current) => ({ ...current, [key]: '' })); setSecretNotice({ text: metadata.restartRequired ? tr('desktop_extension_secret_saved_restart') : tr('desktop_extension_secret_saved'), restartRequired: Boolean(metadata.restartRequired) }); return callPluginAdmin(bridge, adminRecordCommand('get_catalog')); }).catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_secret_save_failed'))).finally(() => setBusy(false)); }} style={ghostButtonStyle(t, !secretDrafts[key] || busy)}>{tr('desktop_extension_secure_save')}</button>
                        {manifest?.secret_configured?.[key] && <button type="button" disabled={busy} onClick={() => { setBusy(true); setSecretNotice(null); void bridge.clearPluginSecret(selectedPlugin, key).then((metadata) => { setSecretNotice({ text: metadata.restartRequired ? tr('desktop_extension_secret_cleared_restart') : tr('desktop_extension_secret_cleared'), restartRequired: Boolean(metadata.restartRequired) }); return callPluginAdmin(bridge, adminRecordCommand('get_catalog')); }).catch((cause: unknown) => setPageError(cause instanceof Error ? cause.message : tr('desktop_extension_secret_clear_failed'))).finally(() => setBusy(false)); }} style={ghostButtonStyle(t, busy, true)}>{tr('settings_provider_clear_key')}</button>}
                        {manifest?.secret_configured?.[key] && <SourcePill t={t} label={tr('settings_parity_secret_configured')} tone="success" />}
                      </div>
                      <div style={secondaryMetaStyle(t)}>{field.description ?? ''}{field.required ? ` · ${tr('desktop_extension_required')}` : ''}</div>
                    </div>
                  </Field>
                ))}
                </div>
              </details>
            )}
            {selection.kind === 'marketplace' && selectedMarketplace && (
              <>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                  <div style={{ fontSize: 16, fontWeight: 700, color: t.text }}>{selectedMarketplace}</div>
                  <SourcePill t={t} label={editingLayer} />
                </div>
                {selectedMarketplaceConflictRow && selectedMarketplaceConflict && <div role="alert" style={noteStyle(t, 'warn')}>
                  {tr('desktop_extension_marketplace_source_conflict', selectedMarketplace, selectedMarketplaceConflictRow.source_json ?? tr('settings_parity_marketplace_source'), selectedMarketplaceConflict)}
                </div>}
                <Field t={t} label={tr('desktop_extension_marketplace_json')}>
                  <textarea
                    value={configText}
                    onChange={(event) => {
                      setConfigText(event.target.value);
                      try {
                        const parsed = JSON.parse(event.target.value) as unknown;
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                          setDraftMarketplaces((current) => ({ ...current, [selectedMarketplace]: parsed }));
                        }
                      } catch {}
                    }}
                    rows={12}
                    style={textareaStyle(t, 12)}
                    aria-label="marketplace-json"
                  />
                </Field>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" disabled={busy || Boolean(selectedMarketplaceConflictRow)} onClick={() => previewLifecycle({ action: 'marketplace_update', name: selectedMarketplace, scope: editingLayer })} style={ghostButtonStyle(t, busy || Boolean(selectedMarketplaceConflictRow))}>{tr('desktop_extension_preview_update')}</button>
                  <button type="button" disabled={busy} onClick={() => previewLifecycle({ action: 'marketplace_remove', name: selectedMarketplace, scope: editingLayer })} style={ghostButtonStyle(t, busy, true)}>{tr('desktop_extension_preview_remove')}</button>
                </div>
              </>
            )}
            {selection.kind === 'policies' && (
              <>
                <EmptyDetail t={t} title={tr('desktop_shell_policies')} body={tr('desktop_extension_policies_readonly')} />
                <Field t={t} label={tr('desktop_extension_policies_json')}>
                  <textarea value={catalog.policies_json ?? '{}'} readOnly rows={12} style={textareaStyle(t, 12)} aria-label="plugin-policies-json" />
                </Field>
              </>
            )}
            {dirty && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" disabled={!dirty || busy} onClick={preview} style={ghostButtonStyle(t, !dirty || busy)}>{tr('desktop_extension_preview_configuration')}</button>
              <button type="button" disabled={!dirty || busy || Boolean(selectedMarketplaceConflictRow)} onClick={save} style={ghostButtonStyle(t, !dirty || busy || Boolean(selectedMarketplaceConflictRow))}>{tr('desktop_extension_save_configuration')}</button>
              <button type="button" disabled={!dirty || busy} onClick={() => { setDraftEnabled(enabledPlugins); setDraftConfigs(pluginConfigs); setDraftMarketplaces(marketplaces); }} style={ghostButtonStyle(t, !dirty || busy, true)}>{tr('desktop_extension_cancel_changes')}</button>
            </div>}
            </div>
          </section>
        </div>}

      {!isPluginDetail && <details className="extension-hub-page extension-hub-secondary-settings" style={extensionHubStyle(t)}>
        <summary>{tr('desktop_extension_settings_sources')}</summary>
        <Card title={tr('desktop_extension_source_description')}>
          <FieldProvenanceNotice snapshot={snapshot} fieldKey="enabledPlugins" editingLayer={editingLayer} onJumpToLayer={onJumpToLayer} />
          <FieldProvenanceNotice snapshot={snapshot} fieldKey="pluginConfigs" editingLayer={editingLayer} onJumpToLayer={onJumpToLayer} />
          <div style={{ padding: '12px 18px', fontSize: 12, color: t.text3, lineHeight: 1.6 }}>
            {tr('desktop_extension_secret_storage_description')}</div>
        </Card>
      </details>}
    </ExtensionHubLayout>
  );
}
