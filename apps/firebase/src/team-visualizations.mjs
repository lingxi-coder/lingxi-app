import { sweepDatasetPages } from './dataset-page-storage.mjs';
import { waitForWork } from './async-work.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { DATA_PROTOCOL_VERSION } from './dataset-resource.mjs';
import { TeamMessagesStore } from './team-messages.mjs';
import { SharedBotsStore } from './shared-bots.mjs';
import { sharedBotCommand } from './shared-bot-commands.mjs';
import { appActionRequests, createVisualizationActions } from './team-visualization-actions.mjs';
import { datasetCardPackage } from './team-visualization-dataset-card.mjs';
import { LingxiDataError } from './data-error.mjs';
import { createDatasetChangeWaiter, initialWatchCheckMs, runDatasetWatchCheck } from './team-visualization-watch.mjs';
import { activeChannelGeneration } from './team-duties.mjs';
import { reservationMs, rowRef, scheduleVisualizationCleanup, sweepVisualizations, trackVisualization, visualizationPart, visualizationQuota } from './team-visualization-storage.mjs';
import {
  botVisualizationEditEnabled, canonical, checkVisualizationChannel, checkVisualizationSize, completeUpload, confirmVisualizationBindings, dataRef, fail, hash, id, key,
  maxPackageMiB, maxPackageParts, messageId, mode, packageBytes, packagePartBytes, partSize, projection, sameAudience, scope, threadAccess,
  versionId, visualizationAudience, visualizationChannelReaders, visualizationChannelEnabled, visualizationLimit, visualizationPackage,
} from './team-visualization-contract.mjs';

