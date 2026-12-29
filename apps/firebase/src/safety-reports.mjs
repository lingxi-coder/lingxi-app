import { z } from 'zod';
import { digest } from './inbox-keys.mjs';

const day = 86_400_000;
const reportInput = z.strictObject({
  reportId: z.uuid().transform(id => id.toLowerCase()),
  kind: z.enum(['ai', 'message', 'user', 'bot']),
  reason: z.enum(['harmful', 'abuse', 'privacy', 'other']),
  details: z.string().trim().min(1).max(2000).refine(s => /[^\p{C}\s]/u.test(s)),
  anonymous: z.boolean().optional()
});

// The reporter supplies a description, never an automatic transcript, screenshot,
// model key, account id or target to ban. An unreviewed report cannot take action.
export async function recordReport(db, input, uid, address, time) {
  const { reportId, kind, reason, details } = input;
  const window = Math.floor(time / day);
  const key = uid ? ['user', uid] : ['guest', address];
  const quota = db.doc('safetyReportQuota/' + digest(window, ...key));
  const ref = db.doc('safetyReports/' + digest(uid ?? null, reportId));
  const fence = uid && db.collection('accountDeletionRequests').doc(uid);
  return db.runTransaction(async tx => {
    if (fence && (await tx.get(fence)).exists) return 403;
    const prior = await tx.get(ref);
    if (prior.exists) {
      const saved = prior.data();
      return saved.kind === kind && saved.reason === reason && saved.details === details ? 200 : 409;
    }
    const used = (await tx.get(quota)).data()?.count ?? 0;
    if (used >= (uid ? 30 : 10)) return 429;
    tx.set(quota, { count: used + 1, expiresAt: new Date(time + 2 * day) });
    tx.create(ref, {
      reportId, kind, reason, details, ...(uid && { reporterUid: uid }),
      state: 'open', createdAt: new Date(time), reviewDueAt: new Date(time + day),
      expiresAt: new Date(time + 90 * day)
    });
    return 200;
  });
}

export function createSafetyHandler({ db, verifyToken, origins, now = Date.now }) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const fail = (status, code) => res.status(status).json({ ok: false, code });
    if (req.path !== '/v1/safety/reports') return fail(404, 'NOT_FOUND');
    const origin = req.get('origin');
    if (origin && !origins.includes(origin)) return fail(403, 'ORIGIN_DENIED');
    if (origin) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'POST');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      return res.status(204).send();
    }
    if (req.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED');
    if (!req.is('application/json')) return fail(415, 'JSON_REQUIRED');
    if (req.rawBody.length > 16384) return fail(413, 'REPORT_TOO_LARGE');
    const parsed = reportInput.safeParse(req.body);
    if (!parsed.success) return fail(400, 'INVALID_REPORT');
    const input = parsed.data;
    const auth = req.get('authorization');
    let uid;
    if (input.anonymous) {
      if (auth !== undefined) return fail(400, 'AMBIGUOUS_REPORTER');
      if (!req.ip) return fail(503, 'TRY_AGAIN');
    } else {
      const token = /^Bearer (\S+)$/i.exec(auth ?? '')?.[1];
      if (!token) return fail(401, 'SIGN_IN_REQUIRED');
      try {
        uid = (await verifyToken(token)).uid;
      } catch {
        return fail(401, 'SIGN_IN_REQUIRED');
      }
      if (!uid || uid.includes('/')) return fail(401, 'SIGN_IN_REQUIRED');
    }
    try {
      const time = now();
      const status = await recordReport(db, input, uid, req.ip, time);
      if (status === 429) {
        res.set('Retry-After', String(Math.ceil((day - time % day) / 1000)));
        return fail(429, 'REPORT_LIMIT');
      }
      if (status === 403) return fail(403, 'DELETION_PENDING');
      if (status === 409) return fail(409, 'REPORT_CONFLICT');
      return res.status(200).json({ ok: true, reportId: input.reportId });
    } catch {
      // Neither an application error nor an exception should echo the description.
      return fail(503, 'TRY_AGAIN');
    }
  };
}
