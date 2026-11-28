import { createHash } from 'node:crypto';
import { z } from 'zod';

import { authorizeDataBinding, LingxiDataError } from './lingxi-data.mjs';
import { dataId, generation } from './lingxi-data-sources.mjs';
import { SharedBotError, SharedBotsStore } from './shared-bots.mjs';
import { deliverReport, readReport, reviewReport } from './lingxi-data-reports.mjs';

/**
 * What a Team Bot's host may do with a dataset in a task: read a published report and open a review case. That is all of it since the
 * plain v1 datasets were frozen (D0): a Bot no longer reads, writes or hands off records through this path, and a dataset that holds no
 * report is not offered. A grant (`teams/{team}/sharedBots/{bot}/dataGrants/{dataset}`) still has to be live, and the Bot's published
 * scope and the Chat's narrowing (`bot-scope.mjs`) come first.
 */
const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const hostProof = { teamId: dataId, generation, deploymentId: dataId, hostId: dataId, accountEpoch: generation,
  taskId: dataId, permitId: dataId, expectedLastChangeSeq: cursor };
const offerRequest = z.object({ action: z.literal('botDataOffers'), ...hostProof }).strict();
const operationRequest = z.object({
  action: z.literal('botDataOperation'), ...hostProof, accessVersion: generation,
  operation: z.discriminatedUnion('action', [readReport, reviewReport]),
  stepId: dataId.optional(),
}).strict();

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

function deny(status = 403, code = 'DATA_ACCESS_REQUIRED') {
  throw new LingxiDataError(status, code);
}

export function createBotDataRecords({ db, clock = Date.now }) {
  const store = new SharedBotsStore(db, clock);
  const grants = (team, sharedBotId) => team.collection('sharedBots').doc(sharedBotId).collection('dataGrants');
  const reports = dataset => db.collection('lingxiReportSeries').doc(dataset);

  async function taskAuthority(tx, team, uid, proof) {
    const [teamDoc, member] = await tx.getAll(team, team.collection('members').doc(uid));
    if (teamDoc.data()?.state !== 'active' || member.data()?.generation !== proof.generation) deny();
    const now = clock();
    try {
      const status = await store.taskContext({
        tx, team, identity: { uid, generation: proof.generation }, command: { action: 'validateTask', payload: proof }, now,
      });
      if (status.privateDataSource || !status.deployment.ready || status.deployment.onlineUntil <= now) deny();
      return status;
    } catch (error) {
      if (error instanceof SharedBotError) deny();
      throw error;
    }
  }

  async function grantScope(tx, team, status, dataset, grant, write) {
    const { task, deployment } = status;
    if (!grant?.access || grant.conversationId !== task.conversationId || grant.botRevision !== deployment.revision
      || (write && (grant.access !== 'edit' || !deployment.capabilities.writeOperations))) deny();
    const target = { kind: 'team', teamId: team.id, conversationId: task.conversationId };
    const issuer = (await tx.get(team.collection('members').doc(grant.issuedBy.uid))).data();
    if (!['owner', 'admin'].includes(issuer?.role)) deny();
    await authorizeDataBinding(tx, db, grant.issuedBy.uid, { ...target, generation: grant.issuedBy.generation }, dataset, true, true);
    await authorizeDataBinding(tx, db, task.requester.uid, { ...target, generation: task.requester.generation }, dataset, write);
    return target;
  }

  async function offers(uid, raw) {
    const parsed = offerRequest.safeParse(raw);
    if (!parsed.success) deny(400, 'INVALID_DATA_REQUEST');
    const proof = parsed.data;
    const team = db.collection('teams').doc(proof.teamId);
    return db.runTransaction(async tx => {
      const status = await taskAuthority(tx, team, uid, proof);
      const found = await tx.get(grants(team, status.task.sharedBotId).where('conversationId', '==', status.task.conversationId));
      const datasets = [];
      for (const doc of found.docs) {
        if (!dataId.safeParse(doc.id).success) continue;
        // A grant is not enough: the Bot published this dataset, and this Chat has not narrowed it away.
        const allowed = status.scope.datasets.find(row => row.dataset === doc.id);
        if (!allowed) continue;
        // Only a dataset with a published report is offered: a plain v1 dataset is frozen.
        if (!(await tx.get(reports(doc.id))).exists) continue;
        const grant = doc.data();
        let write = allowed.write && grant.access === 'edit' && status.deployment.capabilities.writeOperations;
        if (write) {
          try { await grantScope(tx, team, status, doc.id, grant, true); }
          catch (error) { if (!(error instanceof LingxiDataError) || ![403, 409].includes(error.status)) throw error; write = false; }
        }
        if (!write) {
          try { await grantScope(tx, team, status, doc.id, grant, false); }
          catch (error) { if (!(error instanceof LingxiDataError) || ![403, 409].includes(error.status)) throw error; continue; }
        }
        datasets.push({ dataset: doc.id, version: grant.version, write,
          ...(write && grant.reportReview && allowed.reportReview ? { reportReview: true } : {}) });
        if (datasets.length === 32) break;
      }
      return { datasets };
    });
  }

  async function operate(uid, raw) {
    const parsed = operationRequest.safeParse(raw);
    if (!parsed.success) deny(400, 'INVALID_DATA_REQUEST');
    const { operation, stepId, accessVersion, ...proof } = parsed.data;
    const review = operation.action === 'openReportReview';
    if (review !== Boolean(stepId)) deny(400, 'INVALID_DATA_REQUEST');
    const { dataset } = operation;
    const team = db.collection('teams').doc(proof.teamId);
    const taskRef = team.collection('tasks').doc(proof.taskId);
    const receipt = review ? team.collection('dataBotOperations').doc(hash(['data', proof.taskId, stepId])) : null;
    const digest = hash([accessVersion, operation]);

    return db.runTransaction(async tx => {
      const status = await taskAuthority(tx, team, uid, proof);
      const { task } = status;
      // What the Bot published and this Chat leaves it comes first: outside it a live grant is not used, and a review needs its own flag.
      const allowed = status.scope.datasets.find(row => row.dataset === dataset);
      if (!allowed || (review && (!allowed.write || !allowed.reportReview))) deny();
      const grant = (await tx.get(grants(team, task.sharedBotId).doc(dataset))).data();
      if (grant?.version !== accessVersion) deny();
      const target = await grantScope(tx, team, status, dataset, grant, review);
      if (Math.floor(task.deadline / 1000) * 1000 <= clock()) deny();
      if (review && !grant.reportReview) deny();
      const previous = receipt ? (await tx.get(receipt)).data() : null;
      if (previous && previous.digest !== digest) deny(409, 'DATA_CONFLICT');
      const usage = receipt && !previous ? (await tx.get(taskRef)).data()?.operationCount : 0;
      if (!cursor.safeParse(usage).success || usage >= 32) deny(409, 'DATA_CAPACITY');
      const { requester, sharedBotId } = task;
      const value = await deliverReport(tx, db, requester.uid, { ...target, generation: requester.generation }, operation,
        { uid: requester.uid, sharedBotId, task: proof.taskId });
      if (receipt && !previous) {
        tx.create(receipt, { digest, sharedBotId, taskId: proof.taskId, review: value.review });
        tx.update(taskRef, { operationCount: usage + 1 });
      }
      return value;
    });
  }

  return { offers, operate };
}
