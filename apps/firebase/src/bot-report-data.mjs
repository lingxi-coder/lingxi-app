import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LingxiDataError } from './data-error.mjs';
import { DATA_PROTOCOL_VERSION } from './dataset-resource.mjs';
import { SharedBotError, SharedBotsStore } from './shared-bots.mjs';

/**
 * What a Team Bot's host may do with a dataset in a task: read a report that was shared into the task's conversation, and open a review
 * case for one of its groups. It is the whole Bot data path (the Bot's own tool names are `TeamDataRead` and `TeamDataWrite`).
 *
 * Authority is Dataset v2's own. The Bot has no grant of its own: the host calls Core with its user's token, so a report is offered only if
 * that user can read it through a share in this conversation (`discover` for the conversation, then `openReport` through that share).
 * The Bot's published scope and the Chat's narrowing (`bot-scope.mjs`) still come first, and each call checks the running task again.
 * A report share that narrows any one reader (`readers`) is not offered: the Bot's answer goes to the whole conversation, so it may
 * only use what every member can already read.
 */
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const label = z.string().min(1).max(160).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
const hostProof = { teamId: id, generation, deploymentId: id, hostId: id, accountEpoch: generation,
  taskId: id, permitId: id, expectedLastChangeSeq: cursor };
export const readReport = z.object({ action: z.literal('getReport'), dataset: id, release: id.nullable(),
  after: label.optional(), limit: z.number().int().min(1).max(50).optional() }).strict();
export const reviewReport = z.object({ action: z.literal('openReportReview'), dataset: id, release: id, group: label }).strict();
const offerRequest = z.object({ action: z.literal('botDataOffers'), ...hostProof }).strict();
const operationRequest = z.object({
  action: z.literal('botDataOperation'), ...hostProof, accessVersion: generation,
  operation: z.discriminatedUnion('action', [readReport, reviewReport]),
  stepId: id.optional(),
}).strict();

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxOperations = 32;
const maxPages = 4;
const maxGroupPages = 90;

function deny(status = 403, code = 'DATA_ACCESS_REQUIRED') {
  throw new LingxiDataError(status, code);
}

