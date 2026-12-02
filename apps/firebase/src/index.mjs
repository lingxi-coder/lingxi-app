import { hasTeamDuty } from './team-duties.mjs';
import { createDatasetRender } from './dataset-render.mjs';
import { getStorage } from 'firebase-admin/storage';
import { createDatasetPages } from './dataset-pages.mjs';
import { createTeamVisualizations } from './team-visualizations.mjs';
import { createDatasetBrowserHttp } from './dataset-browser-bridge.mjs';
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { onRequest } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentUpdated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { getFunctions } from 'firebase-admin/functions';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { info } from 'firebase-functions/logger';
import { InboxStore } from './inbox-store.mjs';
import { InboxDelivery } from './inbox-delivery.mjs';
import { InboxJobs, inboxBootstrapID } from './inbox-jobs.mjs';
import { digest, messageUnreadJobID } from './inbox-model.mjs';
import { enqueueInvitationSweep, reconcileInvitationOfferPage, retireRemovedInvitation } from './invitation-offers.mjs';
import { notificationStartTime } from './notification-cutover.mjs';
import { HeldReplyJobs, becameHeld } from './held-reply-jobs.mjs';
import { ReplyRoundJobs, becameCandidate, becameWinner } from './reply-round-jobs.mjs';
import { mirrorFriendChat, mirrorFriendRead } from './friend-summary.mjs';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { createMarketGateway } from './market-gateway.mjs';
import { createHandler } from './catalog.mjs';
import { CatalogStore } from './store.mjs';
import { createPushHandler, PushStore } from './push.mjs';
import { PAIR_CONVERSATION_ID, cleanTeamMembershipPage, createTeamsHandler, datasetBodyLimit, reconcileTeamMembershipCleanups, teamProfileBodyLimit, teamsHttpRequest, TeamsStore } from './teams.mjs';
import { FriendsStore, friendNotifier } from './friends.mjs';
import { sweepUploads } from './team-attachments.mjs';
import { attachmentWriteRequestBytes } from './team-attachment-limits.mjs';
import { OAuth2Client } from 'google-auth-library';
import { deliverDatasetTaskOutput } from './dataset-task-delivery.mjs';
import { createPrivateDatasetFetch } from './dataset-cloud-run.mjs';
import { createDatasetAgentTurn, firestoreDatasetTurns } from './dataset-agent-turn.mjs';
import { createDatasetGateway } from './dataset-product.mjs';
import { createBotReportData } from './bot-report-data.mjs';
import { createTeamMarketEligibilityHandler, TeamMarketEligibilityStore } from './team-market-eligibility.mjs';
import { LlmUsageStore } from './llm-usage.mjs';
import { createLlmHandler } from './llm-api.mjs';
import { VaultStore, parseKeyring } from './llm-vault.mjs';
import { serveStreaming } from './llm-http.mjs';
import { createChat } from './llm-chat.mjs';
import { upstreamTransport } from './llm-egress.mjs';

const app = initializeApp();
const productionProject = 'lingxi-5e4b2';
const firebaseProject = app.options.projectId ?? process.env.GCLOUD_PROJECT ?? productionProject;
const datasetStaging = /^lingxi-dataset-v2-stg-[a-z0-9]+$/u.test(firebaseProject);
const browserOrigins = [
  ...(firebaseProject === productionProject ? ['https://lingxios.net'] : []),
  `https://${firebaseProject}.web.app`, `https://${firebaseProject}.firebaseapp.com`,
  'http://localhost:5173', 'http://127.0.0.1:5173',
];
const seed = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const handle = createHandler(new CatalogStore(getFirestore(app, 'model-catalog'), seed),
  (token) => getAuth(app).verifyIdToken(token, true),
  ['https://lingxios.net', 'https://lingxi-5e4b2.web.app', 'https://lingxi-5e4b2.firebaseapp.com', 'http://localhost:5173', 'http://127.0.0.1:5173']);