const cardLocator = { message: messageId, version: versionId };
const locator = { ...scope, ...cardLocator };
const alias = { alias: id };
const stage = z.enum(['prepare', 'commit']);
const index = z.number().int().min(0).max(maxPackageParts - 1);
const bindings = z.array(z.discriminatedUnion('kind', [
  z.object({ ...alias, kind: z.literal('reuse'), reference: dataRef, grant: id, mode }).strict(),
  z.object({ ...alias, kind: z.literal('share'), dataset: id, via: id.optional(),
    mode, projection: projection.default({}), reference: dataRef.optional() }).strict(),
])).max(4).refine(items => new Set(items.map(item => item.alias)).size === items.length);
const a2aArtifact = z.object({ artifactId: id, name: z.string(),
  parts: z.tuple([z.object({ mediaType: z.literal('application/json'), data: z.object({
    version: z.literal(2), package: visualizationPackage, bindings: z.array(z.object({ alias: id, messageId: id, sourceAlias: id.optional() }).strict())
      .max(4).refine(items => new Set(items.map(item => item.alias)).size === items.length),
  }).strict() }).strict()]),
}).strict().refine(value => value.name === value.parts[0].data.package.title);
const request = z.discriminatedUnion('action', [
  ...appActionRequests,
  z.object({ action: z.literal('audience'), ...scope }).strict(),
  z.object({ action: z.literal('settings'), ...scope }).strict(),
  z.object({ action: z.literal('setLimit'), ...scope, limitMiB: z.number().int().min(1).max(maxPackageMiB),
    expectedRevision: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal('publish'), ...scope, stage, operation: id, audienceDigest: id,
    package: visualizationPackage, bindings: bindings.default([]) }).strict(),
  z.object({ action: z.literal('completeBot'), stage, completion: sharedBotCommand, artifact: a2aArtifact }).strict(),
  z.object({ action: z.literal('putPart'), ...locator, index,
    data: z.union([z.string().min(4).max(Math.ceil(packagePartBytes / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
      z.instanceof(Buffer).refine(bytes => bytes.length > 0 && bytes.length <= packagePartBytes)]) }).strict(),
  z.object({ action: z.literal('readPart'), ...locator, index }).strict(),
  z.object({ action: z.literal('open'), ...locator }).strict(),
  z.object({ action: z.literal('checkBatch'), ...scope, cards: z.array(z.object(cardLocator).strict()).min(1).max(40) }).strict(),
  z.object({ action: z.literal('state'), ...locator, expected: z.number().int().nonnegative(),
    state: z.object({ modelContent: z.json(), privateContent: z.json() }).strict()
      .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 16_384) }).strict(),
  z.object({ action: z.literal('data'), ...locator, ...alias, operation: id.optional(), request: z.discriminatedUnion('action', [
    z.object({ action: z.literal('read'), after: z.string().max(320).optional(), block: z.number().int().nonnegative().optional(), record: id.optional(),
      watch: z.boolean().optional() }).strict(),
    z.object({ action: z.literal('changes'), cursors: z.array(z.string().max(320)).length(16),
      schemaVersion: z.number().int().positive().optional(), wait: z.boolean().optional() }).strict(),
    z.object({ action: z.literal('insert'), schemaVersion: z.number().int().positive(),
      partition: z.string().min(1).max(160), value: z.record(id, z.json()).refine(value => Object.keys(value).length > 0) }).strict(),
    z.object({ action: z.literal('patch'), record: id, expectedRevision: z.number().int().positive(),
      schemaVersion: z.number().int().positive(), partition: z.string().min(1).max(160), changes: z.record(id, z.json()) }).strict(),
  ]) }).strict(),
]);

const budget = 512 * 1024 * 1024;
const target = input => ({ team: input.teamId, conversation: input.conversationId });
const artifact = (page, version) => ({ kind: 'pageVersion', page, version });
const committed = row => row && (['active', 'recalled'].includes(row.status) || row.recalled === true);
const descriptor = (row, page, version) => ({ reference: artifact(page, version), title: row.title, bindings: row.bindings });
const uploadPlan = (location, message, version, row) => ({
  status: 'uploading', teamId: location.teamId, conversationId: location.conversationId, generation: location.generation,
  message, version, missing: row.package.parts.flatMap((_, index) => row.uploaded.includes(index) ? [] : [index]),
});

export function createTeamVisualizations({ db, bucket, core, channels = '', botEditChannels = '', appActionPolicies,
  enableAppActions = false, clock = Date.now, keepSubscribedMs }) {
  const waitForDatasetChanges = createDatasetChangeWaiter({ keepSubscribedMs });
  const appActions = createVisualizationActions({ db, policies: appActionPolicies, clock });
  const canPublish = input => visualizationChannelEnabled(channels, input.teamId, input.conversationId);
  const stateRef = (input, uid) => rowRef(db, input.message, input.version).collection('viewerState')
    .doc(key([uid, input.generation]));
  const emptyState = { version: 0, modelContent: null, privateContent: null };

  const authorityRefs = (ref, input) => [rowRef(db, input.message, input.version), ref.collection('messages').doc(input.message)];
  function authorized(input, user, thread, [source, document]) {
    const row = source.data(), message = document.data();
    if (thread.kind !== 'channel' && (!row?.taskId || row.bindings.length)
        && !thread.participants.includes('user:' + user.uid)) return;
    if (thread.kind === 'channel') {
      const readers = row?.channelReaders;
      if (!readers || typeof readers !== 'object' || Array.isArray(readers) || !Object.hasOwn(readers, user.uid)) return;
      const generation = readers[user.uid];
      if (!Number.isSafeInteger(generation) || generation < 1 || generation !== activeChannelGeneration(thread, user.uid)) return;
    }
    if (row?.status === 'active' && Object.hasOwn(row.audience, user.uid) && row.audience[user.uid] === input.generation
        && row.destination.team === input.teamId && row.destination.conversation === input.conversationId
        && message && !message.recalled && message.visualization?.reference?.page === input.message
        && message.visualization.reference.version === input.version) return { row, descriptor: message.visualization };
  }

  async function authority(tx, input, user) {
    const batchPart = input.action === 'readPart';
    const { ref, thread, included } = await threadAccess(tx, db, input, user.uid, {
      direct: true, include: batchPart ? ref => authorityRefs(ref, input) : undefined,
    });
    let docs = included;
    if (!batchPart) {
      const refs = authorityRefs(ref, input);
      if (input.action === 'open' || input.action === 'state') refs.push(stateRef(input, user.uid));
      docs = await tx.getAll(...refs);
    }
    const value = authorized(input, user, thread, docs);
    if (!value) fail(403, 'DATA_ACCESS_REQUIRED');
    return { ...value, stateDoc: docs[2] };
  }

  async function actionAuthority(tx, input, user, action) {
    const { ref, thread } = await threadAccess(tx, db, input, user.uid, { write: true });
    const value = authorized(input, user, thread, await tx.getAll(...authorityRefs(ref, input)));
    if (!value) fail(403, 'DATA_ACCESS_REQUIRED');
    const binding = value.descriptor.bindings.find(item => item.alias === input.alias && item.mode === 'edit');
    if (!binding) fail(403, 'DATA_ACCESS_REQUIRED');
    const grant = (await tx.get(db.doc(`datasetV2/${binding.reference.dataset}/grants/${binding.grant}`))).data();
    const allowed = grant?.readers?.[user.uid] ?? grant?.projection;
    if (!grant || allowed?.partitions && !allowed.partitions.includes(action.partition)
        || allowed?.fields && Object.keys(action.changes).some(field => !allowed.fields.includes(field))) {
      fail(403, 'DATA_ACCESS_REQUIRED');
    }
    try {
      await confirmVisualizationBindings(tx, ref, { [user.uid]: input.generation }, value.row.uid,
        input.message, input.version, value.row.title, [binding]);
    } catch (error) {
      if (!(error instanceof LingxiDataError) || error.code !== 'DATA_SHARE_CHANGED') throw error;
      fail(403, 'DATA_ACCESS_REQUIRED');
    }
    checkVisualizationChannel(thread, value.row);
    return value;
  }

  async function checkBatch(tx, input, user) {
    const { ref, thread } = await threadAccess(tx, db, input, user.uid, { direct: true });
    const paths = input.cards.map(card => authorityRefs(ref, card));
    const unique = new Map(paths.flat().map(doc => [doc.path, doc]));
    const snapshots = new Map((await tx.getAll(...unique.values())).map(doc => [doc.ref.path, doc]));
    return { active: input.cards.map((card, index) =>
      Boolean(authorized({ ...input, ...card }, user, thread, paths[index].map(doc => snapshots.get(doc.path))))) };
  }

  function viewerState(row) {
    return row ? { version: row.version, ...JSON.parse(row.json) } : emptyState;
  }

  async function prepareBindings(input, token, page, version, audience) {
    if (!input.bindings.length) return [];
    if (!core) fail(503, 'DATA_UNAVAILABLE');
    const call = (spec, action, fields) => core(token, {
      protocol: DATA_PROTOCOL_VERSION, dataset: spec.dataset, via: spec.via,
      operation: key([page, spec.alias]), command: { action, ...fields },
    });
    // The schema caps the fan-out at four. Finish each snapshot step before
    // creating any grants so polling a slow snapshot never repeats prepareShare.
    const pending = input.bindings.filter(spec => spec.kind === 'share' && spec.mode === 'pinned' && !spec.reference);
    const ready = new Map();
    await waitForWork(pending.map(async spec => {
      let snapshot = await call(spec, 'startSnapshot', { projection: spec.projection });
      if (!snapshot.ready) snapshot = await call(spec, 'advanceSnapshot', { snapshot: snapshot.reference.snapshot });
      if (snapshot.ready) ready.set(spec.alias, snapshot.reference);
    }));
    if (ready.size !== pending.length) return null;

    const results = [];
    for (const spec of input.bindings) {
      if (spec.kind === 'reuse') {
        results.push({ alias: spec.alias, reference: spec.reference, grant: spec.grant, mode: spec.mode });
        continue;
      }
      const reference = spec.reference ?? ready.get(spec.alias);
      const prepared = await call(spec, 'prepareShare', { share: {
        destination: target(input), mode: spec.mode, projection: spec.projection, reference,
        audienceDigest: key([target(input), audience]), textDigest: hash(input.package.title, 'base64url'),
        visualization: { message: page, version, binding: spec.alias },
      } });
      if (prepared.messageId !== page || !dataRef.safeParse(prepared.reference).success || !id.safeParse(prepared.grant).success) {
        fail(503, 'DATA_UNAVAILABLE');
      }
      results.push({ alias: spec.alias, reference: prepared.reference, grant: prepared.grant, mode: spec.mode });
    }
    return results;
  }

  // A host transfers a private Bot result on behalf of the participant who requested it.
  const publicationAccess = (tx, input, user, requester) => requester
    ? threadAccess(tx, db, { ...input, generation: requester.generation }, requester.uid, { write: true, direct: true })
    : threadAccess(tx, db, input, user.uid, { direct: true });

  function checkApprovedMembership(thread, audience, membership) {
    if (membership === undefined) return;
    const channel = thread.kind === 'channel' ? visualizationChannelReaders(thread, audience) : null;
    if (key([audience, channel, thread.posting?.mode ?? 'chat']) !== membership) fail(409, 'DATA_SHARE_CHANGED');
  }

  async function reserve(input, user, audience, prepared, page, version, intentDigest, { task, directRequester, resume = false, membership, formFields, accessChange }) {
    const ref = rowRef(db, page, version);
    return db.runTransaction(async tx => {
      const { team, thread, ref: channel } = await publicationAccess(tx, input, user, directRequester);
      const operation = channel.collection('visualizationOperations').doc(page);
      const quota = visualizationQuota(team);
      const [previous, usage, receipt] = await tx.getAll(ref, quota, operation);
      if (receipt.exists && receipt.data().intentDigest !== intentDigest) fail(409, 'MESSAGE_ID_CONFLICT');
      const existing = previous.data();
      if (existing && existing.intentDigest !== intentDigest) fail(409, 'MESSAGE_ID_CONFLICT');
      if (committed(existing)) return existing;
      if (resume && !existing) fail(409, 'DATA_SHARE_CHANGED');
      const size = packageBytes(input.package);
      checkVisualizationSize(thread, size);
      const channelAuthorUid = task ? task.requester.uid : user.uid;
      const channelGeneration = thread.kind === 'channel' ? activeChannelGeneration(thread, channelAuthorUid) : undefined;
      if (thread.kind === 'channel' && !channelGeneration) fail(403, 'DATA_ACCESS_REQUIRED');
      const publisher = directRequester ?? (thread.kind === 'channel' ? undefined : { uid: user.uid, generation: input.generation });
      if (publisher && !thread.participants.includes('user:' + publisher.uid)) fail(403, 'DATA_ACCESS_REQUIRED');
      if (!sameAudience(audience, await visualizationAudience(tx, team, thread, task, prepared))) fail(409, 'DATA_SHARE_CHANGED');
      checkApprovedMembership(thread, audience, membership);
      if (existing && (existing.status !== 'pending' || !(existing.expiresAt > clock()))) {
        fail(409, 'DATA_SHARE_CHANGED');
      }
      if (existing) {
        checkVisualizationChannel(thread, existing);
        if (!sameAudience(existing.audience, audience)) fail(409, 'DATA_SHARE_CHANGED');
        const expiresAt = clock() + reservationMs;
        tx.update(ref, { expiresAt });
        scheduleVisualizationCleanup(tx, db, team, artifact(page, version), expiresAt);
        return existing;
      }
      await confirmVisualizationBindings(tx, channel, audience, user.uid, page, version, input.package.title, prepared);
      const consumed = usage.data()?.bytes ?? 0;
      const expiresAt = clock() + reservationMs;
      if (!Number.isSafeInteger(consumed) || consumed < 0 || consumed + size > budget) fail(429, 'DATA_QUOTA');
      const actions = appActions.pinned(input, prepared);
      const generations = thread.kind === 'channel' ? visualizationChannelReaders(thread, audience, task) : undefined;
      const value = { ...(Object.keys(actions).length ? { appActions: actions } : {}), uid: user.uid, destination: target(input), message: page, version, status: 'pending', audience, bytes: size, expiresAt,
        ...(formFields ? { formFields } : {}), ...(accessChange ? { accessChange } : {}),
        title: input.package.title, package: input.package, uploaded: [], bindings: prepared, ...(task ? { taskId: task.taskId } : {}), intentDigest,
        ...(generations ? { channelReaders: generations } : {}),
        ...(publisher ? { directRequester: publisher }
          : { channelAuthorUid, channelGeneration, channelMode: thread.posting?.mode ?? 'chat' }) };
      tx.create(ref, value);
      trackVisualization(tx, team, artifact(page, version));
      tx.create(operation, { intentDigest });
      tx.set(quota, { bytes: consumed + size });
      scheduleVisualizationCleanup(tx, db, team, artifact(page, version), expiresAt);
      return value;
    });
  }

  async function putPart(input, user) {
    const ref = rowRef(db, input.message, input.version);
    const row = await db.runTransaction(async tx => {
      const row = (await tx.get(ref)).data();
      if (!row || row.uid !== user.uid || row.destination.team !== input.teamId || row.destination.conversation !== input.conversationId) {
        fail(403, 'DATA_ACCESS_REQUIRED');
      }
      const { team, thread } = await publicationAccess(tx, input, user, row.directRequester);
      if (row.taskId && row.directRequester
          && (await tx.get(team.collection('members').doc(user.uid))).data()?.generation !== input.generation) {
        fail(409, 'STALE_MEMBERSHIP');
      }
      if (row.status === 'active' && row.uploaded?.includes(input.index)) return row;
      if (row.status !== 'pending' || !(row.expiresAt > clock())) fail(409, 'DATA_SHARE_CHANGED');
      checkVisualizationChannel(thread, row);
      checkVisualizationSize(thread, row.bytes);
      if (!row.package.parts[input.index]) fail(400, 'INVALID_DATA_REQUEST');
      if (row.expiresAt - clock() < reservationMs / 2) {
        const expiresAt = clock() + reservationMs;
        tx.update(ref, { expiresAt });
        scheduleVisualizationCleanup(tx, db, team, artifact(input.message, input.version), expiresAt);
      }
      return row;
    });
    const bytes = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data, 'base64');
    const expected = row.package.parts[input.index];
    if (bytes.length !== partSize(row.package, input.index) || hash(bytes) !== expected) fail(400, 'INVALID_DATA_REQUEST');
    if (row.uploaded.includes(input.index)) return { ok: true };
    const blob = visualizationPart(bucket, input.message, input.version, input.index);
    try {
      await blob.save(bytes, { resumable: false, preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType: 'application/octet-stream', cacheControl: 'no-store' } });
    } catch (error) {
      if (Number(error.code) !== 412) throw error;
      const [existing] = await blob.download({ validation: 'crc32c' });
      if (existing.length !== bytes.length || hash(existing) !== expected) fail(503, 'DATA_UNAVAILABLE');
    }
    const kept = await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if (current?.status === 'active') return current.uploaded.includes(input.index);
      if (current?.status !== 'pending' || !(current.expiresAt > clock())) return false;
      if (!current.uploaded.includes(input.index)) tx.update(ref, { uploaded: [...current.uploaded, input.index] });
      return true;
    });
    if (!kept) {
      await blob.delete({ ignoreNotFound: true });
      fail(409, 'DATA_SHARE_CHANGED');
    }
    return { ok: true };
  }

  async function audienceFor(input, user) {
    if (!canPublish(input)) fail(404, 'VISUALIZATION_UNAVAILABLE');
    return db.runTransaction(async tx => {
      const { team, thread } = await threadAccess(tx, db, input, user.uid, { write: true, direct: true });
      const audience = await visualizationAudience(tx, team, thread, undefined, []);
      return { audience, audienceDigest: key([target(input), audience]) };
    });
  }

  function settings(input, user) {
    return db.runTransaction(async tx => {
      const { thread, ref, member } = await threadAccess(tx, db, input, user.uid);
      const current = visualizationLimit(thread);
      const canEdit = ['owner', 'admin'].includes(member.role);
      if (input.action === 'settings') return { ...current, canEdit };
      if (!canEdit) fail(403, 'MANAGER_REQUIRED');
      if (current.revision !== input.expectedRevision) {
        if (current.limitMiB === input.limitMiB) return { ...current, canEdit };
        fail(409, 'VISUALIZATION_LIMIT_CONFLICT');
      }
      if (current.limitMiB === input.limitMiB) return { ...current, canEdit };
      const next = { limitMiB: input.limitMiB, revision: current.revision + 1 };
      tx.update(ref, { visualizationLimit: next });
      return { ...next, canEdit };
    });
  }

  async function completeBot(user, input) {
    const command = input.completion;
    const bot = new SharedBotsStore(db, clock);
    const { task, publish, replay, conversationKind } = await bot.inspectVisualizationCompletion(user, command);
    if (task.taskId !== input.artifact.artifactId) fail(403, 'EXECUTION_PERMIT_REQUIRED');
    const location = { teamId: command.teamId, conversationId: task.conversationId, generation: command.generation };
    const contents = input.artifact.parts[0].data;
    const version = hash(canonical(contents.package));
    const page = 'viz_' + key([target(location), task.taskId]);
    const intent = key(input.artifact);
    const finish = async descriptor => ({ status: 'completed', result: await bot.execute(user, command, undefined, undefined, { intent, descriptor }) });
    if (replay || !publish || !canPublish(location)) return finish();
    const directRequester = conversationKind === 'channel' ? undefined : task.requester;
    try {
      const { audience, prepared } = await db.runTransaction(async tx => {
        const { team, thread, ref } = await publicationAccess(tx, location, user, directRequester);
        const entries = contents.bindings;
        const snapshots = entries.length ? await tx.getAll(...entries.map(item => ref.collection('messages').doc(item.messageId))) : [];
        const prepared = entries.map((item, index) => {
          const source = snapshots[index]?.data();
          if (!source || source.recalled || source.seq > task.messageSeq) fail(403, 'DATA_ACCESS_REQUIRED');
          // The channel message exposes binding names. A protected report can reuse metadata already published by a person here.
          if (task.channelInputAudience && (!item.sourceAlias || item.alias !== item.sourceAlias
              || source.author?.kind !== 'user')) fail(403, 'DATA_ACCESS_REQUIRED');
          const selected = item.sourceAlias
            ? source.visualization?.bindings?.find(binding => binding.alias === item.sourceAlias)
            : { reference: source.resourceRef, grant: source.resourceGrant };
          if (!dataRef.safeParse(selected?.reference).success || !id.safeParse(selected?.grant).success) fail(403, 'DATA_ACCESS_REQUIRED');
          // Only a human-published edit card can supply an existing edit grant to a Bot card.
          // Binding confirmation and Core still check the original grant, audience and source.
          const edit = item.sourceAlias && source.author?.kind === 'user' && selected.mode === 'edit'
            && botVisualizationEditEnabled(botEditChannels, location.teamId, location.conversationId);
          return { alias: item.alias, reference: selected.reference, grant: selected.grant,
            mode: selected.reference.kind === 'dataset' ? (edit ? 'edit' : 'live') : 'pinned' };
        });
        return { audience: await visualizationAudience(tx, team, thread, task, prepared), prepared };
      });
      const row = await reserve({ ...location, ...contents }, user, audience, prepared, page, version, intent, { task, directRequester });
      if (committed(row)) return finish();
      if (input.stage === 'prepare') return uploadPlan(location, page, version, row);
      if (!completeUpload(row)) fail(409, 'VISUALIZATION_UPLOAD_INCOMPLETE');
      return await finish(descriptor(row, page, version));
    } catch (error) {
      if (!(error instanceof LingxiDataError) || !['DATA_ACCESS_REQUIRED', 'DATA_SHARE_CHANGED', 'DATA_QUOTA',
        'VISUALIZATION_TOO_LARGE', 'CHANNEL_MODE_CHANGED', 'STALE_CHANNEL_MEMBERSHIP'].includes(error.code)) throw error;
      return finish();
    }
  }

  async function execute(user, token, raw, signal, { binaryRead = false, membership, formFields, accessChange } = {}) {
    const input = request.parse(raw);
    if (input.action === 'settings' || input.action === 'setLimit') return settings(input, user);
    if (!bucket) fail(404, 'VISUALIZATION_UNAVAILABLE');
    if ((input.action === 'claimAppAction' || input.action === 'finishAppAction') && enableAppActions !== true) {
      fail(403, 'DATA_ACCESS_REQUIRED');
    }
    if (input.action === 'claimAppAction') return appActions.claim(input, user, actionAuthority);
    if (input.action === 'finishAppAction') return appActions.finish(input, user);
    if (input.action === 'completeBot') return completeBot(user, input);
    if (input.action === 'putPart') return putPart(input, user);
    if (input.action === 'checkBatch') return db.runTransaction(tx => checkBatch(tx, input, user));
    if (input.action === 'audience') return audienceFor(input, user);
    if (input.action === 'publish') {
      const version = hash(canonical(input.package));
      const page = 'viz_' + key([user.uid, target(input), input.operation]);
      const result = { status: 'published', messageId: page, reference: artifact(page, version) };
      const { stage, ...intent } = input;
      const intentDigest = key({ ...intent, membership, accessChange });
      function receipt(row) {
        if (!row) return false;
        if (row.uid !== user.uid || row.destination.team !== input.teamId || row.destination.conversation !== input.conversationId
            || row.intentDigest !== intentDigest) fail(409, 'MESSAGE_ID_CONFLICT');
        return committed(row);
      }
      try {
        const reservation = await db.runTransaction(async tx => {
          const { team, thread } = await threadAccess(tx, db, input, user.uid, { direct: true });
          const row = (await tx.get(rowRef(db, page, version))).data();
          if (receipt(row)) return null;
          if (!canPublish(input)) fail(404, 'VISUALIZATION_UNAVAILABLE');
          if (!thread.participants.includes(`user:${user.uid}`)) fail(403, 'DATA_ACCESS_REQUIRED');
          if (row) {
            if (row.status !== 'pending' || !(row.expiresAt > clock())) fail(409, 'DATA_SHARE_CHANGED');
            checkVisualizationChannel(thread, row);
          }
          checkVisualizationSize(thread, packageBytes(input.package));
          // A resumed reservation already has its prepared grants and original audience.
          // reserve() rechecks current membership transactionally before extending it.
          const audience = row ? row.audience : await visualizationAudience(tx, team, thread, undefined, input.bindings);
          if (!audience) fail(409, 'DATA_SHARE_CHANGED');
          checkApprovedMembership(thread, audience, membership);
          return { audience, bindings: row?.bindings };
        });
        if (!reservation) return result;
        const { audience, bindings } = reservation;
        if (input.audienceDigest !== key([target(input), audience])) fail(409, 'DATA_SHARE_CHANGED');
        const prepared = bindings ?? await prepareBindings(input, token, page, version, audience);
        if (!prepared) return { status: 'building' };
        const row = await reserve(input, user, audience, prepared, page, version, intentDigest, { resume: bindings != null, membership, formFields, accessChange });
        if (committed(row)) return result;
        if (stage === 'prepare') return uploadPlan(input, page, version, row);
        if (!completeUpload(row)) fail(409, 'VISUALIZATION_UPLOAD_INCOMPLETE');
        const delivered = descriptor(row, page, version);
        await new TeamMessagesStore(db, clock).execute(user, { action: 'mutate', operation: 'create', teamId: input.teamId,
          generation: input.generation, conversationId: input.conversationId, changeId: page, messageId: page,
          text: delivered.title, ...(row.directRequester ? {}
            : { channelGeneration: row.channelGeneration, channelMode: row.channelMode }) }, undefined, delivered);
      } catch (error) {
        // Recover a committed delivery even if another attempt changed the audience
        // or recalled the message while this attempt was still sending.
        const published = await db.runTransaction(async tx => {
          await threadAccess(tx, db, input, user.uid, { direct: true });
          return receipt((await tx.get(rowRef(db, page, version))).data());
        });
        if (!published) throw error;
      }
      return result;
    }
    if (input.action === 'state') {
      return db.runTransaction(async tx => {
        const { stateDoc } = await authority(tx, input, user);
        const previous = stateDoc.data()?.version ?? 0;
        if (previous !== input.expected) fail(409, 'DATA_CONFLICT');
        const next = { ...input.state, version: previous + 1 };
        tx.set(stateDoc.ref, { version: next.version, json: JSON.stringify(input.state) });
        return next;
      });
    }
    if (input.action === 'open') return db.runTransaction(async tx => {
      const { row, descriptor, stateDoc } = await authority(tx, input, user);
      if (!completeUpload(row)) fail(403, 'DATA_ACCESS_REQUIRED');
      const state = viewerState(stateDoc.data());
      return { package: row.package, bindings: descriptor.bindings, state };
    });
    const checkAuthority = readSignal => db.runTransaction(tx => {
      readSignal?.throwIfAborted();
      return authority(tx, input, user);
    });
    // Only a waiting check has a short deadline: clients that do not wait (including installed
    // mobile builds) treat its 503 as final, so they keep the ordinary command timeout.
    const waitingChanges = input.action === 'data' && input.request.action === 'changes' && input.request.wait === true;
    const { row, descriptor: delivered } = await (waitingChanges
      ? runDatasetWatchCheck(signal, checkAuthority) : checkAuthority());
    if (input.action === 'data') {
      const binding = delivered.bindings.find(item => item.alias === input.alias);
      if (!binding) fail(403, 'DATA_ACCESS_REQUIRED');
      if (!core) fail(503, 'DATA_UNAVAILABLE');
      const policy = appActions.policyFor(input, binding, row);
      const appEnabled = enableAppActions === true && Boolean(policy.approved);
      const command = async (dataRequest, operation, readSignal) => {
        readSignal?.throwIfAborted();
        const result = await core(token, { protocol: DATA_PROTOCOL_VERSION, operation, command: {
          action: 'visualization', destination: target(input), message: input.message, version: input.version,
          alias: input.alias, request: dataRequest,
        } }, readSignal);
        // This field list was approved at creation and is never taken from guest HTML.
        // A schema change requires fresh publication before presenting a native form.
        if (!policy.managed && row.formFields && input.alias === 'records' && dataRequest.action === 'read'
          && binding.mode === 'edit' && result?.access === 'edit' && result.schemaVersion === 1) {
          return { ...result, formFields: row.formFields };
        }
        if (!policy.managed || !result?.data) return result;
        return { ...result, canInsert: false, requiresLocalApp: true,
          ...(!appEnabled && result.access === 'edit' ? { access: 'live' } : {}) };
      };
      if (input.request.action === 'changes') {
        const { wait, ...changes } = input.request;
        if (!wait) return command(changes, input.operation, signal);
        if (binding.reference.kind !== 'dataset') {
          return runDatasetWatchCheck(signal, checkSignal => command(changes, input.operation, checkSignal), initialWatchCheckMs);
        }
        const source = db.collection(`datasetV2/${binding.reference.dataset}/visualizationChanges`);
        return waitForDatasetChanges(source, changes.cursors, async (cursors, schemaVersion, check) => {
          if (!check.initial) await checkAuthority(check.signal);
          return command({ ...changes, cursors, schemaVersion }, input.operation, check.signal);
        }, signal, changes.schemaVersion);
      }
      if (input.request.action === 'insert' || input.request.action === 'patch') {
        if (binding.mode !== 'edit' || binding.reference.kind !== 'dataset') fail(403, 'DATA_ACCESS_REQUIRED');
        if (!input.operation) fail(400, 'INVALID_DATA_REQUEST');
        if (policy.managed) {
          if (!appEnabled || input.request.action !== 'patch') fail(403, 'DATA_ACCESS_REQUIRED');
          return appActions.patch(input, user, policy.approved, command, actionAuthority);
        }
        return command(input.request, input.operation);
      }
      const started = performance.now();
      try {
        return await command(input.request, input.operation, signal);
      } catch (error) {
        // A transient failure of the private Core hop can be recovered for a snapshot.
        // Never replay mutations or extend the ordinary command deadline.
        if (!(error instanceof LingxiDataError) || error.code !== 'DATA_UNAVAILABLE' ||
          error.status !== 503 || signal?.aborted || performance.now() - started > 1000) throw error;
        await sleep(150, undefined, { signal });
        await checkAuthority(signal);
        const remaining = Math.floor(30_000 - (performance.now() - started));
        if (remaining <= 0) throw error;
        const deadline = AbortSignal.timeout(remaining);
        return command(input.request, input.operation, signal ? AbortSignal.any([signal, deadline]) : deadline);
      }
    }
    const expected = row.package?.parts[input.index];
    if (!expected) fail(400, 'INVALID_DATA_REQUEST');
    const [bytes] = await visualizationPart(bucket, input.message, input.version, input.index).download({ validation: 'crc32c' });
    if (bytes.length !== partSize(row.package, input.index) || hash(bytes) !== expected) fail(503, 'DATA_UNAVAILABLE');
    await db.runTransaction(tx => authority(tx, input, user));
    return binaryRead ? bytes : { data: bytes.toString('base64') };
  }

  // Internal only. The authenticated approver owns the publication, and
  // supplies the original audience digest even when resuming a failed upload.
  async function publishDatasetCard(user, token, { teamId, conversationId, generation, operation, audienceDigest,
    dataset, title, schema, membership, accessChange, mode = 'live', partition = 'default' }) {
    if (!['live', 'edit'].includes(mode)) fail(400, 'INVALID_DATA_REQUEST');
    const location = { teamId, conversationId, generation };
    const { bytes, manifest, formFields } = datasetCardPackage(title, schema, partition);
    const publish = stage => execute(user, token, { action: 'publish', ...location, stage, operation, audienceDigest,
      package: manifest, bindings: [{ alias: 'records', kind: 'share', dataset, mode, projection: { partitions: [partition] } }] },
      undefined, { membership, formFields, accessChange });
    let published = await publish('prepare');
    if (published.status === 'uploading') {
      if (published.missing.includes(0)) {
        await execute(user, token, { action: 'putPart', ...location, message: published.message,
          version: published.version, index: 0, data: bytes });
      }
      published = await publish('commit');
    }
    if (published.status !== 'published') fail(503, 'DATA_UNAVAILABLE');
    const opened = await execute(user, token, { action: 'open', ...location, message: published.messageId,
      version: published.reference.version });
    const binding = opened.bindings.find(item => item.alias === 'records');
    if (!binding || binding.mode !== mode || binding.reference.dataset !== dataset) fail(409, 'DATA_SHARE_CHANGED');
    return { ...published, binding };
  }

  async function sweep(cutoff = clock(), continueSweep) {
    if (bucket) await waitForWork([resumeSweep(cutoff, continueSweep), sweepDatasetPages(db, bucket, clock()), appActions.sweep()]);
  }
  // Only the visualization queue needs the extra pass. The next scheduled sweep
  // picks up newer reservations and bounds continuations to one per tick.
  async function resumeSweep(cutoff, continueSweep) {
    if (!Number.isSafeInteger(cutoff) || cutoff > clock()) throw new Error('Invalid visualization cleanup window');
    if (bucket) await sweepVisualizations(db, bucket, cutoff, continueSweep);
  }
  return { execute, publishDatasetCard, sweep, resumeSweep };
}
