import { ReportButton } from './SafetyReport';
import { useEffect, useState } from 'react';
import { Icon } from '../../../../../packages/teams/ui';
import './DesktopInboxPanel.css';
import { DesktopTeamVoice } from './DesktopTeamVoice';
import { FriendsMain } from '../../../../../packages/teams/FriendsMain';
import { AddFriendDialog } from '../../../../../packages/teams/AddFriendView';
import type { UseFriends } from '../../../../../packages/teams/useFriendsWorkspace';
import { tr } from '../i18n/locale';
import { FriendsSignIn } from './FriendsSignIn';
import { renderTeamAvatar } from './TeamAvatar';
import { renderTeamMarkdown } from './TeamMarkdown';

/**
 * The Friends page: a friend's chat, Add friend, Profile settings or Blocked people, whichever the workspace shows. The sidebar
 * (`FriendsPanel`) is the other half; both read the one workspace the window holds. A separate chunk, like the Teams page.
 */
export function FriendsPage({ friends, locale, addFriendOpen, onAddFriend, onCloseAddFriend }: {
  friends: UseFriends; locale: string;
  addFriendOpen: boolean; onAddFriend(): void; onCloseAddFriend(): void;
}) {
  const { workspace, snapshot, signedIn } = friends;
  const [notice, setNotice] = useState<{ uid: string; message: string }>();
  const uid = snapshot?.uid;
  useEffect(() => {
    if (!notice) return;
    if (!signedIn || notice.uid !== uid || addFriendOpen) {
      setNotice(undefined);
      return;
    }
    const timer = window.setTimeout(() => setNotice(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [notice, signedIn, uid, addFriendOpen]);
  if (!signedIn) return <FriendsSignIn />;
  if (!workspace || !snapshot) return <p role="status" style={{ margin: 'auto' }}>{tr('friends_loading')}</p>;
  return <div className="friends-page">
    <DesktopTeamVoice><FriendsMain workspace={workspace} snapshot={snapshot} locale={locale}
      renderAvatar={renderTeamAvatar} renderMarkdown={renderTeamMarkdown} settingsInDialog covered={addFriendOpen} onAddFriend={onAddFriend} /></DesktopTeamVoice>
    <ReportButton key={`report:${snapshot.uid}`} kind="user" excerpt={snapshot.chat?.handle} />
    {addFriendOpen ? <AddFriendDialog key={`add:${snapshot.uid}`} workspace={workspace} snapshot={snapshot} locale={locale} renderAvatar={renderTeamAvatar} onClose={onCloseAddFriend}
      onRequestSent={message => {
        onCloseAddFriend();
        setNotice({ uid: snapshot.uid, message });
      }} /> : null}
    <div role="status" aria-atomic="true" className="friend-request-notice">
      {!addFriendOpen && notice && notice.uid === snapshot.uid ? <div className="desktop-inbox-toast friend-request-toast">
        <Icon name="check" size={18} /><span>{notice.message}</span>
      </div> : null}
    </div>
  </div>;
}
