import { useState } from 'react';
import { assignSkillNames, skillNameKey, workspaceSkillNames } from '../../shared/botSkillNames';
import type { BotSkillCreate, BotSkillProfile, BotSkillUi, BotUi } from '../../shared/bots';
import { importCandidates } from '../bridge/botSkills';
import { BotSkillSelection } from './BotSkillSelection';
import { tr } from '../i18n/locale';
import { botMemoryProblem, type BotMemoryController } from '../bridge/botMemory';
import { routineRow, type BotRoutinesController } from '../bridge/botRoutines';
import type { BotSkillsController } from '../bridge/botSkills';
import { taskRow, type BotTasksController } from '../bridge/botTasks';
import { requestsOfBot, type BotWorkspaceRequestsController } from '../bridge/botWorkspaceRequests';
import { relativeActivity } from '../bridge/botSession';
import { BotConfirm, BotDialog, problemText, useObservable } from './BotFields';
import { DesktopDialogActions, DesktopDialogButton } from './DesktopDialog';

/** The tasks that run as the Bot. Making and changing one is done on the Scheduled page, which this sends the owner to. */
export function BotRoutinesPanel({ controller, scopeId, onNew, onOpen }: {
  controller: BotRoutinesController;
  /** The scope the scheduler lists for this Bot; absent while it does not list one. */
  scopeId: string | undefined;
  onNew(scopeId: string): void;
  onOpen(scopeId: string, jobId: string): void;
}) {
  const state = useObservable(controller);
  return <div className="bots-panel">
    <p className="bots-hint">{tr('bots_routines_hint')}</p>
    <div><button type="button" disabled={scopeId === undefined} onClick={() => { if (scopeId !== undefined) onNew(scopeId); }}>{tr('bots_routines_new')}</button></div>
    {scopeId === undefined ? <p role="status" className="bots-muted">{tr('bots_routines_unavailable')}</p> : null}
    {scopeId !== undefined && state.error !== undefined ? <p role="alert" className="bots-problem">{tr('bots_routines_failed', state.error)} <button type="button" onClick={() => void controller.load(scopeId)}>{tr('common_retry')}</button></p> : null}
    {scopeId !== undefined && state.jobs === undefined && state.error === undefined ? <p role="status" className="bots-muted">{tr('bots_routines_loading')}</p> : null}
    {scopeId !== undefined && state.jobs?.length === 0 ? <p className="bots-empty-line">{tr('bots_routines_empty')}</p> : null}
    {scopeId !== undefined && state.jobs && state.jobs.length > 0 ? <ul className="bots-rows" aria-label={tr('bots_tab_routines')}>
      {state.jobs.map(routineRow).map((row) => <li key={row.id}>
        <button type="button" className="bots-chat-row" disabled={!row.openable} onClick={() => onOpen(scopeId, row.id)}>
          <span className="bots-row-title">{row.title}<span className="bots-tag" data-status={row.status}>{row.statusLabel}</span></span>
          <span className="bots-muted">{row.schedule}</span>
          <span className="bots-muted">{row.next}</span>
        </button>
      </li>)}
    </ul> : null}
  </div>;
}

