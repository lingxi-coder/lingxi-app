import { createHash, randomBytes } from 'node:crypto';
import { readableAttachment } from './team-attachments.mjs';
import { voicePresentation } from './team-attachment-presentation.mjs';
import { attachmentLimits } from './team-attachment-limits.mjs';
import { isMediaType } from './team-media-format.mjs';
import { SharedBotError, SharedBotsStore } from './shared-bots.mjs';

export const TEAM_MEDIA_PATH = '/v1/teams/media';
const ticketMs = 10 * 60_000;
const ticketPattern = /^[A-Za-z0-9_-]{32}$/u;
const tickets = db => db.collection('teamMediaTickets');
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (status, code) => { throw new SharedBotError(status, code); };

async function authorize(db, tx, scope) {
  const team = db.doc(`teams/${scope.teamId}`);
  const [teamDoc, member] = await tx.getAll(team, team.collection('members').doc(scope.uid));
  if (teamDoc.data()?.state !== 'active' || !member.exists) fail(403, 'MEMBERSHIP_REQUIRED');
  if (member.get('generation') !== scope.generation) fail(409, 'STALE_MEMBERSHIP');
  const source = await readableAttachment(new SharedBotsStore(db), {
    tx, team, identity: scope, attachmentId: scope.attachmentId,
  });
  if (!isMediaType(source.upload.mime)) fail(400, 'ATTACHMENT_TYPE');
  return source;
}

export async function issueTeamMediaTicket(db, clock, user, { teamId, generation, attachmentId }) {
  const token = randomBytes(24).toString('base64url');
  const scope = { uid: user.uid, teamId, generation, attachmentId, expiresAt: clock() + ticketMs };
  return db.runTransaction(async tx => {
    const { ref, upload } = await authorize(db, tx, scope);
    let presentation = upload.presentation;
    // Legacy voice notes can supply their first waveform as soon as a viewer opens them.
    if (!presentation && upload.mime === 'audio/wav') {
      const refs = Array.from({ length: upload.parts }, (_, index) => ref.collection('parts').doc(String(index)));
      const parts = await tx.getAll(...refs);
      if (parts.every(part => part.exists)) {
        presentation = voicePresentation(Buffer.concat(parts.map(part => Buffer.from(part.get('data'), 'base64'))));
        if (presentation) tx.update(ref, { presentation });
      }
    }
    tx.create(tickets(db).doc(hash(token)), scope);
    return { token, expiresAt: scope.expiresAt, ...(upload.poster ? { poster: upload.poster } : {}),
      ...(presentation ? { presentation } : {}) };
  });
}

export async function sweepTeamMediaTickets(db, now = Date.now()) {
  const expired = await tickets(db).where('expiresAt', '<=', now).limit(400).get();
  if (expired.empty) return;
  const batch = db.batch();
  for (const doc of expired.docs) batch.delete(doc.ref);
  await batch.commit();
}

// A small byte-bounded cache of immutable upload parts, consulted only after authorizing a request.
const parts = new Map();
const cacheLimit = 16 * 1024 * 1024;
let cachedBytes = 0;
async function partBytes({ ref, upload }, index) {
  const key = `${ref.path}:${upload.sha256}:${index}`;
  const hit = parts.get(key);
  if (hit) {
    parts.delete(key);
    parts.set(key, hit);
    return hit;
  }
  const data = (await ref.collection('parts').doc(String(index)).get()).get('data');
  if (typeof data !== 'string') fail(410, 'ATTACHMENT_REVOKED');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length !== Math.min(attachmentLimits.partBytes, upload.byteLength - index * attachmentLimits.partBytes)) {
    fail(410, 'ATTACHMENT_DAMAGED');
  }
  if (parts.has(key)) return bytes;
  while (cachedBytes + bytes.length > cacheLimit) {
    const [oldest, value] = parts.entries().next().value;
    cachedBytes -= value.length;
    parts.delete(oldest);
  }
  parts.set(key, bytes);
  cachedBytes += bytes.length;
  return bytes;
}

function byteRange(header, length) {
  if (!header) return { start: 0, end: length - 1 };
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const first = match[1] ? Number(match[1]) : undefined, last = match[2] ? Number(match[2]) : undefined;
  if ([first, last].some(value => value !== undefined && !Number.isSafeInteger(value))) return;
  const start = first ?? Math.max(0, length - last), end = first === undefined ? length - 1 : Math.min(length - 1, last ?? length - 1);
  if (start <= end) return { start, end };
}

export async function streamTeamMedia(db, clock, request, token, headers) {
  if (!ticketPattern.test(token ?? '')) fail(401, 'SIGN_IN_REQUIRED');
  const source = await db.runTransaction(async tx => {
    const scope = (await tx.get(tickets(db).doc(hash(token)))).data();
    if (!scope || scope.expiresAt <= clock()) fail(401, 'INVALID_SESSION');
    return authorize(db, tx, scope);
  }, { readOnly: true });
  const { byteLength, mime } = source.upload;
  const head = request.method === 'HEAD', range = head ? null : request.headers.get('Range');
  const bounds = byteRange(range, byteLength);
  headers.set('Cache-Control', 'private, no-store, no-transform');
  headers.set('Accept-Ranges', 'bytes');
  if (!bounds) {
    headers.set('Content-Range', `bytes */${byteLength}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = bounds, size = attachmentLimits.partBytes;
  let first = head ? undefined : await partBytes(source, Math.floor(start / size));
  headers.set('Content-Type', mime);
  headers.set('Content-Length', String(end - start + 1));
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${byteLength}`);
  let offset = start;
  const body = head ? null : new ReadableStream({
    async pull(controller) {
      if (request.signal.aborted) { controller.close(); return; }
      const index = Math.floor(offset / size), at = offset % size;
      const bytes = first ?? await partBytes(source, index);
      first = undefined;
      const chunk = bytes.subarray(at, Math.min(bytes.length, at + end - offset + 1));
      offset += chunk.length;
      controller.enqueue(chunk);
      if (offset > end) controller.close();
    },
  });
  return new Response(body, { headers, status: range ? 206 : 200 });
}
