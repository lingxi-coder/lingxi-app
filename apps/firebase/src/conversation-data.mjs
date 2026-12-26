import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FieldPath } from 'firebase-admin/firestore';
import { tablePage, tableSummary } from './conversation-table-list.mjs';
import { DATA_PROTOCOL_VERSION } from './dataset-resource.mjs';
import { SharedBotsStore, hash } from './shared-bots.mjs';
import { activeChannelGeneration } from './team-duties.mjs';
import {
  checkVisualizationChannel, confirmVisualizationBindings, fail, id, key, scope, threadAccess,
  visualizationAudience, visualizationChannelReaders,
} from './team-visualization-contract.mjs';
import { rowRef } from './team-visualization-storage.mjs';
import { LingxiDataError } from './data-error.mjs';

const integer = z.number().int().positive();
const text = z.string().trim().min(1).max(120).refine(value => !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value));
const field = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u)
  .refine(name => !['__proto__', 'prototype', 'constructor', '_record', '_revision', '_schemaVersion', '_partition', '_archived'].includes(name));
const fields = z.array(z.object({ id: field, label: text, type: z.enum(['string', 'number', 'integer', 'boolean']) }).strict())
  .min(1).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length);
const bounded = value => Buffer.byteLength(JSON.stringify(value)) <= 8192;
const record = z.record(field, z.union([z.string(), z.number(), z.boolean()]))
  .refine(value => Object.keys(value).length > 0 && bounded(value));
const mode = z.enum(['live', 'edit']);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), title: text, fields, value: record.optional() }).strict(),
  z.object({ action: z.literal('insert'), dataset: id, value: record }).strict(),
  z.object({ action: z.literal('patch'), dataset: id, record: id, changes: record }).strict(),
  z.object({ action: z.literal('list'), after: id.optional(), limit: integer.max(20).default(20) }).strict(),
  z.object({ action: z.literal('describe'), dataset: id }).strict(),
  z.object({ action: z.literal('query'), dataset: id, query: z.object({
    select: z.array(field).max(64).optional(), where: z.json().optional(), orderBy: z.array(z.json()).optional(),
    groupBy: z.array(field).optional(), aggregates: z.array(z.json()).optional(),
    limit: integer.max(50).default(50), after: z.array(z.json()).optional(),
  }).strict().refine(bounded) }).strict(),
]);

// A worker can read its approved conversation bindings and suggest a write. There is
// intentionally no approve, publish or user-token parameter in this protocol.
const workerRequest = z.object({
  action: z.literal('botDataset'), teamId: id, generation: integer, deploymentId: id, hostId: id,
  accountEpoch: integer, taskId: id, permitId: id, expectedLastChangeSeq: z.number().int().nonnegative(),
  operation: command, logicalStepId: z.string().max(96).optional(),
}).strict().superRefine(({ operation, taskId, logicalStepId }, ctx) => {
  const mutation = !['list', 'describe', 'query'].includes(operation.action);
  if (mutation ? !logicalStepId?.startsWith(taskId + '/') || !/^\/t[0-9]{1,10}\/c[0-9]{1,10}$/u.test(logicalStepId.slice(taskId.length))
    : logicalStepId !== undefined) ctx.addIssue({ code: 'custom', message: 'Invalid step' });
});

const clientRequest = z.object({ action: z.literal('conversationData'), ...scope,
  request: z.discriminatedUnion('action', [
    z.object({ action: z.literal('list'), messageId: id.optional(), alias: id.optional(), pendingOnly: z.boolean().optional() }).strict(),
    z.object({ action: z.literal('decide'), id, decision: z.enum(['approve', 'deny']), mode: mode.optional() }).strict(),
    z.object({ action: z.literal('access'), dataset: id, grant: id, mode: z.enum(['edit', 'live', 'revoke']),
      operation: id, renewal: id.optional() }).strict(),
  ]),
}).strict();

const asSchema = ({ fields, title }) => ({
  type: 'object', title, additionalProperties: false,
  properties: Object.fromEntries(fields.map(f => [f.id, { type: f.type, title: f.label }])),
  required: fields.map(f => f.id),
});

function validateValues(operation, definitions) {
  const value = operation.value ?? operation.changes;
  if (!value) return;
  if (operation.action !== 'patch' && definitions.some(item => !Object.hasOwn(value, item.id))) fail(400, 'INVALID_DATA_REQUEST');
  for (const [name, v] of Object.entries(value)) {
    const type = definitions.find(f => f.id === name)?.type;
    if (type === 'integer' ? !Number.isSafeInteger(v) : typeof v !== type) fail(400, 'INVALID_DATA_REQUEST');
  }
}

