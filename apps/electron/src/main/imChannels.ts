import { CONFIG_DIR_ENV } from './host-utils.js';
import { FakechatListener } from './fakechatListener.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  channels,
  secretField,
  validImValue,
  type Channel,
  type ImCommand,
  type ImSession,
  type ImState,
  type ImStatus,
} from '../shared/imChannels.js';

interface Vault {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}
interface Options {
  root: string;
  bun: string;
  cli: string;
  entry: string;
  vault: Vault;
  account: () => string;
  epoch?: () => number;
  legacy?: { root: string; uid: () => string | undefined };
  openLocal?: (url: string) => Promise<void>;
}
type Running = {
  id: string;
  scope: string;
  config: Config;
  view: ConfigView;
  deliveryFailed?: boolean;
  local?: FakechatListener;
  pending: Map<string, (ok: boolean) => void>;
  child: ChildProcess;
  status: ImStatus;
  sessions: ImSession[];
  finished: Promise<void>;
};
type Config = {
  binding?: string;
  revision: string;
  values: Record<string, string>;
  configError?: ImState['configError'];
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type ConfigView = Pick<ImState, 'revision' | 'configError' | 'values' | 'saved'>;
const missing: ConfigView = { revision: '', values: {}, saved: [] };
const unreadable: ConfigView = { ...missing, revision: 'unreadable', configError: 'unreadable' };
const noSessions: ImSession[] = [];

export function connectOwner(project: string, diagnostic: string | undefined, uid: string | undefined) {
  return JSON.stringify([project, diagnostic ?? null, uid === undefined ? 'guest' : 'user', uid ?? null]);
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function configView(c: Channel, { values, revision, configError }: Config): ConfigView {
  return {
    revision,
    ...(configError && { configError }),
    values: Object.fromEntries(
      c.fields.filter(k => !secretField(k) && values[k]).map(k => [k, values[k]]),
    ),
    saved: c.fields.filter(k => secretField(k) && values[k]),
  };
}

function parseConfig(c: Channel, text: string): Config {
  try {
    const { revision, binding, values } = JSON.parse(text);
    if (
      typeof revision === 'string' && uuid.test(revision) &&
      (binding === undefined || (typeof binding === 'string' && uuid.test(binding))) &&
      values && typeof values === 'object' && !Array.isArray(values) &&
      c.fields.every(key => typeof values[key] === 'string')
    // The public revision describes the whole file, even after an external
    // edit which retained its UUID. Legacy state directories use that UUID.
    ) return { revision: digest(text), binding: binding ?? revision, values };
  } catch {
    // Do not expose the parser error. It may contain part of a credential.
  }
  // A pending confirmation must not remove a file repaired in another window.
  return { revision: 'damaged-' + createHash('sha256').update(text).digest('hex'), values: {}, configError: 'damaged' };
}

export class ImChannels {
  private runs = new Map<string, Running>();
  private failures = new Set<string>();
  private files = new Map<string, { stamp: string; view: ConfigView }>();
  private scanning?: Promise<Map<string, ConfigView>>;
  private listed = new Map<string, ImState>();
  private version = 0;
  private owner = '';
  private epoch?: number;
  private directory?: string;
  private scope = randomUUID();
  private closed = false;
  constructor(private options: Options) {
    this.owner = options.account();
    this.epoch = options.epoch?.();
  }
  private root() {
    if (this.directory) return this.directory;
    const directory = join(this.options.root, digest(this.owner));
    const legacy = this.options.legacy;
    const uid = legacy?.uid();
    // Never assign the ambiguous old "local" directory to either identity.
    // Only the default production profile can claim an unambiguous legacy UID.
    if (legacy && uid && uid !== 'local' && !existsSync(directory)) {
      const previous = join(legacy.root, digest(uid));
      if (existsSync(previous)) {
        mkdirSync(this.options.root, { recursive: true, mode: 0o700 });
        renameSync(previous, directory);
      }
    }
    return this.directory = directory;
  }
  private file(id: string) {
    return join(this.root(), id + '.json');
  }
  private read(c: Channel): Config {
    try {
      return parseConfig(c, readFileSync(this.file(c.id), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: '', values: {} };
      return { revision: 'unreadable', values: {}, configError: 'unreadable' };
    }
  }
  // List polls read only changed files, off the main thread. Mutations still
  // read the current file and compare its revision before touching credentials.
  private async scan(root: string, files: typeof this.files) {
    const names = await readdir(root).then(entries => new Set(entries), (e: NodeJS.ErrnoException) =>
      e.code === 'ENOENT' ? new Set<string>() : undefined);
    const views = new Map<string, ConfigView>();
    await Promise.all(channels.map(async c => {
      const name = c.id + '.json';
      if (names && !names.has(name)) {
        files.delete(c.id);
        return;
      }
      const path = join(root, name);
      try {
        const info = await stat(path, { bigint: true });
        if (!info.isFile()) throw Error('not a configuration file');
        const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
        let item = files.get(c.id);
        if (item?.stamp !== stamp) {
          const view = configView(c, parseConfig(c, await readFile(path, 'utf8')));
          item = { stamp, view };
          files.set(c.id, item);
        }
        views.set(c.id, item.view);
      } catch (error) {
        files.delete(c.id);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') views.set(c.id, unreadable);
      }
    }));
    return views;
  }
  private invalidate(id?: string) {
    // Detach any in-flight scan so it cannot repopulate a newer account or write.
    this.scanning = undefined;
    this.files = id ? new Map(this.files) : new Map();
    if (id) this.files.delete(id);
    else this.listed.clear();
  }
  private snapshot(c: Channel, disk: ConfigView): ImState {
    const entry = this.runs.get(c.id);
    const run = entry?.scope === this.scope ? entry : undefined;
    // Keep a running channel stoppable even if its file disappears or is damaged.
    const view = run?.view ?? disk;
    const status = run?.deliveryFailed && run.status === 'running' ? 'deliveryError'
      : run?.status ?? (view.configError || this.failures.has(c.id) ? 'failed' : 'stopped');
    const sessions = run?.sessions ?? noSessions;
    const prior = this.listed.get(c.id);
    if (prior && prior.values === view.values && prior.revision === view.revision &&
        prior.status === status && prior.sessions === sessions) return prior;
    const row: ImState = {
      ...view,
      id: c.id,
      runId: run?.id,
      scope: this.scope,
      version: ++this.version,
      status,
      sessions,
    };
    this.listed.set(c.id, row);
    return row;
  }
  private save(c: Channel, old: Config, input: Record<string, string>) {
    const values: Record<string, string> = {};
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.entries(input).some(([k, v]) => !c.fields.includes(k) || typeof v !== 'string')) throw Error('invalid field');
    for (const k of c.fields) {
      const v = (input[k] ?? '').trim();
      if (secretField(k) && !v && old.values[k]) {
        if (c.fields.includes('SERVER') && input.SERVER?.trim() !== old.values.SERVER)
          throw Error('new host requires new secret');
        values[k] = old.values[k];
        continue;
      }
      if (!validImValue(c.id, k, v)) throw Error('invalid ' + k);
      if (secretField(k)) {
        const vault = this.options.vault;
        if (
          !vault.isEncryptionAvailable() ||
          (process.platform === 'linux' && vault.getSelectedStorageBackend?.() === 'basic_text')
        )
          throw Error('secure storage unavailable');
        values[k] = vault.encryptString(v).toString('base64');
      } else values[k] = v;
    }
    mkdirSync(this.root(), { recursive: true, mode: 0o700 });
    const file = this.file(c.id),
      revision = randomUUID();
    // Transport settings and access lists do not change the bot identity.
    const sameAccount = c.fields.every((k) => {
      if (['ALLOW', 'ROOMS', 'PORT', 'GRAPH_VERSION'].includes(k)) return true;
      return secretField(k) ? !input[k]?.trim() : values[k] === old.values[k];
    });
    const oldBinding = old.binding ?? old.revision;
    const binding = sameAccount && oldBinding ? oldBinding : randomUUID();
    const tmp = file + '.' + revision;
    try {
      writeFileSync(tmp, JSON.stringify({ values, revision, binding }), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
      this.invalidate(c.id);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    if (oldBinding && binding !== oldBinding) this.forget(c.id, oldBinding);
    this.failures.delete(c.id);
  }
  private forget(id: string, binding: string) {
    if (!uuid.test(binding)) return;
    // The caller has committed the replacement/removal. Detached bindings
    // cannot be resumed, even if the OS refuses to delete their snapshot.
    try {
      rmSync(join(this.root(), id, 'state', binding, 'sessions.json'), { force: true });
    } catch {
      console.warn('Connect could not remove a detached session snapshot');
    }
  }
  private launch(c: Channel, config: Config) {
    if (!config.revision || (c.id === 'imessage' && process.platform !== 'darwin'))
      throw Error('unavailable');
    const fields: Record<string, string> = {};
    for (const k of c.fields) {
      const v = config.values[k];
      fields[k] = secretField(k) ? this.options.vault.decryptString(Buffer.from(v, 'base64')) : v;
      if (!validImValue(c.id, k, fields[k])) throw Error('invalid ' + k);
    }
    const cwd = join(this.root(), c.id, 'work');
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = {};
    for (const k of [
      'HOME',
      'USER',
      'PATH',
      'TMPDIR',
      'TEMP',
      'SystemRoot',
      'USERPROFILE',
      'LOCALAPPDATA',
      'APPDATA',
      'LANG',
      CONFIG_DIR_ENV,
    ]) {
      if (process.env[k]) env[k] = process.env[k];
    }
    env.LINGXI_IM_CLI = this.options.cli;
    const binding = config.binding ?? config.revision;
    if (!uuid.test(binding)) throw Error('invalid connection');
    env.LINGXI_IM_STATE = join(this.root(), c.id, 'state', binding);
    const local =
      c.id === 'fakechat'
        ? new FakechatListener(Number(fields.PORT), (state) => {
            if (this.runs.get(c.id) !== run || run.status === 'stopping') return;
            if (state === 'failed') {
              this.failures.add(c.id);
              void this.stop(run);
            } else run.status = state;
          })
        : undefined;
    if (local) env.LINGXI_IM_INSTANCE = local.instance;
    const child = spawn(
      this.options.bun,
      ['--no-install', '--no-env-file', this.options.entry, c.id, '--desktop'],
      {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      },
    );
    let finish!: () => void;
    const run: Running = {
      id: randomUUID(),
      scope: this.scope,
      config,
      view: configView(c, config),
      local,
      child,
      status: 'starting',
      pending: new Map(),
      sessions: [],
      finished: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
    this.failures.delete(c.id);
    this.runs.set(c.id, run);
    const ended = () => {
      local?.dispose();
      for (const complete of run.pending.values()) complete(false);
      if (this.runs.get(c.id) === run) {
        if (run.status !== 'stopping') this.failures.add(c.id);
        this.runs.delete(c.id);
      }
      finish();
    };
    child.once('error', ended);
    child.once('close', ended);
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('LXIM ')) return;
      try {
        const msg = JSON.parse(line.slice(5));
        if (typeof msg.ack === 'string') run.pending.get(msg.ack)?.(msg.ok === true);
        if (run.status === 'stopping') return;
        if (local) {
          if (msg.status === 'running') {
            run.deliveryFailed = false;
            local.handshake();
          } else if (msg.status === 'deliveryError') run.deliveryFailed = true;
        } else if (['connected', 'running', 'listening', 'retrying', 'syncGap', 'deliveryError'].includes(msg.status))
          run.status = msg.status;
        if (Array.isArray(msg.sessions)) run.sessions = msg.sessions.slice(0, 512);
        else if (typeof msg.updatedSession?.key === 'string') {
          const index = run.sessions.findIndex(s => s.key === msg.updatedSession.key);
          if (index >= 0) {
            run.sessions = run.sessions.slice();
            run.sessions[index] = msg.updatedSession;
          }
        }
      } catch {
        /* Ignore unrelated SDK output. */
      }
    });
    child.stdin.write(JSON.stringify(fields) + '\n');
  }
  private stop(run: Running) {
    if (run.status === 'stopping') return run.finished;
    run.status = 'stopping';
    run.local?.dispose();
    run.child.stdin?.end();
    const timer = setTimeout(() => {
      const pid = run.child.pid;
      if (!pid) return;
      try {
        if (process.platform === 'win32')
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-pid, 'SIGKILL');
      } catch {
        /* Already stopped. */
      }
    }, 1800);
    return run.finished.finally(() => clearTimeout(timer));
  }
  accountChanged() {
    const owner = this.options.account();
    const epoch = this.options.epoch?.();
    if (owner === this.owner && epoch === this.epoch) return;
    for (const run of this.runs.values()) {
      run.sessions = [];
      void this.stop(run);
    }
    this.failures.clear();
    this.invalidate();
    this.owner = owner;
    this.epoch = epoch;
    this.directory = undefined;
    this.scope = randomUUID();
  }
  async dispose() {
    this.closed = true;
    this.invalidate();
    await Promise.all([...this.runs.values()].map((run) => this.stop(run)));
  }
  async execute(cmd: ImCommand) {
    if (this.closed) throw Error('closed');
    this.accountChanged();
    const requestScope = this.scope;
    if (cmd.action !== 'list') {
      const c = channels.find((c) => c.id === cmd.id);
      if (!c) throw Error('unknown channel');
      const run = this.runs.get(c.id);
      if (this.scope !== cmd.scope || (run && run.scope !== cmd.scope)) throw Error('stale account');
      if (cmd.runId !== run?.id) throw Error('stale channel instance');
      const config = run?.config ?? this.read(c);
      if (config.revision !== cmd.revision) throw Error('stale config');
      if (config.configError && (cmd.action !== 'remove' || config.configError !== 'damaged'))
        throw Error('config unavailable');
      if (cmd.action === 'open') {
        // Never accept a URL from the renderer, even from a previously valid snapshot.
        if (
          !run?.local ||
          run.status !== 'running' ||
          !this.options.openLocal ||
          !(await run.local.check()) ||
          this.closed ||
          this.options.account() !== this.owner ||
          this.options.epoch?.() !== this.epoch ||
          this.scope !== cmd.scope ||
          this.runs.get(c.id) !== run ||
          run.status !== 'running'
        )
          throw Error('Local chat unavailable');
        await this.options.openLocal(run.local.url);
      } else if (cmd.action === 'stop' && run) await this.stop(run);
      else if (run) {
        if (
          run.status === 'stopping' ||
          !['pause', 'resume', 'reset'].includes(cmd.action) ||
          !cmd.generation || !run.sessions.some((s) => s.key === cmd.key && s.generation === cmd.generation)
        )
          throw Error('busy');
        await new Promise<void>((resolve, reject) => {
          const requestId = randomUUID();
          const complete = (ok: boolean) => {
            clearTimeout(timer);
            run.pending.delete(requestId);
            if (ok) resolve();
            else reject(Error('IM control not acknowledged'));
          };
          const timer = setTimeout(() => complete(false), 5000);
          run.pending.set(requestId, complete);
          run.child.stdin?.write(JSON.stringify({ action: cmd.action, key: cmd.key, generation: cmd.generation, requestId }) + '\n');
        });
      } else if (cmd.action === 'save') this.save(c, config, cmd.values!);
      else if (cmd.action === 'remove') {
        rmSync(this.file(c.id), { force: true });
        this.invalidate(c.id);
        if (config.revision && !config.configError) this.forget(c.id, config.binding ?? config.revision);
        this.failures.delete(c.id);
      } else if (cmd.action === 'start') this.launch(c, config);
      else throw Error('invalid action');
    }
    const fake = cmd.action === 'list' && this.runs.get('fakechat');
    const check = fake && fake.status === 'running' ? fake.local?.check() : undefined;
    for (;;) {
      this.accountChanged();
      if (this.closed || this.scope !== requestScope) throw Error('stale account');
      const files = this.files;
      const scan = this.scanning ??= this.scan(this.root(), files);
      const [views] = await Promise.all([scan, check]);
      if (this.scanning === scan) this.scanning = undefined;
      this.accountChanged();
      if (this.closed || this.scope !== requestScope) throw Error('stale account');
      if (files !== this.files) continue;
      const rows = channels.map(c => this.snapshot(c, views.get(c.id) ?? missing));
      const known = cmd.action === 'list' && cmd.scope === this.scope && cmd.known;
      return known ? rows.filter(row => known[row.id] !== row.version) : rows;
    }
  }
}
