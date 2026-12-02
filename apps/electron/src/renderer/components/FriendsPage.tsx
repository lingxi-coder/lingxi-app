import { DesktopTeamVoice } from './DesktopTeamVoice';
import { FriendsMain } from '../../../../../packages/teams/FriendsMain';
import { AddFriendDialog } from '../../../../../packages/teams/AddFriendView';
import type { UseFriends } from '../../../../../packages/teams/useFriendsWorkspace';
import { tr } from '../i18n/locale';
import { FriendsSignIn } from './FriendsSignIn';
import { renderTeamAvatar } from './TeamAvatar';
import { renderTeamMarkdown } from './TeamMarkdown';
import type { InboxNoticeTarget } from '../../../../../packages/inbox/contracts';

/**
 * The Friends page: a friend's chat, Add friend, Profile settings or Blocked people, whichever the workspace shows. The sidebar
 * (`FriendsPanel`) is the other half; both read the one workspace the window holds. A separate chunk, like the Teams page.
 */
export function FriendsPage({ friends, locale, notificationTarget, addFriendOpen, onAddFriend, onCloseAddFriend }: {
  friends: UseFriends; locale: string; notificationTarget?: InboxNoticeTarget;
  addFriendOpen: boolean; onAddFriend(): void; onCloseAddFriend(): void;
}) {
  const { workspace, snapshot, signedIn } = friends;
  if (!signedIn) return <FriendsSignIn />;
  if (!workspace || !snapshot) return <p role="status" style={{ margin: 'auto' }}>{tr('friends_loading')}</p>;
  return <div className="friends-page">
    <DesktopTeamVoice><FriendsMain workspace={workspace} snapshot={snapshot} locale={locale} notificationTarget={notificationTarget}
      renderAvatar={renderTeamAvatar} renderMarkdown={renderTeamMarkdown} settingsInDialog covered={addFriendOpen} onAddFriend={onAddFriend} /></DesktopTeamVoice>
    {addFriendOpen ? <AddFriendDialog key={snapshot.uid} workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} onClose={onCloseAddFriend} /> : null}
  </div>;
}