const destination = input => ({ team: input.teamId, conversation: input.conversationId });
const locationOf = input => ({ teamId: input.teamId, generation: input.generation, conversationId: input.conversationId });
const grantRef = (db, dataset, grant) => db.doc('datasetV2/' + dataset + '/grants/' + grant);
const bindings = ref => ref.collection('datasetBotBindings');
const proposals = ref => ref.collection('datasetBotProposals');
const accessChanges = ref => ref.collection('datasetAccessChanges');
const requireAccess = ok => { if (!ok) fail(403, 'DATA_ACCESS_REQUIRED'); };
const checkCurrent = ok => { if (!ok) fail(409, 'DATA_SHARE_CHANGED'); };
const checkSize = result => {
  if (Buffer.byteLength(JSON.stringify(result)) > 65536) fail(409, 'DATA_CAPACITY');
  return result;
};

// Bind the approval to both team and channel memberships. Leaving and rejoining
// the channel must invalidate outstanding approvals even if team membership stayed.
async function audience(tx, access) {
  const { team, thread } = access;
  const users = await visualizationAudience(tx, team, thread, undefined, []);
  const channel = thread.kind === 'channel' ? visualizationChannelReaders(thread, users) : null;
  const target = { team: team.id, conversation: access.ref.id };
  return { audienceDigest: key([target, users]), membership: key([users, channel, thread.posting?.mode ?? 'chat']), users };
}

function isOwner(meta, { member, team }, uid) {
  return meta?.owner?.kind === 'user' ? meta.owner.id === uid
    : meta?.owner?.kind === 'team' && meta.owner.id === team.id && member.role === 'owner';
}

function checkSource(task, thread) {
  requireAccess(['channel', 'bot_dm'].includes(thread.kind) && !task.scheduledOccurrence && !task.delegation
    && !task.dataCause && (!task.optional || thread.kind === 'bot_dm' && task.addressed === true)
    && thread.participants.includes('user:' + task.requester.uid)
    && thread.participants.includes('shared_bot:' + task.sharedBotId)
    && (thread.kind !== 'bot_dm' || thread.sharedBotId === task.sharedBotId));
}

// Removing someone must not cut off remaining readers. Adding a participant
// or rejoining with a new generation must never expand the original audience.
function covers(row, env) {
  if (row.membership === env.membership) return true;
  const thread = env.access.thread;
  return thread.kind === 'channel' && row.channelMode === (thread.posting?.mode ?? 'chat')
    && Object.entries(env.users).every(([uid, generation]) => row.audience?.[uid] === generation
      && row.channelReaders?.[uid] === activeChannelGeneration(thread, uid));
}

// A former owner's grant can disappear from discovery. Its durable binding
// belongs to this team, and may only be renewed by the current owner, explicitly.
function renewalFor(row, share, env, uid) {
  if (env.access.thread.kind !== 'channel' || (share.issuer === uid && covers(row, env))) return;
  return key([env.access.ref.path, row.dataset, row.grant, uid, env.access.member.dutyRevision ?? 0, env.membership]);
}

// A binding exists only after an owner-approved card was published. The same Bot
// revision is allowed to work with it only in the original conversation.
async function checkedBinding(tx, env, row, edit = false) {
  const { db, task, access, users } = env;
  const { thread, ref } = access;
  requireAccess(row?.active && row.sharedBotId === task.sharedBotId && row.botRevision === task.botRevision
    && (!edit || row.mode === 'edit') && covers(row, env));
  const narrowed = thread.botScopes?.[task.sharedBotId]?.datasets;
  if (narrowed) requireAccess(narrowed.some(item => item.dataset === row.dataset && (!edit || item.write === true)));
  const [share, cardDoc, message] = await tx.getAll(grantRef(db, row.dataset, row.grant),
    rowRef(db, row.messageId, row.version), ref.collection('messages').doc(row.messageId));
  const grant = share.data(), card = cardDoc.data();
  requireAccess(grant && !grant.parent && !grant.task && !Object.keys(grant.readers ?? {}).length
    && grant.mode === row.mode && grant.visualization?.message === row.messageId
    && grant.visualization?.version === row.version && grant.visualization?.binding === 'records'
    && card?.status === 'active' && !card.appActions?.records && message.data()?.seq <= task.messageSeq);
  if (thread.kind === 'channel') {
    const readers = visualizationChannelReaders(thread, users);
    requireAccess(Object.entries(readers).every(([uid, generation]) => card.channelReaders?.[uid] === generation));
    checkVisualizationChannel(thread, { ...card, audience: users, channelReaders: readers });
  } else checkVisualizationChannel(thread, card);
  await confirmVisualizationBindings(tx, ref, users, card.uid, task.messageId, row.version, row.title, [
    { alias: 'records', grant: row.grant, mode: row.mode, reference: { kind: 'dataset', dataset: row.dataset } },
  ]);
  return row;
}

