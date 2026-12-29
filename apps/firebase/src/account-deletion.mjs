import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FieldValue } from 'firebase-admin/firestore';

const receiptId = z.uuidv4().toLowerCase();
const input = z.strictObject({
  confirm: z.literal(true), requestId: receiptId,
  appleAccessToken: z.string().min(1).max(4096).regex(/^\S+$/u).optional(),
});
const uidPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const minute = 60_000;
const day = minute * 1440;
const suspensionWindow = 120 * minute;
const queue = 'accountDeletionRequests';
const receipts = 'accountDeletionReceipts';
const receipt = (db, requestId) => db.collection(receipts).doc(createHash('sha256').update(requestId).digest('hex'));
const reviewItems = ['ownership', 'sharedContent', 'externalSystems', 'retention'];
const status = job => job ? { status: job.status, requestId: job.requestId } : { status: 'none' };

class RequestError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const reject = (code, message) => { throw new RequestError(code, message); };

// Mirrors the Firebase Auth SDK's revokeAccessToken request. The two bearer
// credentials must never enter the queue, request URL, logs or error responses.
export async function revokeApple(idToken, token, key = process.env.LINGXI_ACCOUNT_API_KEY, send = fetch) {
  if (!key) reject(503, 'apple_revocation_unavailable');
  let response;
  try {
    response = await send('https://identitytoolkit.googleapis.com/v2/accounts:revokeToken?key=' + encodeURIComponent(key), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ providerId: 'apple.com', tokenType: 'ACCESS_TOKEN', token, idToken }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { reject(503, 'apple_revocation_unavailable'); }
  if (!response.ok) reject(503, 'apple_revocation_unavailable');
}

async function authenticate(auth, value) {
  const idToken = /^Bearer (\S+)$/u.exec(value)?.[1];
  if (!idToken) reject(401, 'unauthorized');
  try {
    const claims = await auth.verifyIdToken(idToken, true);
    if (typeof claims.uid !== 'string' || !uidPattern.test(claims.uid) || claims.firebase?.tenant)
      reject(401, 'unauthorized');
    return { claims, idToken };
  } catch (error) {
    if (['auth/internal-error', 'auth/network-request-failed', 'app/network-error', 'auth/too-many-requests'].includes(error.code))
      reject(503, 'temporarily_unavailable');
    reject(401, 'unauthorized');
  }
}

class IdentityHold extends Error {}

// A successful revokeToken response covers one Apple subject, not all
// provider accounts that could subsequently be linked to this Firebase UID.
function appleSubject(user) {
  const providers = user.providerData?.filter(provider => provider.providerId === 'apple.com');
  if (!providers) throw new IdentityHold('provider_missing');
  if (!providers.length) return null;
  if (providers.length !== 1 || typeof providers[0].uid !== 'string' || !providers[0].uid.trim())
    throw new IdentityHold('apple_identity_invalid');
  return providers[0].uid;
}
function appleDigest(uid, subject) {
  return subject === null ? null : createHash('sha256').update(JSON.stringify(['apple.com', uid, subject])).digest('hex');
}

function verifyAppleSignIn(user, firebase) {
  const subject = appleSubject(user);
  const identities = firebase.identities?.['apple.com'];
  if (subject === null) {
    if (firebase.sign_in_provider === 'apple.com' || identities !== undefined)
      reject(409, 'apple_authorization_required');
  } else if (firebase.sign_in_provider !== 'apple.com' || !Array.isArray(identities)
      || identities.length !== 1 || identities[0] !== subject) reject(409, 'apple_authorization_required');
  return appleDigest(user.uid, subject);
}

function replay(existing, body, created, digest) {
  if (existing.created !== created || existing.appleSubjectDigest !== digest) reject(401, 'unauthorized');
  if (existing.requestId !== body.requestId) reject(409, 'invalid_request');
  return existing;
}

export function createAccountsHandler({ db, auth, remote, origins, now = Date.now, revoke = revokeApple }) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Origin');
    try {
      if (req.path !== '/v1/account/deletion') return res.status(404).json({ error: 'not_found' });
      const origin = req.headers.origin;
      if (origin && !origins.includes(origin)) reject(403, 'unauthorized');
      if (origin) res.set('Access-Control-Allow-Origin', origin);
      if (req.method === 'OPTIONS') {
        res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        return res.status(204).send();
      }
      if (!['POST', 'GET'].includes(req.method)) reject(405, 'invalid_request');
      const header = req.headers.authorization ?? '';
      if (req.method === 'GET' && header.startsWith('DeletionReceipt ')) {
        const secret = header.slice('DeletionReceipt '.length).toLowerCase();
        if (!receiptId.safeParse(secret).success) reject(401, 'unauthorized');
        const record = (await receipt(db, secret).get()).data();
        if (!record || record.expiresAt <= now()) return res.status(200).json(status());
        return res.status(200).json({ status: record.status, requestId: secret });
      }
      let body;
      if (req.method === 'POST') {
        if (!req.is('application/json') || req.rawBody?.length > 8192) reject(400, 'invalid_request');
        body = input.safeParse(req.body).data;
        if (!body) reject(400, 'invalid_request');
      }
      const { claims, idToken } = await authenticate(auth, header);
      const { uid, auth_time: login, firebase } = claims;
      const ref = db.collection(queue).doc(uid);
      const existing = (await ref.get()).data();
      const user = await auth.getUser(uid);
      const created = user.metadata.creationTime;
      if (user.uid !== uid || !Number.isFinite(Date.parse(created)) || user.disabled
          || existing && existing.created !== created) reject(401, 'unauthorized');
      if (!Number.isSafeInteger(login) || login * 1000 < Date.parse(created) || login * 1000 > now() + 30_000)
        reject(401, 'recent_login_required');
      // The initial status check guides reauthentication on an old session.
      // It must never return the private receipt, even with a fresh login.
      if (req.method === 'GET') return res.status(200).json({ status: existing?.status ?? 'none' });
      // The Teams session endpoint can mint custom tokens from older sessions.
      // Only an actual provider sign-in can attest to fresh user interaction.
      if (!['apple.com', 'google.com', 'password'].includes(firebase?.sign_in_provider)
          || now() - login * 1000 > 5 * minute) reject(401, 'recent_login_required');
      const appleSubjectDigest = verifyAppleSignIn(user, firebase);
      if (existing) return res.status(202).json(status(replay(existing, body, created, appleSubjectDigest)));
      if (appleSubjectDigest !== null) {
        if (!body.appleAccessToken) reject(409, 'apple_authorization_required');
        await revoke(idToken, body.appleAccessToken);
      } else if (body.appleAccessToken) reject(400, 'invalid_request');

      const job = await db.runTransaction(async tx => {
        const proof = receipt(db, body.requestId);
        const [old, taken] = await tx.getAll(ref, proof);
        if (old.exists) return replay(old.data(), body, created, appleSubjectDigest);
        if (taken.exists) reject(409, 'invalid_request');
        const at = now();
        const pending = { requestId: body.requestId, created, appleSubjectDigest, requestedAt: at,
          status: 'pending', stage: 'lock', nextAt: at, attempts: 0 };
        tx.create(ref, pending);
        tx.create(proof, { status: pending.status });
        return pending;
      });
      // Once accepted, even a failed lock or disconnected browser leaves a
      // durable retry. Never let the public function perform business erasure.
      const locked = await advanceDeletion({ db, auth, remote, now }, uid, true).catch(() => null);
      return res.status(202).json(status(locked ?? job));
    } catch (error) {
      if (error instanceof IdentityHold) return res.status(409).json({ error: 'apple_authorization_required' });
      if (error instanceof RequestError) return res.status(error.code).json({ error: error.message });
      return res.status(503).json({ error: 'temporarily_unavailable' });
    }
  };
}

