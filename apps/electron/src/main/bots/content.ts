/**
 * What a Bot is made of besides its record: the persona (`LINGXI.md`), what it
 * remembers (the markdown files of its memory folder) and its skills. Free of
 * Electron. Every name that comes from outside is checked before it becomes a
 * path, and nothing outside the Bot's own home is read or written except the
 * one skill that is copied from the owner's.
 */

import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, unlink } from 'node:fs/promises';
import { constants, lstatSync, readFileSync, renameSync, unlinkSync, type Stats } from 'node:fs';
import { DESKTOP_KEY, SKILL_NAME, desktopInventory, type DesktopImportReader, type ImportInventory, type ImportRequest } from './skillImports.js';
import { dirname, join, relative, sep } from 'node:path';

import { assignSkillNames, skillNameKey, workspaceSkillNames } from '../../shared/botSkillNames.js';
import type { BotSkillCatalog, BotMemoryEntryUi, BotSkillAddition, BotSkillCreate, BotSkillInventory, BotSkillUi } from '../../shared/bots.js';
import { mapLimited } from '../teams/mapLimited.js';
import { writeFileAtomic } from './files.js';
import { BotConflictError, personaText, MAX_PERSONA_BYTES, type BotStore, type BotWorkspaceInput } from './store.js';

export const MAX_MEMORY_BYTES = 128 * 1024;
export const MAX_MEMORY_FILES = 500;
const MAX_INSTRUCTION_BYTES = 128 * 1024;
export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
const MAX_SKILL_DEPTH = 8;
const FRONT_MATTER_BYTES = 8 * 1024;
const MEMORY_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_ .-]{0,120}\.md$/u;

export class BotContentNotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'BotContentNotFoundError';
  }
}

export function memoryName(value: unknown): string {
  if (typeof value !== 'string' || !MEMORY_NAME.test(value) || value.includes('..')) throw new Error('invalid memory name');
  return value;
}

export function skillName(value: unknown): string {
  if (typeof value !== 'string' || !SKILL_NAME.test(value) || value.includes('..')) throw new Error('invalid skill name');
  return value;
}