export const catalogApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '512MiB', timeoutSeconds: 60, invoker: 'public', serviceAccount: 'catalog-api@lingxi-5e4b2.iam.gserviceaccount.com' }, async (req, res) => {
  const url = new URL(req.url, 'https://catalog.internal');
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const input = new Request(url, { method: req.method, headers, ...(!['GET', 'HEAD'].includes(req.method) ? { body: req.rawBody } : {}) });
  const output = await handle(input);
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

const marketProxySecret = defineSecret('market-proxy-secret');
export const marketGateway = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, concurrency: 4, memory: '512MiB', timeoutSeconds: 60, invoker: 'public', serviceAccount: 'market-api@lingxi-5e4b2.iam.gserviceaccount.com', secrets: [marketProxySecret] }, createMarketGateway({ origin: 'https://market-api-55470483519.us-central1.run.app', secret: () => marketProxySecret.value() }));

const pushStore = new PushStore(getFirestore(app, 'push-notifications'));
const pushHandler = createPushHandler({ store: pushStore, messaging: getMessaging(app),
  verifyToken: (token) => getAuth(app).verifyIdToken(token, true),
  origins: [...(firebaseProject === productionProject ? ['https://lingxios.net'] : []), `https://${firebaseProject}.web.app`] });
const pushServiceAccount = `push-api@${firebaseProject}.iam.gserviceaccount.com`;

export const pushApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 60, invoker: 'public', serviceAccount: pushServiceAccount }, async (req, res) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const input = new Request(new URL(req.url, 'https://push.internal'), { method: req.method, headers,
    ...(!['GET', 'HEAD'].includes(req.method) ? { body: req.rawBody } : {}) });
  const output = await pushHandler(input);
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

const teamsDb = getFirestore(app);
const notificationsStartAt = notificationStartTime(process.env.NOTIFICATIONS_START_AT);
const friendsStore = new FriendsStore(teamsDb, Date.now, { auth: getAuth(app),
  notificationsStartAt,
  notify: friendNotifier({ db: teamsDb, pushStore, messaging: getMessaging(app) }) });

export const prunePushRegistrations = onSchedule({ schedule: 'every 24 hours', timeZone: 'Etc/UTC',
  region: 'us-central1', memory: '256MiB', timeoutSeconds: 540, maxInstances: 1,
  serviceAccount: pushServiceAccount }, async () => { await pushStore.prune(); await friendsStore.prune(); });

export const pruneTeamUploads = onSchedule({ schedule: 'every 5 minutes', timeZone: 'Etc/UTC',
  region: 'us-central1', memory: '256MiB', timeoutSeconds: 540, maxInstances: 1,
  serviceAccount: pushServiceAccount }, async () => { await sweepUploads(teamsDb); });

const datasetOrigin = process.env.LINGXI_DATASET_ORIGIN;
const datasetGateway = createDatasetGateway(datasetOrigin,
  datasetOrigin && process.env.LINGXI_DATASET_PRIVATE_RUN === '1' ? createPrivateDatasetFetch(datasetOrigin) : fetch,
  token => getAuth(app).verifyIdToken(token, true));
const botReportData = datasetGateway ? createBotReportData({ db: teamsDb, core: datasetGateway.command }) : undefined;
const datasetBrowserHandler = createDatasetBrowserHttp({
  origin: process.env.LINGXI_DATASET_BROWSER_ORIGIN,
  call: datasetGateway?.browser,
});
const datasetPages = process.env.LINGXI_DATASET_PAGES_BUCKET ? createDatasetPages({
  db: teamsDb, bucket: getStorage(app).bucket(process.env.LINGXI_DATASET_PAGES_BUCKET), datasets: datasetGateway?.datasets,
}) : undefined;
const teamVisualizations = createTeamVisualizations({
  db: teamsDb, bucket: process.env.LINGXI_DATASET_PAGES_BUCKET ? getStorage(app).bucket(process.env.LINGXI_DATASET_PAGES_BUCKET) : undefined,
  core: datasetGateway?.command, channels: process.env.LINGXI_TEAM_VISUALIZATION_CHANNELS,
});
export const pruneTeamVisualizations = onSchedule({ schedule: 'every 5 minutes', timeZone: 'Etc/UTC',
  region: 'us-central1', memory: '256MiB', timeoutSeconds: 240, maxInstances: 1,
  serviceAccount: pushServiceAccount }, async () => { await teamVisualizations?.sweep(); });
