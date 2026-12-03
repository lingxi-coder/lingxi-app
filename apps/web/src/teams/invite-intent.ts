import { inviteCode } from '../../../../packages/teams';
import type { ChannelInvite } from '../../../../packages/teams/channel-settings';

const key = 'lingxi.teams.inviteIntent.1';
const channelKey = 'lingxi.teams.channelInviteIntent.1';
const lifetime = 7 * 24 * 60 * 60 * 1000;
type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** A pending invitation survives registration, closed tabs and refresh. The
 * backend still checks expiry/revocation and joining always needs confirmation. */
export function readInviteIntent(url: string, storage: StoragePort, now = Date.now(), projectId?: string): string {
  const incoming = inviteCode(url, projectId);
  if (incoming) return incoming;
  try {
    const raw: unknown = JSON.parse(storage.getItem(key) ?? 'null');
    if (raw && typeof raw === 'object' && 'code' in raw && 'expiresAt' in raw
      && typeof raw.code === 'string' && inviteCode(raw.code) === raw.code
      && typeof raw.expiresAt === 'number' && Number.isSafeInteger(raw.expiresAt)
      && raw.expiresAt > now && raw.expiresAt <= now + lifetime) return raw.code;
    storage.removeItem(key);
  } catch { /* A denied browser store does not prevent an in-page invitation. */ }
  return '';
}
export function retainInviteIntent(code: string, storage: StoragePort, now = Date.now()): boolean {
  if (!code || inviteCode(code) !== code) return false;
  try {
    // Refreshing must not extend the local lifetime of the same invitation.
    const old = JSON.parse(storage.getItem(key) ?? 'null') as { code?: unknown; expiresAt?: unknown } | null;
    if (old?.code === code && typeof old.expiresAt === 'number' && old.expiresAt > now && old.expiresAt <= now + lifetime) return true;
    storage.setItem(key, JSON.stringify({ code, expiresAt: now + lifetime }));
    return true;
  } catch { return false; }
}
export function clearInviteIntent(storage: StoragePort, expectedCode: string): void {
  if (inviteCode(expectedCode) !== expectedCode) return;
  try {
    const current: unknown = JSON.parse(storage.getItem(key) ?? 'null');
    if (current && typeof current === 'object' && 'code' in current && current.code === expectedCode) storage.removeItem(key);
  } catch { /* The visible intent is cleared by its owner. */ }
}

function validChannelInvite(value: unknown): value is ChannelInvite {
  if (!value || typeof value !== 'object') return false;
  const { teamId, conversationId, code } = value as Partial<ChannelInvite>;
  const id = /^[A-Za-z0-9_-]{8,64}$/u;
  return typeof teamId === 'string' && id.test(teamId) && typeof conversationId === 'string' && id.test(conversationId)
    && typeof code === 'string' && inviteCode(code) === code;
}

function savedChannelInvite(storage: StoragePort, now: number): { invite: ChannelInvite; expiresAt: number } | undefined {
  try {
    const value: unknown = JSON.parse(storage.getItem(channelKey) ?? 'null');
    if (value && typeof value === 'object' && 'invite' in value && validChannelInvite(value.invite)
      && 'expiresAt' in value && typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt)
      && value.expiresAt > now && value.expiresAt <= now + lifetime) return { invite: value.invite, expiresAt: value.expiresAt };
  } catch { /* Storage can be unavailable while the URL is still readable. */ }
}

function sameChannelInvite(left: ChannelInvite, right?: ChannelInvite): boolean {
  return left.teamId === right?.teamId && left.conversationId === right.conversationId && left.code === right.code;
}

export function readChannelInviteIntent(search: string, storage: StoragePort, now = Date.now()): ChannelInvite | undefined {
  const query = new URLSearchParams(search);
  const incoming = { teamId: query.get('channelTeam'), conversationId: query.get('channel'), code: query.get('channelCode') };
  if (validChannelInvite(incoming)) return incoming;
  const saved = savedChannelInvite(storage, now);
  if (saved) return saved.invite;
  try { storage.removeItem(channelKey); } catch { /* Unavailable storage has no continuation to read. */ }
}

export function retainChannelInviteIntent(invite: ChannelInvite, storage: StoragePort, now = Date.now()): void {
  if (!validChannelInvite(invite) || sameChannelInvite(invite, savedChannelInvite(storage, now)?.invite)) return;
  try { storage.setItem(channelKey, JSON.stringify({ invite, expiresAt: now + lifetime })); } catch { /* The current URL still carries the intent. */ }
}

export function clearChannelInviteIntent(invite: ChannelInvite, storage: StoragePort, now = Date.now()): void {
  if (!sameChannelInvite(invite, savedChannelInvite(storage, now)?.invite)) return;
  try { storage.removeItem(channelKey); } catch { /* The page clears its visible intent independently. */ }
}
