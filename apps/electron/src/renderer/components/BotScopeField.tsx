import { useEffect, useRef, useState } from 'react';
import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { desktopHost } from '../bridge/bridgeConnection';
import { useAccountState } from '../bridge/useAccountState';
import type { BotDraft, BotDraftProblems } from '../bridge/botForm';
import {
  BotScopeChoicesController, desktopScopeSources, scopeView, withApp, withDataset, withDatasetAccess,
  type BotScopeChoices, type ScopeDatasetRow, type ScopeView,
} from '../bridge/botScope';
import { problemText, useObservable } from './BotFields';
import { Icon } from './Icon';
import { Toggle } from './settings/primitives';

interface ScopeFieldProps {
  draft: BotDraft;
  problems: BotDraftProblems;
  disabled?: boolean;
  onChange(change: Partial<BotDraft>): void;
}

/**
 * The Scope tab as the page shows it: it reads what the owner has each time it is opened, so an app installed
 * or a dataset added meanwhile is there to choose, and the Bot's scope is shown against it.
 */
export function BotScopeTab(props: ScopeFieldProps) {
  const { state, readError } = useAccountState();
  const uid = state?.user?.uid;
  const uidRef = useRef(uid);
  uidRef.current = uid;
  const [controller] = useState(() => new BotScopeChoicesController(() => desktopScopeSources(desktopHost(), uidRef.current)));
  const choices = useObservable(controller);
  // Whether there is an account is not known until the account has answered: asking before would show the datasets as unreadable for a moment.
  const settled = desktopHost()?.account === undefined || state !== null || readError !== '';
  useEffect(() => { if (settled) void controller.load(); }, [controller, settled, uid]);
  return <BotScopeField {...props} choices={choices} />;
}

export function BotScopeField({ draft, problems, choices, disabled = false, onChange }: ScopeFieldProps & { choices: BotScopeChoices }) {
  const view = scopeView(choices, draft.scope);
  const setScope = (scope: BotDraft['scope']) => onChange({ scope });
  return <div className="bots-fields bots-scope">
    <p className="bots-hint">{tr('bots_scope_intro')}</p>
    <BotScopeApps view={view} choices={choices} draft={draft} disabled={disabled} setScope={setScope} />
    <BotScopeData view={view} choices={choices} draft={draft} disabled={disabled} setScope={setScope} />
    {problems.scope ? <p className="bots-problem" role="alert">{problemText(problems.scope)}</p> : null}
  </div>;
}

interface SectionProps {
  view: ScopeView;
  choices: BotScopeChoices;
  draft: BotDraft;
  disabled: boolean;
  setScope(scope: BotDraft['scope']): void;
}

function RemoveButton({ name, onRemove }: { name: string; onRemove(): void }) {
  return <div className="bots-row-actions">
    <button type="button" data-variant="quiet" aria-label={tr('bots_scope_remove', name)} onClick={onRemove}><Icon name="x" size={15} /></button>
  </div>;
}

function BotScopeApps({ view, choices, draft, disabled, setScope }: SectionProps) {
  const { locale } = useI18n();
  const { scope } = draft;
  return <fieldset className="bots-fields bots-scope-section" disabled={disabled}>
    <legend className="bots-label">{tr('desktop_local_apps')}</legend>
    <p className="bots-hint">{tr('bots_scope_apps_hint')}</p>
    {choices.apps === undefined ? <p role="status" className="bots-muted">{tr('bots_scope_apps_unknown')}</p> : null}
    {choices.apps !== undefined && view.apps.length === 0 && view.otherApps.length === 0 ? <p className="bots-empty-line">{tr('bots_scope_apps_empty')}</p> : null}
    {view.apps.length + view.otherApps.length > 0 ? <ul className="bots-rows">
      {view.apps.map((app) => <li key={app.id} className="bots-row">
        <div className="bots-row-main bots-scope-app">
          <span className="bots-scope-avatar" aria-hidden="true">{Array.from(app.name)[0]?.toLocaleUpperCase(locale)}</span>
          <span className="bots-row-title">{app.name}</span>
        </div>
        <Toggle value={app.chosen} disabled={disabled} label={app.name} onChange={(on) => setScope(withApp(scope, app.id, on))} />
      </li>)}
      {view.otherApps.map((app) => <li key={app.id} className="bots-row" data-gone={app.status === 'missing' ? '' : undefined}>
        <div className="bots-row-main">
          <span className="bots-row-title mono">{app.id}</span>
          <span className="bots-row-text">{app.status === 'missing' ? tr('bots_scope_app_missing') : tr('bots_scope_app_unchecked')}</span>
        </div>
        <RemoveButton name={app.id} onRemove={() => setScope(withApp(scope, app.id, false))} />
      </li>)}
    </ul> : null}
  </fieldset>;
}

