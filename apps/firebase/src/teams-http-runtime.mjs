import { createTeamsHandler, datasetBodyLimit, teamProfileBodyLimit, teamsHttpRequest, TeamsStore } from './teams.mjs';
import { attachmentWriteRequestBytes } from './team-attachment-limits.mjs';
import { datasetBrowserPath, visualizationWatchPath } from './team-paths.mjs';
import { lazyRuntime } from './runtime-loader.mjs';

export function createTeamsHttp({ db, verifyToken, createCustomToken, origins, loadFriends, loadTeamDataset }) {
  const common = { store: new TeamsStore(db), verifyToken, createCustomToken, origins };
  const standard = lazyRuntime(async () => createTeamsHandler({ ...common, friends: await loadFriends() }));
  const extended = lazyRuntime(async () => {
    const [dataset, friends] = await Promise.all([loadTeamDataset(), loadFriends()]);
    const handle = createTeamsHandler({ ...common, friends, ...dataset.teams });
    return async request => await dataset.browser?.(request) ?? handle(request);
  });

  return async function serveTeams(req, res) {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    const url = new URL(req.url, 'https://teams.internal');
    if (url.pathname === '/v1/teams/presence') {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const datasetLimit = datasetBodyLimit(url.pathname);
    const limit = teamProfileBodyLimit(url.pathname) ?? datasetLimit
      ?? (req.method === 'POST' && url.pathname === '/v1/teams/messages' ? attachmentWriteRequestBytes : undefined);
    if (limit && req.rawBody?.byteLength > limit) {
      res.status(413).json({ error: { code: 'REQUEST_TOO_LARGE' } });
      return;
    }
    const visualizationRead = url.pathname === '/v1/teams/visualizations' || url.pathname === visualizationWatchPath
      ? new AbortController() : undefined;
    if (visualizationRead) res.once('close', () => { if (!res.writableFinished) visualizationRead.abort(); });
    const request = teamsHttpRequest(url, req.method, headers, req.rawBody, visualizationRead?.signal);
    const handle = await (datasetLimit !== undefined || url.pathname === datasetBrowserPath ? extended() : standard());
    if (visualizationRead?.signal.aborted) return;
    const output = await handle(request);
    if (visualizationRead?.signal.aborted) return;
    output.headers.forEach((value, key) => res.set(key, value));
    res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
  };
}

export function createPresenceHttp({ db, verifyToken, origins }) {
  const handle = createTeamsHandler({ presenceOnly: true, store: new TeamsStore(db), verifyToken, origins });
  return async (req, res) => {
    const url = new URL(req.url, 'https://teams.internal');
    if (url.pathname !== '/v1/teams/presence' || !['POST', 'OPTIONS'].includes(req.method)) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const output = await handle(teamsHttpRequest(url, req.method, new Headers(req.headers), req.rawBody));
    output.headers.forEach((value, key) => res.set(key, value));
    res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
  };
}
