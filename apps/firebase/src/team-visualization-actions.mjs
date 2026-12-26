import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { LingxiDataError } from './data-error.mjs';
import { conversationRef, fail, id, key } from './team-visualization-contract.mjs';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const uid = z.string().min(1).max(128).regex(/^[^/\u0000-\u001f\u007f]+$/u);
const channel = { teamId: id, conversationId: id };
const app = { appId: id, releaseDigest: digest };
const policy = z.object({
  ...channel, ...app, owner: uid, dataset: id, grant: id, alias: id,
  tool: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  revisionField: id, fields: z.array(id).min(1).max(8),
}).strict().refine(entry => new Set(entry.fields).size === entry.fields.length && !entry.fields.includes(entry.revisionField));
const positive = z.number().int().positive();
const result = z.enum(['applied', 'conflict', 'rejected']);
const claimRequest = z.object({ action: z.literal('claimAppAction'), ...channel, ...app }).strict();
const finishRequest = z.object({ action: z.literal('finishAppAction'), ...channel, ...app, job: id, lease: id, result }).strict();
export const appActionRequests = [claimRequest, finishRequest];

const lifetime = 5 * 60_000;
const leaseTime = 25_000;
const retained = 24 * 60 * 60_000;
const fieldsOf = (rule, changes) => Object.keys(changes).length > 0 && Object.entries(changes).every(([field, value]) =>
  rule.fields.includes(field) && typeof value === 'string' && Buffer.byteLength(value) <= 640);