function checkIdentity(user, uid, job, requireDisabled) {
  if (!user || user.uid !== uid || user.metadata.creationTime !== job.created)
    throw new IdentityHold('registration_changed');
  if (appleDigest(uid, appleSubject(user)) !== job.appleSubjectDigest)
    throw new IdentityHold('apple_identity_changed');
  if (requireDisabled && !user.disabled) throw new IdentityHold('account_reenabled');
  if (job.lockedAt && (Date.parse(user.metadata.lastSignInTime) > job.lockedAt
      || Date.parse(user.tokensValidAfterTime) > job.lockedAt)) throw new IdentityHold('session_changed');
  return user;
}

async function account(auth, uid, job, requireDisabled = true) {
  try {
    return checkIdentity(await auth.getUser(uid), uid, job, requireDisabled);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    // Only the final stage may recover a timeout after Auth deletion.
    if (job.stage !== 'finalize') throw new IdentityHold('account_missing');
  }
}

async function lock({ auth, remote }, uid, job) {
  const user = await account(auth, uid, job, false);
  if (!user.disabled) checkIdentity(await auth.updateUser(uid, { disabled: true }), uid, job, true);
  await auth.revokeRefreshTokens(uid);
  await account(auth, uid, job);
  await remote.ref().update({ ['accountDeletionRequests/' + uid]: true, ['remote-control/' + uid]: null });
}

