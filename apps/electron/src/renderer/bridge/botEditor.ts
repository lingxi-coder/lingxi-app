/**
 * One Bot open for editing: the record and persona as last read, the draft the
 * owner is changing, and where saving stands. The draft covers the parts of a
 * Bot that are saved together (name, description, model, persona, permission
 * mode, folders, sandbox, skill profile and additions).
 */

import type { BotSkillUi, BotUi, BotsApi } from '../../shared/bots';
import { customSkills } from './botSkills';
import {
  botChanges,
  botDraftProblems,
  draftFromBot,
  draftWithNewFolders,
  emptyBotDraft,
  hasBotDraftProblems,
  ipcErrorMessage,
  isEmptyPatch,
  saveBot,
  type BotDraft,
  type BotPeers,
} from './botForm';
import { ObservableState } from './observableState';

export type BotSaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  /** The Bot changed since it was read; nothing was written. */
  | { kind: 'conflict' }
  | { kind: 'failed'; message: string };

export interface BotEditorState {
  phase: 'loading' | 'ready' | 'failed';
  loadError: string | undefined;
  /** As last read or saved. */
  bot: BotUi | undefined;
  /** The persona as last read or saved. */
  persona: string;
  personaError?: string;
  draft: BotDraft;
  save: BotSaveStatus;
}

/** Whether the draft differs from what is saved. */
export function botEditorDirty(state: BotEditorState, peers?: BotPeers): boolean {
  if (!state.bot) return false;
  const { patch, personaChanged } = botChanges(state.bot, state.persona, state.draft, peers);
  return personaChanged || !isEmptyPatch(patch);
}

export class BotEditorController extends ObservableState<BotEditorState> {
  private request = 0;

  constructor(
    private readonly api: Pick<BotsApi, 'get' | 'update' | 'persona'>,
    private readonly botId: string,
    /** Told of every version of the record that was written, so that the list can follow. */
    private readonly onRecord: (bot: BotUi) => void,
    /** The Bots the accept list is chosen among, as the list of Bots has them now; read when saving. */
    private readonly peers: () => BotPeers = () => undefined,
  ) {
    super({ phase: 'loading', loadError: undefined, bot: undefined, persona: '', draft: emptyBotDraft(), save: { kind: 'idle' } });
  }

  afterUpgrade(peers?: BotPeers): void {
    const state = this.getSnapshot();
    if (state.save.kind === 'saving' || botEditorDirty(state, peers)) {
      this.update({ save: { kind: 'conflict' } });
    } else void this.load();
  }

  /** Read the Bot and its persona, replacing the draft. Also what "reload" after a conflict does. */
  async load(): Promise<void> {
    const request = ++this.request;
    this.update({ phase: 'loading', loadError: undefined });
    try {
      let personaError: string | undefined;
      const [bot, persona] = await Promise.all([this.api.get(this.botId), this.api.persona.get(this.botId).catch((error) => {
        // Older packages could include a role larger than the editor accepts.
        // Keep that file untouched and allow editing unrelated settings.
        const message = ipcErrorMessage(error);
        if (!message.includes('persona is too large')) throw error;
        personaError = message;
        return '';
      })]);
      if (request !== this.request) return;
      this.set({ phase: 'ready', loadError: undefined, bot, persona, personaError, draft: draftFromBot(bot, persona), save: { kind: 'idle' } });
      this.onRecord(bot);
    } catch (error) {
      if (request === this.request) this.update({ phase: 'failed', loadError: ipcErrorMessage(error) });
    }
  }

  /**
   * Take in the Bot as it is after folders were bound to it elsewhere, without losing what is being edited:
   * the record is the new one, and the draft has the new folders besides what it had.
   */
  adopt(bot: BotUi): void {
    const state = this.getSnapshot();
    if (state.phase !== 'ready' || !state.bot || bot.botId !== state.bot.botId || bot.revision <= state.bot.revision || state.save.kind === 'saving') return;
    const previous = draftFromBot(state.bot, state.persona);
    const latest = draftFromBot(bot, state.persona);
    let folderConflict = false;
    const draft = { ...draftWithNewFolders(state.draft, state.bot, bot, () => { folderConflict = true; }) };
    if (folderConflict) { this.update({ save: { kind: 'conflict' } }); return; }
    // Don't bless stale settings when a folder approval advances the revision.
    for (const key of new Set([...Object.keys(latest), ...Object.keys(previous)]) as Set<keyof BotDraft>) {
      if (key === 'workspaces' || key === 'persona') continue;
      const original = JSON.stringify(previous[key]);
      const remote = JSON.stringify(latest[key]);
      const local = JSON.stringify(state.draft[key]);
      if (remote === original || local === remote) continue;
      if (local !== original || (key === 'skillProfile' && state.draft.pendingSkills?.length)) {
        this.update({ save: { kind: 'conflict' } });
        return;
      }
      Object.assign(draft, { [key]: latest[key] });
    }
    this.update({ bot, draft });
  }

