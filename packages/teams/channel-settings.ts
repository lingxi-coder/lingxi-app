import { teamInviteOrigin } from '../deep-links/index.js';
import type { InviteOptions, InvitePage } from './index.js';
import type { MessageScope, TeamConversation, TeamMessage } from './messages.js';

export interface ChannelPosting {
  mode: 'chat' | 'posts';
  senders: 'all' | 'selected';
  selected: string[];
  replies: 'all' | 'authors' | 'none';
}
export const DEFAULT_POSTING: ChannelPosting = { mode: 'chat', senders: 'all', selected: [], replies: 'all' };

export const CHANNEL_DUTIES = ['editProfile', 'manageMembers', 'manageAccess', 'approveMembers', 'manageInvites', 'managePosting', 'manageBots'] as const;
export type ChannelDuty = typeof CHANNEL_DUTIES[number];
export type ChannelAccess = { visibility: 'directory' | 'invite'; admission: 'direct' | 'approval' };
export type ChannelProfile = { title: string; description: string };
export type ChannelPatch<T> = { [K in keyof T]: Pick<T, K> & Partial<Omit<T, K>> }[keyof T];
export type ChannelGrant = { generation: number; duties: ChannelDuty[]; delegate: boolean; revision?: number };
export type DirectoryChannel = ChannelAccess & ChannelProfile & {
  id: string; joined?: boolean; channelGeneration?: number; applicationRevision?: number;
};
export type ApplicationStatus = 'pending' | 'invalid' | 'rejected' | 'joined';

export type ChannelRequest = { op: 'list' | 'directory'; afterChannelId?: string } | { op: 'myApplications'; cursor?: string } | ({ conversationId: string } & (
  { op: 'get' } | { op: 'archive'; actorChannelGeneration: number } | { op: 'applications'; cursor?: string } | { op: 'leave'; channelGeneration: number } | ({ op: 'profile'; actorChannelGeneration: number } & ChannelPatch<ChannelProfile>)
  | { op: 'posting'; actorChannelGeneration: number; posting: ChannelPatch<ChannelPosting> } | ({ op: 'access'; actorChannelGeneration: number } & ChannelPatch<ChannelAccess>)
  | ({ op: 'duties'; uid: string; memberGeneration: number; channelGeneration: number; actorChannelGeneration: number; expectedDutyRevision: number } & Pick<ChannelGrant, 'duties' | 'delegate'>)
  | { op: 'remove'; uid: string; channelGeneration: number; actorChannelGeneration: number } | { op: 'detachBot'; actorChannelGeneration: number; botId: string }
  | ({ op: 'createInvite'; actorChannelGeneration: number; requestId: string } & InviteOptions)
  | { op: 'revokeInvite'; actorChannelGeneration: number; inviteId: string } | { op: 'listInvites'; afterInviteId: string } | { op: 'preview'; code: string }
  | { op: 'join'; code?: string; requestId: string; channelGeneration: number } | { op: 'decide'; uid: string; applicationId: string; approve: boolean; actorChannelGeneration: number }
));
export type ChannelCommand = MessageScope & { action: 'channelSettings'; request: ChannelRequest };
export const channelCommand = (scope: MessageScope, request: ChannelRequest): ChannelCommand => ({ ...scope, action: 'channelSettings', request });
export interface ChannelManagement extends InvitePage {
  channel: DirectoryChannel & { posting: ChannelPosting }; members: string[]; grants: Record<string, ChannelGrant>;
  duties: ChannelDuty[]; delegate: boolean; assign: boolean; channelMemberGenerations?: Record<string, number>; canArchive?: boolean; inviteRevision?: number; applicationRevision?: number;
}
export interface ChannelInvite { teamId: string; conversationId: string; code: string }
export const channelInvitePath = ({ teamId, conversationId, code }: ChannelInvite) =>
  '/teams/join?' + new URLSearchParams({ channelTeam: teamId, channel: conversationId, channelCode: code });
export const channelInviteLink = ({ teamId, conversationId, code }: ChannelInvite, projectId?: string) =>
  teamInviteOrigin(projectId) + '/open/team/join-channel?' + new URLSearchParams({ team: teamId, conversation: conversationId, code });

export function canChannelSend(channel: TeamConversation, uid: string, target?: TeamMessage): boolean {
  if (channel.kind !== 'channel') return true;
  const actor = 'user:' + uid;
  if (!channel.participants.includes(actor)) return false;
  const posting = channel.posting ?? DEFAULT_POSTING;
  const start = posting.senders === 'all' || posting.selected.includes(actor);
  if (!target) return start;
  if (target.channelPost || target.postId) return posting.mode === 'posts' && (posting.replies === 'all' || (posting.replies === 'authors' && start));
  return posting.mode === 'chat' && start;
}
