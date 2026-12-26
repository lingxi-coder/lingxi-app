import { desktopFeatures } from '../../shared/releaseFeatures.js';
/**
 * The Scope tab of a Bot without the screen. A Bot's scope is the most of the owner's Local Apps and
 * datasets it can be given. What the owner can choose among is what they have on this computer and
 * their datasets; what the Bot was given that they no longer have is not dropped, because
 * saving the page must not decide that for them: it is shown as gone, with a way to remove it. When the
 * page cannot tell (no account, no connection) it says so and shows what the Bot has as it is.
 */

import { datasetRequest, discoverRequest, IMPORT_CONCURRENCY, inBatches, LIST_LIMIT, validId, type Described } from '../../../../../packages/teams/dataset-workspace-model';
import { discoveredDataset } from '../../../../../packages/teams/provider-model';
import type { BotDatasetScopeUi, BotScopeUi } from '../../shared/bots';
import type { LingxiApi } from './lingxi';
import { ipcErrorMessage } from './botForm';
import { ObservableState } from './observableState';

/** A dataset of the owner's, and what the owner can do with it. */
export interface VisibleDataSet {
  dataset: string;
  access: 'read' | 'edit' | 'manage';
  title?: string;
  provider?: string;
}

interface DatasetDirectory {
  items: readonly VisibleDataSet[];
  complete: boolean;
}

/** Where the page learns what the owner has. */
export interface BotScopeSources {
  /** The Local Apps installed on this computer. */
  localApps(): Promise<ReadonlyArray<{ id: string; name: string }>>;
  /** The datasets the owner can reach; absent without an account or a data service. */
  data?: {
    datasets(): Promise<DatasetDirectory>;
    title?(id: string): Promise<string | undefined>;
  };
}

/** The sources of the desktop bridge, for the account that is signed in. */
export function desktopScopeSources(host: Pick<LingxiApi, 'localApps' | 'teams'> | undefined, uid: string | undefined): BotScopeSources {
  const teams = host?.teams;
  return {
    localApps: async () => {
      if (!desktopFeatures.localApps) return [];
      if (!host?.localApps) throw new Error('The Local App host is unavailable.');
      return (await host.localApps.list()).map(({ id, name }) => ({ id, name }));
    },
    ...(uid !== undefined && teams?.datasets !== undefined ? { data: {
      datasets: () => ownDatasets(teams.datasets.bind(teams), uid),
      async title(id: string) {
        const result = await teams.datasets<Described>(uid, datasetRequest(id, 'describe'));
        const title = result.schema?.title;
        return result.reference?.kind === 'dataset' && result.reference.dataset === id && typeof title === 'string' ? title.trim() : undefined;
      },
    } } : {}),
  };
}

/** The datasets the signed-in person owns, read page by page from Dataset v2; `edit` where they can write, `read` otherwise. */
async function ownDatasets(send: (uid: string, request: Record<string, unknown>) => Promise<unknown>, uid: string): Promise<DatasetDirectory> {
  const found = new Map<string, VisibleDataSet>();
  const cursors = new Set<string>();
  type Resource = Parameters<typeof discoveredDataset>[0] & { access?: unknown };
  let after: string | null = null;
  for (let page = 0; page < OWN_DATASET_PAGES; page += 1) {
    const answer = await send(uid, discoverRequest(after)) as { resources?: Resource[]; cursor?: unknown };
    if (!Array.isArray(answer?.resources)) throw new Error('Invalid dataset directory');
    for (const resource of answer.resources) {
      if (typeof resource?.reference?.kind !== 'string') throw new Error('Invalid dataset reference');
      // Same ownership boundary as the Datasets workspace. Chat grants, reports and
      // individual records are not personal datasets that can be assigned to a Bot.
      if (resource.reference.kind !== 'dataset' || resource.via) continue;
      const own = discoveredDataset(resource);
      if (!own || !validId(own.dataset)) throw new Error('Invalid dataset ID');
      if (found.get(own.dataset)?.access === 'edit') continue;
      found.set(own.dataset, {
        dataset: own.dataset, access: resource.access === 'edit' ? 'edit' : 'read',
        ...(own.provider ? { provider: own.provider.name } : {}),
      });
    }
    if (answer.cursor === null) return { items: [...found.values()], complete: true };
    if (typeof answer.cursor !== 'string' || !answer.cursor || cursors.has(answer.cursor)) throw new Error('Invalid dataset cursor');
    after = answer.cursor;
    cursors.add(after);
  }
  // A truncated catalog cannot tell us which saved IDs have disappeared.
  return { items: [...found.values()], complete: false };
}

const OWN_DATASET_PAGES = 40;

export interface BotScopeChoices {
  /** Unknown until the first read, and while it failed. */
  apps: ReadonlyArray<{ id: string; name: string }> | undefined;
  appsError: string | undefined;
  /** `unavailable`: there is no account or the data service could not be reached, so nothing is known of the datasets. */
  data: 'idle' | 'loading' | 'ready' | 'partial' | 'unavailable';
  datasets: readonly VisibleDataSet[];
}

export class BotScopeChoicesController extends ObservableState<BotScopeChoices> {
  private request = 0;

  /** `sources` is asked each time: the account that is signed in may be another one by then. */
  constructor(private readonly sources: () => BotScopeSources) {
    super({ apps: undefined, appsError: undefined, data: 'idle', datasets: [] });
  }

  /** Read what the owner has, again. */
  async load(): Promise<void> {
    const request = ++this.request;
    const where = this.sources();
    this.set({ apps: undefined, appsError: undefined, data: where.data === undefined ? 'unavailable' : 'loading', datasets: [] });
    await Promise.all([this.loadApps(request, where), this.loadData(request, where)]);
  }