export function BotMemoryPanel({ controller }: { controller: BotMemoryController }) {
  const state = useObservable(controller);
  const { open, deleting } = state;
  const problem = open?.editing ? botMemoryProblem(open.draft) : undefined;
  return <div className="bots-panel">
    <p className="bots-hint">{tr('bots_memory_hint')}</p>
    {state.error !== undefined ? <p role="alert" className="bots-problem">{tr('bots_memory_failed', state.error)} <button type="button" onClick={() => void controller.load()}>{tr('common_retry')}</button></p> : null}
    {state.entries === undefined && state.error === undefined ? <p role="status" className="bots-muted">{tr('bots_memory_loading')}</p> : null}
    {state.entries?.length === 0 ? <p className="bots-empty-line">{tr('bots_memory_empty')}</p> : null}
    {state.entries && state.entries.length > 0 ? <ul className="bots-rows" aria-label={tr('bots_tab_memory')}>
      {state.entries.map((entry) => <li key={entry.name} className="bots-row" data-open={open?.name === entry.name || undefined}>
        <div className="bots-row-main">
          <span className="bots-row-title">{entry.name}{entry.type ? <span className="bots-tag">{entry.type}</span> : null}</span>
          {entry.description ? <span className="bots-row-text">{entry.description}</span> : null}
          <span className="bots-muted">{tr('bots_memory_modified', relativeActivity(entry.modifiedAt))}</span>
        </div>
        <div className="bots-row-actions">
          <button type="button" data-variant="quiet" aria-label={`${tr('bots_memory_view')}: ${entry.name}`} onClick={() => void controller.open(entry.name)}>{tr('bots_memory_view')}</button>
          <button type="button" data-variant="danger" aria-label={`${tr('common_delete')}: ${entry.name}`} onClick={() => controller.askDelete(entry.name)}>{tr('common_delete')}</button>
        </div>
      </li>)}
    </ul> : null}
    {open ? <section className="bots-viewer" aria-label={open.name}>
      <header>
        <strong className="mono">{open.name}</strong>
        <div className="bots-row-actions">
          {!open.editing ? <button type="button" data-variant="quiet" disabled={open.busy || open.error !== undefined} onClick={() => controller.edit()}>{tr('bots_memory_edit')}</button> : null}
          <button type="button" data-variant="quiet" disabled={open.busy && open.editing} onClick={() => controller.close()}>{tr('common_close')}</button>
        </div>
      </header>
      {open.busy && !open.editing && open.content === '' && open.error === undefined ? <p role="status" className="bots-muted">{tr('bots_memory_loading')}</p> : null}
      {open.error !== undefined ? <p role="alert" className="bots-problem">{open.editing ? tr('bots_save_failed', open.error) : tr('bots_memory_failed', open.error)}</p> : null}
      {open.editing ? <>
        <textarea className="bots-memory-text" aria-label={tr('bots_memory_edit_label')} rows={14} spellCheck={false} value={open.draft} disabled={open.busy}
          aria-invalid={problem ? true : undefined} onChange={(event) => controller.setDraft(event.target.value)} />
        {problem ? <p role="alert" className="bots-problem">{problemText(problem)}</p> : null}
        <div className="bots-row-actions">
          <button type="button" data-variant="primary" disabled={open.busy || problem !== undefined} onClick={() => void controller.save()}>{open.busy ? tr('bots_saving') : tr('common_save')}</button>
          <button type="button" disabled={open.busy} onClick={() => controller.cancelEdit()}>{tr('common_cancel')}</button>
        </div>
      </> : open.error === undefined && !open.busy ? <pre className="bots-memory-content">{open.content}</pre> : null}
    </section> : null}
    {deleting ? <BotConfirm title={tr('bots_memory_delete_title')} confirmLabel={tr('bots_memory_delete_confirm')} busyLabel={tr('bots_deleting')} busy={deleting.busy}
      error={deleting.error !== undefined ? tr('bots_action_failed', deleting.error) : undefined} onCancel={() => controller.cancelDelete()} onConfirm={() => void controller.confirmDelete()}>
      <p>{tr('bots_memory_delete_body', deleting.name)}</p>
    </BotConfirm> : null}
  </div>;
}