const renderOrigin = process.env.LINGXI_DATASET_RENDER_ORIGIN;
const useRenderSecret = datasetStaging || !!renderOrigin;
// Declared only where it is used: firebase-tools requires every declared secret to exist, and production has no render service.
const renderKey = useRenderSecret ? defineSecret('LINGXI_DATASET_RENDER_KEY') : undefined;
let renderDataset;
const teamsHandler = createTeamsHandler({ store: new TeamsStore(teamsDb), friends: friendsStore,
  datasets: datasetGateway?.datasets, datasetCommand: datasetGateway?.command, datasetRuns: datasetGateway?.run, datasetPages: datasetPages?.execute,
  visualizations: teamVisualizations,
  datasetRender: renderKey && renderOrigin && datasetPages ? (...args) => (renderDataset ??= createDatasetRender({
    origin: renderOrigin, secret: renderKey.value(), pages: datasetPages, db: teamsDb,
  }))(...args) : undefined,
  botData: botReportData,
  verifyToken: token => getAuth(app).verifyIdToken(token, true),
  createCustomToken: uid => getAuth(app).createCustomToken(uid),
  origins: browserOrigins });
// Reuses an existing service identity. Default-database IAM and token-signing
// permission require a deployment preflight; no resource is provisioned here.
export const teamsApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 60, invoker: 'public', serviceAccount: pushServiceAccount,
  ...(useRenderSecret ? { secrets: [renderKey] } : {}) }, async (req, res) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const url = new URL(req.url, 'https://teams.internal');
  const limit = teamProfileBodyLimit(url.pathname) ?? datasetBodyLimit(url.pathname)
    ?? (req.method === 'POST' && url.pathname === '/v1/teams/messages' ? attachmentWriteRequestBytes : undefined);
  if (limit && req.rawBody?.byteLength > limit) {
    res.status(413).json({ error: { code: 'REQUEST_TOO_LARGE' } });
    return;
  }
  const request = teamsHttpRequest(url, req.method, headers, req.rawBody);
  const output = await datasetBrowserHandler?.(request) ?? await teamsHandler(request);
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

