import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LingxiDataError } from './data-error.mjs';

const approvalMs = 5 * 60_000;
const receiptMs = 24 * 60 * 60_000;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const resource = { page: id, version: z.string().regex(/^[a-f0-9]{64}$/u) };
const session = z.uuid();
const bounds = { x: z.number().min(0).max(1440), y: z.number().min(0).max(900) };
const event = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tap'), ...bounds }).strict(),
  z.object({ kind: z.literal('select'), start: z.object(bounds).strict(), end: z.object(bounds).strict() }).strict(),
  z.object({ kind: z.literal('selection') }).strict(),
  z.object({ kind: z.literal('scroll'), ...bounds, dy: z.number().min(-2000).max(2000) }).strict(),
  z.object({ kind: z.literal('text'), text: z.string().max(8192) }).strict(),
  z.object({ kind: z.literal('composition'), text: z.string().max(1024) }).strict(),
  z.object({ kind: z.literal('key'), key: z.string().max(32), shift: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('focusNode'), node: z.number().int().positive().max(2_147_483_647) }).strict(),
]);
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('mount'), ...resource, dimensions: z.object({
    width: z.number().int().min(176).max(1440), height: z.number().int().min(160).max(900),
  }).strict() }).strict(),
  z.object({ action: z.enum(['refresh', 'close']), ...resource, session }).strict(),
  z.object({ action: z.literal('input'), ...resource, session, event }).strict(),
  z.object({ action: z.enum(['approve', 'deny']), ...resource, session, id }).strict(),
]);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fail(status, code) {
  throw new LingxiDataError(status, code);
}

