import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createReportGateway } from './lingxi-data-reports.mjs';

export const LINGXI_DATA_BASELINE = '4905f6ac3bbc997932d5024d7df52c0b5883f481';

// Only what Data sources and reports (until D1) still use. Plain v1 datasets are frozen: nothing here reads or writes them.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const teamScope = z.object({ kind: z.literal('team'), teamId: id, conversationId: id, generation: positive }).strict();
const discovery = z.object({
  scope: teamScope, command: z.object({ action: z.literal('datasets') }).strict(),
}).strict();
const grant = z.object({ uid: z.string().min(1).max(128), generation: positive,
  access: z.enum(['read', 'edit', 'manage']) }).strict();
const teamBinding = z.object({
  kind: z.literal('team'), teamId: id, conversationId: id, audience: z.array(grant).max(500),
}).strict();

export class LingxiDataError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function deny() {
  throw new LingxiDataError(403, 'DATA_ACCESS_REQUIRED');
}

// The binding is server-maintained. A client-provided Team ID, conversation ID or dataset ID alone conveys no permission.
export async function authorizeDataBinding(tx, db, uid, requestScope, dataset, write, manage = false) {
  const binding = (await tx.get(db.doc(`lingxiDataBindings/${dataset}`))).data();
  const result = teamBinding.safeParse(binding);
  if (!result.success || result.data.teamId !== requestScope.teamId
    || result.data.conversationId !== requestScope.conversationId) deny();
  const canEdit = await teamConversationAccess(tx, db, uid, requestScope);
  const entry = result.data.audience.find(value => value.uid === uid && value.generation === requestScope.generation);
  if (!entry || (write && (entry.access === 'read' || !canEdit)) || (manage && entry.access !== 'manage')) deny();
}

async function teamConversationAccess(tx, db, uid, requestScope) {
  const ref = db.doc(`teams/${requestScope.teamId}`);
  const [team, member, thread] = await tx.getAll(ref, ref.collection('members').doc(uid),
    ref.collection('conversations').doc(requestScope.conversationId));
  const current = member.data();
  const conversation = thread.data();
  if (team.data()?.state !== 'active' || !current || !conversation?.memberUids?.includes(uid)) deny();
  if (current.generation !== requestScope.generation) throw new LingxiDataError(409, 'STALE_MEMBERSHIP');
  return conversation.participants?.includes(`user:${uid}`) === true;
}

/**
 * The Team datasets bound to this conversation. Reports are published into one of them (and a Bot's report review reads one), so
 * until D1 replaces that with Dataset v2 captures this listing stays. It only names bindings: no record of a plain v1 dataset is read.
 */
function visibleDatasets(db, uid, requestScope) {
  return db.runTransaction(async tx => {
    const canEdit = await teamConversationAccess(tx, db, uid, requestScope);
    const results = await tx.get(db.collection('lingxiDataBindings').where('conversationId', '==', requestScope.conversationId));
    const datasets = [];
    for (const row of results.docs) {
      const binding = teamBinding.safeParse(row.data());
      if (!binding.success || binding.data.teamId !== requestScope.teamId || !id.safeParse(row.id).success) continue;
      const entry = binding.data.audience.find(value => value.uid === uid && value.generation === requestScope.generation);
      if (entry) datasets.push({ dataset: row.id, access: canEdit ? entry.access : 'read' });
    }
    return { datasets };
  });
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function readTeamAudience(tx, db, uid, scope, editors) {
  const team = db.doc(`teams/${scope.teamId}`);
  const member = id => team.collection('members').doc(id);
  const [teamDoc, selfDoc, threadDoc] = await tx.getAll(team, member(uid), team.collection('conversations').doc(scope.conversationId));
  const self = selfDoc.data(), conversation = threadDoc.data();
  if (teamDoc.data()?.state !== 'active' || !['owner', 'admin'].includes(self?.role)
    || !conversation?.participants?.includes('user:' + uid) || !conversation.memberUids?.includes(uid)) deny();
  if (self.generation !== scope.generation) throw new LingxiDataError(409, 'STALE_MEMBERSHIP');
  if (conversation.memberUids.length > 500 || new Set(editors).size !== editors.length
    || editors.some(editor => !conversation.participants.includes('user:' + editor) || !conversation.memberUids.includes(editor))) {
    throw new LingxiDataError(400, 'INVALID_DATA_REQUEST');
  }
  const readers = [...new Set(conversation.memberUids)].filter(reader => reader !== uid).sort();
  if (readers.some(reader => !id.safeParse(reader).success)) deny();
  const members = readers.length ? await tx.getAll(...readers.map(member)) : [];
  if (members.some(doc => editors.includes(doc.id) && !doc.exists)) deny();
  const audience = [{ uid, generation: self.generation, access: 'manage' }];
  for (const row of members) {
    if (!row.exists) continue;
    const generation = positive.safeParse(row.data().generation);
    if (!generation.success) deny();
    audience.push({ uid: row.id, generation: generation.data, access: editors.includes(row.id) ? 'edit' : 'read' });
  }
  return { audience, audienceRevision: digest([scope.teamId, scope.conversationId, audience]) };
}

export function createPinnedDataClient(endpoint, fetchRequest = fetch) {
  const upstream = new URL(endpoint);
  if (upstream.protocol !== 'https:' || upstream.username || upstream.password
    || upstream.pathname !== '/' || upstream.search || upstream.hash) throw new Error('Expected an HTTPS Data service origin');
  const url = new URL('/v1/data', upstream);
  return async function forward(token, operation, input, taskToken) {
    let result;
    try {
      result = await fetchRequest(url, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
          ...(taskToken ? { 'X-Lingxi-Task-Token': taskToken } : {}) },
        body: JSON.stringify({ operation: operation ?? null, command: input }),
        signal: AbortSignal.timeout(18_000),
      });
    } catch {
      throw new LingxiDataError(503, 'DATA_UNAVAILABLE');
    }
    if (!result.ok) {
      const errors = { 400: 'INVALID_DATA_REQUEST', 401: 'DATA_ACCESS_REQUIRED', 403: 'DATA_ACCESS_REQUIRED',
        404: 'DATA_NOT_FOUND', 409: 'DATA_CONFLICT', 507: 'DATA_CAPACITY' };
      const code = errors[result.status] ?? 'DATA_UNAVAILABLE';
      throw new LingxiDataError(code === 'DATA_UNAVAILABLE' ? 503 : result.status, code);
    }
    try { return await result.json(); }
    catch { throw new LingxiDataError(503, 'DATA_UNAVAILABLE'); }
  };
}

export function createLingxiDataGateway({ db }) {
  const reports = createReportGateway({ db, readTeamAudience });

  // Anything else is an unknown command, like every command the plain datasets used to have.
  return async function forwardLingxiData(uid, _token, raw) {
    if (['reportContext', 'prepareReport', 'publishReport', 'limitReportReader', 'getReport', 'openReportReview'].includes(raw?.command?.action)) {
      return reports(uid, _token, raw);
    }
    const discover = discovery.safeParse(raw);
    if (discover.success) return visibleDatasets(db, uid, discover.data.scope);
    throw new LingxiDataError(400, 'INVALID_DATA_REQUEST');
  };
}