// The source change receipts are committed with the conversation transaction by
// both SDK and HTTP writers. Eventarc and Cloud Tasks use the same ordered fold.
const enqueue = async (payload, id, delay = 0) => {
  const worker = payload.type === 'messageUnreadBackfill' ? 'inboxUnreadBackfill' : 'inboxWork';
  const opts = { scheduleDelaySeconds: delay, dispatchDeadlineSeconds: 540, ...(id ? { id } : {}) };
  try {
    await getFunctions(app).taskQueue(`locations/us-central1/functions/${worker}`).enqueue(payload, opts);
  } catch (e) {
    if (e.code !== 'functions/task-already-exists') throw e;
  }
};
const inbox = new InboxStore(teamsDb,Date.now,enqueue,cost=>info('inbox.fanout',cost),notificationsStartAt);
const delivery = new InboxDelivery({ db: teamsDb, pushStore, messaging: getMessaging(app), enqueue });
const heldReplies = new HeldReplyJobs({ db: teamsDb, enqueue, notificationsStartAt });
const replyRounds = new ReplyRoundJobs({ db: teamsDb, enqueue });
const jobs = new InboxJobs(inbox, delivery, enqueue, heldReplies, replyRounds);
const triggerOpts = {
  database: '(default)',
  region: 'us-central1',
  memory: '256MiB',
  maxInstances: 4,
  timeoutSeconds: 540,
  serviceAccount: pushServiceAccount,
  retry: true
};
const inboxWorkerOpts = {
  region: 'us-central1',
  memory: '512MiB',
  timeoutSeconds: 540,
  serviceAccount: pushServiceAccount,
  invoker: [pushServiceAccount],
  retryConfig: { maxAttempts: 20, minBackoffSeconds: 2, maxBackoffSeconds: 120 }
};
function recordInboxDispatch({ data, scheduledTime, retryCount, queueName }) {
  const eta = Number(scheduledTime);
  const scheduledAt = Number.isFinite(eta) && eta > 0 ? eta * 1000 : Date.parse(scheduledTime);
  if (Number.isFinite(scheduledAt))
    info('inbox.taskLag', { type: data.type, queue: queueName, lagMs: Math.max(0, Date.now() - scheduledAt), retryCount });
}
export const inboxWork = onTaskDispatched({ ...inboxWorkerOpts, rateLimits: { maxConcurrentDispatches: 16 } }, async req => {
  recordInboxDispatch(req);
  // Move already queued Messages pages across when the worker is updated.
  if (req.data.type === 'messageUnreadBackfill') return enqueue(req.data, req.id);
  if (req.data.type === 'invitationAuthoritySweep') return reconcileInvitationOfferPage(teamsDb, enqueue, req.data, Date.now());
  if (req.data.type === 'notificationSweep') {
    info('inbox.notificationSweep', await jobs.notificationSweep(req.data));
    return;
  }
  return jobs.run(req.data);
});
export const inboxUnreadBackfill = onTaskDispatched({ ...inboxWorkerOpts,
  rateLimits: { maxConcurrentDispatches: 2, maxDispatchesPerSecond: 2 }
}, req => {
  recordInboxDispatch(req);
  if (req.data.type === 'messageUnreadBackfill') return jobs.run(req.data);
});
const inboxHandler = createTeamsHandler({
  inbox: {
    execute: async (uid, p) => {
      if (p?.action === 'list' && !p.after) await jobs.bootstrap(uid);
      return inbox.execute(uid, p);
    }
  },
  verifyToken: token => getAuth(app).verifyIdToken(token, true),
  origins: browserOrigins
});
export const inboxApi = onRequest(
  {
    region: 'us-central1',
    memory: '256MiB',
    maxInstances: 4,
    timeoutSeconds: 60,
    invoker: 'public',
    serviceAccount: pushServiceAccount
  },
  async (req, res) => {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers))
      if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    const response = await inboxHandler(
      teamsHttpRequest(new URL(req.url, 'https://inbox.internal'), req.method, headers, req.rawBody)
    );
    response.headers.forEach((value, key) => res.set(key, value));
    res.status(response.status).send(Buffer.from(await response.arrayBuffer()));
  }
);
const refOf = (kind, { sourceId, conversationId }) => ({
  kind,
  sourceId,
  conversationId
});
export const onDatasetTaskDelivery = onDocumentCreated(
  { ...triggerOpts, document: 'datasetV2Deliveries/{deliveryId}', retry: true },
  event => deliverDatasetTaskOutput(teamsDb, event.params.deliveryId));

// Both SDK rules and server writers advance the conversation ledger with each message commit.
const conversationTrigger = (collection, kind) =>
  onDocumentWritten({ ...triggerOpts, document: collection + '/{sourceId}/conversations/{conversationId}' }, e => {
    return jobs.conversation(refOf(kind, e.params), e.data.before.data(), e.data.after.data(), e.data.after.updateTime);
  });
export const onInboxTeamConversation = conversationTrigger('teams', 'team');
export const onInboxServiceConversation = conversationTrigger('services', 'service');
const readTrigger = (collection, kind) =>
  onDocumentWritten(
    { ...triggerOpts, document: collection + '/{sourceId}/conversations/{conversationId}/reads/{uid}' },
    async e => {
      const ref = refOf(kind, e.params),
        uid = e.params.uid;
      if (await inbox.fold(uid, ref)) await jobs.wake(ref);

    }
  );
