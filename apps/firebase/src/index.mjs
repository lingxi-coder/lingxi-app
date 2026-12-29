import { hasTeamDuty } from './team-duties.mjs';
import { readFile } from 'node:fs/promises';
import { telemetryDocument, telemetryHandler, telemetryQuota } from './telemetry.mjs';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getFunctions } from 'firebase-admin/functions';
import { getMessaging } from 'firebase-admin/messaging';
import { setGlobalOptions } from 'firebase-functions/v2';
import { onRequest } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentUpdated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onTaskDispatched } from 'firebase-functions/v2/tasks';
import { info, warn } from 'firebase-functions/logger';
import { digest } from './inbox-keys.mjs';
import { createInboxEnqueue, inboxBootstrapTask, inboxTaskQueue } from './inbox-queue.mjs';
import { lazyRuntime } from './runtime-loader.mjs';
import { PAIR_CONVERSATION_ID, visualizationWatchPath } from './team-paths.mjs';
import { waitForWork } from './async-work.mjs';
import { inboxStageProject, inboxStageServiceAccount } from './inbox-stage-config.mjs';
import { notificationStartTime } from './notification-cutover.mjs';
import { mirrorFriendChat, mirrorFriendRead } from './friend-summary.mjs';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';

const app = initializeApp();
const productionProject = 'lingxi-5e4b2';
const firebaseProject = app.options.projectId ?? process.env.GCLOUD_PROJECT ?? productionProject;
const inboxStaging = firebaseProject === inboxStageProject;
if (inboxStaging) setGlobalOptions({ cpu: 'gcf_gen1', concurrency: 1 });
// Triggers, task workers and schedules take a fractional CPU, one event per instance. The region allows 20 vCPU in all, and
// every warm instance holds its CPU: at a full vCPU each, these idle instances alone filled it and new revisions could not start.
const background = { cpu: 'gcf_gen1', concurrency: 1 };
const datasetStaging = /^lingxi-dataset-v2-stg-[a-z0-9]+$/u.test(firebaseProject);
const browserOrigins = [
  ...(firebaseProject === productionProject ? ['https://lingxios.net'] : []),
  `https://${firebaseProject}.web.app`, `https://${firebaseProject}.firebaseapp.com`,
  'http://localhost:5173', 'http://127.0.0.1:5173',
];
let catalogHandler;
async function loadCatalog() {
  const [{ createHandler }, { CatalogStore }, seed] = await Promise.all([
    import('./catalog.mjs'), import('./store.mjs'), readFile(new URL('./seed.json', import.meta.url), 'utf8')
  ]);
  return createHandler(new CatalogStore(getFirestore(app, 'model-catalog'), JSON.parse(seed)),
    token => getAuth(app).verifyIdToken(token, true),
    ['https://lingxios.net', 'https://lingxi-5e4b2.web.app', 'https://lingxi-5e4b2.firebaseapp.com', 'http://localhost:5173', 'http://127.0.0.1:5173']);
}

export const catalogApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '512MiB', timeoutSeconds: 60, invoker: 'public', serviceAccount: 'catalog-api@lingxi-5e4b2.iam.gserviceaccount.com' }, async (req, res) => {
  const url = new URL(req.url, 'https://catalog.internal');
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const input = new Request(url, { method: req.method, headers, ...(!['GET', 'HEAD'].includes(req.method) ? { body: req.rawBody } : {}) });
  const handle = await (catalogHandler ??= loadCatalog());
  const output = await handle(input);
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

const marketProxySecret = inboxStaging ? undefined : defineSecret('market-proxy-secret');
let marketHandler;
export const marketGateway = marketProxySecret && onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, concurrency: 4, memory: '512MiB', timeoutSeconds: 60, invoker: 'public', serviceAccount: 'market-api@lingxi-5e4b2.iam.gserviceaccount.com', secrets: [marketProxySecret] }, async (req, res) => {
  const handle = await (marketHandler ??= import('./market-gateway.mjs').then(({ createMarketGateway }) =>
    createMarketGateway({ origin: 'https://market-api-55470483519.us-central1.run.app', secret: () => marketProxySecret.value() })));
  return handle(req, res);
});