/** `core(token, body)` is the Dataset gateway's command (`createDatasetGateway(...).command`). */
export function createBotReportData({ db, core, clock = Date.now }) {
  const store = new SharedBotsStore(db, clock);
  const call = (token, dataset, command) => core(token, { protocol: DATA_PROTOCOL_VERSION, dataset, command });

  async function taskAuthority(tx, team, uid, proof) {
    const [teamDoc, member] = await tx.getAll(team, team.collection('members').doc(uid));
    if (teamDoc.data()?.state !== 'active' || member.data()?.generation !== proof.generation) deny();
    const now = clock();
    try {
      const status = await store.taskContext({
        tx, team, identity: { uid, generation: proof.generation }, command: { action: 'validateTask', payload: proof }, now,
      });
      if (!status.deployment.ready || status.deployment.onlineUntil <= now) deny();
      return status;
    } catch (error) {
      if (error instanceof SharedBotError) deny();
      throw error;
    }
  }
  const authorize = (uid, proof) => db.runTransaction(tx => taskAuthority(tx, db.collection('teams').doc(proof.teamId), uid, proof));

  /** The reports shared into the task's conversation that the host's user reads through a share every member reads alike. */
  async function sharedReports(token, proof, status) {
    const destination = { team: proof.teamId, conversation: status.task.conversationId };
    const found = [];
    let after;
    for (let page = 0; page < maxPages; page++) {
      const result = await call(token, '', { action: 'discover', scope: { kind: 'conversation', destination }, limit: 50, ...(after ? { after } : {}) });
      for (const { reference, via } of result.resources) {
        if (reference?.kind === 'reportRelease' && typeof via === 'string' && id.safeParse(via).success) {
          found.push({ dataset: reference.dataset, release: reference.release, via });
        }
      }
      if (!result.cursor) break;
      after = result.cursor;
    }
    const grants = found.length ? await db.getAll(...found.map(entry => db.doc(`datasetV2/${entry.dataset}/grants/${entry.via}`))) : [];
    const uniform = found.map((entry, index) => ({ ...entry, grant: grants[index].data() }))
      .filter(({ grant }) => grant && Object.keys(grant.readers ?? {}).length === 0);
    const messages = uniform.length ? await db.getAll(...uniform.map(({ grant }) =>
      db.doc(`teams/${proof.teamId}/conversations/${status.task.conversationId}/messages/${grant.message}`))) : [];
    return uniform.map(({ dataset, release, via }, index) => ({ dataset, release, via, seq: messages[index].data()?.seq ?? 0 }));
  }
  const scopeRow = (status, dataset) => status.scope.datasets.find(row => row.dataset === dataset);
  const canReview = (status, row) => Boolean(row?.write && row.reportReview && status.deployment.capabilities.writeOperations);

  async function offers(uid, token, raw) {
    const parsed = offerRequest.safeParse(raw);
    if (!parsed.success) deny(400, 'INVALID_DATA_REQUEST');
    const proof = parsed.data;
    const status = await authorize(uid, proof);
    if (!status.scope.datasets.length) return { datasets: [] };
    let reports;
    try { reports = await sharedReports(token, proof, status); }
    catch (error) { if (error instanceof LingxiDataError && [401, 403, 404].includes(error.status)) return { datasets: [] }; throw error; }
    const datasets = [];
    for (const row of status.scope.datasets) {
      if (!reports.some(report => report.dataset === row.dataset)) continue;
      // Core re-authorizes every read, so the access version carries nothing but the shape the host already checks.
      datasets.push({ dataset: row.dataset, version: 1, write: canReview(status, row), ...(canReview(status, row) ? { reportReview: true } : {}) });
      if (datasets.length === 32) break;
    }
    return { datasets };
  }

  async function read(token, proof, status, operation) {
    const reports = (await sharedReports(token, proof, status)).filter(report => report.dataset === operation.dataset
      && (operation.release === null || report.release === operation.release));
    // The newest report shared into the conversation, by the sequence of its message.
    const report = reports.sort((a, b) => b.seq - a.seq)[0];
    if (!report) deny(404, 'DATA_NOT_FOUND');
    const { release, via } = report;
    const result = await core(token, { protocol: DATA_PROTOCOL_VERSION, dataset: operation.dataset, via,
      command: { action: 'openReport', release, ...(operation.after ? { after: operation.after } : {}), ...(operation.limit ? { limit: operation.limit } : {}) } });
    return { dataset: operation.dataset, release, ...result };
  }

  async function hasGroup(token, proof, status, { dataset, release, group }) {
    const { via } = (await sharedReports(token, proof, status)).find(report => report.dataset === dataset && report.release === release) ?? deny(404, 'DATA_NOT_FOUND');
    let after;
    for (let page = 0; page < maxGroupPages; page++) {
      const result = await core(token, { protocol: DATA_PROTOCOL_VERSION, dataset, via,
        command: { action: 'openReport', release, limit: 50, ...(after ? { after } : {}) } });
      if (result.groups.some(entry => entry.group === group)) return true;
      if (!result.cursor) return false;
      after = result.cursor;
    }
    return false;
  }

  async function operate(uid, token, raw) {
    const parsed = operationRequest.safeParse(raw);
    if (!parsed.success) deny(400, 'INVALID_DATA_REQUEST');
    const { operation, stepId, accessVersion, ...proof } = parsed.data;
    const review = operation.action === 'openReportReview';
    if (review !== Boolean(stepId)) deny(400, 'INVALID_DATA_REQUEST');
    const first = await authorize(uid, proof);
    const row = scopeRow(first, operation.dataset);
    if (!row || (review && !canReview(first, row))) deny();
    if (Math.floor(first.task.deadline / 1000) * 1000 <= clock()) deny();
    if (!review) return read(token, proof, first, operation);
    if (!await hasGroup(token, proof, first, operation)) deny();

    const team = db.collection('teams').doc(proof.teamId);
    const taskRef = team.collection('tasks').doc(proof.taskId);
    const receipt = team.collection('dataBotOperations').doc(hash(['data', proof.taskId, stepId]));
    const digest = hash([accessVersion, operation]);
    const key = hash([operation.release, operation.group, 'review']);
    return db.runTransaction(async tx => {
      const status = await taskAuthority(tx, team, uid, proof);
      const current = scopeRow(status, operation.dataset);
      if (!current || !canReview(status, current) || Math.floor(status.task.deadline / 1000) * 1000 <= clock()) deny();
      const previous = (await tx.get(receipt)).data();
      if (previous && previous.digest !== digest) deny(409, 'DATA_CONFLICT');
      if (previous) return { review: previous.review, state: 'open' };
      const usage = (await tx.get(taskRef)).data()?.operationCount;
      if (!cursor.safeParse(usage).success || usage >= maxOperations) deny(409, 'DATA_CAPACITY');
      tx.create(receipt, { digest, sharedBotId: status.task.sharedBotId, taskId: proof.taskId, dataset: operation.dataset,
        release: operation.release, group: operation.group, review: key });
      tx.update(taskRef, { operationCount: usage + 1 });
      return { review: key, state: 'open' };
    });
  }

  return { offers, operate };
}