function NewBotSkill({ controller, pending, initial, onAdded, onClose }: {
  initial?: BotSkillCreate;
  controller: BotSkillsController;
  pending: readonly BotSkillUi[];
  onAdded: (skill: BotSkillUi, instructions: string, previousName?: string) => void;
  onClose: () => void;
}) {
  const state = useObservable(controller);
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [instructions, setInstructions] = useState(initial?.instructions ?? '');
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) && !name.includes('..');
  const key = (value: string) => skillNameKey(value, state.catalog?.caseInsensitive);
  const duplicate = state.reserved?.some(value => key(value) === key(name)) || [...state.catalog?.entries ?? [], ...state.skills ?? [], ...pending.filter(item => item.name !== initial?.name)].some(skill => key(skill.name) === key(name));
  const disabled = !valid || duplicate || !description.trim() || !instructions.trim()
    || new TextEncoder().encode(instructions).length > 128 * 1024;
  const create = () => {
    if (disabled) return;
    onAdded({ name, description: description.trim() }, instructions, initial?.name);
    onClose();
  };
  return <BotConfirm title={tr(initial ? 'bots_skills_edit' : 'bots_skills_create')} danger={false} icon="puzzle"
    confirmLabel={tr(initial ? 'common_save' : 'bots_skills_add')} disabled={disabled}
    onConfirm={create} onCancel={onClose}>
    <div className="bots-skill-editor">
      <label>{tr('bots_field_name')}<input value={name} onChange={event => setName(event.target.value)}
        maxLength={64} placeholder="weekly-report" spellCheck={false} /></label>
      {duplicate ? <p role="alert" className="bots-problem">{tr('bots_skills_duplicate')}</p> :
        <p className="bots-hint">{tr('bots_skills_name_hint')}</p>}
      <label>{tr('bots_field_description')}<input value={description} maxLength={300}
        onChange={event => setDescription(event.target.value)} /></label>
      <label>{tr('bots_skills_instructions')}<textarea rows={7} value={instructions}
        onChange={event => setInstructions(event.target.value)} /></label>
      <p className="bots-hint">{tr('bots_skills_create_hint')}</p>
    </div>
  </BotConfirm>;
}

