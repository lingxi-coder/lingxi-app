import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { validAccountSkill, type AccountSkill, type AccountSkillsRequest, type AccountSkillsState } from '../shared/accountSkills.js';
import type { AccountService } from './account.js';

type Account = Pick<AccountService, 'snapshot' | 'onChanged' | 'sessionEpoch' | 'getIdToken' | 'execute'>;
type Library = Pick<AccountSkillsState, 'skills' | 'revision'>;
type Failure = NonNullable<AccountSkillsState['error']>;
export const ACCOUNT_SKILLS_INTERVAL = 10 * 60 * 1000;

function library(value: unknown): AccountSkill[] {
  if (!Array.isArray(value) || value.length > 64 || !value.every(validAccountSkill)
    || new Set(value.map(row => row.name)).size !== value.length || Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) {
    throw new SyncError('invalid');
  }
  return value;
}
class SyncError extends Error {
  constructor(readonly code: Failure) { super(code); }
}

/** End this sync's wait without cancelling the account refresh shared by other services. */
function waitForSync<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

/** A single conditional write protects other devices' edits, including initial creation. */
export class AccountSkillsStore {
  constructor(private readonly project: string, private readonly fetcher: typeof fetch = fetch) {}

  async request(uid: string, token: string, signal: AbortSignal, change?: Library): Promise<Library> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new SyncError('access');
    const root = 'projects/' + encodeURIComponent(this.project) + '/databases/(default)/documents';
    const name = root + '/users/' + uid + '/skillLibraries/default';
    const url = 'https://firestore.googleapis.com/v1/' + (change ? root + ':commit' : name);
    const body = change ? JSON.stringify({ writes: [{
      currentDocument: change.revision ? {updateTime: change.revision} : {exists: false},
      update: {name, fields: {version: {integerValue: '1'}, content: {stringValue: JSON.stringify(library(change.skills))}}},
    }] }) : undefined;
    const response = await this.fetcher(url, { method: change ? 'POST' : 'GET', body, signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    if (!change && response.status === 404) {
      const error = await response.json() as {error?: {status?: string}};
      if (error.error?.status === 'NOT_FOUND') return { revision: null, skills: [] };
    }
    if (response.status === 403 || response.status === 401) throw new SyncError('access');
    if (change && [400, 404, 409, 412].includes(response.status)) {
      const failure = await response.json().catch(() => null) as {error?: {status?: string}} | null;
      if (response.status === 400 && failure?.error?.status !== 'FAILED_PRECONDITION') throw new SyncError('invalid');
      throw new SyncError('conflict');
    }
    if (!response.ok) throw new SyncError('offline');
    try {
      if (change) {
        const commit = await response.json() as {writeResults?: {updateTime?:string}[]};
        const revision = commit.writeResults?.[0]?.updateTime;
        if (!revision) throw new Error();
        return {skills: change.skills, revision};
      }
      const data = await response.json() as { updateTime?: string; fields?: { version?: { integerValue?: string }; content?: { stringValue?: string } } };
      const content = data.fields?.content?.stringValue;
      if (!data.updateTime || data.fields?.version?.integerValue !== '1' || !content || Buffer.byteLength(content) > 512 * 1024) throw new Error();
      return { revision: data.updateTime, skills: library(JSON.parse(content)) };
    } catch { throw new SyncError('invalid'); }
  }
}

const blank = (): AccountSkillsState => ({ owner: null, enabled: false, busy: false, skills: [], revision: null, lastChecked: null });

/** One main-process owner per app. Only the opt-in is persisted, scoped to the
 * Firebase project and UID. Account instructions and tokens stay out of local skill folders. */
export class AccountSkillsService {
  private state = blank();
  private identity = '';
  private file = '';
  private controller?: AbortController;
  private readonly stop: () => void;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private readonly ready: Promise<void>;

  constructor(private readonly account: Account, private readonly project: string, private readonly userData: string,
    private readonly notify: (refreshRuntime: boolean, retryOnly?: boolean) => void,
    private readonly store = new AccountSkillsStore(project)) {
    this.stop = account.onChanged(() => this.reconcile());
    this.ready = account.execute({type: 'status'}).then(() => this.reconcile());
  }