async function listBotTables(tx, env, operation) {
  const query = bindings(env.access.ref).where('sharedBotId', '==', env.task.sharedBotId)
    .orderBy(FieldPath.documentId());
  return tablePage(operation, async (after, size) => {
    const page = await tx.get((after ? query.startAfter(after) : query).limit(size));
    return page.docs.map(doc => doc.data());
  }, async row => {
    try {
      return await checkedBinding(tx, env, row);
    } catch (error) {
      if (!(error instanceof LingxiDataError) || ![403, 404, 409].includes(error.status)) throw error;
      return null;
    }
  });
}

export function createConversationData({ db, core, visualizations, clock = Date.now, bots = new SharedBotsStore(db, clock) }) {
  const call = (token, dataset, command, options = {}) => core(token, { protocol: DATA_PROTOCOL_VERSION, dataset, ...options, command });
  async function context(tx, location, uid, { audienceNeeded = true } = {}) {
    const access = await threadAccess(tx, db, location, uid, { direct: true, write: true });
    if (access.thread.kind === 'channel') requireAccess(activeChannelGeneration(access.thread, uid));
    return { db, access, ...(audienceNeeded ? await audience(tx, access) : {}) };
  }

  async function workerContext(tx, uid, proof) {
    requireAccess(process.env.LINGXI_CONVERSATION_DATA !== '0');
    const team = db.collection('teams').doc(proof.teamId);
    const identity = { uid, generation: proof.generation };
    const status = await bots.taskContext({ tx, team, identity, command: { action: 'validateTask', payload: proof }, now: clock() });
    const taskRef = team.collection('tasks').doc(proof.taskId);
    const [snapshot, host, bot] = await tx.getAll(taskRef, team.collection('members').doc(uid),
      team.collection('sharedBots').doc(status.task.sharedBotId));
    const task = snapshot.data();
    requireAccess(task && task.maintainer.uid === uid && host.data()?.generation === proof.generation
      && status.deployment.ready && status.deployment.onlineUntil > clock() && status.visualizations === true);
    const location = { teamId: team.id, conversationId: task.conversationId, generation: task.requester.generation };
    const env = await context(tx, location, task.requester.uid);
    checkSource(task, env.access.thread);
    const source = (await tx.get(env.access.ref.collection('messages').doc(task.messageId))).data();
    requireAccess(source?.author?.kind === 'user' && source.author.uid === task.requester.uid && !source.sourceTaskId && !source.waitId);
    return { ...env, task, taskRef, botName: bot.data()?.name ?? task.sharedBotId };
  }

  async function worker(user, token, raw) {
    const { operation, logicalStepId, ...proof } = workerRequest.parse(raw);
    const response = await db.runTransaction(async tx => {
      const env = await workerContext(tx, user.uid, proof);
      const { task, access, taskRef } = env;
      if (operation.action === 'list') return listBotTables(tx, env, operation);
      if (operation.action === 'describe') {
        const doc = await tx.get(bindings(access.ref).doc(operation.dataset));
        const row = await checkedBinding(tx, env, doc.data());
        return { status: 'ok', ...tableSummary(row), fields: row.fields };
      }

      const create = operation.action === 'create', read = operation.action === 'query';
      const binding = create ? undefined : await checkedBinding(tx, env, (await tx.get(bindings(access.ref).doc(operation.dataset))).data(), !read);
      if (read) {
        // The bearer identifies the worker host only. Core consumes the random ticket,
        // checks the running task and applies the requester's exact grant atomically.
        const ticket = db.collection('datasetV2BotReads').doc(randomUUID());
        const expiresMs = Math.min(clock() + 30000, task.deadline);
        tx.create(ticket, { host: user.uid, actor: task.requester.uid, generation: task.requester.generation,
          team: proof.teamId, conversation: task.conversationId, task: task.taskId, bot: task.sharedBotId,
          permitDigest: task.permitDigest, grant: binding.grant, dataset: binding.dataset,
          request: JSON.stringify({ action: 'query', query: operation.query }), expiresMs, expiresAt: new Date(expiresMs) });
        return { ticket, binding };
      }

      const teamOwned = access.thread.kind === 'channel';
      if (create) requireAccess(!access.thread.botScopes?.[task.sharedBotId]?.datasets);
      const definitions = create ? operation.fields : binding.fields;
      validateValues(operation, definitions);
      let recipient = task.requester.uid, ownerRevision = null;
      if (create && teamOwned) {
        const owners = await tx.get(access.team.collection('members').where('role', '==', 'owner').limit(2));
        requireAccess(owners.size === 1);
        recipient = owners.docs[0].id;
        ownerRevision = owners.docs[0].data().dutyRevision ?? 0;
        requireAccess(activeChannelGeneration(access.thread, recipient) && env.users[recipient] === owners.docs[0].data().generation);
      }
      const proposalId = key([proof.teamId, task.taskId, logicalStepId]);
      const ref = proposals(access.ref).doc(proposalId), old = (await tx.get(ref)).data();
      const digest = key([task.requester, operation, recipient, ownerRevision, env.membership, binding?.grant ?? null]);
      if (old && old.digest !== digest) fail(409, 'DATA_CONFLICT');
      const requestedBy = create && teamOwned ? 'teamOwner' : 'requester';
      if (old) return { status: old.state === 'saving' ? 'pending' : old.state, id: proposalId, recipient: requestedBy };
      if (!Number.isSafeInteger(task.operationCount) || task.operationCount >= 32) fail(409, 'DATA_CAPACITY');
      const deadline = clock() + 86400000;
      const proposal = { id: proposalId, digest, state: 'pending', validUntil: deadline, expiresAt: new Date(deadline + 86400000),
        requester: task.requester.uid, recipient, ownerRevision, pendingUid: recipient, teamOwned, taskId: task.taskId, botName: env.botName,
        sharedBotId: task.sharedBotId, botRevision: task.botRevision, membership: env.membership, audienceDigest: env.audienceDigest,
        title: create ? operation.title : binding.title, fields: definitions, action: operation.action,
        dataset: create ? 'bot_' + proposalId : binding.dataset, ...(binding ? { grant: binding.grant } : {}),
        ...(operation.record ? { record: operation.record } : {}),
        ...((operation.value ?? operation.changes) ? { value: operation.value ?? operation.changes } : {}) };
      tx.create(ref, proposal);
      tx.update(taskRef, { operationCount: task.operationCount + 1 });
      return { status: 'pending', id: proposalId, recipient: requestedBy };
    });
    if (!response.ticket) return checkSize(response);
    const { ticket, binding } = response;
    try {
      const data = await call(token, binding.dataset, { action: 'botRead', ticket: ticket.id }, { via: binding.grant });
      await db.runTransaction(async tx => {
        const env = await workerContext(tx, user.uid, proof);
        const current = (await tx.get(bindings(env.access.ref).doc(binding.dataset))).data();
        checkCurrent(current?.grant === binding.grant);
        await checkedBinding(tx, env, current);
      });
      return checkSize({ status: 'ok', data });
    } finally {
      await ticket.delete().catch(() => {});
    }
  }


  // Read the authenticated viewer's live grants, never the owner's full catalog.
  async function listGrants(user, token, input, env) {
    const { request } = input;
    const { ref } = env.access;
    let filter;
    if (request.messageId) {
      const source = (await ref.collection('messages').doc(request.messageId).get()).data();
      if (!source?.visualization || source.recalled) return [];
      filter = new Set((source.visualization.bindings ?? [])
        .filter(item => !request.alias || request.alias === item.alias).map(item => item.grant));
      if (!filter.size) return [];
    }
    const resources = [];
    let after;
    do {
      const page = await call(token, '', { action: 'discover', scope: { kind: 'conversation', destination: destination(input) },
        limit: 50, ...(after ? { after } : {}) });
      for (const resource of page.resources) {
        if (resource.mode === 'live' || resource.reference.kind !== 'dataset' || !resource.via
          || !['live', 'edit'].includes(resource.access) || (filter && !filter.has(resource.via))) continue;
        resources.push({ dataset: resource.reference.dataset, grant: resource.via, mode: resource.access });
      }
      after = page.cursor;
    } while (after && resources.length < 256);
    // Include former owner bindings here only, never in Bot discovery or a member's list.
    // They carry no records, and their stored source must still match the team and room.
    const known = new Set(resources.map(item => item.grant));
    if (env.access.thread.kind === 'channel' && env.access.member.role === 'owner') {
      const managed = await bindings(ref).where('active', '==', true).limit(256).get();
      for (const doc of managed.docs) {
        const row = doc.data();
        if (!known.has(row.grant) && (!filter || filter.has(row.grant))) {
          resources.push({ dataset: doc.id, grant: row.grant, mode: row.mode });
        }
      }
    }
    if (!resources.length) return [];
    const roots = new Map(resources.map(({ dataset }) => [dataset, db.doc('datasetV2/' + dataset)]));
    const grants = new Map(resources.map(item => [item.grant, grantRef(db, item.dataset, item.grant)]));
    const managed = new Map([...roots.keys()].map(dataset => [dataset, bindings(ref).doc(dataset)]));
    const values = new Map();
    const paths = [...roots.values(), ...grants.values(), ...managed.values()];
    for (let index = 0; index < paths.length; index += 80) {
      for (const doc of await db.getAll(...paths.slice(index, index + 80))) values.set(doc.ref.path, doc.data());
    }
    return resources.flatMap(item => {
      const meta = values.get(roots.get(item.dataset).path);
      const share = values.get(grants.get(item.grant).path);
      if (!meta || meta.deleted || !share || share.status === 'revoked'
        || share.destination?.team !== input.teamId || share.destination.conversation !== input.conversationId) return [];
      const row = values.get(managed.get(item.dataset).path);
      if (!row?.active || row.grant !== item.grant) return [];
      const canManage = isOwner(meta, env.access, user.uid);
      const renewal = canManage ? renewalFor(row, share, env, user.uid) : undefined;
      if (!known.has(item.grant) && (!renewal || meta.owner.kind !== 'team' || share.visualization?.message !== row.messageId)) return [];
      return [{ ...item, title: row.title, canManage,
        canChangeMode: Boolean(canManage && (renewal || (covers(row, env) && share.issuer === user.uid))),
        ...(renewal ? { renewal } : {}) }];
    });
  }

  async function review(tx, env, user, proposal) {
    const { team, ref, member } = env.access;
    requireAccess(proposal?.recipient === user.uid);
    checkCurrent(proposal.validUntil > clock() && proposal.membership === env.membership
      && proposal.audienceDigest === env.audienceDigest);
    const [source, bot] = await tx.getAll(team.collection('tasks').doc(proposal.taskId), team.collection('sharedBots').doc(proposal.sharedBotId));
    const task = source.data();
    requireAccess(task?.state === 'completed' && task.replyId && !task.cancelRequestedAt
      && task.sharedBotId === proposal.sharedBotId && task.requester.uid === proposal.requester
      && task.conversationId === ref.id && task.botRevision === proposal.botRevision
      && bot.exists && bots.requesterAuthorized(bot.data(), task));
    checkSource(task, env.access.thread);
    await bots.validateTask(tx, team, task);
    const reply = (await tx.get(ref.collection('messages').doc(task.replyId))).data();
    requireAccess(reply && !reply.recalled && reply.author?.sharedBotId === proposal.sharedBotId);
    if (proposal.action === 'create') {
      requireAccess(proposal.teamOwned ? member.role === 'owner' : proposal.requester === user.uid);
      if (proposal.teamOwned) checkCurrent((member.dutyRevision ?? 0) === proposal.ownerRevision);
      requireAccess(!env.access.thread.botScopes?.[task.sharedBotId]?.datasets);
      return;
    }
    requireAccess(proposal.requester === user.uid);
    const row = (await tx.get(bindings(ref).doc(proposal.dataset))).data();
    checkCurrent(row?.grant === proposal.grant);
    return checkedBinding(tx, { ...env, task }, row, true);
  }

  async function pending(user, token, input, env) {
    const snapshot = await proposals(env.access.ref).where('pendingUid', '==', user.uid).limit(96).get();
    const items = [];
    for (const doc of snapshot.docs) {
      const raw = doc.data();
      if (raw.recipient !== user.uid || raw.validUntil <= clock() || !['pending', 'saving'].includes(raw.state)) continue;
      try {
        const proposal = await db.runTransaction(async tx => {
          const current = await context(tx, input, user.uid);
          const row = (await tx.get(doc.ref)).data();
          if (!row || !['pending', 'saving'].includes(row.state)) return null;
          await review(tx, current, user, row);
          return row;
        });
        if (!proposal) continue;
        // Freeze the revision the human actually saw. Never rebase a stale approval
        // onto a concurrent edit just because the user re-opened the conversation.
        if (proposal.action === 'patch' && !proposal.expectedRevision) {
          const record = await call(token, proposal.dataset, { action: 'latest', record: proposal.record }, { via: proposal.grant });
          checkCurrent(!record.archived && record.partition === 'default');
          const captured = await db.runTransaction(async tx => {
            const row = (await tx.get(doc.ref)).data();
            checkCurrent(row?.state === 'pending' && row.digest === proposal.digest);
            if (row.expectedRevision) return row;
            const frozen = { expectedRevision: record.reference.revision, previous: record.value };
            tx.update(doc.ref, frozen);
            return frozen;
          });
          Object.assign(proposal, captured);
        }
        const { id, title, dataset, action, fields, requester, teamOwned, botName, sharedBotId, validUntil } = proposal;
        items.push({ id, title, action, dataset, fields, requester, teamOwned, botName, sharedBotId,
          canDecide: true, expiresAt: validUntil, ...(proposal.value ? { value: proposal.value } : {}),
          ...(proposal.state === 'saving' ? { saving: true, savingMode: proposal.savingMode } : {}),
          ...(proposal.record ? { record: proposal.record, previous: proposal.previous } : {}) });
      } catch (error) {
        if (![403, 404, 409].includes(error.status)) throw error;
      }
    }
    return items;
  }

  async function publish(user, token, input, proposal, operation, selected) {
    const { dataset, title, sharedBotId, botRevision, membership, fields, audienceDigest } = proposal;
    const schema = asSchema(proposal);
    const published = await visualizations.publishDatasetCard(user, token, { ...locationOf(input), dataset, title: title.slice(0, 80),
      schema, operation, mode: selected, audienceDigest, membership,
      ...(proposal.grant ? { accessChange: operation } : {}) });
    const card = (await rowRef(db, published.messageId, published.reference.version).get()).data();
    checkCurrent(card?.status === 'active');
    return { active: true, dataset, title, sharedBotId, botRevision, fields, membership,
      audience: card.audience, ...(card.channelReaders ? { channelReaders: card.channelReaders, channelMode: card.channelMode } : {}),
      mode: selected, messageId: published.messageId, version: published.reference.version, grant: published.binding.grant };
  }

  async function decide(user, token, input) {
    const { request } = input;
    const decision = await db.runTransaction(async tx => {
      const env = await context(tx, input, user.uid);
      const ref = proposals(env.access.ref).doc(request.id);
      const row = (await tx.get(ref)).data();
      requireAccess(row?.recipient === user.uid);
      const selected = row.teamOwned ? (request.mode ?? 'live') : 'edit';
      const choice = key([request.decision, row.action === 'create' ? selected : null]);
      if (row.choice && row.choice !== choice) fail(409, 'DATA_CONFLICT');
      if (['approved', 'denied'].includes(row.state)) return { status: row.state };
      if (row.state === 'conflict') fail(409, 'DATA_CONFLICT');
      const binding = await review(tx, env, user, row);
      if (request.decision === 'deny') {
        tx.update(ref, { state: 'denied', pendingUid: null, validUntil: 0, choice });
        return { status: 'denied' };
      }
      requireAccess(process.env.LINGXI_CONVERSATION_DATA !== '0');
      if (row.action === 'patch') checkCurrent(row.expectedRevision > 0);
      if (row.state === 'pending') tx.update(ref, { state: 'saving', choice, savingMode: selected });
      return { ref, row, binding, selected, choice };
    });
    if (decision.status) return decision;
    const { ref, row, binding, selected, choice } = decision;
    const { dataset, action, value } = row;
    const create = action === 'create';
    const op = step => key(['conversation', row.id, choice, step]);
    // Persist progress after each Core receipt. If an acknowledgement itself
    // was lost, the deterministic operation id recovers the same receipt.
    if (create && !row.tableCreated) {
      await call(token, dataset, { action: 'create', ...(row.teamOwned ? { team: input.teamId } : {}), schema: asSchema(row) },
        { operation: op('create') });
      await ref.update({ tableCreated: true });
    }
    if (value && !row.initialRecordSaved) {
      const command = action === 'patch'
        ? { action: 'patch', record: row.record, changes: value, expectedRevision: row.expectedRevision }
        : { action: 'put', record: op('record'), value, expectedRevision: 0 };
      try {
        await call(token, dataset, { ...command, schemaVersion: create ? 1 : binding.schemaVersion, partition: 'default' },
          { ...(create ? {} : { via: row.grant }), operation: op('write'), agent: { kind: 'bot', id: row.sharedBotId } });
        if (create) await ref.update({ initialRecordSaved: true });
      } catch (error) {
        // A revision conflict requires a fresh preview, never a silent retry with a newer revision.
        if (action === 'patch' && error.status === 409) {
          await db.runTransaction(async tx => {
            const latest = (await tx.get(ref)).data();
            if (latest?.state === 'saving' && latest.choice === choice) {
              tx.update(ref, { state: 'conflict', pendingUid: null, validUntil: 0 });
            }
          });
        }
        throw error;
      }
    }
    const published = create ? await publish(user, token, input, row, op('card'), selected) : undefined;
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if (current.state === 'approved') return;
      checkCurrent(current.state === 'saving' && current.choice === choice);
      if (published) {
        const target = bindings(ref.parent.parent).doc(dataset);
        const old = (await tx.get(target)).data();
        checkCurrent(!old || old.grant === published.grant);
        tx.set(target, { ...published, schemaVersion: 1 });
      }
      tx.update(ref, { state: 'approved', pendingUid: null, validUntil: 0, savedAt: clock() });
    });
    return { status: 'approved' };
  }

  function resumable(row, env, uid) {
    return row.pendingUid === uid && row.generation === env.access.generation
      && (row.mode === 'revoke' || (row.membership === env.membership
        && row.dutyRevision === (env.access.member.dutyRevision ?? 0)));
  }

  // Bind an explicit new decision to the failed operation and today's audience.
  function recoveryToken(old, env, uid) {
    return key([old.change, old.dataset, old.grant, uid, env.access.generation,
      env.access.member.dutyRevision ?? 0, env.membership]);
  }

  // A change replaces only this conversation grant. The immutable old card is
  // revoked first. Repeating an interrupted publication resumes the same operation.
  async function change(user, token, input) {
    const { request } = input;
    const { dataset, grant, mode, operation } = request;
    const receipt = key([input.teamId, input.conversationId, user.uid, operation]);
    const intent = key([dataset, grant, mode, input.generation]);
    const change = await db.runTransaction(async tx => {
      const env = await context(tx, input, user.uid);
      const { ref } = env.access;
      const journal = accessChanges(ref).doc(receipt);
      const target = bindings(ref).doc(dataset);
      const [root, source, current, saved] = await tx.getAll(db.doc('datasetV2/' + dataset), grantRef(db, dataset, grant), target, journal);
      const meta = root.data(), old = current.data(), share = source.data();
      requireAccess(!meta?.deleted && isOwner(meta, env.access, user.uid) && share?.destination?.team === input.teamId
        && share.destination.conversation === input.conversationId && share.reference?.kind === 'dataset');
      if (saved.exists) {
        const previous = saved.data();
        if (previous.intent !== intent) fail(409, 'DATA_CONFLICT');
        checkCurrent(previous.status !== 'superseded');
        if (previous.status) return { status: previous.status };
        checkCurrent(resumable(previous, env, user.uid));
      } else {
        checkCurrent(old?.grant === grant && share.visualization?.message === old.messageId);
        const interrupted = !old.active && old.change ? accessChanges(ref).doc(old.change) : null;
        if (interrupted) {
          const prior = (await tx.get(interrupted)).data();
          checkCurrent(prior?.grant === grant && prior.dataset === dataset && !prior.status);
          if (mode !== 'revoke') checkCurrent(prior.mode !== 'revoke' && !resumable(prior, env, user.uid));
          tx.update(interrupted, { status: 'superseded', pendingUid: null, expiresAt: new Date(clock() + 7 * 86400000) });
        } else checkCurrent(share.status !== 'revoked' && old.active);
        if (mode !== 'revoke') {
          const renewal = interrupted ? recoveryToken(old, env, user.uid) : renewalFor(old, share, env, user.uid);
          checkCurrent(request.renewal === renewal);
          if (renewal) requireAccess(meta.owner.kind === 'team' || Boolean(interrupted));
          else requireAccess(covers(old, env) && old.mode !== mode && share.issuer === user.uid);
          checkCurrent(meta.schemaVersion === old.schemaVersion);
        }
        tx.create(journal, { intent, createdAt: clock(), pendingUid: user.uid, generation: input.generation,
          dutyRevision: env.access.member.dutyRevision ?? 0, dataset, grant, mode, operation, membership: env.membership, title: old.title,
          messageId: share.visualization?.message ?? null, alias: share.visualization?.binding ?? null });
        tx.update(target, { active: false, change: receipt });
      }
      if (saved.exists) checkCurrent(old?.grant === grant && old.change === receipt);
      return { target, journal, old, audienceDigest: env.audienceDigest, membership: env.membership };
    });
    if (change.status) return change;
    await call(token, dataset, { action: 'revokeShare', grant });
    if (mode !== 'revoke') {
      await publish(user, token, input, { ...change.old, membership: change.membership,
        audienceDigest: change.audienceDigest }, receipt, mode);
      checkCurrent((await change.journal.get()).data()?.status === 'updated');
      return { status: 'updated' };
    }
    await db.runTransaction(async tx => {
      const saved = (await tx.get(change.journal)).data();
      if (saved.status === 'revoked') return;
      const now = (await tx.get(change.target)).data();
      checkCurrent(now?.grant === grant && now.change === receipt);
      tx.delete(change.target);
      tx.update(change.journal, { status: 'revoked', pendingUid: null, expiresAt: new Date(clock() + 7 * 86400000) });
    });
    return { status: 'revoked' };
  }

  async function interrupted(user, input, env) {
    const { ref } = env.access;
    const { messageId, alias } = input.request;
    const pendingAccess = [], recoveries = [];
    if (env.access.thread.kind === 'channel' && env.access.member.role !== 'owner') return { pendingAccess, recoveries };
    const snapshot = await bindings(ref).where('active', '==', false).get();
    const rows = snapshot.docs.map(doc => doc.data()).filter(old => old.change && (!messageId || old.messageId === messageId));
    for (let start = 0; start < rows.length; start += 40) {
      const batch = rows.slice(start, start + 40);
      const docs = await db.getAll(...batch.flatMap(old => [db.doc('datasetV2/' + old.dataset), accessChanges(ref).doc(old.change)]));
      for (const [i, old] of batch.entries()) {
        const meta = docs[2 * i].data(), row = docs[2 * i + 1].data();
        if (meta?.deleted || !isOwner(meta, env.access, user.uid) || row?.status || row?.grant !== old.grant
            || row.dataset !== old.dataset || (alias && alias !== row.alias)) continue;
        const { dataset, grant, title, mode, operation } = row;
        if (resumable(row, env, user.uid)) {
          pendingAccess.push({ dataset, grant, title, mode, operation });
        } else {
          const canChangeMode = mode !== 'revoke' && meta.schemaVersion === old.schemaVersion;
          recoveries.push({ dataset, grant, title, mode: old.mode, canManage: true, canChangeMode,
            ...(canChangeMode ? { renewal: recoveryToken(old, env, user.uid) } : {}) });
        }
      }
    }
    return { pendingAccess, recoveries };
  }

  async function client(user, token, raw) {
    const input = clientRequest.parse(raw);
    if (input.request.action === 'decide') return decide(user, token, input);
    if (input.request.action === 'access') return change(user, token, input);
    // Idle foreground polling only needs the current viewer. Full membership
    // is checked inside review() for each actual approval and each mutation.
    const env = await db.runTransaction(tx => context(tx, input, user.uid, { audienceNeeded: !input.request.pendingOnly }));
    const [grants, waiting, { pendingAccess, recoveries }] = await Promise.all([
      input.request.pendingOnly ? [] : listGrants(user, token, input, env),
      input.request.messageId ? [] : pending(user, token, input, env),
      input.request.pendingOnly ? { pendingAccess: [], recoveries: [] } : interrupted(user, input, env),
    ]);
    return { grants: [...grants, ...recoveries], proposals: waiting, pendingAccess };
  }

  return { client, worker };
}