export function createDatasetRender({ origin, secret, authorization, pages, db, fetchRequest = fetch }) {
  if (!origin || !pages) return undefined;
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:' || endpoint.href !== endpoint.origin + '/' ||
      (authorization ? typeof authorization !== 'function' || secret !== undefined : !/^[A-Za-z0-9_-]{43}$/u.test(secret ?? ''))) {
    throw new Error('Expected the private renderer origin and a scoped service credential');
  }
  async function render(path, body) {
    const response = await fetchRequest(new URL(path, endpoint), { method: 'POST', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/json', Authorization: authorization ? await authorization() : 'Bearer ' + secret },
      body: JSON.stringify(body) });
    const result = await response.json();
    if (response.status === 404) fail(410, 'RENDER_GONE');
    if (response.status === 429) fail(429, 'RENDER_QUOTA');
    if (response.status === 409) fail(409, 'RENDER_BUSY');
    if (!response.ok || result.error) fail(503, 'RENDER_UNAVAILABLE');
    return result;
  }

  // Session-independent, viewer-scoped confirmations contain no row values.
  // Use the same TTL collection group as pending approvals.
  function receipt(target, intent) {
    return db.doc(`datasetRenderApprovals/${hash([target.owner, target.scope])}/datasetRenderPending/${hash([intent.alias, intent.operation])}`);
  }

  async function fold(frame, target, view, request, user, token) {
    const selectedText = request.action === 'input' && request.event.kind === 'selection' ? frame.selectedText : undefined;
    const pending = db.collection(`datasetRenderApprovals/${hash([target.owner, target.scope, target.session])}/datasetRenderPending`);
    const queue = [...(frame.actions ?? [])];
    async function settle(id, outcome) {
      frame = await render('/frame', { ...target, command: { action: 'result', id, ...outcome, actionsOnly: true } });
      queue.push(...(frame.actions ?? []));
    }
    for (let step = 0; step < 32; step++) {
      if (!queue.length && !frame.png) {
        frame = await render('/frame', { ...target, command: { action: 'frame', deferFrame: true } });
        queue.push(...(frame.actions ?? []));
      }
      if (!queue.length) break;
      const action = queue.shift();
      if (!action || !id.safeParse(action.id).success || Buffer.byteLength(JSON.stringify(action)) > 32_768) continue;
      if (action.kind === 'state') {
        const outcome = await pages.execute(user, token, { action: 'saveState', page: request.page, version: request.version,
          expected: action.expected, state: action.state }).then(result => ({ result }), error => ({
          error: error.status === 409 ? 'PAGE_STATE_CHANGED' : 'PAGE_STATE_REJECTED',
        }));
        await settle(action.id, outcome);
        continue;
      }
      const policy = view.actions[action.alias];
      if (!Object.hasOwn(view.actions, action.alias)) continue;
      const intent = { action: 'invoke', page: request.page, version: request.version, alias: action.alias,
        ...(action.operation ? { operation: action.operation } : {}), parameters: action.parameters ?? {} };
      if (policy.mode === 'putRecord' || policy.mode === 'startTask') {
        if (!id.safeParse(intent.operation).success || (policy.mode === 'startTask' && Object.keys(intent.parameters).length)) {
          await settle(action.id, { error: 'INVALID_DATA_REQUEST' });
          continue;
        }
        if (action.kind === 'receipt') {
          const saved = (await receipt(target, intent).get()).data();
          const status = saved && saved.expiresAt.toMillis() > Date.now() ? saved.status : 'unknown';
          await settle(action.id, { result: { operation: intent.operation, status } });
          continue;
        }
        if (!Number.isSafeInteger(action.expiresAt) || action.expiresAt <= Date.now()) {
          await settle(action.id, { error: 'RENDER_APPROVAL_CHANGED' });
          continue;
        }
        const expiresAt = new Date(Math.min(action.expiresAt, Date.now() + approvalMs));
        const ref = pending.doc(action.id);
        await db.runTransaction(async tx => {
          const old = (await tx.get(ref)).data();
          if (!old) tx.create(ref, { status: 'pending', intent: JSON.stringify(intent), expiresAt });
        });
        continue;
      }
      if (action.kind === 'receipt') {
        await settle(action.id, { error: 'INVALID_DATA_REQUEST' });
        continue;
      }
      const outcome = await pages.execute(user, token, intent).then(result => ({ result }), () => ({ error: 'DATA_ACCESS_REQUIRED' }));
      await settle(action.id, outcome);
    }
    if (!frame.png || queue.length) frame = await render('/frame', { ...target,
      command: { action: 'frame', captureOnly: true, ...(queue.length ? { deferredActions: queue } : {}) } });

    const approvals = (await pending.where('status', '==', 'pending')
      .where('expiresAt', '>', new Date()).limit(32).get()).docs.flatMap(doc => {
      const row = doc.data();
      if (row.decision || (row.expiresAt?.toMillis?.() ?? 0) <= Date.now()) return [];
      const intent = JSON.parse(row.intent), policy = view.actions[intent.alias];
      return [policy.mode === 'startTask' ?
        { id: doc.id, expiresAt: row.expiresAt.toMillis(), mode: 'startTask', alias: intent.alias, bot: policy.bot, prompt: policy.prompt } :
        { id: doc.id, expiresAt: row.expiresAt.toMillis(), mode: 'putRecord', alias: intent.alias, record: policy.record, parameters: intent.parameters }];
    });
    if (typeof frame.png !== 'string' || frame.png.length > 4 * 1024 * 1024 || !Array.isArray(frame.accessibility)) {
      fail(503, 'RENDER_UNAVAILABLE');
    }
    return { session: target.session, png: frame.png, accessibility: frame.accessibility, approvals,
      ...(queue.length ? { moreActions: true } : {}),
      ...(typeof selectedText === 'string' && selectedText.length <= 8192 ? { selectedText } : {}) };
  }

  return async (user, token, raw) => {
    const request = input.parse(raw);
    const target = { owner: hash(user.uid), scope: hash([request.page, request.version]), session: request.session };
    if (request.action === 'close') return render('/close', target);
    const mount = request.action === 'mount';
    async function verify(final = false) {
      try {
        return await pages.verifyRenderer(user, token, request.page, request.version, final);
      } catch (failure) {
        await render('/close', target).catch(() => undefined);
        throw failure;
      }
    }
    const view = mount ? await pages.openForRenderer(user, token, request.page, request.version) : await verify();
    target.tenant = hash(view.tenant);
    try {
      let frame;
      if (mount) {
        const result = await render('/open', { ...target, approvalMs, bundle: view.bundle, state: view.state === null ? null : JSON.parse(view.state),
          stateVersion: view.stateVersion, dimensions: request.dimensions, deferFrame: true });
        target.session = session.parse(result.session);
        frame = result;
      } else if (request.action === 'approve' || request.action === 'deny') {
        const pending = db.doc(`datasetRenderApprovals/${hash([target.owner, target.scope, target.session])}/datasetRenderPending/${request.id}`);
        const decision = request.action;
        const approval = await db.runTransaction(async tx => {
          const row = (await tx.get(pending)).data();
          if (!row || (row.expiresAt?.toMillis?.() ?? 0) <= Date.now() || (row.decision && row.decision !== decision)) {
            fail(409, 'RENDER_APPROVAL_CHANGED');
          }
          if (!row.decision) tx.update(pending, { status: 'decided', decision });
          return row;
        });
        const intent = JSON.parse(approval.intent);
        if (decision === 'approve') {
          const { executing } = await render('/frame', { ...target, command: { action: 'executing', id: request.id } });
          if (!executing) {
            // A delivered result no longer has a callback. Only a recorded decision can be replayed.
            if (!approval.decision || !approval.completed) fail(409, 'RENDER_APPROVAL_CHANGED');
            frame = await render('/frame', { ...target, command: { action: 'frame', deferFrame: true } });
            const result = await fold(frame, target, view, request, user, token);
            await verify(true);
            return result;
          }
        }
        const outcome = decision === 'deny' ? { error: 'DATA_ACTION_DENIED' } :
          await pages.executeApprovedAction(user, token, intent).then(result => ({ result }), failure => {
            if (![400, 403, 404, 409].includes(failure.status)) throw failure;
            return { error: 'DATA_ACTION_REJECTED' };
          });
        const confirmation = receipt(target, intent);
        await db.runTransaction(async tx => {
          const saved = (await tx.get(confirmation)).data();
          tx.update(pending, { completed: true });
          if (saved?.status === 'committed') return;
          tx.set(confirmation, { status: outcome.error ? (decision === 'deny' ? 'denied' : 'rejected') : 'committed',
            expiresAt: new Date(Date.now() + receiptMs) });
        });
        frame = await render('/frame', { ...target, command: { action: 'result', id: request.id, ...outcome, deferFrame: true } });
      } else {
        frame = await render('/frame', { ...target, command: request.action === 'input' ?
          { action: 'input', event: request.event, deferFrame: true } : { action: 'frame', deferFrame: true } });
      }
      const result = await fold(frame, target, view, request, user, token);
      await verify(true);
      return mount ? { ...result, title: view.title } : result;
    } catch (failure) {
      if (mount && target.session) await render('/close', target).catch(() => undefined);
      throw failure;
    }
  };
}