  runtimePayload(): string {
    const skills = this.state.enabled ? this.state.skills.filter(s => s.enabled) : [];
    return JSON.stringify(skills.map(({name, description, body}) => ({ name, description, body })));
  }
  /** Bot selections must stay with the same account across sign-out and restart. */
  botLibrary() {
    if (!this.state.enabled || !this.state.owner || !this.file) return undefined;
    return {
      revision: this.state.revision,
      scope: createHash('sha256').update(this.file).digest('base64url').slice(0, 22),
      skills: this.state.skills.filter(skill => skill.enabled),
    };
  }
  private deliveryPending = false;
  private retry?: NodeJS.Timeout;
  private retryDelay = 500;
  private publish(runtime = false, retryOnly = false): void {
    try {
      this.notify(runtime, retryOnly);
      if (runtime) {
        clearTimeout(this.retry);
        this.retry = undefined;
        this.retryDelay = 500;
        this.deliveryPending = false;
        if (this.state.error === 'runtime') delete this.state.error;
      }
    } catch {
      this.deliveryPending ||= runtime;
      // Revocation must converge even after polling stops on disable or logout.
      if (this.deliveryPending && !this.closed && !this.retry) {
        this.retry = setTimeout(() => {
          this.retry = undefined;
          if (!this.closed && this.deliveryPending) this.publish(true, true);
        }, this.retryDelay);
        this.retry.unref();
        this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
      }
      this.state.error = 'runtime';
    }
  }
  private reconcile(): void {
    const uid = this.account.snapshot().user?.uid;
    const next = uid ? this.account.sessionEpoch() + ':' + uid : '';
    if (this.closed || next === this.identity) return;
    this.identity = next;
    this.controller?.abort();
    this.controller = undefined;
    clearInterval(this.timer);
    this.state = blank();
    if (uid) {
      const key = createHash('sha256').update(this.project + ':' + uid).digest('hex');
      this.file = join(this.userData, 'account-skills-' + key + '.json');
      this.state.owner = randomUUID();
      try { this.state.enabled = readFileSync(this.file, 'utf8') === 'true'; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.state.error = 'storage'; }
      this.timer = setInterval(() => { if (this.state.enabled && !this.state.busy) void this.sync(); }, ACCOUNT_SKILLS_INTERVAL);
      this.timer.unref();
    }
    this.publish(true);
    if (this.state.enabled) void this.sync();
  }

  async execute(input: AccountSkillsRequest): Promise<AccountSkillsState> {
    await this.ready;
    this.reconcile();
    if (this.closed || !input || typeof input !== 'object') throw new Error('Account skills unavailable');
    if (input.type === 'status') return this.snapshot();
    if (!this.state.owner || input.owner !== this.state.owner) throw new Error('Account changed');
    if (input.type === 'configure' && typeof input.enabled === 'boolean') {
      const tmp = this.file + '.' + randomUUID();
      try {
        writeFileSync(tmp, String(input.enabled), { mode: 0o600, flag: 'wx' });
        renameSync(tmp, this.file);
      } catch {
        try { unlinkSync(tmp); } catch { /* Not created */ }
        this.state.error = 'storage';
        this.publish();
        return this.snapshot();
      }
      this.controller?.abort();
      this.controller = undefined;
      this.state = { ...blank(), owner: this.state.owner, enabled: input.enabled };
      this.publish(true);
      if (input.enabled) await this.sync();
    } else if (this.state.enabled && !this.state.busy) {
      if (input.type === 'refresh') await this.sync();
      else if (input.type === 'save' || input.type === 'remove') {
        if (this.state.lastChecked === null || input.revision !== this.state.revision) throw new SyncError('conflict');
        const name = input.type === 'save' ? input.skill?.name : input.name;
        if (typeof name !== 'string' || (input.type === 'remove' && !this.state.skills.some(s => s.name === name))) throw new SyncError('invalid');
        const skills = this.state.skills.filter(row => row.name !== name);
        if (input.type === 'save') skills.push(input.skill);
        await this.sync({ skills: library(skills), revision: this.state.revision });
      } else throw new SyncError('invalid');
    } else throw new Error('Account skills unavailable');
    return this.snapshot();
  }

  private snapshot(): AccountSkillsState { return { ...this.state }; }

  private async sync(change?: Library): Promise<void> {
    const uid = this.account.snapshot().user?.uid;
    if (!uid || !this.state.enabled || this.closed || this.state.busy) return;
    const controller = this.controller = new AbortController();
    const current = () => !this.closed && this.controller === controller && !controller.signal.aborted
      && this.identity === this.account.sessionEpoch() + ':' + this.account.snapshot().user?.uid;
    const before = this.runtimePayload();
    this.state.busy = true;
    this.state.error = undefined;
    this.publish();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const token = await waitForSync(this.account.getIdToken(), controller.signal);
      if (!current()) return;
      const result = await waitForSync(this.store.request(uid, token, controller.signal, change), controller.signal);
      if (current()) this.state = { ...this.state, ...result, lastChecked: Date.now() };
    } catch (error) {
      if (!current()) return;
      this.state.error = error instanceof SyncError ? error.code : 'offline';
      if (this.state.error === 'access') Object.assign(this.state, { skills: [], revision: null, lastChecked: null });
    } finally {
      clearTimeout(timer);
      if (!this.closed && controller === this.controller) {
        this.controller = undefined;
        this.state.busy = false;
        if (controller.signal.aborted) this.state.error = 'offline';
        const changed = before !== this.runtimePayload();
        this.publish(this.deliveryPending || changed, this.deliveryPending && !changed);
      }
    }
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.retry);
    this.stop();
    clearInterval(this.timer);
    this.controller?.abort();
    this.state = blank();
  }
}