export const onInboxTeamRead = readTrigger('teams', 'team');
export const onInboxServiceRead = readTrigger('services', 'service');
const membershipTrigger = (collection, kind) =>
  onDocumentWritten({ ...triggerOpts, document: collection + '/{sourceId}/members/{uid}' }, async e => {
    const { uid, sourceId } = e.params;
    const before = e.data.before.data(), after = e.data.after.data();
    const generationChanged = before?.generation !== after?.generation;
    const work = [];
    if (kind === 'team' && hasTeamDuty(before, 'manageInvites') && (!hasTeamDuty(after, 'manageInvites') || generationChanged))
      work.push(enqueueInvitationSweep(enqueue, { teamId: sourceId, senderUid: uid, eventId: e.id }));
    if (generationChanged) {
      work.push(enqueue({type:'reconcile',uid,kind,sourceId}));
      if (e.data.after.exists) work.push(enqueue({type:'scanConversations',uid,kind,sourceId}));
    }
    await Promise.all(work);
  });
export const onInboxTeamMember = membershipTrigger('teams', 'team');
export const onInboxServiceMember = membershipTrigger('services', 'service');
export const onTeamMembershipCleanup = onDocumentWritten(
  { ...triggerOpts, document: 'teams/{teamId}/membershipCleanups/{uid}' },
  event => {
    const job = event.data.after.data();
    if (job) return cleanTeamMembershipPage(teamsDb, event.params.teamId, event.params.uid, job.generation, job.page);
  });
export const sweepTeamMembershipCleanups = onSchedule({
  schedule: 'every 5 minutes', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '256MiB', timeoutSeconds: 60, maxInstances: 1, serviceAccount: pushServiceAccount, retryCount: 3,
}, async () => {
  const result = await reconcileTeamMembershipCleanups(teamsDb);
  if (result.attempted) info('teams.membershipCleanup', result);
});
const taskTrigger = (collection, kind) =>
  onDocumentWritten({ ...triggerOpts, document: collection + '/{sourceId}/tasks/{taskId}' }, async e => {
    const task = e.data.after.data() ?? e.data.before.data();
    if (!task?.requester || !task.conversationId) return;
    const ref = {
      kind,
      sourceId: e.params.sourceId,
      conversationId: task.conversationId,
      generation: task.requester.generation
    };
    const work = [jobs.run({ type: 'task', uid: task.requester.uid, ref, taskId: e.params.taskId })];
    const before = e.data.before.data(), after = e.data.after.data();
    if (kind === 'team' && (becameHeld(before, after) ||
        (before?.state === 'awaiting_approval' && after?.state !== 'awaiting_approval')))
      work.push(heldReplies.held(e.params.sourceId, e.params.taskId, after?.heldAt ? after : before));
    // A task that opens a reply round, and one that wins it: the round's two timers (`reply-round-jobs.mjs`). Only a Team has rounds.
    if (kind === 'team' && becameCandidate(e.data.before.data(), e.data.after.data())) work.push(replyRounds.candidate(e.params.sourceId, e.params.taskId));
    if (kind === 'team' && becameWinner(e.data.before.data(), e.data.after.data())) work.push(replyRounds.winner(e.params.sourceId, e.params.taskId));
    const results = await Promise.allSettled(work), failure = results.find(r => r.status === 'rejected');
    if (failure) throw failure.reason;
  });
export const onInboxTeamTask = taskTrigger('teams', 'team');
export const onInboxServiceTask = taskTrigger('services', 'service');
const botNotificationPolicyTrigger = (collection, kind) =>
  onDocumentWritten({ ...triggerOpts, document: collection + '/{sourceId}/sharedBots/{botId}' }, e => {
    const before = e.data.before.data()?.identity, after = e.data.after.data()?.identity;
    if (!before || (before.revision === after?.revision && before.state === after?.state)) return;
    return enqueue({ type: 'botNotificationPolicy', kind, eventId: e.id, ...e.params },
      digest('botNotificationPolicy', e.id));
  });