  setDraft(change: Partial<BotDraft>): void {
    const state = this.getSnapshot();
    if (state.phase !== 'ready' || state.save.kind === 'saving') return;
    this.update({ draft: { ...state.draft, ...change }, save: { kind: 'idle' } });
  }

  /** Queue the source and the switch in the same synchronous draft update.
   * There is no file IPC racing Save, a tab change or Discard. */
  addSkill(skill: BotSkillUi, instructions?: string, previousName?: string): void {
    const { draft } = this.getSnapshot();
    const pending = draft.pendingSkills ?? [];
    if (skill.requiresPlugin || pending.some(item => item.skill.name !== previousName && item.skill.name === skill.name)) return;
    if (previousName && !pending.some(item => item.skill.name === previousName && 'instructions' in item.request)) return;
    const request = skill.renameFrom ? { name: skill.name, renameFrom: skill.renameFrom } : instructions === undefined
      ? { name: skill.name, importKey: skill.importKey ?? skill.name }
      : { name: skill.name, description: skill.description ?? '', instructions };
    const profile = draft.skillProfile;
    const selected = new Set(profile?.mode === 'custom' ? profile.enabled : []);
    // Editing a disabled draft must leave it off, including after a rename.
    let enable = previousName === undefined || selected.delete('user/' + previousName);
    if (skill.renameFrom) {
      const legacy = selected.delete(skill.renameFrom);
      enable = selected.delete('user/' + skill.renameFrom) || legacy;
    }
    const target = 'user/' + skill.name;
    if (enable && !skill.manualOnly) selected.add(target);
    else selected.delete(target);
    this.setDraft({
      pendingSkills: previousName
        ? pending.map(item => item.skill.name === previousName ? { skill, request } : item)
        : [...pending, { skill, request }],
      ...(profile?.mode === 'custom' ? { skillProfile: customSkills(selected) } : {}),
    });
  }

  removePendingSkill(name: string): void {
    const { draft, bot } = this.getSnapshot();
    const profile = draft.skillProfile;
    const id = 'user/' + name;
    const wasSelected = bot?.skillProfile?.mode === 'custom' && bot.skillProfile.enabled.includes(id);
    const from = draft.pendingSkills?.find(item => item.skill.name === name)?.skill.renameFrom;
    const enabled = new Set(profile?.mode === 'custom' ? profile.enabled : []);
    if (!wasSelected && enabled.delete(id) && from) enabled.add('user/' + from);
    this.setDraft({
      pendingSkills: draft.pendingSkills?.filter(item => item.skill.name !== name),
      ...(profile?.mode === 'custom' && !wasSelected ? { skillProfile: customSkills(enabled) } : {}),
    });
  }

  discardDraft(): void {
    const { bot, persona } = this.getSnapshot();
    if (bot) this.update({ draft: draftFromBot(bot, persona), save: { kind: 'idle' } });
  }

  async save(): Promise<void> {
    const state = this.getSnapshot();
    if (state.phase !== 'ready' || !state.bot || state.save.kind === 'saving') return;
    const peers = this.peers();
    if (hasBotDraftProblems(botDraftProblems(state.draft, peers)) || !botEditorDirty(state, peers)) return;
    const { bot, persona, draft } = state;
    this.update({ save: { kind: 'saving' } });
    const result = await saveBot(this.api, bot, persona, draft, peers);
    if (result.ok) {
      this.set({ ...this.getSnapshot(), bot: result.bot, persona: result.persona, draft: draftFromBot(result.bot, result.persona), save: { kind: 'saved' } });
      this.onRecord(result.bot);
    } else if (result.conflict) {
      this.update({ save: { kind: 'conflict' } });
    } else {
      // The record may have been written even though the persona was not: take its new revision, so that trying again does not conflict with ourselves.
      // The skill files and the profile were committed with that revision.
      // A retry must only write the persona.
      this.update({ ...(result.saved ? { bot: result.saved, draft: draftFromBot(result.saved, draft.persona) } : {}),
        save: { kind: 'failed', message: result.message } });
      if (result.saved) this.onRecord(result.saved);
    }
  }
}