// The deployment selects a single app release and tool for each approved grant.
// The guest can propose values through an existing editable binding.
export function createVisualizationActions({ db, policies, clock }) {
  const entries = z.array(policy).max(64).parse(policies ? JSON.parse(policies) : []);
  const rules = new Map(entries.map(entry => [key(entry), entry]));
  const find = (input, binding, anyAlias = false) => {
    if (binding.mode !== 'edit' || binding.reference.kind !== 'dataset') return;
    return entries.find(rule => rule.teamId === input.teamId && rule.conversationId === input.conversationId
      && (anyAlias || rule.alias === binding.alias) && rule.dataset === binding.reference.dataset && rule.grant === binding.grant);
  };
  const pinned = (input, bindings) => Object.fromEntries(bindings.flatMap(binding => {
    // Renaming a binding must not turn a managed grant into a direct write.
    const rule = find(input, binding) ?? find(input, binding, true);
    return rule ? [[binding.alias, key(rule)]] : [];
  }));
  function policyFor(input, binding, row) {
    const stored = row.appActions ?? {};
    const fingerprint = Object.hasOwn(stored, binding.alias) ? stored[binding.alias] : undefined;
    const rule = find(input, binding);
    return {
      managed: fingerprint !== undefined || Boolean(find(input, binding, true)),
      approved: rule && key(rule) === fingerprint ? fingerprint : undefined,
    };
  }
  const jobs = input => conversationRef(db, input).collection('visualizationActions');
  const matches = (rule, input, user) => rule && rule.owner === user.uid && rule.teamId === input.teamId
    && rule.conversationId === input.conversationId && rule.appId === input.appId && rule.releaseDigest === input.releaseDigest;
  const finalized = status => ({ status, ...(status === 'conflict' ? { code: 'DATA_CONFLICT' } : {}) });
  const expire = () => new Date(clock() + retained);

  async function authority(tx, input, user, fingerprint, authorize, action) {
    const { row, descriptor } = await authorize(tx, input, user, action);
    const binding = descriptor.bindings.find(candidate => candidate.alias === input.alias);
    const rule = binding && find(input, binding);
    if (row.appActions?.[input.alias] !== fingerprint || !rule || key(rule) !== fingerprint) {
      fail(403, 'DATA_ACCESS_REQUIRED');
    }
    return binding;
  }

  async function patch(input, user, fingerprint, read, authorize) {
    const rule = rules.get(fingerprint);
    if (!rule || !input.operation || !fieldsOf(rule, input.request.changes)) fail(403, 'DATA_ACCESS_REQUIRED');
    const { teamId, conversationId, generation, message, version, alias, operation } = input;
    const request = input.request;
    const location = { teamId, conversationId, generation, message, version, alias };
    const job = key([location, user.uid, operation]);
    const ref = jobs(input).doc(job);
    const intent = key([fingerprint, request]);
    function checked(previous) {
      if (previous.intent !== intent) fail(409, 'DATA_CONFLICT');
      return previous;
    }
    const existing = await db.runTransaction(async tx => {
      await authority(tx, input, user, fingerprint, authorize, request);
      const previous = (await tx.get(ref)).data();
      return previous && checked(previous);
    });
    if (!existing) {
      const snapshot = await read({ action: 'read', record: request.record });
      const row = snapshot.data?.records?.[0];
      if (snapshot.access !== 'edit' || !row || row.archived || row.partition !== request.partition
          || row.reference?.record !== request.record || !positive.safeParse(row.value?.[rule.revisionField]).success
          || Object.keys(request.changes).some(field => !Object.hasOwn(row.value, field))) fail(403, 'DATA_ACCESS_REQUIRED');
      if (row.reference.revision !== request.expectedRevision || snapshot.schemaVersion !== request.schemaVersion) fail(409, 'DATA_CONFLICT');
      await db.runTransaction(async tx => {
        await authority(tx, input, user, fingerprint, authorize, request);
        const previous = (await tx.get(ref)).data();
        if (previous) { checked(previous); return; }
        const now = clock();
        tx.create(ref, { location, actor: user.uid, policy: fingerprint, intent, record: request.record, partition: request.partition,
          revision: row.value[rule.revisionField], changes: request.changes, availableAt: now, deadline: now + lifetime, expiresAt: expire() });
      });
    }
    const end = Date.now() + 6_000;
    let current = existing;
    while (!current?.result && Date.now() < end) {
      await sleep(400);
      current = (await ref.get()).data();
    }
    await db.runTransaction(tx => authority(tx, input, user, fingerprint, authorize, request));
    if (current?.result === 'conflict') fail(409, 'DATA_CONFLICT');
    if (current?.result === 'rejected') fail(403, 'DATA_ACCESS_REQUIRED');
    return { ...finalized(current?.result ?? 'pending'), operation: job };
  }

  async function claim(input, user, authorize) {
    if (!entries.some(rule => matches(rule, input, user))) fail(403, 'DATA_ACCESS_REQUIRED');
    const poll = jobs(input).where('availableAt', '<=', clock()).orderBy('availableAt').limit(16);
    for (const candidate of (await poll.get()).docs) {
      const claimed = await db.runTransaction(async tx => {
        const request = (await tx.get(candidate.ref)).data();
        if (!request || request.result || request.availableAt > clock()) return;
        const rule = rules.get(request.policy);
        if (rule && !matches(rule, input, user)) return;
        let valid = Boolean(rule && request.deadline > clock() && fieldsOf(rule, request.changes));
        if (valid) {
          try {
            await authority(tx, request.location, { uid: request.actor }, request.policy, authorize, request);
          } catch (error) {
            if (!(error instanceof LingxiDataError) || ![403, 409].includes(error.status)) throw error;
            valid = false;
          }
        }
        if (!valid) {
          tx.update(candidate.ref, { availableAt: FieldValue.delete(), lease: FieldValue.delete(), result: 'rejected', expiresAt: expire() });
          return;
        }
        const lease = randomUUID();
        tx.update(candidate.ref, { lease, availableAt: clock() + leaseTime });
        return { job: candidate.id, lease, tool: rule.tool, record: request.record, partition: request.partition,
          revision: request.revision, actor: request.actor, changes: request.changes };
      });
      if (claimed) return { action: claimed };
    }
    return { action: null };
  }

  async function finish(input, user) {
    const ref = jobs(input).doc(input.job);
    return db.runTransaction(async tx => {
      const request = (await tx.get(ref)).data();
      if (!request || !matches(rules.get(request.policy), input, user)) fail(403, 'DATA_ACCESS_REQUIRED');
      if (request.lease !== input.lease || (request.result && request.result !== input.result)) fail(409, 'DATA_CONFLICT');
      if (!request.result) tx.update(ref, { availableAt: FieldValue.delete(), result: input.result, expiresAt: expire() });
      return finalized(input.result);
    });
  }

  return { pinned, policyFor, patch, claim, finish };
}
