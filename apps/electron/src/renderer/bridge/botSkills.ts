/**
 * Runtime skill selection and the Bot's separately managed files. Import
 * copies an owner's skill once, without sharing the rest of their catalog.
 */

import type { BotSkillCatalog, BotSkillEntry, BotSkillProfile, BotSkillUi, BotsApi } from '../../shared/bots';
import { ipcErrorMessage } from './botForm';
import { ObservableState } from './observableState';

/** What the owner could still copy in: their skills, less the names the Bot already has. */
export function importCandidates(importable: readonly BotSkillUi[], present: readonly BotSkillUi[]): BotSkillUi[] {
  const names = new Set(present.map((skill) => skill.name));
  return importable.filter((skill) => !names.has(skill.name));
}

export interface BotSkillsState {
  catalog?: BotSkillCatalog;
  catalogError?: string;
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

  constructor(private readonly api: BotsApi['skills'], private readonly botId: string) {
    super({ skills: undefined, loading: false, error: undefined, importing: undefined, deleting: undefined });
  }

  watch(): (() => void) | undefined {
    return this.api.onChanged?.(id => { if (id === this.botId) void this.load(); });
  }

  async load(): Promise<void> {
    const request = ++this.request;
    this.update({ loading: true });
    const [files, catalog] = await Promise.allSettled([this.api.list(this.botId), this.api.catalog(this.botId)]);
    if (request !== this.request) return;
    this.update({
      loading: false,
      ...(files.status === 'fulfilled' ? { skills: files.value, error: undefined } : { error: ipcErrorMessage(files.reason) }),
      ...(catalog.status === 'fulfilled' ? { catalog: catalog.value, catalogError: undefined }
        : { catalog: undefined, catalogError: ipcErrorMessage(catalog.reason) }),
    });
  }

  async openImport(): Promise<void> {
    this.update({ importing: { candidates: undefined, busy: undefined, error: undefined } });
    try {
      const [importable, present] = await Promise.all([this.api.listImportable(), this.api.list(this.botId)]);
      if (this.getSnapshot().importing) this.update({ skills: present, importing: { candidates: importCandidates(importable, present), busy: undefined, error: undefined } });
    } catch (error) {
      if (this.getSnapshot().importing) this.update({ importing: { candidates: [], busy: undefined, error: ipcErrorMessage(error) } });
    }
  }

  closeImport(): void {
    if (!this.getSnapshot().importing?.busy) this.update({ importing: undefined });
  }

  async importSkill(name: string): Promise<void> {
    const { importing } = this.getSnapshot();
    if (!importing?.candidates || importing.busy) return;
    this.update({ importing: { ...importing, busy: name, error: undefined } });
    try {
      await this.api.importFromUser(this.botId, name);
    } catch (error) {
      this.update({ importing: { ...importing, busy: undefined, error: ipcErrorMessage(error) } });
      return;
    }
    this.update({ importing: { candidates: importing.candidates.filter((skill) => skill.name !== name), busy: undefined, error: undefined } });
    await this.load();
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
export function selectedSkills(profile: BotSkillProfile, entries: readonly BotSkillEntry[]): Set<string> {
  if (profile.mode !== 'custom') return new Set(entries.filter(entry => entry[profile.mode]).map(entry => entry.id));
  // Upgrade a legacy exact-name selection to the matching source identities
  // when editing. Keep missing selections so an offline session loses nothing.
  const selected = new Set(profile.enabled);
  const legacy = new Set(profile.enabled.filter(name => !name.includes('/')));
  for (const entry of entries) {
    if (legacy.has(entry.name)) {
      selected.delete(entry.name);
      selected.add(entry.id);
    }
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
