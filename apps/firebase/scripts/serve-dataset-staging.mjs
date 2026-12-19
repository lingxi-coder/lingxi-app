import { verifyStageWorkload } from '../src/stage-workload.mjs';
import { stageRenderer } from '../src/stage-render-transport.mjs';
import { createDatasetRender } from '../src/dataset-render.mjs';
import { getStorage } from 'firebase-admin/storage';
import { createDatasetPages } from '../src/dataset-pages.mjs';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { createDatasetBrowserHttp } from '../src/dataset-browser-bridge.mjs';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createPrivateDatasetFetch } from '../src/dataset-cloud-run.mjs';
import { createBotReportData } from '../src/bot-report-data.mjs';
import { createDatasetGateway } from '../src/dataset-product.mjs';
import { FriendsStore } from '../src/friends.mjs';
import { createDatasetAgentTurn, firestoreDatasetTurns } from '../src/dataset-agent-turn.mjs';
import { createChat } from '../src/llm-chat.mjs';
import { createLlmHandler } from '../src/llm-api.mjs';
import { upstreamTransport } from '../src/llm-egress.mjs';
import { parseKeyring, VaultStore } from '../src/llm-vault.mjs';
import { datasetBodyLimit, teamProfileBodyLimit, createTeamsHandler, TeamsStore } from '../src/teams.mjs';

import { createStageSessionVerifier, stageConfiguration } from '../src/collaboration-stage.mjs';
import { createInboxEnqueue, createInboxHandler } from '../src/inbox-http.mjs';
import { InboxJobs } from '../src/inbox-jobs.mjs';
import { InboxStore } from '../src/inbox-store.mjs';
import { notificationStartTime } from '../src/notification-cutover.mjs';
import { attachmentWriteRequestBytes } from '../src/team-attachment-limits.mjs';

const { projectId, origins, services, shared } = stageConfiguration(process.env);
const app = initializeApp({ projectId });
const db = getFirestore(app);
const auth = getAuth(app);
const lookup = new URL('https://identitytoolkit.googleapis.com/v1/accounts:lookup');
lookup.searchParams.set('key', process.env.LINGXI_FIREBASE_WEB_KEY);
const verifySession = createStageSessionVerifier(auth, lookup);
const gateways = services.map(origin => createDatasetGateway(origin, createPrivateDatasetFetch(origin)));
let nextReplica = 0;
function next() {
  const gateway = gateways[nextReplica];
  nextReplica = (nextReplica + 1) % gateways.length;
  return gateway;
}
const bucket = process.env.LINGXI_DATASET_PAGES_BUCKET && getStorage(app).bucket(process.env.LINGXI_DATASET_PAGES_BUCKET);
const pages = bucket ? createDatasetPages({
  db, bucket, datasets: (...args) => next().datasets(...args),
}) : undefined;
const visualizations = createTeamVisualizations({ db, bucket,
  core: (...args) => next().command(...args), channels: process.env.LINGXI_TEAM_VISUALIZATION_CHANNELS,
  botEditChannels: process.env.LINGXI_TEAM_BOT_VISUALIZATION_EDIT_CHANNELS,
  appActionPolicies: process.env.LINGXI_TEAM_VISUALIZATION_APP_ACTIONS,
});
const renderKeyFile = process.env.LINGXI_DATASET_RENDER_KEY_FILE;
const renderDataset = createDatasetRender({
  ...(shared && process.env.LINGXI_DATASET_RENDER_ORIGIN
    ? stageRenderer(process.env.LINGXI_DATASET_RENDER_ORIGIN, process.env.LINGXI_RENDER_CERT)
    : { origin: process.env.LINGXI_DATASET_RENDER_ORIGIN,
        secret: renderKeyFile ? readFileSync(renderKeyFile, 'utf8').trim() : process.env.LINGXI_DATASET_RENDER_KEY }),
  pages, db,
});
const notificationsStartAt = notificationStartTime(process.env.NOTIFICATIONS_START_AT);
const inbox = shared ? new InboxStore(db, Date.now, createInboxEnqueue(app), null, notificationsStartAt) : null;
const inboxHandler = inbox && createInboxHandler({
  inbox, jobs: new InboxJobs(inbox), verifyToken: verifySession, origins,
});
const teams = new TeamsStore(db);
const presence = createTeamsHandler({ presenceOnly: true, store: teams, verifyToken: verifySession, origins });
const handle = createTeamsHandler({ store: teams, friends: new FriendsStore(db, Date.now, { auth, notificationsStartAt }),
  verifyToken: verifySession, datasets: (...args) => next().datasets(...args),
  datasetCommand: (...args) => next().command(...args), datasetRuns: (...args) => next().run(...args),
  datasetPages: pages?.execute, datasetRender: renderDataset, visualizations,
  botData: createBotReportData({ db, core: (...args) => next().command(...args) }),
  createCustomToken: uid => auth.createCustomToken(uid), origins });
