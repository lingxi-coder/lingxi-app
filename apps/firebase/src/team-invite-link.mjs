import { createHash, randomBytes } from 'node:crypto';
import { FieldPath } from 'firebase-admin/firestore';
import { z } from 'zod';

export const inviteCode = z.string().regex(/^[A-Za-z0-9_-]{32}$/u);
export const inviteId = z.string().regex(/^[a-f0-9]{64}$/u);
export const inviteOptions = {
  name: z.string().trim().min(1).max(80),
  maxUses: z.number().int().min(1).max(50),
  ttlSeconds: z.number().int().min(3600).max(604800),
};

export const newInviteCode = () => randomBytes(24).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export function inviteStatus(link, now) {
  if (!link) return 'invalid';
  if (link.revoked === true) return 'revoked';
  if (link.revoked !== false) return 'invalid';
  if (link.expiresAt.toMillis() <= now) return 'expired';
  if (link.uses >= link.maxUses) return 'exhausted';
  return 'active';
}
export const availableInvite = (link, now) => inviteStatus(link, now) === 'active';
export function inviteView(doc) {
  const { name, code, expiresAt, maxUses, uses, revoked } = doc.data();
  return { id: doc.id, name, code, expiresAt: expiresAt.toDate().toISOString(), maxUses, uses, revoked };
}

const invitePageSize = 50;

export async function readInvitePage(tx, collection, { afterInviteId, role, view = inviteView } = {}) {
  const visible = role ? collection.where('role', '==', role) : collection;
  let query = visible.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
  if (afterInviteId !== undefined) {
    const cursor = await tx.get(collection.doc(afterInviteId));
    if (!cursor.exists || (role && cursor.get('role') !== role) || cursor.get('createdAt') === undefined) return null;
    query = query.startAfter(cursor);
  }
  const { docs } = await tx.get(query.limit(invitePageSize + 1));
  const invites = docs.slice(0, invitePageSize).map(view);
  return { invites, ...(docs.length > invitePageSize ? { nextInviteId: docs[invitePageSize - 1].id } : {}) };
}