const verifyToken = token => getAuth(app).verifyIdToken(token, true);
const teamsDb = getFirestore(app);
const publicAppOrigins = firebaseProject === productionProject ? browserOrigins.filter(url => url.startsWith('https://')) : browserOrigins;
const deletionServiceAccount = 'account-deletion@' + firebaseProject + '.iam.gserviceaccount.com';
const loadAccounts = lazyRuntime(async () => {
  const [{ getDatabase }, { createAccountsHandler, sweepDeletions }] = await Promise.all([
    import('firebase-admin/database'), import('./account-deletion.mjs'),
  ]);
  const deps = { db: teamsDb, auth: getAuth(app), remote: { ref: () => getDatabase(app).ref() } };
  return {
    serve: createAccountsHandler({ ...deps,
      origins: publicAppOrigins }),
    sweep: async () => {
      const { cleanupAccount } = await import('./account-cleanup.mjs');
      return sweepDeletions({ ...deps, cleanup: uid => cleanupAccount(teamsDb, getFirestore(app, 'push-notifications'), uid) });
    },
  };
});
export const accountsApi = inboxStaging ? undefined : onRequest({
  region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 60, invoker: 'public', serviceAccount: deletionServiceAccount,
}, async (req, res) => (await loadAccounts()).serve(req, res));
export const processAccountDeletions = inboxStaging ? undefined : onSchedule({
  ...background, schedule: 'every 5 minutes', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '512MiB', timeoutSeconds: 540, maxInstances: 1, serviceAccount: deletionServiceAccount,
}, async () => (await loadAccounts()).sweep());

const notificationsStartAt = notificationStartTime(process.env.NOTIFICATIONS_START_AT);
const enqueue = createInboxEnqueue(app);
const loadPushStore = lazyRuntime(async () => {
  const { PushStore } = await import('./push.mjs');
  return new PushStore(getFirestore(app, 'push-notifications'));
});
const loadPushHandler = lazyRuntime(async () => {
  const { createPushHandler } = await import('./push.mjs');
  return createPushHandler({ store: await loadPushStore(), messaging: getMessaging(app), verifyToken,
    origins: [...(firebaseProject === productionProject ? ['https://lingxios.net'] : []), `https://${firebaseProject}.web.app`] });
});
const pushServiceAccount = inboxStaging ? inboxStageServiceAccount : 'push-api@' + firebaseProject + '.iam.gserviceaccount.com';

const loadSafetyReports = lazyRuntime(async () => {
  const { createSafetyHandler } = await import('./safety-reports.mjs');
  return createSafetyHandler({ db: teamsDb, verifyToken, origins: publicAppOrigins });
});
export const safetyApi = inboxStaging ? undefined : onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 30, invoker: 'public', serviceAccount: 'safety-api@' + firebaseProject + '.iam.gserviceaccount.com' },
  async (req, res) => (await loadSafetyReports())(req, res));

export const pushApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 60, invoker: 'public', serviceAccount: pushServiceAccount }, async (req, res) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const input = new Request(new URL(req.url, 'https://push.internal'), { method: req.method, headers,
    ...(!['GET', 'HEAD'].includes(req.method) ? { body: req.rawBody } : {}) });
  const output = await (await loadPushHandler())(input);
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

const loadFriends = lazyRuntime(async () => {
  const [{ FriendsStore, friendNotifier }, pushStore] = await Promise.all([import('./friends.mjs'), loadPushStore()]);
  return new FriendsStore(teamsDb, Date.now, { auth: getAuth(app), notificationsStartAt,
    notify: friendNotifier({ db: teamsDb, pushStore, messaging: getMessaging(app) }) });
});

export const prunePushRegistrations = onSchedule({ ...background, schedule: 'every 24 hours', timeZone: 'Etc/UTC',
  region: 'us-central1', memory: '256MiB', timeoutSeconds: 540, maxInstances: 1,
  serviceAccount: pushServiceAccount, retryCount: 3 }, async event => {
  const [pushStore, friendsStore] = await Promise.all([loadPushStore(), loadFriends()]);
  await waitForWork([pushStore.prune(), friendsStore.prune(enqueue, Date.parse(event.scheduleTime))]);
});