export const onInboxTeamBotPolicy = botNotificationPolicyTrigger('teams', 'team');
export const onInboxServiceBotPolicy = botNotificationPolicyTrigger('services', 'service');
export const onInboxNotice = onDocumentCreated({ ...triggerOpts, document: 'users/{uid}/inboxNotices/{id}' }, e =>
  delivery.onNotice(e.params.uid, e.params.id)
);
export const onNotificationOfferRemoved = onDocumentWritten({
  ...triggerOpts, document: 'users/{uid}/teamOffers/{offerId}'
}, async e => {
  const previous = e.data.before.data(), current = e.data.after.data();
  if (!previous?.version || current?.version === previous.version) return;
  return retireRemovedInvitation(teamsDb, e.params.uid, e.params.offerId, previous.version, Date.now());
});
export const pruneNotifications = onSchedule({
  schedule: 'every 5 minutes', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '256MiB', timeoutSeconds: 60, maxInstances: 1, serviceAccount: pushServiceAccount, retryCount: 3
}, async e => {
  const cutoff = Date.parse(e.scheduleTime);
  await Promise.all(['history', 'pending'].map(sweep => jobs.queueNotificationSweep(sweep, cutoff)));
});
export const onInboxReadBatch = onDocumentCreated({...triggerOpts,document:'users/{uid}/inboxReadBatches/{id}'},
  e=>enqueue({type:'readBatch',uid:e.params.uid,id:e.params.id}));
export const onInboxBootstrap = onDocumentCreated(
  { ...triggerOpts, document: 'users/{uid}/inboxJobs/{jobId}' },
  e => {
    const { uid, jobId } = e.params;
    if (jobId === messageUnreadJobID) return enqueue({ type: 'messageUnreadBackfill', uid });
    if (['bootstrap', inboxBootstrapID].includes(jobId)) return enqueue({ type: 'bootstrap', uid, jobId });
  }
);
export const onInboxSourceBinding = onDocumentWritten(
  { ...triggerOpts, document: 'users/{uid}/inboxSources/{sourceId}' },
  e => {
    const before = e.data.before.data(), after = e.data.after.data();
    if (!after?.enabled && (before?.enabled !== false || !after))
      return enqueue({ type: 'reconcile', uid: e.params.uid, kind: 'assistant', sourceId: e.params.sourceId },
        digest('assistantSourceReconcile', e.id));
  }
);
export const onInboxAssistantConsent = onDocumentWritten({
  ...triggerOpts, document: 'users/{uid}/inboxSources/{sourceId}/checkpoints/{conversationId}'
}, e => {
  const before = e.data.before.data(), after = e.data.after.data();
  const revision = after?.notificationPruneConsentRevision;
  if (revision === undefined || (before?.generation === after.generation &&
      before?.notificationPruneConsentRevision === revision)) return;
  return inbox.pruneAssistantConsent(e.params.uid, {
    ...refOf('assistant', e.params), generation: after.generation
  }, revision);
});
const scopePolicyTrigger = (collection, kind) =>
  onDocumentUpdated(
    {
      ...triggerOpts,
      document: collection + '/{sourceId}'
    },
    async e => {
      const before = e.data.before.data(),
        after = e.data.after.data();
      if (before.state === after.state && JSON.stringify(before.audience) === JSON.stringify(after.audience)) return;
      const sourceId = e.params.sourceId;
      const work = [enqueue({type:'scanMembers',kind,sourceId})];
      if (kind === 'team' && before.state === 'active' && after.state !== 'active' && before.kind !== 'pair')
        work.push(enqueueInvitationSweep(enqueue, { teamId: sourceId, eventId: e.id }));
      await Promise.all(work);
    }
  );
export const onInboxServicePolicy = scopePolicyTrigger('services', 'service');
export const onInboxTeamPolicy = scopePolicyTrigger('teams', 'team');

