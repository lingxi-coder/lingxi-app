import { useEffect, useState, useSyncExternalStore } from 'react';
import { FRIEND_CHAT } from '../../../../../packages/teams/friends';
import type { ChatTarget } from '../../app/router';
import type { InboxNoticeTarget } from '../../../../../packages/inbox/contracts';
import { FriendsMain } from '../../../../../packages/teams/FriendsMain';
import { useTeamsText } from '../../../../../packages/teams/i18n';
import type { UseFriends } from '../../../../../packages/teams/useFriendsWorkspace';
import { renderTeamAvatar } from '../../teams/teamAvatar';
import { renderMarkdown } from '../markdown';
import { PaneNotice } from './PaneNotice';

/**
 * A friend's chat. `uid` names the friend; `pairTeamId` (from a shared team/chat link, which both people can open)
 * names the friendship instead and is resolved to the friend once the cards are in.
 */
export function FriendPane({ friends: { workspace, snapshot }, uid, pairTeamId, conversationId = FRIEND_CHAT, locale, covered, notificationTarget, onFollow }: {
  friends: UseFriends; uid?: string; pairTeamId?: string; conversationId?: string; locale: string;
  covered?: boolean; notificationTarget?: InboxNoticeTarget; onFollow?(target: ChatTarget): void;
}) {
  const t = useTeamsText(locale);
  const zh = locale === 'zh';
  const friend = uid ?? snapshot?.cards.find(card => card.state === 'friends' && card.teamId === pairTeamId)?.uid;
  useEffect(() => { if (workspace && friend) workspace.openChat(friend); }, [workspace, friend]);
  // Pair teams contain both the human chat and individual Bot chats. Never mount the
  // previous transcript while switching between them or mark that transcript as read.
  const chat = friend && snapshot?.chat?.uid === friend ? snapshot.chat : undefined;
  const pair = chat?.workspace;
  const [opened, setOpened] = useState<{ pair: NonNullable<typeof pair>; conversationId: string }>();
  const selected = useSyncExternalStore(pair?.subscribe ?? noSubscription, () => pair?.getSnapshot().selectedConversationId);
  const ready = opened?.pair === pair && opened?.conversationId === conversationId;
  useEffect(() => {
    if (!pair) return;
    pair.selectConversation(conversationId);
    setOpened({ pair, conversationId });
  }, [pair, conversationId]);
  useEffect(() => {
    if (ready && selected && selected !== conversationId && chat?.teamId) {
      onFollow?.(selected === FRIEND_CHAT ? { kind: 'friend', uid: chat.uid }
        : { kind: 'team', teamId: chat.teamId, conversationId: selected });
    }
  }, [ready, selected, conversationId, chat?.teamId, chat?.uid, onFollow]);
  if (!workspace || !snapshot || snapshot.loading) return <PaneNotice busy text={t('teams_loading')} />;
  if (!friend) return <PaneNotice title={zh ? '无法打开这个对话' : 'This chat is not available'}
    text={zh ? '你们已不是好友，或者链接已过期。' : 'You are no longer friends, or the link has expired.'} action={{ href: '/friends/add', label: zh ? '添加好友' : 'Add a friend' }} />;
  if ((snapshot.chat && !chat) || (pair && !ready)) return <PaneNotice busy text={t('teams_loading')} />;
  return <div className="chat-pane-conversation">
    <FriendsMain notificationTarget={friend === snapshot.chat?.uid ? notificationTarget : undefined} workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} renderMarkdown={renderMarkdown} covered={covered} />
  </div>;
}

const noSubscription = () => () => {};
