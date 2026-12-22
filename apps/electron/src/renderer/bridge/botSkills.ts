/**
 * Runtime skill selection and the Bot's separately managed files. Import
 * copies an owner's skill once, without sharing the rest of their catalog.
 */

import { assignSkillNames, workspaceSkillNames } from '../../shared/botSkillNames';
import type { BotSkillCatalog, BotSkillInventory, BotSkillCreate, BotSkillEntry, BotSkillProfile, BotSkillUi, BotsApi } from '../../shared/bots';
import { ipcErrorMessage } from './botForm';
import { ObservableState } from './observableState';

/** What the owner could still copy in: their skills, less the names the Bot already has. */
export function importCandidates(importable: readonly BotSkillUi[], present: readonly BotSkillUi[]): BotSkillUi[] {
  const names = new Set(present.map((skill) => skill.name));
  const copied = new Set(present.flatMap(skill => skill.importKey ? [skill.importKey] : []));
  return importable.filter(skill => skill.importKey ? !copied.has(skill.importKey) : !names.has(skill.name) && !copied.has(skill.name));
}

export interface BotSkillsState {
  catalog?: BotSkillCatalog;
  catalogError?: string;
  available?: readonly BotSkillUi[];
  reserved?: readonly string[];
  pluginsUnavailable?: boolean;
  adding?: string;
  addError?: string;
  /** Unknown until the first read. */
  skills: readonly BotSkillUi[] | undefined;
  loading: boolean;
  error: string | undefined;
  /** Set while the owner is choosing a skill to copy in. */
  importing: { candidates: readonly BotSkillUi[] | undefined; busy: string | undefined; error: string | undefined } | undefined;
  /** The skill the owner was asked whether to delete. */
  deleting: { name: string; busy: boolean; error: string | undefined } | undefined;
}

export class BotSkillsController extends ObservableState<BotSkillsState> {
  private request = 0;
  private folders?: Parameters<BotsApi['skills']['catalog']>[1];

  setDraftFolders(folders: Parameters<BotsApi['skills']['catalog']>[1]): void {
    this.folders = folders;
  }
  private latestRead?: Promise<void>;
  private inventory?: Promise<BotSkillInventory>;
  private latestFiles?: Promise<readonly BotSkillUi[]>;

  constructor(private readonly api: BotsApi['skills'], private readonly botId: string) {
    super({ skills: undefined, loading: false, error: undefined, importing: undefined, deleting: undefined });
  }

  watch(): (() => void) | undefined {
    return this.api.onChanged?.(id => { if (id === null || id === this.botId) void this.load(true, id === null); });
  }

  load(runtimeChange = false, accountChange = false): Promise<void> {
    const request = ++this.request;
    const read = this.readCatalog(request, runtimeChange, accountChange);
    if (request === this.request) this.latestRead = read;
    return read;
  }

  private async readCatalog(request: number, runtimeChange: boolean, accountChange: boolean): Promise<void> {
    this.update({ loading: true });
    // A session changing does not change the owner's Desktop plugin archives.
    // Reuse the inventory, but always recheck names against the live catalog.
    if (!runtimeChange || !this.inventory) {
      this.inventory = this.api.inventory?.()
        ?? this.api.listImportable().then(skills => ({ skills, pluginsUnavailable: false }));
    }
    if (!accountChange || !this.latestFiles) this.latestFiles = this.api.list(this.botId);
    const [files, catalog, imports] = await Promise.allSettled([
      this.latestFiles,
      this.api.catalog(this.botId, this.folders, accountChange), this.inventory,
    ]);
    // A connection notification can supersede the initial load. Its caller
    // must see the replacement snapshot before opening the import dialog.
    if (request !== this.request) return this.latestRead;
    if (files.status === 'rejected') this.latestFiles = undefined;
    if (imports.status === 'rejected') this.inventory = undefined;
    const reserved = [...(imports.status === 'fulfilled' ? imports.value.reserved ?? [] : []),
      ...(catalog.status === 'fulfilled' ? catalog.value.reserved ?? [] : [])];
    const names = catalog.status === 'fulfilled' ? workspaceSkillNames(catalog.value.entries) : [];
    const choices = imports.status === 'fulfilled'
      ? assignSkillNames(imports.value.skills.filter(item => item.importKey || files.status !== 'fulfilled'
        || !files.value.some(file => file.name === item.name)), [...reserved, ...names,
        ...(files.status === 'fulfilled' ? files.value.map(file => file.name) : [])],
        catalog.status === 'fulfilled' && catalog.value.caseInsensitive) : [];
    const available = files.status === 'fulfilled' && imports.status === 'fulfilled'
      ? importCandidates(choices, files.value) : [];
    const { importing } = this.getSnapshot();
    this.update({
      reserved,
      loading: false,
      available,
      ...(importing ? { importing: { ...importing, candidates: catalog.status === 'fulfilled' && !catalog.value.managedOnly && !catalog.value.previewIncomplete ? available : [] } } : {}),
      pluginsUnavailable: imports.status === 'fulfilled' && imports.value.pluginsUnavailable,
      addError: imports.status === 'rejected' ? ipcErrorMessage(imports.reason) : undefined,
      ...(files.status === 'fulfilled' ? { skills: files.value, error: undefined } : { error: ipcErrorMessage(files.reason) }),
      ...(catalog.status === 'fulfilled' ? { catalog: catalog.value, catalogError: undefined }
        : { catalog: undefined, catalogError: ipcErrorMessage(catalog.reason) }),
    });
  }