// Friend list summaries: a pair team's chat pointer and the owner's read mark are copied onto the friend cards, so clients
// need no per-friend listener. The document paths name the pair chat itself, so ordinary Team conversations never invoke
// these; the handlers still check the team (docs/FRIENDS.md). Idempotent, monotonic updates allow event retry.
const friendChat = `teams/{teamId}/conversations/${PAIR_CONVERSATION_ID}`;
const friendTrigger = { retry: true, database: '(default)', region: 'us-central1', memory: '256MiB', maxInstances: 2, serviceAccount: pushServiceAccount };
export const onFriendChatUpdated = onDocumentUpdated({ document: friendChat, ...friendTrigger },
  event => mirrorFriendChat({ db: getFirestore(app), teamId: event.params.teamId, conversationId: PAIR_CONVERSATION_ID, after: event.data?.after.data() }));
export const onFriendChatRead = onDocumentWritten({ document: `${friendChat}/reads/{uid}`, ...friendTrigger },
  event => mirrorFriendRead({ db: getFirestore(app), teamId: event.params.teamId, conversationId: PAIR_CONVERSATION_ID, uid: event.params.uid, after: event.data?.after.data() }));

const marketServiceVerifier = new OAuth2Client();
const eligibilityHandler = createTeamMarketEligibilityHandler({ store: new TeamMarketEligibilityStore(getFirestore(app)),
  verifyServiceToken: async (token, audience) => (await marketServiceVerifier.verifyIdToken({ idToken: token, audience })).getPayload(),
  config: () => ({ serviceEmail: process.env.TEAMS_MARKET_SERVICE_EMAIL, serviceSubject: process.env.TEAMS_MARKET_SERVICE_SUBJECT,
    serviceAudience: process.env.TEAMS_MARKET_ELIGIBILITY_AUDIENCE, projectId: app.options.projectId ?? process.env.GCLOUD_PROJECT,
    tenantId: process.env.TEAMS_AUTH_TENANT_ID || null }) });
// IAM and exact OIDC claims both apply. Production allowlist configuration is
// required; an absent configuration stays closed instead of trusting a viewer.
export const marketTeamEligibility = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 30, invoker: 'private', serviceAccount: pushServiceAccount }, async (req, res) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const output = await eligibilityHandler(new Request(new URL(req.url, 'https://teams.internal'), { method: req.method, headers,
    ...(!['GET', 'HEAD'].includes(req.method) ? { body: req.rawBody } : {}) }));
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

// Model-provider key vault and proxy. Keys are sealed under the `provider-vault-key` keyring (Secret Manager) and the
// function runs as its own identity, which alone may read that secret. The Web calls the function URL directly
// (Hosting rewrites cap at 60 s and may buffer a stream); `/v1/llm` on Hosting serves the rest.
const vaultKey = defineSecret('provider-vault-key');
let vaultKeyring;
const vault = new VaultStore(teamsDb, () => (vaultKeyring ??= parseKeyring(vaultKey.value())));
const llmUsage = new LlmUsageStore(teamsDb);
const llmChat = createChat({ vault, transport: upstreamTransport() });
const datasetTurn = datasetGateway && process.env.LINGXI_DATASET_WEB_AGENT === '1' ? createDatasetAgentTurn({
  turns: firestoreDatasetTurns(teamsDb),
  model: llmChat.start,
  data: (uid, token, body, signal) => datasetGateway.datasets(teamsDb, { uid }, token, body, signal),
}) : undefined;
const llmHandler = createLlmHandler({
  vault, chat: llmChat.chat, test: llmChat.test, datasetTurn, usage: llmUsage,
  verifyToken: token => getAuth(app).verifyIdToken(token, true),
  origins: browserOrigins,
  observe: entry => info('llm.request', entry),
});
export const llmApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 4, memory: '256MiB', timeoutSeconds: 300,
  invoker: 'public', serviceAccount: `llm-proxy@${firebaseProject}.iam.gserviceaccount.com`, secrets: [vaultKey] },
(req, res) => serveStreaming(llmHandler, req, res, 'https://llm.internal'));