export function BotSkillsPanel({ controller, profile = { mode: 'code' }, pending = [], drafts = [], disabled = false, onChange, onAdd, onRemove }: {
  controller: BotSkillsController;
  profile?: BotSkillProfile;
  pending?: readonly BotSkillUi[];
  drafts?: BotSkillCreate[];
  onAdd(skill: BotSkillUi, instructions?: string, previousName?: string): void;
  onRemove(name: string): void;
  disabled?: boolean;
  onChange(profile: BotSkillProfile): void;
}) {
  const state = useObservable(controller);
  const { importing, deleting } = state;
  const [creating, setCreating] = useState<BotSkillCreate | true>();
  const edit = (name: string) => setCreating(drafts.find(item => item.name === name));
  const busy = disabled || state.loading || !!state.adding;
  const choices = (items: readonly BotSkillUi[]) => assignSkillNames(importCandidates(items, pending),
    [...state.reserved ?? [], ...workspaceSkillNames(state.catalog?.entries ?? []),
      ...state.skills?.map(item => item.name) ?? [], ...pending.map(item => item.name)],
    state.catalog?.caseInsensitive);
  const available = choices(state.available ?? []);
  const candidates = importing?.candidates && choices(importing.candidates);
  const importButton = <>
    <button type="button" disabled={busy || state.catalog?.managedOnly || state.catalog?.previewIncomplete} onClick={() => void controller.openImport()}>{tr('bots_skills_import')}</button>
    <button type="button" disabled={busy || state.catalog?.managedOnly || state.catalog?.previewIncomplete} onClick={() => setCreating(true)}>{tr('bots_skills_create')}</button>
  </>;
  return <div className="bots-panel">
    {state.catalog ? <BotSkillSelection catalog={state.catalog} profile={profile} disabled={busy}
      available={available} pending={pending} reserved={state.reserved} onRemove={onRemove} onEdit={edit}
      onAdd={state.catalog.previewIncomplete ? undefined : skill => onAdd(skill)} onChange={onChange}
      refresh={() => void controller.load()} importButton={importButton} /> : null}
    {creating ? <NewBotSkill controller={controller} pending={pending} initial={creating === true ? undefined : creating} onAdded={onAdd} onClose={() => setCreating(undefined)} /> : null}
    {state.pluginsUnavailable ? <p className="bots-muted" role="status">{tr('bots_skills_plugins_unavailable')}</p> : null}
    {pending.length && !state.catalog ? <div className="bots-skill-files">
      <span className="bots-label">{tr('bots_skills_pending')} · {pending.length}</span>
      {pending.map(skill => <div key={skill.name} className="bots-row">
        <span className="bots-row-main">{skill.originalName ?? skill.name}</span>
        <button type="button" disabled={disabled} onClick={() => onRemove(skill.name)}>{tr('common_cancel')}</button>
      </div>)}
    </div> : null}
    {state.addError ? <p className="bots-problem" role="alert">{tr('bots_action_failed', state.addError)}</p> : null}
    {state.catalogError !== undefined ? <p role="alert" className="bots-problem">{tr('bots_skills_failed', state.catalogError)} <button type="button" onClick={() => void controller.load()}>{tr('common_retry')}</button></p> : null}
    {!state.catalog && !state.loading ? <div>{importButton}</div> : null}
    {state.error !== undefined ? <p role="alert" className="bots-problem">{tr('bots_skills_failed', state.error)} <button type="button" onClick={() => void controller.load()}>{tr('common_retry')}</button></p> : null}
    {state.skills === undefined && state.error === undefined ? <p role="status" className="bots-muted">{tr('bots_skills_loading')}</p> : null}
    {state.skills && state.skills.length > 0 ? <details className="bots-skill-files">
      <summary className="bots-label">{tr('bots_skills_own')} · {state.skills.length}</summary>
      <ul className="bots-rows" aria-label={tr('bots_skills_own')}>
      {state.skills.map((skill) => <li key={skill.name} className="bots-row">
        <div className="bots-row-main">
          <span className="bots-row-title">{skill.originalName ?? skill.name}</span>
          {skill.description ? <span className="bots-row-text">{skill.description}</span> : null}
        </div>
        <div className="bots-row-actions">
          <button type="button" data-variant="danger" disabled={disabled} aria-label={`${tr('common_delete')}: ${skill.name}`} onClick={() => controller.askDelete(skill.name)}>{tr('common_delete')}</button>
        </div>
      </li>)}
      </ul>
    </details> : null}
    {importing ? <BotDialog title={tr('bots_skills_import_title')} icon="puzzle" busy={importing.busy !== undefined} onClose={() => controller.closeImport()}
      footer={<DesktopDialogActions><DesktopDialogButton variant="cancel" data-autofocus disabled={importing.busy !== undefined} onClick={() => controller.closeImport()}>{tr('common_close')}</DesktopDialogButton></DesktopDialogActions>}>
      <div className="bots-dialog-body">
        <p>{tr('bots_skills_import_body')}</p>
        {candidates === undefined ? <p role="status" className="bots-muted">{tr('bots_skills_loading')}</p> : null}
        {candidates?.length === 0 && importing.error === undefined ? <p className="bots-empty-line">{tr('bots_skills_import_empty')}</p> : null}
        {candidates && candidates.length > 0 ? <ul className="bots-rows" aria-label={tr('bots_skills_import_title')}>
          {candidates.map((skill) => <li key={skill.importKey ?? skill.name} className="bots-row">
            <div className="bots-row-main">
              <span className="bots-row-title">{skill.originalName ?? skill.name}</span>
              {skill.originalName && skill.originalName !== skill.name ? <span className="bots-muted">→ {skill.name}</span> : null}
              {skill.description ? <span className="bots-row-text">{skill.description}</span> : null}
            </div>
            <div className="bots-row-actions">
              <button type="button" disabled={busy || skill.requiresPlugin || state.catalog?.managedOnly} aria-label={`${tr('bots_skills_import_action')}: ${skill.originalName ?? skill.name}`} onClick={() => onAdd(skill)}>
                {skill.requiresPlugin ? tr(skill.origin === 'workflow' ? 'bots_skills_workflow_host' : 'bots_skills_needs_plugin') : importing.busy === (skill.importKey ?? skill.name) ? tr('bots_skills_importing') : tr('bots_skills_import_action')}
              </button>
            </div>
          </li>)}
        </ul> : null}
        {importing.error !== undefined ? <p role="alert" className="bots-problem">{tr('bots_action_failed', importing.error)}</p> : null}
      </div>
    </BotDialog> : null}
    {deleting ? <BotConfirm title={tr('bots_skills_delete_title')} confirmLabel={tr('bots_skills_delete_confirm')} busyLabel={tr('bots_deleting')} busy={deleting.busy}
      error={deleting.error !== undefined ? tr('bots_action_failed', deleting.error) : undefined} onCancel={() => controller.cancelDelete()} onConfirm={() => void controller.confirmDelete()}>
      <p>{tr('bots_skills_delete_body', deleting.name)}</p>
    </BotConfirm> : null}
  </div>;
}

