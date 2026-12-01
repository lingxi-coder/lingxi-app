import { useId, type CSSProperties, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { DatasetList, DatasetsWorkspace, type DatasetCatalog } from '../../../../../packages/teams/DatasetsWorkspace.js';
import type { TeamSummary, TeamsApi } from '../../../../../packages/teams/index.js';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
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
        ? <DatasetsWorkspace key={workspace.uid} {...workspace} locale={locale} schemaDraft={schemaDraft} page={{ heading: title, icon, renderCatalog }} />
        : <>
            {renderCatalog?.({ groups: [], selected: '', busy: false, onSelect: () => undefined, onRetry: () => undefined, onMore: () => undefined, onToggle: () => undefined })}
            <header className="personal-dataset-header">{title}</header>
            <div className="personal-dataset-empty">
              <span className="personal-dataset-empty-icon">{icon}</span>
              <p>{tr('apps_datasets_signed_out')}</p>
            </div>
          </>}
    </div>
  </section>;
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
