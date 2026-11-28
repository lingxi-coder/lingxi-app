import { useId, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DatasetList, DatasetsWorkspace, type DatasetCatalog } from '../../../../../packages/teams/DatasetsWorkspace.js';
import type { TeamSummary, TeamsApi } from '../../../../../packages/teams/index.js';
import { DATA_SOURCE_KINDS, type DataSourceKind } from '../../../../../packages/teams/lingxi-data.js';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { DesktopDataSources } from './DesktopDataSources';
import { DatasetGlyph } from './LocalAppsSidebar';
import './LocalAppDatasets.css';

/** The signed-in person's datasets (Dataset v2): the list in the rail sidebar, the selected dataset on the page. */
export function LocalAppDatasets({ workspace, locale, teamsTheme, sidebarTarget, schemaDraft }: {
  /** Absent until someone is signed in. */
  workspace?: { uid: string; api: TeamsApi; teams: TeamSummary[] };
  locale: string;
  teamsTheme: CSSProperties;
  sidebarTarget?: HTMLElement | null;
  /** The schema the latest chat reply offered, when the page was opened from the chat topbar. */
  schemaDraft?: string;
}): ReactElement {
  const t = useT();
  const heading = useId();
  const title = <div>
    <h1 id={heading}>{tr('apps_datasets')}</h1>
    <p>{tr('apps_datasets_intro')}</p>
  </div>;
  const icon = <DatasetGlyph size={24} />;
  const renderCatalog = sidebarTarget ? (catalog: DatasetCatalog) =>
    createPortal(<DatasetSidebar catalog={catalog} locale={locale} />, sidebarTarget) : undefined;
  return <section className="local-app-library local-app-datasets" aria-labelledby={heading} style={{
    '--apps-background': t.stageBg, '--apps-text': t.text, '--apps-muted': t.text3, '--apps-surface': t.surface,
    '--apps-border': t.border, '--apps-accent': t.accent, '--apps-error': t.danger,
    '--apps-tint': t.accentBg, '--apps-hover': t.surfaceHover, '--apps-active': t.surfaceActive,
    '--apps-sidebar': t.sidebarPanelBg, ...teamsTheme,
  } as CSSProperties}>
    <div className="tw-scope local-app-datasets-panel">
      {workspace?.api.datasets
        ? <DesktopDataSources key={workspace.uid} {...workspace} locale={locale}>{showSources =>
          <DatasetsWorkspace {...workspace} locale={locale} schemaDraft={schemaDraft}
            page={{ heading: title, icon, renderCatalog,
              actions: showSources && <button type="button" onClick={() => showSources()}>{tr('apps_datasets_sources')}</button>,
              renderCreate: options => <DatasetProviderPicker {...options} showSources={showSources} /> }} />
        }</DesktopDataSources>
        : <>
            {renderCatalog?.({ groups: [], selected: '', busy: false, onSelect: () => undefined, onRetry: () => undefined, onMore: () => undefined })}
            <header className="personal-dataset-header">{title}</header>
            <div className="personal-dataset-empty">
              <span className="personal-dataset-empty-icon">{icon}</span>
              <p>{tr('apps_datasets_signed_out')}</p>
            </div>
          </>}
    </div>
  </section>;
}

function DatasetProviderPicker({ form, busy, close, showSources }: {
  form: ReactNode; busy: boolean; close(): void; showSources?(kind: DataSourceKind): void;
}): ReactElement {
  const field = useId();
  const [provider, setProvider] = useState<'managed' | DataSourceKind>('managed');
  const file = provider === 'csv' || provider === 'json' || provider === 'sqlite';
  return <>
    <label className="dataset-provider-field" htmlFor={field}>
      {tr('apps_datasets_provider')}
      <select id={field} name="provider" value={provider} disabled={busy}
        onChange={event => setProvider(event.currentTarget.value as typeof provider)}>
        <option value="managed">{tr('apps_datasets_provider_managed')}</option>
        <optgroup label={tr('apps_datasets_provider_databases')}>
          {Object.entries(DATA_SOURCE_KINDS).filter(([kind]) => kind !== 'csv' && kind !== 'json')
            .map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
        </optgroup>
        <optgroup label={tr('apps_datasets_provider_files')}>
          <option value="csv">{DATA_SOURCE_KINDS.csv}</option>
          <option value="json">{DATA_SOURCE_KINDS.json}</option>
        </optgroup>
      </select>
    </label>
    {provider === 'managed' ? form : <div className="dataset-provider-setup">
      <p>{tr(file ? 'apps_datasets_provider_file_help' : 'apps_datasets_provider_database_help')}</p>
      {!showSources && <p role="status">{tr('apps_datasets_provider_unavailable')}</p>}
      <div className="personal-dataset-form-actions">
        <button type="button" onClick={close}>{tr('common_cancel')}</button>
        {showSources && <button type="button" className="personal-dataset-primary" onClick={() => {
          close();
          showSources(provider);
        }}>{tr('apps_datasets_provider_setup')}</button>}
      </div>
    </div>}
  </>;
}

function DatasetSidebar({ catalog, locale }: { catalog: DatasetCatalog; locale: string }): ReactElement {
  const t = useT();
  const title = useId();
  return <div className="desktop-sidebar-list dataset-sidebar no-drag" style={{
    '--apps-text': t.text, '--apps-muted': t.text3, '--apps-accent': t.accent,
    '--apps-tint': t.accentBg, '--apps-hover': t.surfaceHover, '--apps-active': t.surfaceActive,
  } as CSSProperties}>
    <h2 id={title}>{tr('apps_datasets')}</h2>
    {catalog.groups.length
      ? <DatasetList catalog={catalog} locale={locale} icon={<DatasetGlyph size={17} />} className="dataset-sidebar-groups" />
      : <p>{tr('apps_datasets_signed_out')}</p>}
  </div>;
}
