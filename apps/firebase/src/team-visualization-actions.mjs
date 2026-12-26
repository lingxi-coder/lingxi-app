import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { pooled } from './async-work.mjs';
import { LingxiDataError } from './data-error.mjs';
import { conversationRef, fail, id, key } from './team-visualization-contract.mjs';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const uid = z.string().min(1).max(128).regex(/^[^/\u0000-\u001f\u007f]+$/u);
const channel = { teamId: id, conversationId: id };
const app = { appId: id, releaseDigest: digest };
const tool = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const policy = z.object({
  ...channel, ...app, owner: uid, dataset: id, grant: id, alias: id,
  tool,
  revisionField: id, fields: z.array(id).min(1).max(8),
}).strict().refine(entry => new Set(entry.fields).size === entry.fields.length && !entry.fields.includes(entry.revisionField));
const positive = z.number().int().positive();
const result = z.enum(['applied', 'conflict', 'rejected']);
const claimRequest = z.object({ action: z.literal('claimAppAction'), ...channel, ...app, tool: tool.optional() }).strict();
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
    // The server-pinned policy fingerprint already includes owner, app and release, including on old jobs.
    const eligible = [...rules].filter(([, rule]) => matches(rule, input, user));
    // Older workers omit the tool. Never lease to one when this release routes to multiple tools.
    if (!input.tool && new Set(eligible.map(([, rule]) => rule.tool)).size > 1) fail(400, 'INVALID_DATA_REQUEST');
    const allowed = eligible.filter(([, rule]) => !input.tool || rule.tool === input.tool).map(([fingerprint]) => fingerprint);
    if (!allowed.length) fail(403, 'DATA_ACCESS_REQUIRED');
    const now = clock(), pages = [];
    // Firestore permits at most 30 alternatives per query. Merge in queue order across policy groups.
    for (let start = 0; start < allowed.length; start += 30) {
      pages.push(jobs(input).where('policy', 'in', allowed.slice(start, start + 30))
        .where('availableAt', '<=', now).orderBy('availableAt').select('availableAt').limit(16).get());
    }
    const candidates = (await Promise.all(pages)).flatMap(page => page.docs)
      .sort((a, b) => a.get('availableAt') - b.get('availableAt') || a.id.localeCompare(b.id));
    for (const candidate of candidates.slice(0, 16)) {
      const claimed = await db.runTransaction(async tx => {
        const request = (await tx.get(candidate.ref)).data();
        if (!request || request.result || request.availableAt > clock()) return;
        const rule = rules.get(request.policy);
        if (rule && (!matches(rule, input, user) || (input.tool && rule.tool !== input.tool))) return;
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

  // Removed policies have no polling client. Retire unleased or expired leases independently of claims.
  async function sweep() {
    const now = clock();
    const due = await db.collectionGroup('visualizationActions').where('availableAt', '<=', now)
      .orderBy('availableAt').select('policy', 'deadline').limit(64).get();
    const obsolete = job => !rules.has(job.policy) || job.deadline <= now;
    await pooled(due.docs.filter(doc => obsolete(doc.data())), doc => db.runTransaction(async tx => {
      const current = (await tx.get(doc.ref)).data();
      if (current && !current.result && current.availableAt <= now && obsolete(current)) {
        tx.update(doc.ref, { availableAt: FieldValue.delete(), lease: FieldValue.delete(), result: 'rejected', expiresAt: expire() });
      }
    }));
  }

  return { pinned, policyFor, patch, claim, finish, sweep };
}
