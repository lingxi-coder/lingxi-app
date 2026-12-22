import { createHash } from 'node:crypto';
import { z } from 'zod';

const id = z.string().uuid();
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const conn = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/u);
const sdp = z
  .string()
  .max(65536)
  .startsWith('v=0')
  .refine((v) => /^m=application /m.test(v) && !/^m=(?!application )/m.test(v) && !v.includes('\0'));
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('inspect') }).strict(),
  z.object({ action: z.literal('claim'), id, proof, label, model: label, bot: label }).strict(),
  z.object({ action: z.literal('publish'), id, proof, label }).strict(),
  z.object({ action: z.literal('offer'), id, conn, label, sdp }).strict(),
  z.object({ action: z.literal('answer'), id, proof, conn, sdp }).strict(),
  z.object({ action: z.literal('clear'), id, proof, conn }).strict(),
  z.object({ action: z.literal('release'), id, proof }).strict(),
]);
const digest = (text) => createHash('sha256').update(text).digest('hex');

/** Owner-only signalling. Media, user prompts and provider configuration never
 * enter the database. Heartbeat loss must not manufacture a release receipt. */
export async function voiceSeat(db, uid, raw, now = Date.now) {
  const m = command.parse(raw);
  const state = db.doc('users/' + uid + '/voiceState/current');
  const authority = db.doc('voiceAuthorities/' + uid);
  return db.runTransaction(async (tx) => {
    const current = (await tx.get(state)).data();
    if (m.action === 'inspect') {
      if (!current) return { available: true };
      return current.ready
        ? { id: current.id, label: current.label, bot: current.bot, model: current.model }
        : { busy: true };
    }
    const refuse = () => ({ ok: false });
    const ok = { ok: true };
    if (m.action === 'claim' && !current) {
      tx.set(authority, { id: m.id, owner: digest(m.proof) });
      tx.set(state, { id: m.id, label: m.label, bot: m.bot, model: m.model, ready: false });
      return ok;
    }
    if (current?.id !== m.id) return m.action === 'release' && !current ? ok : refuse();
    if (m.action === 'offer') {
      if (!current.ready || (current.offer && current.offer.until > now())) return refuse();
      tx.set(state, { ...current, offer: { conn: m.conn, label: m.label, sdp: m.sdp, until: now() + 25000 } });
      return ok;
    }
    const auth = (await tx.get(authority)).data();
    if (auth?.id !== m.id || auth.owner !== digest(m.proof)) return refuse();
    switch (m.action) {
      case 'publish':
        tx.update(state, { ready: true, label: m.label });
        break;
      case 'release':
        tx.delete(authority);
        tx.delete(state);
        break;
      case 'answer':
        if (current.offer?.conn !== m.conn || current.offer.until <= now() || current.offer.answer) return refuse();
        tx.update(state, { 'offer.answer': m.sdp });
        break;
      case 'clear': {
        if (current.offer?.conn !== m.conn) return refuse();
        const { offer, ...rest } = current;
        tx.set(state, rest);
        break;
      }
    }
    return ok;
  });
}