export const pruneTeamUploads = onSchedule({ ...background, schedule: 'every 5 minutes', timeZone: 'Etc/UTC',
  region: 'us-central1', memory: '256MiB', timeoutSeconds: 540, maxInstances: 1,
  serviceAccount: pushServiceAccount, retryCount: 3 }, async () => {
  const { sweepUploads } = await import('./team-attachments.mjs');
  await sweepUploads(teamsDb);
});

const renderOrigin = process.env.LINGXI_DATASET_RENDER_ORIGIN;
const useRenderSecret = datasetStaging || !!renderOrigin;
// Declared only where it is used: firebase-tools requires every declared secret to exist, and production has no render service.
const renderKey = useRenderSecret ? defineSecret('LINGXI_DATASET_RENDER_KEY') : undefined;
const loadTeamDataset = lazyRuntime(async () => {
  const { createTeamDatasetRuntime } = await import('./team-dataset-runtime.mjs');
  return createTeamDatasetRuntime({ app, db: teamsDb, renderOrigin,
    renderSecret: renderKey && (() => renderKey.value()) });
});
export const pruneTeamVisualizations = onSchedule({ ...background, schedule: 'every 5 minutes', timeZone: 'Etc/UTC',
  region: 'us-central1', memory: '256MiB', timeoutSeconds: 240, maxInstances: 1,
  serviceAccount: pushServiceAccount }, async event => {
  const cutoff = Date.parse(event.scheduleTime);
  await (await loadTeamDataset()).visualizations?.sweep(cutoff, () =>
    enqueue({ type: 'visualizationSweep', cutoff }, digest('visualizationSweep', cutoff), 2));
});
// Reuses an existing service identity. Default-database IAM and token-signing
// permission require a deployment preflight; no resource is provisioned here.
const loadTeamsHttp = lazyRuntime(async () => {
  const { createTeamsHttp } = await import('./teams-http-runtime.mjs');
  return createTeamsHttp({ db: teamsDb, verifyToken, createCustomToken: uid => getAuth(app).createCustomToken(uid),
    origins: browserOrigins, loadFriends, loadTeamDataset });
});
const serveTeams = async (req, res) => (await loadTeamsHttp())(req, res);
// Keep presence bursts out of the team command pool and skip dataset startup.
const loadPresenceHttp = lazyRuntime(async () => {
  const { createPresenceHttp } = await import('./teams-http-runtime.mjs');
  return createPresenceHttp({ db: teamsDb, verifyToken, origins: browserOrigins });
});
export const teamsPresenceApi = onRequest({
  region: 'us-central1', minInstances: 0, maxInstances: 4, cpu: 1, concurrency: 80,
  memory: '512MiB', timeoutSeconds: 30, invoker: inboxStaging ? [pushServiceAccount] : 'public', serviceAccount: pushServiceAccount,
}, async (req, res) => (await loadPresenceHttp())(req, res));
export const teamsApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 60, invoker: 'public', serviceAccount: pushServiceAccount,
  ...(useRenderSecret ? { secrets: [renderKey] } : {}) }, serveTeams);
// Waiting visualization checks (Hosting routes /v1/teams/visualization-watch here). Each visible live
// binding holds one request open, mostly idle, so one instance serves many at once and they never
// take teamsApi's instances. More than one request per instance needs a full vCPU.
export const teamsWatchApi = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, cpu: 1,
  memory: '512MiB', concurrency: 500, timeoutSeconds: 60, invoker: 'public', serviceAccount: pushServiceAccount,
  ...(useRenderSecret ? { secrets: [renderKey] } : {}) }, async (req, res) => {
  if (!['POST', 'OPTIONS'].includes(req.method) || new URL(req.url, 'https://teams.internal').pathname !== visualizationWatchPath) {
    res.status(404).json({ error: { code: 'NOT_FOUND' } });
    return;
  }
  await serveTeams(req, res);
});