// Scheduler and inline lock share a lease longer than either function timeout.
// Public callers cannot supply a UID, a stage, a review decision or a deadline.
export async function advanceDeletion(deps, uid, lockOnly = false) {
  const { db, auth, remote, cleanup, now = Date.now } = deps;
  if (!uidPattern.test(uid)) throw Error('Invalid account key');
  const ref = db.collection(queue).doc(uid);
  const lease = randomUUID();
  const job = await db.runTransaction(async tx => {
    const row = (await tx.get(ref)).data();
    if (!row || !Number.isSafeInteger(row.nextAt) || row.nextAt > now() || lockOnly && row.stage !== 'lock') return;
    tx.update(ref, { status: 'processing', lease, nextAt: now() + 10 * minute });
    tx.update(receipt(db, row.requestId), { status: 'processing' });
    return row;
  });
  if (!job) return;
  const finish = changes => db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (current?.lease !== lease) return;
    const proof = receipt(db, current.requestId);
    if (changes.status === 'completed') {
      tx.set(proof, { status: 'completed', expiresAt: now() + 30 * day });
      tx.delete(ref);
    } else {
      tx.update(proof, { status: changes.status });
      tx.update(ref, { attempts: 0, lease: null, ...changes });
    }
    return { requestId: current.requestId, status: changes.status };
  });
  try {
    if (job.stage === 'lock' || job.stage === 'identity_review') {
      await lock(deps, uid, job);
      return await finish({ stage: 'cleanup', status: 'pending', identityIssue: null, lockedAt: now(), nextAt: now() });
    }
    const user = await account(auth, uid, job);
    if (!Number.isSafeInteger(job.lockedAt) || job.lockedAt < job.requestedAt) throw new IdentityHold('lock_invalid');
    if (job.stage === 'review' && !reviewItems.every(key => job.reviews?.[key] === true))
      return await finish({ status: 'review_required', nextAt: now() + day });
    if (job.stage === 'cleanup' || job.stage === 'review') {
      // Repeat the sweep after sign-off to catch late deliveries and ensure
      // ownership was resolved before deleting the last membership index.
      const { more, owners } = await cleanup(uid);
      await account(auth, uid, job);
      if (more) return await finish({ status: 'pending', nextAt: now() });
      if (job.stage === 'cleanup' || owners.length) {
        return await finish({ stage: 'review', status: 'review_required', ownerTeams: owners,
          reviews: Object.fromEntries(reviewItems.map(key => [key, false])), nextAt: now() + day });
      }
      // Existing Firebase ID/custom tokens may survive revocation outside
      // Admin SDK endpoints. Keep the database fences through their lifetime.
      return await finish({ stage: 'finalize', status: 'pending', nextAt: Math.max(now(), job.lockedAt + suspensionWindow) });
    }
    if (job.stage !== 'finalize' || !reviewItems.every(key => job.reviews?.[key] === true))
      throw Error('Invalid stage');
    if (now() < job.lockedAt + suspensionWindow)
      return await finish({ status: 'pending', nextAt: job.lockedAt + suspensionWindow });
    if (user) await auth.deleteUser(uid);
    await remote.ref().update({ ['accountDeletionRequests/' + uid]: null, ['remote-control/' + uid]: null });
    return await finish({ status: 'completed' });
  } catch (error) {
    // A fresh operator decision must restore the schedule. Normal business
    // approvals cannot override an identity hold or its suspension reset.
    if (error instanceof IdentityHold) return finish({
      stage: 'identity_review', status: 'review_required', identityIssue: error.message,
      nextAt: FieldValue.delete(), lockedAt: null, reviews: {},
    });
    const attempts = job.attempts + 1;
    return finish({ status: 'failed', attempts, nextAt: now() + Math.min(day, minute * 2 ** Math.min(11, attempts)) });
  }
}

export async function sweepDeletions(deps) {
  const { db, now = Date.now } = deps;
  const start = now();
  const expired = await db.collection(receipts).where('expiresAt', '<=', start).limit(100).get();
  if (!expired.empty) {
    const batch = db.batch();
    for (const doc of expired.docs) batch.delete(doc.ref, { lastUpdateTime: doc.updateTime });
    await batch.commit();
  }
  const due = await db.collection(queue).where('nextAt', '<=', start).limit(20).get();
  let failed = 0;
  for (const doc of due.docs) {
    if (now() - start > 420_000) break;
    const result = await advanceDeletion(deps, doc.id);
    if (result?.status === 'failed') failed++;
  }
  if (failed) throw Error('Account deletion steps queued for retry');
}