  close(): void { this.request++; }

  private async loadApps(request: number, where: BotScopeSources): Promise<void> {
    try {
      const apps = await where.localApps();
      if (request === this.request) this.update({ apps, appsError: undefined });
    } catch (error) {
      if (request === this.request) this.update({ appsError: ipcErrorMessage(error) || 'unavailable' });
    }
  }

  private async loadData(request: number, where: BotScopeSources): Promise<void> {
    const { data } = where;
    if (data === undefined) return;
    try {
      const { items: datasets, complete } = await data.datasets();
      if (request !== this.request) return;
      this.update({ data: complete ? 'ready' : 'partial', datasets });
      // Show IDs immediately. Resolve names like the workspace, with bounded work
      // per visit. Descriptions never change the editable scope or its permissions.
      const title = data.title;
      if (title) await inBatches(datasets.slice(0, LIST_LIMIT), IMPORT_CONCURRENCY, async ({ dataset }, index) => {
        if (request !== this.request) return;
        const name = await title(dataset).catch(() => undefined);
        if (!name || name === dataset || request !== this.request) return;
        const named = [...this.getSnapshot().datasets];
        named[index] = { ...named[index], title: name };
        this.update({ datasets: named });
      });
    } catch {
      if (request === this.request) this.update({ data: 'unavailable', datasets: [] });
    }
  }
}

export interface ScopeAppRow { id: string; name: string; chosen: boolean }

export interface ScopeDatasetRow extends Pick<VisibleDataSet, 'dataset' | 'title' | 'provider'> {
  /** What the owner can do with it; absent when the datasets could not be read. */
  access: VisibleDataSet['access'] | undefined;
  chosen: boolean;
  write: boolean;
  reportReview: boolean;
  /** A saved ID absent from a complete personal directory. */
  gone: boolean;
}

export interface ScopeView {
  /** The Local Apps that are installed. */
  apps: ScopeAppRow[];
  /** The Local Apps the Bot was given that are not in `apps`: not installed here (`missing`), or the installed ones could not be read (`unverified`). */
  otherApps: Array<{ id: string; status: 'missing' | 'unverified' }>;
  /** The owner's datasets with what the Bot was given marked on them, then what the Bot was given that the owner no longer has. */
  datasets: ScopeDatasetRow[];
}

const sameDataset = (entry: BotDatasetScopeUi, dataset: string): boolean => entry.dataset === dataset;

/** What the page shows: what the owner has with what the Bot was given marked on it, and what the Bot was given that the owner does not have. */
export function scopeView(choices: BotScopeChoices, scope: BotScopeUi): ScopeView {
  const installed = choices.apps;
  const chosenApps = new Set(scope.localApps);
  const apps = (installed ?? []).map((app): ScopeAppRow => ({ id: app.id, name: app.name, chosen: chosenApps.has(app.id) }));
  const otherApps = scope.localApps.filter((id) => !(installed ?? []).some((app) => app.id === id))
    .map((id) => ({ id, status: installed === undefined ? 'unverified' as const : 'missing' as const }));
  const given = (entry: BotDatasetScopeUi, gone: boolean): ScopeDatasetRow => ({ dataset: entry.dataset, access: undefined, chosen: true, write: entry.write, reportReview: entry.reportReview, gone });
  // Until the datasets are read nothing is called gone: what the Bot has is shown as it is.
  if (choices.data !== 'ready' && choices.data !== 'partial') return { apps, otherApps, datasets: scope.datasets.map((entry) => given(entry, false)) };
  const granted = new Map<string, BotDatasetScopeUi>();
  for (const entry of scope.datasets) {
    const id = entry.dataset;
    if (!granted.has(id)) granted.set(id, entry);
  }
  const catalog = new Set<string>();
  const rows = choices.datasets.map((listed): ScopeDatasetRow => {
    catalog.add(listed.dataset);
    const entry = granted.get(listed.dataset);
    return { ...listed, chosen: entry !== undefined, write: entry?.write ?? false, reportReview: entry?.reportReview ?? false, gone: false };
  });
  for (const entry of scope.datasets) {
    if (!catalog.has(entry.dataset)) rows.push(given(entry, choices.data === 'ready'));
  }
  return { apps, otherApps, datasets: rows };
}

export function withApp(scope: BotScopeUi, appId: string, on: boolean): BotScopeUi {
  const present = scope.localApps.includes(appId);
  if (on) return present ? scope : { ...scope, localApps: [...scope.localApps, appId] };
  return { ...scope, localApps: scope.localApps.filter((id) => id !== appId) };
}

/** Give a dataset, read-only until the owner says more; or take it back. */
export function withDataset(scope: BotScopeUi, dataset: string, on: boolean): BotScopeUi {
  const present = scope.datasets.some((entry) => sameDataset(entry, dataset));
  if (on) return present ? scope : { ...scope, datasets: [...scope.datasets, { dataset, write: false, reportReview: false }] };
  return { ...scope, datasets: scope.datasets.filter((entry) => !sameDataset(entry, dataset)) };
}

/**
 * Change what the Bot may do with a dataset it was given. Opening report reviews is writing to the dataset
 * (the Bot's host refuses one without the other), so allowing the one allows the other, and stopping the
 * writing stops the reviews.
 */
export function withDatasetAccess(scope: BotScopeUi, dataset: string, change: Partial<Pick<BotDatasetScopeUi, 'write' | 'reportReview'>>): BotScopeUi {
  return {
    ...scope,
    datasets: scope.datasets.map((entry) => {
      if (!sameDataset(entry, dataset)) return entry;
      const next = { ...entry, ...change };
      if (change.reportReview === true) next.write = true;
      if (change.write === false) next.reportReview = false;
      return next;
    }),
  };
}
