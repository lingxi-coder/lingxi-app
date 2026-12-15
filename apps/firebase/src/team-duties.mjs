import { z } from 'zod';

export const teamDuties = ['editProfile', 'manageMembers', 'manageInvites', 'assignChannelDuties'];
export const channelDuties = ['editProfile', 'manageMembers', 'manageAccess', 'approveMembers', 'manageInvites', 'managePosting', 'manageBots'];
export const archivedChannelKind = 'archivedChannel';

export const dutyList = duties => z.array(z.enum(duties)).max(duties.length)
  .refine(values => new Set(values).size === values.length);

export const hasTeamDuty = (member, duty) => member?.role === 'owner'
  || (member?.role === 'admin' && member.duties?.includes(duty) === true);

export function activeChannelGeneration(channel, uid, participants) {
  const principal = `user:${uid}`;
  if (!(participants ? participants.has(principal) : channel.participants?.includes(principal))) return 0;
  const generation = channel.channelMemberGenerations?.[principal];
  return Number.isSafeInteger(generation) && generation > 0 ? generation : 0;
}

export function requireChannelGeneration(channel, uid, expected, fail) {
  if (channel.kind !== 'channel') {
    if (expected !== undefined) fail(400, 'INVALID_INPUT');
    return undefined;
  }
  const active = activeChannelGeneration(channel, uid);
  if (!active || expected !== active) fail(409, 'STALE_CHANNEL_MEMBERSHIP');
  return active;
}

export function channelGrant(channel, uid, member) {
  const key = `user:${uid}`, grant = channel.channelGrants?.[key];
  if (!member || !channel.participants.includes(key)) return { duties: [], delegate: false };
  if (member.role === 'owner') return { duties: channelDuties, delegate: false };
  return grant?.generation === member.generation ? grant : { duties: [], delegate: false };
}