/** The `key: value` lines of a leading `---` block. Quotes around a value are dropped. */
export function frontMatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const fields: Record<string, string> = {};
  if (!match) return fields;
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (field) fields[field[1]!] = field[2]!.trim().replace(/^(["'])(.*)\1$/, '$2').slice(0, 300);
  }
  return fields;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** The text of a regular file of at most `maxBytes`; a link or anything else is refused. */
async function readRegularText(path: string, maxBytes: number, what: string): Promise<string> {
  let info;
  try { info = await lstat(path); }
  catch (error) { throw missing(error) ? new BotContentNotFoundError(what) : error; }
  if (!info.isFile()) throw new Error(`${what} is not a regular file`);
  if (info.size > maxBytes) throw new Error(`${what} is too large`);
  return readFile(path, 'utf8');
}

/** The first bytes of a regular file, for its front matter; a missing file or a link has none. */
async function readHead(path: string): Promise<string>;
async function readHead(path: string, expected: Stats): Promise<string | undefined>;
async function readHead(path: string, expected?: Stats): Promise<string | undefined> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return expected ? undefined : '';
    throw error;
  }
  try {
    // Platforms without O_NOFOLLOW must check the opened file before reading it.
    if (expected && !constants.O_NOFOLLOW) {
      const opened = await handle.stat();
      if (!opened.isFile() || expected.dev !== opened.dev || expected.ino !== opened.ino) return;
    }
    const buffer = Buffer.alloc(FRONT_MATTER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, FRONT_MATTER_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

const SOURCE_INFO = '.bot-skill-source.json';

/** A copied skill owns its display metadata, even after the original is gone. */
export async function readSkillSource(directory: string): Promise<Pick<BotSkillUi, 'originalName' | 'importKey'>> {
  try {
    const value = JSON.parse(await readHead(join(directory, SOURCE_INFO)));
    if (typeof value.originalName === 'string' && value.originalName.length <= 512
        && typeof value.importKey === 'string' && (DESKTOP_KEY.test(value.importKey) || SKILL_NAME.test(value.importKey))) {
      return { originalName: value.originalName, importKey: value.importKey };
    }
  } catch { /* Locally authored and older skills need no source record. */ }
  return {};
}

export class BotContent {
  constructor(private readonly store: BotStore, private readonly desktopImports?: DesktopImportReader,
    private readonly catalog?: (botId: string, folders?: readonly BotWorkspaceInput[]) => Promise<BotSkillCatalog>) {}

  // Persona

  async persona(botId: string): Promise<string> {
    this.store.get(botId);
    try { return await readRegularText(join(this.store.homeDir(botId), 'LINGXI.md'), MAX_PERSONA_BYTES, 'persona'); }
    catch (error) {
      if (error instanceof BotContentNotFoundError) return '';
      throw error;
    }
  }

  async setPersona(botId: string, text: unknown, expected?: number, previous?: string): Promise<void> {
    this.publishPersona(botId, text, expected, previous);
  }

  /** Called synchronously inside the same revision check as staged skills. */
  publishPersona(botId: string, text: unknown, expected?: number, previous?: string): () => void {
    this.store.assertMarketIdle(botId);
    const record = this.store.get(botId);
    const home = this.store.homeDir(botId);
    const file = join(home, 'LINGXI.md');
    let original: string | undefined;
    if (!lstatSync(home).isDirectory()) throw new Error('Unsafe Bot home');
    if (expected !== undefined) {
      if (record.revision !== expected) throw new BotConflictError();
      let current = '';
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.size > MAX_PERSONA_BYTES) throw new BotConflictError();
        original = current = readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (current !== previous) throw new BotConflictError();
    }
    writeFileAtomic(file, personaText(text));
    return () => { if (original === undefined) unlinkSync(file); else writeFileAtomic(file, original); };
  }

  // Memory

  /**
   * The memory folder of the Bot, made if `create` says so. Every step from the
   * Bot's home down must be a directory of its own: a link there could lead
   * out of the Bot, so it is refused rather than followed.
   */
  private async memoryDirectory(botId: string, create: boolean): Promise<string | undefined> {
    this.store.get(botId);
    const home = this.store.homeDir(botId);
    let current = home;
    for (const part of relative(home, this.store.memoryDir(botId)).split(sep)) {
      current = join(current, part);
      let info;
      try { info = await lstat(current); }
      catch (error) {
        if (!missing(error)) throw error;
        if (!create) return undefined;
        await mkdir(current, { mode: 0o700 });
        continue;
      }
      if (!info.isDirectory()) throw new Error('the memory folder is not a regular directory');
    }
    return current;
  }

  async listMemory(botId: string): Promise<BotMemoryEntryUi[]> {
    const directory = await this.memoryDirectory(botId, false);
    if (directory === undefined) return [];
    const files: string[] = [];
    for (const dirent of await readdir(directory, { withFileTypes: true })) {
      if (!dirent.isFile() || !MEMORY_NAME.test(dirent.name) || dirent.name.includes('..')) continue;
      files.push(dirent.name);
      if (files.length === MAX_MEMORY_FILES) break;
    }
    const entries = await mapLimited(files, 8, async (name): Promise<BotMemoryEntryUi | undefined> => {
      const path = join(directory, name);
      let info;
      try { info = await lstat(path); }
      catch (error) { if (missing(error)) return; throw error; }
      if (!info.isFile()) return;
      const head = await readHead(path, info);
      if (head === undefined) return;
      const fields = frontMatter(head);
      return {
        name,
        ...(fields['description'] ? { description: fields['description'] } : {}),
        ...(fields['type'] ? { type: fields['type'] } : {}),
        size: info.size,
        modifiedAt: Math.floor(info.mtimeMs),
      };
    });
    return entries.filter((entry): entry is BotMemoryEntryUi => entry !== undefined)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async readMemory(botId: string, name: unknown): Promise<string> {
    const file = memoryName(name);
    const directory = await this.memoryDirectory(botId, false);
    if (directory === undefined) throw new BotContentNotFoundError('memory');
    return readRegularText(join(directory, file), MAX_MEMORY_BYTES, 'memory');
  }

  async writeMemory(botId: string, name: unknown, content: unknown): Promise<void> {
    const file = memoryName(name);
    if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content, 'utf8') > MAX_MEMORY_BYTES) throw new Error('invalid memory content');
    const directory = await this.memoryDirectory(botId, true);
    if (directory === undefined) throw new Error('the memory folder is unavailable');
    writeFileAtomic(join(directory, file), content);
  }

  async deleteMemory(botId: string, name: unknown): Promise<void> {
    const file = memoryName(name);
    const directory = await this.memoryDirectory(botId, false);
    if (directory === undefined) throw new BotContentNotFoundError('memory');
    const path = join(directory, file);
    let info;
    try { info = await lstat(path); }
    catch (error) { throw missing(error) ? new BotContentNotFoundError('memory') : error; }
    if (!info.isFile()) throw new Error('memory is not a regular file');
    await unlink(path);
  }

  // Skills

  private skillsDirectory(botId: string): string {
    this.store.assertMarketIdle(botId);
    this.store.get(botId);
    const home = this.store.homeDir(botId);
    const directory = join(home, 'skills');
    for (const path of [this.store.botDir(botId), home, directory]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error('Bot skill storage requires a local directory');
    }
    return directory;
  }

  async listSkills(botId: string): Promise<BotSkillUi[]> {
    const directory = this.skillsDirectory(botId);
    let dirents;
    try { dirents = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    const skills: BotSkillUi[] = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || !SKILL_NAME.test(dirent.name) || dirent.name.includes('..')) continue;
      const entry = join(directory, dirent.name, 'SKILL.md');
      if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) continue;
      const fields = frontMatter(await readHead(entry));
      skills.push({ name: dirent.name, ...await readSkillSource(join(directory, dirent.name)), ...(fields['description'] ? { description: fields['description'] } : {}) });
    }
    return skills.sort((left, right) => left.name.localeCompare(right.name));
  }

  async deleteSkill(botId: string, name: unknown): Promise<void> {
    const skill = skillName(name);
    const path = join(this.skillsDirectory(botId), skill);
    let info;
    try { info = await lstat(path); }
    catch (error) { throw missing(error) ? new BotContentNotFoundError('skill') : error; }
    if (!info.isDirectory()) throw new Error('skill is not a directory');
    this.skillsDirectory(botId);
    const current = lstatSync(path);
    if (!current.isDirectory() || current.dev !== info.dev || current.ino !== info.ino) throw new Error('Skill directory changed');
    await rm(path, { recursive: true });
  }

  private async personalSkills(): Promise<BotSkillUi[]> {
    const directory = join(this.store.locations.defaultConfigHomes[0]!, 'skills');
    let dirents;
    try { dirents = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (missing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
      throw error;
    }
    const skills: BotSkillUi[] = [];
    for (const dirent of dirents) {
      if (!SKILL_NAME.test(dirent.name) || dirent.name.includes('..')) continue;
      const skillFile = join(directory, dirent.name, 'SKILL.md');
      try {
        // A link to a folder counts, as it does when the skill is imported.
        if (!(await stat(join(directory, dirent.name))).isDirectory() || !(await lstat(skillFile)).isFile()) continue;
      } catch { continue; }
      const fields = frontMatter(await readHead(skillFile));
      skills.push({ name: dirent.name, ...(fields['description'] ? { description: fields['description'] } : {}),
        ...(/^(true|yes|on|1)$/i.test(fields['disable-model-invocation'] ?? '') ? { manualOnly: true } : {}) });
    }
    return skills.sort((left, right) => left.name.localeCompare(right.name));
  }

  private async importInventory(scope?: ImportRequest): Promise<ImportInventory> {
    if (this.desktopImports) return desktopInventory(this.store.locations.defaultConfigHomes[0]!, this.desktopImports, scope);
    return { sources: new Map(), choices: scope === 'reserved' ? [] : await this.personalSkills(),
      reserved: new Set<string>(), pluginsUnavailable: false };
  }

  async importOptions(): Promise<BotSkillInventory> {
    const { choices, pluginsUnavailable, reserved } = await this.importInventory();
    return { skills: choices, pluginsUnavailable, reserved: [...reserved] };
  }

  async listImportableSkills(): Promise<BotSkillUi[]> {
    return (await this.importOptions()).skills;
  }

  private newSkill(input: BotSkillCreate, reserved: ReadonlySet<string>) {
    const name = skillName(input.name);
    if (typeof input.description !== 'string' || !input.description.trim() || input.description.length > 300
        || /[\p{Cc}\p{Cs}]/u.test(input.description)) throw new Error('Invalid skill description');
    if (typeof input.instructions !== 'string' || !input.instructions.trim() || input.instructions.includes('\0')
        || Buffer.byteLength(input.instructions) > MAX_INSTRUCTION_BYTES) throw new Error('Invalid skill instructions');
    if (reserved.has(name)) throw new Error('This name is already used by a Desktop command.');
    return ['---', 'name: ' + name, 'description: ' + JSON.stringify(input.description.trim()), '---', input.instructions.trim(), ''].join('\n');
  }

  private async stageSkill(stage: string, input: Exclude<BotSkillAddition, { renameFrom: string }>, inventory: ImportInventory): Promise<BotSkillUi> {
    const key = 'importKey' in input ? input.importKey : undefined;
    const item = key && this.desktopImports ? inventory.choices.find(choice => choice.importKey === key) : undefined;
    if (key && this.desktopImports && !item) throw new BotContentNotFoundError('skill');
    const name = skillName(item?.name ?? input.name);
    if (input.name && name !== input.name) throw new Error('The skill name changed. Refresh the skill list.');
    if (item?.requiresPlugin) throw new Error('This skill needs its original plugin.');
    const staging = join(stage, name);
    if (item?.origin === 'plugin') {
      renameSync(join(stage, '.exports', item.importKey!.slice('desktop:'.length)), staging);
    } else {
      await mkdir(staging, { mode: 0o700 });
    }
    if (!('importKey' in input)) {
      writeFileAtomic(join(staging, 'SKILL.md'), this.newSkill(input, inventory.reserved));
    } else {
      const source = inventory.sources.get(input.importKey);
      if (source?.skill.origin === 'command') {
        writeFileAtomic(join(staging, 'SKILL.md'), await readRegularText(source.path!, MAX_SKILL_BYTES, 'command'));
      } else if (source?.skill.origin !== 'plugin') {
        const folder = source?.path ? dirname(source.path) : join(this.store.locations.defaultConfigHomes[0]!, 'skills', skillName(input.importKey));
        await this.copyFolder(folder, staging);
      }
    }
    if (!(await lstat(join(staging, 'SKILL.md'))).isFile()) throw new Error('Missing skill instructions');
    const fields = frontMatter(await readHead(join(staging, 'SKILL.md')));
    const description = item?.description ?? fields['description'];
    const manualOnly = item ? item.manualOnly : /^(true|yes|on|1)$/i.test(fields['disable-model-invocation'] ?? '');
    const sourceInfo = item?.importKey ? { originalName: item.originalName ?? item.name, importKey: item.importKey } : {};
    if (item?.importKey) writeFileAtomic(join(staging, SOURCE_INFO), JSON.stringify(sourceInfo));
    return { name, ...sourceInfo, ...(description ? { description } : {}), ...(manualOnly ? { manualOnly: true } : {}) };
  }

  /** Prepare outside the watched tree. Only publish from the revision-checked
   * record update, with a rollback if the record cannot be written. */
  async prepareSkills(botId: string, additions: readonly BotSkillAddition[], folders?: readonly BotWorkspaceInput[], reconcileDraft = false) {
    const directory = this.skillsDirectory(botId);
    const imports = additions.filter(item => 'importKey' in item);
    const keys = imports.map(item => item.importKey).filter(key => DESKTOP_KEY.test(key));
    const stage = await mkdtemp(join(this.store.botDir(botId), '.skill-save-'));
    const dispose = () => rm(stage, { recursive: true, force: true });
    const skills: BotSkillUi[] = [];
    try {
      const exportDir = join(stage, '.exports');
      if (keys.length) await mkdir(exportDir, { mode: 0o700 });
      const inventory = await this.importInventory(keys.length ? { keys, directory: exportDir } : imports.length ? 'personal' : 'reserved');
      const moves = new Map<string, BotSkillUi>();
      const moveSources = new Map<string, { dev: number; ino: number }>();
      if (this.catalog) {
        const catalog = await this.catalog(botId, folders);
        if (catalog.previewIncomplete) throw new Error('Refresh all Bot folders before adding skills.');
        if (catalog.managedOnly) throw new Error('The current policy does not allow adding local Bot skills.');
        const present = await this.listSkills(botId);
        const copied = new Set(present.flatMap(row => row.importKey ? [row.importKey] : []));
        if (imports.some(row => copied.has(row.importKey))) throw new Error('This skill has already been imported.');
        const names = [...workspaceSkillNames(catalog.entries), ...catalog.reserved ?? []];
        const key = (name: string) => skillNameKey(name, catalog.caseInsensitive);
        // A move is offered only for a real Bot directory that masks a
        // project skill. Keep assets and import metadata in that directory.
        const occupied = new Set([...inventory.reserved, ...names, ...present.map(row => row.name)].map(key));
        for (const item of additions) {
          if (!('renameFrom' in item)) continue;
          const from = skillName(item.renameFrom);
          const name = skillName(item.name);
          const row = catalog.entries.find(e => e.source === 'user' && e.name === from && e.shadowsProject);
          if (!row || !present.some(s => s.name === from) || occupied.has(key(name)) || moves.has(from)) {
            throw new Error('Skill name conflict changed. Refresh the skill list.');
          }
          this.skillsDirectory(botId);
          const source = lstatSync(join(directory, from));
          if (!source.isDirectory()) throw new Error('Missing skill folder');
          moveSources.set(from, source);
          moves.set(from, { name, renameFrom: from, manualOnly: row.manualOnly });
          occupied.add(key(name));
        }
        // Explicit names have priority over automatic names from imports.
        for (const item of additions) {
          if ('renameFrom' in item || 'importKey' in item) continue;
          const name = skillName(item.name);
          if (occupied.has(key(name))) throw new Error('This name is already used by a command or skill.');
          occupied.add(key(name));
        }
        // An unavailable selection still belongs to its original file. Do not
        // allocate that identity to a different source when a draft is rebased.
        const saved = this.store.get(botId).skillProfile;
        if (saved?.mode === 'custom') {
          const drafted = new Set(imports.map(item => 'user/' + item.name));
          for (const id of saved.enabled) {
            if (id.startsWith('user/') && !drafted.has(id)) occupied.add(key(id.slice(5)));
          }
        }
        inventory.choices = assignSkillNames(inventory.choices, occupied, catalog.caseInsensitive);
        for (const name of names) inventory.reserved.add(name);
      }
      for (const input of additions) {
        if ('renameFrom' in input) {
          const move = moves.get(input.renameFrom);
          if (!move) throw new Error('Skill move unavailable');
          skills.push(move);
          continue;
        }
        // The project can be bound after an import was queued. The editor
        // commits by immutable source key and maps any new name in one save.
        const request = reconcileDraft && 'importKey' in input && this.desktopImports ? { ...input, name: '' } : input;
        skills.push(await this.stageSkill(stage, request, inventory));
      }
      const publish = () => {
        this.skillsDirectory(botId);
        const moved: Array<{ source: string; target: string }> = [];
        const rollback = () => {
          for (const { source, target } of moved.reverse()) renameSync(target, source);
        };
        try {
          for (const { name, renameFrom } of skills) {
            const source = renameFrom ? join(directory, renameFrom) : join(stage, name);
            const target = join(directory, name);
            if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('The Bot already has a skill named ' + name + '.');
            const current = lstatSync(source);
            if (!current.isDirectory()) throw new Error('Missing skill folder');
            const expected = renameFrom && moveSources.get(renameFrom);
            if (expected && (expected.dev !== current.dev || expected.ino !== current.ino))
              throw new Error('Skill directory changed');
            renameSync(source, target);
            moved.push({ source, target });
          }
          return rollback;
        } catch (error) { rollback(); throw error; }
      };
      return { skills, publish, dispose };
    } catch (error) { await dispose(); throw error; }
  }

  /** Explicit single-file operations for callers outside the settings editor. */
  private async publishOne(botId: string, input: BotSkillAddition): Promise<BotSkillUi> {
    const batch = await this.prepareSkills(botId, [input]);
    try { batch.publish(); return batch.skills[0]!; }
    finally { await batch.dispose(); }
  }

  async createSkill(botId: string, input: BotSkillCreate): Promise<BotSkillUi> {
    return this.publishOne(botId, input);
  }

  async importUserSkill(botId: string, name: unknown): Promise<BotSkillUi> {
    const key = typeof name === 'string' && DESKTOP_KEY.test(name) ? name : skillName(name);
    return this.publishOne(botId, { name: this.desktopImports ? '' : key, importKey: key });
  }

  private async copyFolder(source: string, staging: string) {
    let sourceInfo;
    try { sourceInfo = await stat(source); }
    catch (error) { throw missing(error) ? new BotContentNotFoundError('skill') : error; }
    if (!sourceInfo.isDirectory()) throw new Error('skill is not a directory');
    const real = await realpath(source);
    const files: Array<{ from: string; relative: string; mode: number }> = [];
    const directories: string[] = [];
    let bytes = 0;
    const scan = async (directory: string, relative: string, depth: number): Promise<void> => {
      if (depth > MAX_SKILL_DEPTH) throw new Error('The skill is nested too deeply.');
      for (const dirent of await readdir(directory, { withFileTypes: true })) {
        const from = join(directory, dirent.name);
        const path = relative === '' ? dirent.name : join(relative, dirent.name);
        if (dirent.isDirectory()) {
          directories.push(path);
          await scan(from, path, depth + 1);
        } else if (dirent.isFile()) {
          const info = await lstat(from);
          bytes += info.size;
          if (files.length >= MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) throw new Error('The skill is too large to import.');
          files.push({ from, relative: path, mode: info.mode });
        } else {
          throw new Error(`The skill contains something other than files and folders: ${path}`);
        }
      }
    };
    await scan(real, '', 0);
    if (!files.some((file) => file.relative === 'SKILL.md')) throw new Error('The folder is not a skill: it has no SKILL.md.');
    for (const directory of directories) await mkdir(join(staging, directory), { recursive: true, mode: 0o700 });
    for (const file of files) {
      const target = join(staging, file.relative);
      await copyFile(file.from, target);
      await chmod(target, (file.mode & 0o700) | 0o600);
    }
  }
}
