import { useId, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DatasetList, DatasetsWorkspace, type DatasetCatalog } from '../../../../../packages/teams/DatasetsWorkspace.js';
import { dataText } from '../../../../../packages/teams/data-text.js';
import type { TeamSummary, TeamsApi } from '../../../../../packages/teams/index.js';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';
import { DatasetGlyph } from './LocalAppsSidebar';
import './LocalAppDatasets.css';

/** The signed-in person's datasets (Dataset v2): the list in the rail sidebar, the selected dataset on the page. */
export function LocalAppDatasets({ workspace, locale, teamsTheme, sidebarTarget, toolbarTarget }: {
  /** Absent until someone is signed in. */
  workspace?: { uid: string; api: TeamsApi; teams: TeamSummary[] };
  locale: string;
  teamsTheme: CSSProperties;
  sidebarTarget?: HTMLElement | null;
  toolbarTarget?: HTMLElement | null;
}): ReactElement {
  const t = useT();
  const heading = useId();
  const title = <h1 id={heading} className="tw-dsw-sr">{tr('apps_datasets')}</h1>;
  const icon = <DatasetGlyph size={24} />;
  const renderCatalog = sidebarTarget ? (catalog: DatasetCatalog) =>
    createPortal(<DatasetSidebar catalog={catalog} locale={locale} teamsTheme={teamsTheme} />, sidebarTarget) : undefined;
  const theme = {
    '--apps-background': t.stageBg, '--apps-text': t.text, '--apps-muted': t.text3, '--apps-surface': t.surface,
    '--apps-border': t.border, '--apps-accent': t.accent, '--apps-error': t.danger,
    '--apps-tint': t.accentBg, '--apps-hover': t.surfaceHover, '--apps-active': t.surfaceActive,
    '--apps-sidebar': t.sidebarPanelBg, ...teamsTheme,
  } as CSSProperties;
  const renderActions = toolbarTarget ? (actions: ReactNode) => createPortal(
    <div className="tw-scope local-app-datasets-toolbar" style={theme}>{actions}</div>, toolbarTarget,
  ) : undefined;
  return <section className="local-app-library local-app-datasets" aria-labelledby={heading} style={theme}>
    <div className="tw-scope local-app-datasets-panel">
      {workspace?.api.datasets
        ? <DatasetsWorkspace key={workspace.uid} {...workspace} locale={locale} page={{ heading: title, icon, renderCatalog, renderActions }} />
        : <>
            {sidebarTarget && createPortal(<DatasetSidebar locale={locale} teamsTheme={teamsTheme} />, sidebarTarget)}
            {title}
            <div className="personal-dataset-empty">
              <span className="personal-dataset-empty-icon">{icon}</span>
              <p>{tr('apps_datasets_signed_out')}</p>
            </div>
          </>}
    </div>
  </section>;
}

function DatasetSidebar({ catalog, locale, teamsTheme }: { catalog?: DatasetCatalog; locale: string; teamsTheme: CSSProperties }): ReactElement {
  const t = useT();
  const d = dataText(locale);
  return <div className="desktop-sidebar-list dataset-sidebar no-drag" style={{
    '--apps-text': t.text, '--apps-muted': t.text3, '--apps-tint': t.accentBg,
    '--apps-background': t.sidebarPanelBg, '--apps-hover': t.surfaceHover, '--apps-active': t.surfaceActive, ...teamsTheme,
  } as CSSProperties}>
    <div className="dataset-sidebar-heading">
      <h2>{d('providers_title')}</h2>
      {catalog && <button type="button" aria-label={d('add_provider')} title={d('add_provider')}
        disabled={!catalog.onAddProvider} onClick={catalog.onAddProvider}><Icon name="plus" size={16} /></button>}
    </div>
    {catalog
      ? <DatasetList catalog={catalog} locale={locale} icon={<DatasetGlyph size={17} />} className="dataset-sidebar-groups" />
      : <p>{tr('apps_datasets_signed_out')}</p>}
  </div>;
}