function BotScopeData({ view, choices, draft, disabled, setScope }: SectionProps) {
  const { scope } = draft;
  return <fieldset className="bots-fields bots-scope-section" disabled={disabled}>
    <legend className="bots-label">{tr('bots_scope_data_title')}</legend>
    <p className="bots-hint">{tr('bots_scope_data_hint')}</p>
    {choices.data === 'idle' || choices.data === 'loading' ? <p role="status" className="bots-muted">{tr('bots_scope_data_loading')}</p> : null}
    {choices.data === 'unavailable' ? <p role="status" className="bots-muted">{tr('bots_scope_data_unavailable')}</p> : null}
    {choices.data === 'ready' && view.datasets.length === 0 ? <p className="bots-empty-line">{tr('bots_scope_data_empty')}</p> : null}
    {view.datasets.length > 0 ? <ul className="bots-rows">
      {view.datasets.map((row) => <DatasetRow key={row.dataset} title={row.dataset} row={row} disabled={disabled}
        note={row.gone ? tr('bots_scope_data_gone') : choices.data === 'unavailable' ? tr('bots_scope_data_unchecked') : undefined} scope={scope} setScope={setScope} />)}
    </ul> : null}
  </fieldset>;
}

/**
 * One dataset. Chosen and still there, it has its switch and what the Bot may do with it; the owner's own access caps that,
 * since a Bot is not given more than its owner has. Chosen and gone, it is greyed and can only be removed.
 */
function DatasetRow({ title, row, note, scope, disabled, setScope }: {
  title: string;
  row: ScopeDatasetRow;
  note: string | undefined;
  scope: BotDraft['scope'];
  disabled: boolean;
  setScope(scope: BotDraft['scope']): void;
}) {
  if (row.gone) {
    return <li className="bots-row" data-gone="">
      <div className="bots-row-main">
        <span className="bots-row-title">{title}</span>
        {note ? <span className="bots-row-text">{note}</span> : null}
      </div>
      <RemoveButton name={title} onRemove={() => setScope(withDataset(scope, row.dataset, false))} />
    </li>;
  }
  const readOnly = row.access === 'read';
  return <li className="bots-row">
    <div className="bots-row-main">
      <span className="bots-row-title">{title}</span>
      {note ? <span className="bots-row-text">{note}</span> : null}
      {row.chosen && readOnly ? <span className="bots-row-text">{tr('bots_scope_data_read_only')}</span> : null}
      {row.chosen ? <ul className="bots-scope-flags">
        <li>
          <span>{tr('bots_scope_data_write')}</span>
          <Toggle value={row.write} disabled={disabled || (readOnly && !row.write)} label={`${tr('bots_scope_data_write')}: ${title}`}
            onChange={(on) => setScope(withDatasetAccess(scope, row.dataset, { write: on }))} />
        </li>
        <li>
          <span>{tr('bots_scope_data_review')}</span>
          <Toggle value={row.reportReview} disabled={disabled || (readOnly && !row.reportReview)} label={`${tr('bots_scope_data_review')}: ${title}`}
            onChange={(on) => setScope(withDatasetAccess(scope, row.dataset, { reportReview: on }))} />
        </li>
      </ul> : null}
    </div>
    <Toggle value={row.chosen} disabled={disabled} label={title} onChange={(on) => setScope(withDataset(scope, row.dataset, on))} />
  </li>;
}