// The source change receipts are committed with the conversation transaction by
// both SDK and HTTP writers. Eventarc and Cloud Tasks use the same ordered fold.
const loadInbox = lazyRuntime(async () => {
  const [{ createInboxRuntime }, pushStore] = await Promise.all([import('./inbox-runtime.mjs'), loadPushStore()]);
  return createInboxRuntime({ db: teamsDb, pushStore, messaging: getMessaging(app), enqueue,
    notificationsStartAt, verifyToken, origins: browserOrigins });
});
const triggerOpts = {
  ...background,
  database: '(default)',
  region: 'us-central1',
  memory: '256MiB',
  maxInstances: 4,
  timeoutSeconds: 540,
  serviceAccount: pushServiceAccount,
  retry: true
};
// With one event per instance, maxInstances is a trigger's parallelism. Triggers that fire for every message, read mark and
// Bot task step get more room so a burst does not back up behind retries; the rest stay at 4.
const busyTriggerOpts = { ...triggerOpts, maxInstances: 12 };
const inboxWorkerOpts = {
  ...background,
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
export const inboxWork = onTaskDispatched({ ...inboxWorkerOpts, maxInstances: 16, rateLimits: { maxConcurrentDispatches: 16 } }, async req => {
  recordInboxDispatch(req);
  if (inboxTaskQueue(req.data.type) === 'inboxWork') return (await loadInbox()).jobs.run(req.data);
});
export const inboxMaintenance = onTaskDispatched({ ...inboxWorkerOpts, maxInstances: 4,
  rateLimits: { maxConcurrentDispatches: 4, maxDispatchesPerSecond: 4 }
}, async req => {
  recordInboxDispatch(req);
  if (req.data.type === 'visualizationSweep') return (await loadTeamDataset()).visualizations?.resumeSweep(req.data.cutoff);
  if (req.data.type === 'friendOfferExpiry') return (await loadFriends()).pruneOffers(enqueue, req.data.cutoff, req.data.pass);
  if (req.data.type === 'invitationAuthoritySweep') {
    const { reconcileInvitationOfferPage } = await import('./invitation-offers.mjs');
    return reconcileInvitationOfferPage(teamsDb, enqueue, req.data, Date.now());
  }
  const { jobs } = await loadInbox();
  if (req.data.type === 'notificationSweep') {
    info('inbox.notificationSweep', await jobs.notificationSweep(req.data));
  } else if (req.data.type === 'inboxRecovery') {
    const { recoverInboxWork } = await import('./inbox-recovery.mjs');
    const result = await recoverInboxWork(jobs, req.data);
    if (result.scanned) info('inbox.recovery', result);
  } else if (inboxTaskQueue(req.data.type) === 'inboxMaintenance') {
    await jobs.run(req.data);
  }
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
  async (req, res) => (await loadInbox()).serve(req, res)
);
const refOf = (kind, { sourceId, conversationId }) => ({
  kind,
  sourceId,
  conversationId
});
export const onDatasetTaskDelivery = onDocumentCreated(
  { ...triggerOpts, document: 'datasetV2Deliveries/{deliveryId}', retry: true },
  async event => (await import('./dataset-task-delivery.mjs')).deliverDatasetTaskOutput(teamsDb, event.params.deliveryId));

// Server message writers advance the conversation ledger with each message commit; clients cannot write messages.
const conversationTrigger = (collection, kind) =>
  onDocumentWritten({ ...busyTriggerOpts, document: collection + '/{sourceId}/conversations/{conversationId}' }, async e => {
    return (await loadInbox()).jobs.conversation(refOf(kind, e.params), e.data.before.data(), e.data.after.data(), e.data.after.updateTime, e.id);
  });
export const onInboxTeamConversation = conversationTrigger('teams', 'team');
export const onInboxServiceConversation = conversationTrigger('services', 'service');
const readTrigger = (collection, kind) =>
  onDocumentWritten(
    { ...busyTriggerOpts, document: collection + '/{sourceId}/conversations/{conversationId}/reads/{uid}' },
    async e => {
      const ref = refOf(kind, e.params),
        uid = e.params.uid;
      const { inbox, jobs } = await loadInbox();
      if (await inbox.foldRead(uid, ref, e.data.after.data())) await jobs.wake(ref);
    }
  );
export const onInboxTeamRead = readTrigger('teams', 'team');
export const onInboxServiceRead = readTrigger('services', 'service');
async function queueInvitationSweep(input) {
  const { enqueueInvitationSweep } = await import('./invitation-offers.mjs');
  return enqueueInvitationSweep(enqueue, input);
}
const membershipTrigger = (collection, kind) =>
  onDocumentWritten({ ...triggerOpts, document: collection + '/{sourceId}/members/{uid}' }, async e => {
    const { uid, sourceId } = e.params;
    const before = e.data.before.data(), after = e.data.after.data();
    const generationChanged = before?.generation !== after?.generation;
    const work = [];
    if (kind === 'team' && hasTeamDuty(before, 'manageInvites') && (!hasTeamDuty(after, 'manageInvites') || generationChanged))
      work.push(queueInvitationSweep({ teamId: sourceId, senderUid: uid, eventId: e.id }));
    if (generationChanged) {
      const eventId = e.id;
      work.push(enqueue({ type: 'reconcile', uid, kind, sourceId, eventId }, digest('reconcile', kind, sourceId, uid, eventId)));
      if (e.data.after.exists)
        work.push(enqueue({ type: 'scanConversations', uid, kind, sourceId, eventId }, digest('scanConversations', kind, sourceId, uid, eventId)));
    }
    await waitForWork(work);
  });
export const onInboxTeamMember = membershipTrigger('teams', 'team');
export const onInboxServiceMember = membershipTrigger('services', 'service');
export const onTeamMembershipCleanup = onDocumentWritten(
  { ...triggerOpts, document: 'teams/{teamId}/membershipCleanups/{uid}' },
  async event => {
    const { cleanTeamMembershipPage } = await import('./teams.mjs');
    const job = event.data.after.data();
    if (job) return cleanTeamMembershipPage(teamsDb, event.params.teamId, event.params.uid, job.generation, job.page);
  });
export const onHostedBotAudienceCleanup = onDocumentWritten(
  { ...triggerOpts, document: 'services/{serviceId}/maintenance/audience', retry: true },
  async event => {
    const { HostedBotServices } = await import('./hosted-bot-service.mjs');
    const page = event.data?.after.data();
    if (page) return new HostedBotServices(teamsDb).sweepPage(teamsDb.doc(`services/${event.params.serviceId}`), page);
  });
export const onPresenceRepair = onDocumentCreated(
  { ...triggerOpts, retry: true, document: 'presenceRepairs/{job}' },
  async event => event.data && (await import('./teams.mjs')).drainPresenceRepair(teamsDb, event.data.ref));
export const onPresenceMembershipChange = onDocumentWritten(
  { ...triggerOpts, document: 'users/{uid}/teams/{teamId}' },
  async event => {
    const change = event.data;
    if (!change || change.before.exists === change.after.exists) return;
    const { reconcilePresenceMembership } = await import('./teams.mjs');
    return reconcilePresenceMembership(teamsDb, event.params.uid, event.params.teamId, change.after.exists);
  });
// Keep delay out of the four single-concurrency event handlers. The
// immutable creation time also fences a redelivered task after path reuse.
export const botHostDelivery = onTaskDispatched({
  ...inboxWorkerOpts, maxInstances: 4, rateLimits: { maxConcurrentDispatches: 4 },
}, async ({ data }) => {
  const { key, seconds, nanos } = data;
  if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(seconds) || !Number.isSafeInteger(nanos))
    throw new Error('INVALID_HOST_DELIVERY');
  const { flushHostFollowups } = await import('./shared-bots.mjs');
  await flushHostFollowups(teamsDb, teamsDb.collection('botHostFollowups').doc(key), new Timestamp(seconds, nanos));
});

export const onBotHostFollowup = onDocumentCreated(
  { ...triggerOpts, document: 'botHostFollowups/{key}' },
  async event => {
    const after = event.data;
    if (!after) return;
    const { paths, wide, expected } = after.data();
    const created = after.createTime;
    const { flushHostFollowups, hostFollowupDelay } = await import('./shared-bots.mjs');
    const at = created.toMillis() + hostFollowupDelay(paths.length, wide, expected);
    if (at <= Date.now()) return flushHostFollowups(teamsDb, after.ref, created);
    const data = { key: after.id, seconds: created.seconds, nanos: created.nanoseconds };
    const queue = getFunctions(app).taskQueue('locations/us-central1/functions/botHostDelivery');
    try {
      await queue.enqueue(data, { id: digest('hostDelivery', data.key, String(data.seconds), String(data.nanos)),
        scheduleTime: new Date(at), dispatchDeadlineSeconds: 540 });
    } catch (error) {
      if (error.code !== 'functions/task-already-exists') throw error;
    }
  });

export const onBotHostGroupReady = onDocumentUpdated(
  { ...triggerOpts, document: 'botHostFollowups/{key}' },
  async event => {
    const change = event.data;
    const { followupComplete, flushHostFollowups } = await import('./shared-bots.mjs');
    if (!change || !followupComplete(change.after.data()) || followupComplete(change.before.data())) return;
    await flushHostFollowups(teamsDb, change.after.ref, change.after.createTime);
  });
export const onBotHostChange = onDocumentWritten(
  { ...triggerOpts, document: 'botHostEvents/{key}' },
  async event => {
    const change = event.data?.after.data();
    // Collapse a burst before any fan-out. The transaction checks the
    // latest revision again and only the final state needs delivery.
    if (!change || change.delivered) return;
    const [{ notifyBotHostChange }] = await Promise.all([
      import('./shared-bots.mjs'), new Promise(resolve => setTimeout(resolve, 750))
    ]);
    return notifyBotHostChange(teamsDb, event.params.key, change);
  });
export const sweepTeamPresence = onSchedule({
  ...background, schedule: '* * * * *', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '256MiB', timeoutSeconds: 60, maxInstances: 1, serviceAccount: pushServiceAccount, retryCount: 1,
}, async () => {
  const { sweepMemberPresence } = await import('./teams.mjs');
  await sweepMemberPresence(teamsDb, Date.now(), {
    report(metrics) {
      const { expiry, cleanup } = metrics;
      if (expiry.capped || cleanup.capped || expiry.oldestLagMs > 60000 ||
          expiry.probeFailed || cleanup.probeFailed || expiry.failedShards.length || cleanup.failedShards.length) {
        warn('teams.presenceBacklog', metrics);
      } else if (expiry.processed || cleanup.processed) info('teams.presenceExpiry', metrics);
    }
  });
});
export const sweepTeamMembershipCleanups = onSchedule({
  ...background, schedule: 'every 5 minutes', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '256MiB', timeoutSeconds: 60, maxInstances: 1, serviceAccount: pushServiceAccount, retryCount: 3,
}, async () => {
  const { reconcileTeamMembershipCleanups } = await import('./teams.mjs');
  const result = await reconcileTeamMembershipCleanups(teamsDb);
  if (result.attempted) info('teams.membershipCleanup', result);
});
const taskTrigger = (collection, kind) =>
  onDocumentWritten({ ...busyTriggerOpts, document: collection + '/{sourceId}/tasks/{taskId}' },
    async e => (await loadInbox()).taskChanged(kind, e));
export const onInboxTeamTask = taskTrigger('teams', 'team');
export const onInboxServiceTask = taskTrigger('services', 'service');
const botNotificationPolicyTrigger = (collection, kind) =>
  onDocumentWritten({ ...triggerOpts, document: collection + '/{sourceId}/sharedBots/{botId}' }, async e => {
    const before = e.data.before.data()?.identity, after = e.data.after.data()?.identity;
    if (!before || (before.revision === after?.revision && before.state === after?.state)) return;
    const queued = enqueue({ type: 'botNotificationPolicy', kind, eventId: e.id, ...e.params },
      digest('botNotificationPolicy', e.id));
    if (kind !== 'team' || !before.usePolicy
        || (after?.state === 'published' && after.maintainer.uid === before.maintainer.uid
          && after.maintainer.generation === before.maintainer.generation
          && JSON.stringify(before.usePolicy) === JSON.stringify(after.usePolicy))) return queued;
    return Promise.all([queued, import('./shared-bots.mjs').then(({ prunePrivateBotSignals }) =>
      prunePrivateBotSignals(teamsDb.doc('teams/' + e.params.sourceId), { ...before, sharedBotId: e.params.botId }, after))]);
  });
export const onInboxTeamBotPolicy = botNotificationPolicyTrigger('teams', 'team');
export const onInboxServiceBotPolicy = botNotificationPolicyTrigger('services', 'service');
export const onInboxNotice = onDocumentCreated({ ...busyTriggerOpts, document: 'users/{uid}/inboxNotices/{id}' }, async e =>
  (await loadInbox()).delivery.onNotice(e.params.uid, e.params.id)
);
export const onNotificationOfferRemoved = onDocumentWritten({
  ...triggerOpts, document: 'users/{uid}/teamOffers/{offerId}'
}, async e => {
  const previous = e.data.before.data(), current = e.data.after.data();
  if (!previous?.version || current?.version === previous.version) return;
  const { retireRemovedInvitation } = await import('./invitation-offers.mjs');
  return retireRemovedInvitation(teamsDb, e.params.uid, e.params.offerId, previous.version, Date.now());
});
export const pruneNotifications = onSchedule({
  ...background, schedule: 'every 5 minutes', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '256MiB', timeoutSeconds: 60, maxInstances: 1, serviceAccount: pushServiceAccount, retryCount: 3
}, async e => {
  const cutoff = Date.parse(e.scheduleTime);
  const { jobs } = await loadInbox();
  await waitForWork(['history', 'pending'].map(sweep => jobs.queueNotificationSweep(sweep, cutoff)));
});
export const sweepInboxWork = onSchedule({
  ...background, schedule: '* * * * *', timeZone: 'Etc/UTC', region: 'us-central1',
  memory: '256MiB', timeoutSeconds: 60, maxInstances: 1, serviceAccount: pushServiceAccount, retryCount: 3
}, async e => {
  const { scheduleInboxRecovery } = await import('./inbox-recovery.mjs');
  return scheduleInboxRecovery(enqueue, Date.parse(e.scheduleTime));
});

export const onInboxReadBatch = onDocumentCreated({ ...triggerOpts, document: 'users/{uid}/inboxReadBatches/{id}' },
  ({ params: { uid, id } }) => enqueue({ type: 'readBatch', uid, id }, digest('readBatch', uid, id)));
export const onInboxBootstrap = onDocumentCreated(
  { ...triggerOpts, document: 'users/{uid}/inboxJobs/{jobId}' },
  e => {
    const { uid, jobId } = e.params;
    const payload = inboxBootstrapTask(uid, jobId);
    if (payload) return enqueue(payload, digest('inboxBootstrap', e.id));
  }
);
export const onInboxSourceBinding = onDocumentWritten(
  { ...triggerOpts, document: 'users/{uid}/inboxSources/{sourceId}' },
  e => {
    const before = e.data.before.data(), after = e.data.after.data();
    if (!after?.enabled && (before?.enabled !== false || !after))
      return enqueue({ type: 'reconcile', uid: e.params.uid, kind: 'assistant', sourceId: e.params.sourceId, eventId: e.id },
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
  const ref = {
    ...refOf('assistant', e.params), generation: after.generation
  };
  return enqueue({ type: 'assistantConsentPrune', uid: e.params.uid, ref, revision, eventId: e.id },
    digest('assistantConsentPrune', e.id));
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
      const eventId = e.id;
      const work = [enqueue({ type: 'scanMembers', kind, sourceId, eventId }, digest('scanMembers', kind, sourceId, eventId))];
      if (kind === 'team' && before.state === 'active' && after.state !== 'active' && before.kind !== 'pair')
        work.push(queueInvitationSweep({ teamId: sourceId, eventId: e.id }));
      await waitForWork(work);
    }
  );
export const onInboxServicePolicy = scopePolicyTrigger('services', 'service');
export const onInboxTeamPolicy = scopePolicyTrigger('teams', 'team');

// Friend list summaries: a pair team's chat pointer and the owner's read mark are copied onto the friend cards, so clients
// need no per-friend listener. The document paths name the pair chat itself, so ordinary Team conversations never invoke
// these; the handlers still check the team (docs/FRIENDS.md). Idempotent, monotonic updates allow event retry.
const friendChat = `teams/{teamId}/conversations/${PAIR_CONVERSATION_ID}`;
const friendTrigger = { ...background, retry: true, database: '(default)', region: 'us-central1', memory: '256MiB', maxInstances: 6, serviceAccount: pushServiceAccount };
export const onFriendChatUpdated = onDocumentUpdated({ document: friendChat, ...friendTrigger },
  event => mirrorFriendChat({ db: getFirestore(app), teamId: event.params.teamId, conversationId: PAIR_CONVERSATION_ID, after: event.data?.after.data() }));
export const onFriendChatRead = onDocumentWritten({ document: `${friendChat}/reads/{uid}`, ...friendTrigger },
  event => mirrorFriendRead({ db: getFirestore(app), teamId: event.params.teamId, conversationId: PAIR_CONVERSATION_ID, uid: event.params.uid, after: event.data?.after.data() }));

let eligibilityHandler;
async function loadMarketEligibility() {
  const [{ OAuth2Client }, { createTeamMarketEligibilityHandler, TeamMarketEligibilityStore }] = await Promise.all([
    import('google-auth-library'), import('./team-market-eligibility.mjs')
  ]);
  const verifier = new OAuth2Client();
  return createTeamMarketEligibilityHandler({ store: new TeamMarketEligibilityStore(teamsDb),
    verifyServiceToken: async (token, audience) => (await verifier.verifyIdToken({ idToken: token, audience })).getPayload(),
    config: () => ({ serviceEmail: process.env.TEAMS_MARKET_SERVICE_EMAIL, serviceSubject: process.env.TEAMS_MARKET_SERVICE_SUBJECT,
      serviceAudience: process.env.TEAMS_MARKET_ELIGIBILITY_AUDIENCE, projectId: app.options.projectId ?? process.env.GCLOUD_PROJECT,
      tenantId: process.env.TEAMS_AUTH_TENANT_ID || null }) });
}
// IAM and exact OIDC claims both apply. Production allowlist configuration is
// required; an absent configuration stays closed instead of trusting a viewer.
export const marketTeamEligibility = onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 30, invoker: 'private', serviceAccount: pushServiceAccount }, async (req, res) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  const handle = await (eligibilityHandler ??= loadMarketEligibility());
  const output = await handle(new Request(new URL(req.url, 'https://teams.internal'), { method: req.method, headers,
    ...(!['GET', 'HEAD'].includes(req.method) ? { body: req.rawBody } : {}) }));
  output.headers.forEach((value, key) => res.set(key, value));
  res.status(output.status).send(Buffer.from(await output.arrayBuffer()));
});

