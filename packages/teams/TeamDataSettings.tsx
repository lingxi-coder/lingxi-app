import { useEffect, useMemo, useState } from 'react';
import { ProviderDialog, ProviderPage, providerLine } from './DatasetProviders';
import { CreateDataset } from './DatasetsWorkspace';
import { DatasetActivity } from './DatasetActivity';
import { createCloudProvidersApi } from './cloud-providers';
import { dataText } from './data-text';
import { datasetErrorText } from './dataset-errors';
import { codeOf, datasetRequest, LIST_LIMIT } from './dataset-workspace-model';
import { discoveredDataset, providerNodes, type ProviderNode } from './provider-model';
import { useTeamsText } from './i18n';
import type { TeamsApi } from './index';

type Props = { api: TeamsApi; team: string; page: 'providers' | 'data'; locale: string };

// Provider ownership is personal. A Team may own stored datasets, never a live provider connection.
export function TeamDataSettings({ api, team, page, locale }: Props) {
  const t = useTeamsText(locale), d = dataText(locale);
  const request = api.datasets!;
  const cloud = useMemo(() => createCloudProvidersApi(request), [request]);
  const [refresh, setRefresh] = useState(0);
  const [nodes, setNodes] = useState<ProviderNode[]>([]);
  const [selected, select] = useState('');
  const [datasets, setDatasets] = useState<string[]>([]);
  const [after, setAfter] = useState('');
  const [cursor, setCursor] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [locked, setLocked] = useState(false);
  const reload = () => { setAfter(''); setRefresh(n => n + 1); };
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true); setError('');
    async function load() {
      if (page === 'providers') {
        const [local, remote] = await Promise.allSettled([api.providers?.list(), cloud.list()]);
        if (signal.aborted) return;
        setNodes(providerNodes(local.status === 'fulfilled' ? local.value?.providers : undefined,
          remote.status === 'fulfilled' ? remote.value : undefined, new Map()));
        if (local.status === 'rejected') throw local.reason;
        if (remote.status === 'rejected') throw remote.reason;
      } else {
        type Discovery = { resources: Parameters<typeof discoveredDataset>[0][]; cursor?: string | null };
        const result = await request<Discovery>(datasetRequest('', 'discover', {
          scope: { kind: 'mine', team }, limit: LIST_LIMIT, ...(after ? { after } : {}),
        }), signal);
        if (signal.aborted) return;
        const names = result.resources.flatMap(item => {
          const entry = discoveredDataset(item);
          return entry ? [entry.dataset] : [];
        });
        setDatasets(old => [...new Set([...(after ? old : []), ...names])]);
        setCursor(result.cursor ?? '');
      }
    }
    void load().catch(reason => {
      if (signal.aborted) return;
      if (!after) setDatasets([]);
      setError(datasetErrorText(codeOf(reason), locale));
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, request, team, page, cloud, after, refresh, locale]);
  const node = nodes.find(n => n.id === selected);
  const providers = page === 'providers';
  return <div className="tw-team-data">
    <p className="tw-hint">{t(providers ? 'tw_team_sources_hint' : 'tw_team_data_hint')}</p>
    <div className="tw-channel-actions">
      <button type="button" disabled={loading || locked} onClick={reload}>{t('teams_settings_refresh')}</button>
      <button type="button" className="tw-primary" disabled={adding || loading || !!error} onClick={() => setAdding(true)}>
        {providers ? d('add_provider') : t('tw_dsw_new')}</button>
    </div>
    {error && <p role="alert" className="tw-error">{error}</p>}
    {loading && <p role="status">{t('teams_loading')}</p>}
    {providers ? <>
      {adding && <ProviderDialog providers={api.providers} cloud={cloud} locale={locale} onClose={() => setAdding(false)}
        onSaved={id => { setAdding(false); select(id); reload(); }} />}
      {!loading && !error && !nodes.length && <p role="status">{t('tw_team_sources_empty')}</p>}
      {nodes.map(n => <button type="button" className="tw-team-source" key={n.id} aria-expanded={selected === n.id}
        onClick={() => select(selected === n.id ? '' : n.id)}>{n.name}<small>{providerLine(n, d)}</small></button>)}
      {node && <ProviderPage key={node.id} node={node} providers={api.providers} cloud={cloud} locale={locale}
        onChanged={reload} onRemoved={() => { select(''); reload(); }} />}
    </> : <>
      {adding && <CreateDataset locale={locale} onLock={setLocked} onChanged={reload}
        call={(id, action, fields, operation) => request(datasetRequest(id, action, action === 'create' ? { ...fields, team } : fields, operation))}
        onCreated={() => { setAdding(false); reload(); }} onCancel={() => setAdding(false)} />}
      {!loading && !error && !datasets.length && !cursor && <p role="status">{t('tw_dsw_none')}</p>}
      {datasets.map(id => <section className="tw-settings-fields" key={id}><strong>{id}</strong>
        <DatasetActivity api={api} dataset={id} locale={locale} lazy owner />
      </section>)}
      {cursor && <button type="button" disabled={loading || locked} onClick={() => {
        if (after === cursor) setRefresh(n => n + 1); else setAfter(cursor);
      }}>{t('tw_dataset_more')}</button>}
    </>}
  </div>;
}