  async openImport(): Promise<void> {
    const state = this.getSnapshot();
    if (state.available && !state.addError) {
      this.update({ importing: { candidates: state.available, busy: undefined, error: undefined } });
      return;
    }
    this.update({ importing: { candidates: undefined, busy: undefined, error: undefined } });
    try {
      await this.load();
      const { importing, available, addError, error } = this.getSnapshot();
      if (importing) this.update({ importing: { candidates: available ?? [], busy: undefined, error: addError ?? error } });
    } catch (error) {
      if (this.getSnapshot().importing) this.update({ importing: { candidates: [], busy: undefined, error: ipcErrorMessage(error) } });
    }
  }

  closeImport(): void {
    if (!this.getSnapshot().importing?.busy) this.update({ importing: undefined });
  }

  async create(input: BotSkillCreate): Promise<BotSkillUi> {
    const created = await this.api.create(this.botId, input);
    await this.load();
    return created;
  }

  async importSkill(key: string): Promise<BotSkillUi | undefined> {
    const { importing, available, adding } = this.getSnapshot();
    const candidates = importing?.candidates ?? available;
    if (adding || !candidates?.some(item => !item.requiresPlugin && (item.importKey ?? item.name) === key)) return;
    this.update({ adding: key, addError: undefined,
      importing: importing ? { ...importing, busy: key, error: undefined } : undefined });
    try {
      const added = await this.api.importFromUser(this.botId, key);
      const remaining = candidates.filter(item => item.name !== added.name);
      this.update({ adding: undefined, available: remaining,
        importing: importing ? { candidates: remaining, busy: undefined, error: undefined } : undefined });
      await this.load();
      return added;
    } catch (error) {
      const message = ipcErrorMessage(error);
      this.update({ adding: undefined, ...(importing
        ? { importing: { ...importing, busy: undefined, error: message } } : { addError: message }) });
      return undefined;
    }
  }

  askDelete(name: string): void {
    this.update({ deleting: { name, busy: false, error: undefined } });
  }

  cancelDelete(): void {
    if (!this.getSnapshot().deleting?.busy) this.update({ deleting: undefined });
  }

  async confirmDelete(): Promise<void> {
    const { deleting } = this.getSnapshot();
    if (!deleting || deleting.busy) return;
    this.update({ deleting: { ...deleting, busy: true, error: undefined } });
    try {
      await this.api.delete(this.botId, deleting.name);
    } catch (error) {
      this.update({ deleting: { ...deleting, busy: false, error: ipcErrorMessage(error) } });
      return;
    }
    this.update({ deleting: undefined });
    await this.load();
  }
}

/** A custom profile is a snapshot, including selections missing from the current workspace. */
export function selectedSkills(profile: BotSkillProfile, entries: readonly BotSkillEntry[], incomplete = false): Set<string> {
  if (profile.mode !== 'custom') {
    return new Set(entries.filter(entry => !entry.manualOnly && entry.source !== 'account' && entry[profile.mode]).map(entry => entry.id));
  }
  // Upgrade a legacy exact-name selection to the matching source identities
  // when editing. Keep missing selections so an offline session loses nothing.
  const selected = new Set(profile.enabled);
  // An offline workspace may share a legacy ID with any visible row.
  // Retain the original selection for edits until every source can be resolved.
  if (incomplete) return selected;
  const original = new Set(profile.enabled);
  for (const entry of entries) {
    for (const old of entry.previousIds ?? (entry.previousId ? [entry.previousId] : [])) {
      if (original.has(old)) {
        selected.delete(old);
        selected.add(entry.id);
      }
    }
    if (!entry.name.includes('/') && original.has(entry.name) && entry.source !== 'account'
        && !entry.id.startsWith('user-workflow/') && !entry.id.startsWith('user-command/')) {
      selected.delete(entry.name);
      selected.add(entry.id);
    }
    if (entry.manualOnly) selected.delete(entry.id);
  }
  return selected;
}

export function customSkills(selected: Set<string>, name?: string): BotSkillProfile {
  const names = new Set(selected);
  if (name !== undefined) {
    if (names.has(name)) names.delete(name);
    else names.add(name);
  }
  return { mode: 'custom', enabled: [...names].sort() };
}