// Model-provider key vault and proxy. Keys are sealed under the `provider-vault-key` keyring (Secret Manager) and the
// function runs as its own identity, which alone may read that secret. The Web calls the function URL directly
// (Hosting rewrites cap at 60 s and may buffer a stream); `/v1/llm` on Hosting serves the rest.
function modelProxy() {
  const vaultKey = defineSecret('provider-vault-key');
  const loadHandler = lazyRuntime(async () => {
    const [{ createModelProxyHandler }, dataset] = await Promise.all([import('./llm-runtime.mjs'),
      process.env.LINGXI_DATASET_WEB_AGENT !== '0' && process.env.LINGXI_DATASET_ORIGIN ? loadTeamDataset() : undefined]);
    return createModelProxyHandler({ db: teamsDb, vaultKey, verifyToken, origins: browserOrigins, datasetGateway: dataset?.gateway });
  });
  return onRequest({ region: 'us-central1', minInstances: 0, maxInstances: 4, memory: '256MiB', timeoutSeconds: 300,
    invoker: 'public', serviceAccount: `llm-proxy@${firebaseProject}.iam.gserviceaccount.com`, secrets: [vaultKey] },
  async (req, res) => (await loadHandler())(req, res));
}
export const llmApi = inboxStaging ? undefined : modelProxy();

export const telemetryApi = inboxStaging ? undefined : onRequest({
  region: 'us-central1', minInstances: 0, maxInstances: 2, memory: '256MiB',
  timeoutSeconds: 15, invoker: 'public', serviceAccount: pushServiceAccount,
}, telemetryHandler(
  token => getAuth(app).verifyIdToken(token, true),
  (id, events) => teamsDb.collection('telemetryBatches').doc(id).create(telemetryDocument(events)),
  telemetryQuota(teamsDb),
));