/** The tasks other Bots handed to this Bot and the ones it handed to them: who, how it stands, and what came of it. */
export function BotTasksPanel({ controller, opening, disabled, onOpen }: {
  controller: BotTasksController;
  /** The task whose chat is being opened. */
  opening: string | undefined;
  /** A chat is being opened, or the window is busy showing one. */
  disabled: boolean;
  /** Show the chat of the session that does the task, which is a chat of the receiving Bot. */
  onOpen(task: { taskId: string; botId: string; sessionId: string }): void;
}) {
  const state = useObservable(controller);
  const { view, canceling } = state;
  const rows = (view?.tasks ?? []).map((task) => taskRow(task));
  const stopping = canceling ? taskRow(canceling.task) : undefined;
  return <div className="bots-panel">
    <p className="bots-hint">{tr('bots_tasks_hint')}</p>
    {state.error !== undefined ? <p role="alert" className="bots-problem">{tr('bots_tasks_failed', state.error)} <button type="button" onClick={() => void controller.load()}>{tr('common_retry')}</button></p> : null}
    {view === undefined && state.error === undefined ? <p role="status" className="bots-muted">{tr('bots_tasks_loading')}</p> : null}
    {view !== undefined && rows.length === 0 ? <p className="bots-empty-line">{tr('bots_tasks_empty')}</p> : null}
    {rows.length > 0 ? <ul className="bots-rows" aria-label={tr('bots_tab_tasks')}>
      {rows.map((row) => <li key={row.id} className="bots-row bots-task" data-state={row.state}>
        <div className="bots-row-main">
          <span className="bots-row-title">{row.title}<span className="bots-tag" data-status={row.state}>{row.stateLabel}</span></span>
          <span className="bots-row-text">{row.summary}</span>
          <span className="bots-muted">{row.when}</span>
          {row.reason !== undefined ? <span className="bots-muted">{row.reason}</span> : null}
          {row.result ? <details className="bots-task-result">
            <summary>{tr('bots_task_result')}</summary>
            <pre className="bots-memory-content">{row.result.text}</pre>
            {row.result.truncated ? <p className="bots-hint">{tr('bots_task_result_cut')}</p> : null}
          </details> : null}
          {row.files.length > 0 ? <div className="bots-task-files">
            <span className="bots-muted">{row.filesLabel}</span>
            <ul>{row.files.map((file) => <li key={file.path}>
              <span>{file.name}</span> <span className="bots-muted">{file.size}</span> <span className="bots-muted mono">{file.path}</span>
            </li>)}</ul>
          </div> : null}
          {row.cost !== undefined ? <span className="bots-muted">{row.cost}</span> : null}
        </div>
        <div className="bots-row-actions">
          {row.openable ? <button type="button" data-variant="quiet" disabled={disabled || opening !== undefined} aria-busy={opening === row.id || undefined}
            aria-label={`${tr('bots_task_open_chat')}: ${row.title}`} onClick={() => onOpen({ taskId: row.id, botId: row.receiver.botId, sessionId: row.receiver.sessionId })}>
            {opening === row.id ? tr('bots_chat_opening') : tr('bots_task_open_chat')}
          </button> : null}
          {row.active ? <button type="button" data-variant="quiet" aria-label={`${tr('bots_task_stop')}: ${row.title}`} onClick={() => controller.askCancel(row.id)}>{tr('bots_task_stop')}</button> : null}
        </div>
      </li>)}
    </ul> : null}
    {view?.truncated ? <p className="bots-hint">{tr('bots_tasks_truncated')}</p> : null}
    {canceling && stopping ? <BotConfirm title={tr('bots_task_stop_title')} icon="info" danger={false} confirmLabel={tr('bots_task_stop_confirm')} busyLabel={tr('bots_task_stopping')} busy={canceling.busy}
      error={canceling.error !== undefined ? tr('bots_action_failed', canceling.error) : undefined} onCancel={() => controller.dismissCancel()} onConfirm={() => void controller.confirmCancel()}>
      <p>{tr('bots_task_stop_body')}</p>
      <p className="bots-muted">{stopping.title}: {stopping.summary}</p>
    </BotConfirm> : null}
  </div>;
}

