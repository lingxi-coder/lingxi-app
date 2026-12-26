import { indexedDbCommandStorage } from './command-storage.js';
import { projectionKey, TeamMessaging, type CommandStorage, type MessageApi, type MessageScope } from './messages.js';

type Environment = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
type Entry = { model: TeamMessaging; attached: boolean; stop: () => void; idle?: ReturnType<typeof setTimeout> };
type Source = { views: Set<Entry>; delivery?: Entry };

/** A single owner keeps delivery alive when Teams and Friends views navigate away. */
export class AccountTeamOutbox {
  private readonly sources = new Map<string, Source>();
  private readonly stopAccountChanges?: () => void;
  private closed = false;
  private scanning?: Promise<void>;
  private scanAgain = false;

  constructor(
    private readonly api: MessageApi,
    private readonly uid: string,
    private readonly storage: CommandStorage = indexedDbCommandStorage(),
    private readonly environment?: Environment,
  ) {
    this.stopAccountChanges = storage.onAccountChanged?.(uid, key => {
      if (!this.sources.has(key)) this.discover();
    }, this.wake);
    this.environment?.addEventListener('online', this.wake);
    this.environment?.addEventListener('focus', this.wake);
    this.wake();
  }

  private wake = () => {
    if (this.closed) return;
    for (const source of this.sources.values()) void source.delivery?.model.refresh();
    this.discover();
  };

  private discover() {
    if (this.closed || !this.storage.pendingScopes) return;
    if (this.scanning) { this.scanAgain = true; return; }
    this.scanning = this.storage.pendingScopes(this.uid).then(scopes => {
      if (this.closed) return;
      for (const scope of scopes) {
        const key = projectionKey(this.uid, scope);
        if ([...(this.sources.get(key)?.views ?? [])].some(entry => !entry.model.isClosed)) continue;
        const { source, entry } = this.register(key, scope, false);
        void entry.model.startOutbox().then(() => this.reap(key, source, entry));
      }
    }).catch(() => { /* A later wake can retry durable scope discovery. */ }).finally(() => {
      this.scanning = undefined;
      if (this.scanAgain) { this.scanAgain = false; this.discover(); }
    });
  }

  private register(key: string, scope: MessageScope, attached: boolean) {
    const source: Source = this.sources.get(key) ?? { views: new Set<Entry>() };
    const model = new TeamMessaging(this.api, this.storage, this.uid, scope, () => source.delivery?.model.refresh() ?? Promise.resolve());
    if (!attached) model.suspendView();
    const entry: Entry = { model, attached, stop: model.onChanged(() => this.reap(key, source, entry)) };
    source.views.add(entry);
    this.sources.set(key, source);
    this.chooseDelivery(source);
    return { source, entry };
  }

  private chooseDelivery(source: Source) {
    const views = [...source.views].filter(entry => !entry.model.isClosed);
    const previous = source.delivery;
    source.delivery = previous?.attached && views.includes(previous) ? previous
      : views.find(entry => entry.attached) ?? (previous && views.includes(previous) ? previous : views[0]);
    for (const entry of views) entry.model.setDeliveryEnabled(entry === source.delivery);
  }

  private reap(key: string, source: Source, entry: Entry) {
    clearTimeout(entry.idle);
    if (this.closed || entry.attached || !source.views.has(entry)) return;
    const state = entry.model.state;
    if (source.delivery === entry && !entry.model.isClosed &&
        ((state.creation && !state.creation.error) || state.outbox.some(command => !command.error) || state.cancellations?.length)) return;
    // Keep an accepted bubble briefly if the user returns before its Firestore echo.
    entry.idle = setTimeout(() => {
      if (entry.attached || !source.views.delete(entry)) return;
      entry.stop();
      entry.model.close();
      if (source.views.size) this.chooseDelivery(source);
      else this.sources.delete(key);
    }, 30000);
  }

  attach(scope: MessageScope): { model: TeamMessaging; release: () => void } {
    if (this.closed) throw new Error('INVALID_SESSION');
    const key = projectionKey(this.uid, scope);
    let source = this.sources.get(key);
    let entry = source && [...source.views].find(candidate => !candidate.attached && !candidate.model.isClosed);
    if (!source || !entry) ({ source, entry } = this.register(key, scope, true));
    const group = source, view = entry;
    view.attached = true;
    clearTimeout(view.idle);
    this.chooseDelivery(group);
    return { model: view.model, release: () => {
      if (!view.attached) return;
      view.attached = false;
      view.model.suspendView();
      if (this.closed) return;
      this.chooseDelivery(group);
      this.reap(key, group, view);
    } };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.environment?.removeEventListener('online', this.wake);
    this.environment?.removeEventListener('focus', this.wake);
    this.stopAccountChanges?.();
    for (const source of this.sources.values()) for (const entry of source.views) {
      clearTimeout(entry.idle);
      entry.stop();
      entry.model.close();
    }
    this.sources.clear();
    this.storage.close?.();
  }
}