const browser = createDatasetBrowserHttp({
  origin: process.env.LINGXI_DATASET_BROWSER_ORIGIN,
  call: (...args) => next().browser(...args),
});
const vaultFile = process.env.LINGXI_DATASET_VAULT_FILE;
let llm;
if (vaultFile) {
  const keyring = parseKeyring(readFileSync(vaultFile, 'utf8'));
  const vault = new VaultStore(db, () => keyring);
  const chat = createChat({ vault, transport: upstreamTransport() });
  const datasetTurn = createDatasetAgentTurn({
    turns: firestoreDatasetTurns(db), model: chat.start,
    data: (uid, token, body, signal) => next().datasets(db, { uid }, token, body, signal),
  });
  llm = createLlmHandler({ vault, chat: chat.chat, test: chat.test, datasetTurn, verifyToken: verifySession, origins });
}
const cleanupPath = '/internal/prune-team-visualizations';
const cleanupCaller = shared && process.env.LINGXI_CLEANUP_AUDIENCE &&
  verifyStageWorkload(process.env.LINGXI_CLEANUP_AUDIENCE, process.env.LINGXI_CLEANUP_CALLER);
const paths = new Set(['/v1/friends', '/v1/friends/profile', '/v1/teams', '/v1/services', '/v2/dataset-runs']);
createServer(async (incoming, outgoing) => {
  const abort = new AbortController();
  outgoing.once('close', () => { if (!outgoing.writableFinished) abort.abort(); });
  try {
    const url = new URL(incoming.url, 'https://dataset.internal');
    if (cleanupCaller && url.pathname === cleanupPath) {
      if (incoming.method !== 'POST' || !await cleanupCaller(incoming.headers.authorization)) {
        outgoing.writeHead(403).end();
        return;
      }
      if (!bucket) throw Error('Missing Stage bucket');
      await visualizations.sweep();
      console.info(JSON.stringify({ event: 'stage_visualization_cleanup_completed' }));
      outgoing.writeHead(204).end();
      return;
    }
    const model = url.pathname.startsWith('/v1/llm/');
    const inboxRequest = inboxHandler && url.pathname === '/v1/inbox';
    if (!inboxRequest && !paths.has(url.pathname) && !url.pathname.startsWith('/v1/teams/') &&
        !(browser && url.pathname.startsWith('/v1/dataset-browser/')) && !(llm && model)) {
      outgoing.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'NOT_FOUND' } })); return;
    }
    if (!['GET', 'POST', 'OPTIONS'].includes(incoming.method)) { outgoing.writeHead(405).end(); return; }
    const presenceRequest = url.pathname === '/v1/teams/presence';
    const limit = presenceRequest ? 256 : teamProfileBodyLimit(url.pathname) ?? datasetBodyLimit(url.pathname) ??
      (inboxRequest ? 32768 + 3 : url.pathname === '/v1/teams/messages' ? attachmentWriteRequestBytes : 3 * 1024 * 1024);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of incoming) {
      bytes += chunk.length;
      if (bytes > limit) { outgoing.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const request = new Request(url, { method: incoming.method, headers: incoming.headers, signal: abort.signal,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const result = presenceRequest ? await presence(request) : inboxRequest ? await inboxHandler(request) : model ? await llm(request, abort.signal) : await browser?.(request) ?? await handle(request);
    outgoing.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) await pipeline(Readable.fromWeb(result.body), outgoing, { signal: abort.signal });
    else outgoing.end();
  } catch {
    if (outgoing.destroyed) return;
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(503, { 'Cache-Control': 'no-store' }).end();
  }
}).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
