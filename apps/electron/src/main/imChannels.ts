import { CONFIG_DIR_ENV } from './host-utils.js';
import { FakechatListener } from './fakechatListener.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  channels,
  secretField,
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
  openLocal?: (url: string) => Promise<void>;
}
type Running = {
  local?: FakechatListener;
  pending: Map<string, (ok: boolean) => void>;
  child: ChildProcess;
  status: ImStatus;
  sessions: ImSession[];
  finished: Promise<void>;
};
type Config = { binding?: string; revision: string; values: Record<string, string> };
function validate(field: string, value: string) {
  if (!value || value.length > 8192 || /[\0\r\n]/.test(value)) throw Error('invalid ' + field);
  if (['ALLOW', 'ROOMS'].includes(field) && value.split(',').some((id) => !id.trim() || id.trim() === '*'))
    throw Error('invalid list');
  if (field === 'PORT' && (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535))
    throw Error('invalid port');
  if (
    field === 'SERVER' &&
    (!value.startsWith('https://') || new URL(value).origin !== value.replace(/\/$/, ''))
  )
    throw Error('invalid origin');
  if (field === 'GRAPH_VERSION' && !/^v\d+\.\d+$/.test(value)) throw Error('invalid version');
  if (['PAGE_ID', 'PHONE_ID', 'ACCOUNT_ID'].includes(field) && !/^\d+$/.test(value))
    throw Error('invalid account');
}
export class ImChannels {
  private runs = new Map<string, Running>();
  private failures = new Set<string>();
  private owner = '';
  private scope = randomUUID();
  private closed = false;
  constructor(private options: Options) {
    this.owner = options.account();
  }
  private root() {
    return join(this.options.root, createHash('sha256').update(this.owner).digest('hex'));
  }
  private file(id: string) {
    return join(this.root(), id + '.json');
  }
  private read(id: string): Config {
    const file = this.file(id);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { revision: '', values: {} };
  }
  private snapshot(c: Channel): ImState {
    const { values, revision } = this.read(c.id);
    const run = this.runs.get(c.id);
    return {
      id: c.id,
      scope: this.scope,
      revision,
      status: run?.status ?? (this.failures.has(c.id) ? 'failed' : 'stopped'),
      values: Object.fromEntries(
        c.fields.filter((k) => !secretField(k) && values[k]).map((k) => [k, values[k]]),
      ),
      saved: c.fields.filter((k) => secretField(k) && values[k]),
      sessions: run?.sessions ?? [],
    };
  }
  private save(c: Channel, old: Config, input: Record<string, string>) {
    const values: Record<string, string> = {};
    if (!input || Object.keys(input).some((k) => !c.fields.includes(k))) throw Error('unknown field');
    for (const k of c.fields) {
      const v = (input[k] ?? '').trim();
      if (secretField(k) && !v && old.values[k]) {
        if (c.fields.includes('SERVER') && input.SERVER?.trim() !== old.values.SERVER)
          throw Error('new host requires new secret');
        values[k] = old.values[k];
        continue;
      }
      validate(k, v);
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
    // Port and access-list edits do not change the identity of a connection.
    const sameAccount = c.fields.every(
      (k) => ['ALLOW', 'ROOMS', 'PORT'].includes(k) || values[k] === old.values[k],
    );
    const binding = sameAccount && old.binding ? old.binding : randomUUID();
    writeFileSync(file + '.' + revision, JSON.stringify({ values, revision, binding }), {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(file + '.' + revision, file);
    if (old.binding && binding !== old.binding) this.forget(c.id, old.binding);
    this.failures.delete(c.id);
  }
  private forget(id: string, binding: string) {
    if (!/^[0-9a-f-]{36}$/.test(binding)) throw Error('invalid connection');
    rmSync(join(this.root(), id, 'state', binding, 'sessions.json'), { force: true });
  }
  private launch(c: Channel, config: Config) {
    if (!config.revision || (c.id === 'imessage' && process.platform !== 'darwin'))
      throw Error('unavailable');
    const fields: Record<string, string> = {};
    for (const k of c.fields) {
      const v = config.values[k];
      fields[k] = secretField(k) ? this.options.vault.decryptString(Buffer.from(v, 'base64')) : v;
      validate(k, fields[k]);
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
    if (!/^[0-9a-f-]{36}$/.test(binding)) throw Error('invalid connection');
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
          if (msg.status === 'running') local.handshake();
        } else if (['connected', 'running', 'listening', 'retrying', 'deliveryError'].includes(msg.status))
          run.status = msg.status;
        if (Array.isArray(msg.sessions)) run.sessions = msg.sessions.slice(0, 512);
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
    if (owner === this.owner) return;
    for (const run of this.runs.values()) {
      run.sessions = [];
      void this.stop(run);
    }
    this.failures.clear();
    this.owner = owner;
    this.scope = randomUUID();
  }
  async dispose() {
    this.closed = true;
    await Promise.all([...this.runs.values()].map((run) => this.stop(run)));
  }
  async execute(cmd: ImCommand) {
    if (this.closed) throw Error('closed');
    this.accountChanged();
    if (cmd.action !== 'list') {
      const c = channels.find((c) => c.id === cmd.id);
      if (!c) throw Error('unknown channel');
      const run = this.runs.get(c.id),
        config = this.read(c.id);
      if (this.scope !== cmd.scope || config.revision !== cmd.revision) throw Error('stale config');
      if (cmd.action === 'open') {
        // Never accept a URL from the renderer, even from a previously valid snapshot.
        if (
          !run?.local ||
          run.status !== 'running' ||
          !this.options.openLocal ||
          !(await run.local.check()) ||
          this.closed ||
          this.options.account() !== this.owner ||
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
          !run.sessions.some((s) => s.key === cmd.key)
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
          run.child.stdin?.write(JSON.stringify({ action: cmd.action, key: cmd.key, requestId }) + '\n');
        });
      } else if (cmd.action === 'save') this.save(c, config, cmd.values!);
      else if (cmd.action === 'remove') {
        if (config.revision) this.forget(c.id, config.binding ?? config.revision);
        rmSync(this.file(c.id), { force: true });
        this.failures.delete(c.id);
      } else if (cmd.action === 'start') this.launch(c, config);
      else throw Error('invalid action');
    }
    if (cmd.action === 'list') {
      const fake = this.runs.get('fakechat');
      if (fake?.status === 'running') await fake.local?.check();
      this.accountChanged();
    }
    return channels.map((c) => this.snapshot(c));
  }
}