/**
 * The folders this Bot asked to be given while it worked, for the owner to answer. Nothing is shown while there is
 * nothing to answer. The request says what the Bot gave as its reason; allowing it binds the folder to the Bot with the
 * access asked for, and the Bot's open chats are given it as soon as they are not working.
 */
export function BotWorkspaceRequestsPanel({ controller, botId, onApproved }: {
  controller: BotWorkspaceRequestsController;
  botId: string;
  /** A folder was bound to the Bot: the page takes the Bot as it is now. */
  onApproved(bot: BotUi): void;
}) {
  const state = useObservable(controller);
  const requests = requestsOfBot(state, botId);
  if (requests.length === 0) return null;
  const answer = async (requestId: string, decision: 'approve' | 'deny') => {
    const bot = await controller.decide(botId, requestId, decision);
    if (bot) onApproved(bot);
  };
  return <section className="bots-requests" aria-label={tr('bots_requests_title')}>
    <h2 className="bots-label">{tr('bots_requests_title')}</h2>
    <p className="bots-hint">{tr('bots_requests_hint')}</p>
    <ul className="bots-rows">
      {requests.map((request) => {
        const deciding = state.deciding?.requestId === request.requestId ? state.deciding.decision : undefined;
        const failed = state.decideError?.requestId === request.requestId ? state.decideError.message : undefined;
        return <li key={request.requestId} className="bots-row bots-request">
          <div className="bots-row-main">
            <span className="bots-row-title"><span className="mono">{request.path}</span><span className="bots-tag">{request.mode === 'write' ? tr('bots_folder_write') : tr('bots_folder_read')}</span></span>
            {request.reason ? <span className="bots-row-text">{request.reason}</span> : null}
            <span className="bots-muted">{tr('bots_request_asked', relativeActivity(request.createdAt))}</span>
            {failed !== undefined ? <span role="alert" className="bots-problem">{tr('bots_action_failed', failed)}</span> : null}
          </div>
          <div className="bots-row-actions">
            <button type="button" data-variant="primary" disabled={state.deciding !== undefined} aria-busy={deciding === 'approve' || undefined}
              aria-label={`${tr('bots_request_allow')}: ${request.path}`} onClick={() => void answer(request.requestId, 'approve')}>
              {deciding === 'approve' ? tr('bots_request_allowing') : tr('bots_request_allow')}
            </button>
            <button type="button" data-variant="quiet" disabled={state.deciding !== undefined} aria-busy={deciding === 'deny' || undefined}
              aria-label={`${tr('bots_request_deny')}: ${request.path}`} onClick={() => void answer(request.requestId, 'deny')}>
              {tr('bots_request_deny')}
            </button>
          </div>
        </li>;
      })}
    </ul>
  </section>;
}
