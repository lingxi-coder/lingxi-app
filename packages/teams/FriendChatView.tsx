import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { conversationShareLink } from './share';
import { nowFriends } from './AddFriendView';
import { ChatPageHeading, ChatTopbarHeader, ChatTopbarTarget, TopbarConnection } from './ChatTopbar';
import { FriendConversationSettings, FriendLeaveDialog, FriendProfileDialog } from './friend-dialogs';
import { FriendBotsPanel } from './FriendBotsPanel';
import { chatEnded, FRIEND_CHAT } from './friends.js';
import type { FriendChat } from './friends-workspace.js';
import type { FriendsViewProps } from './FriendsSidebar';
import { CreationBanner, TeamConversationView } from './TeamConversationView';
import { friendsErrorText } from './errors.js';
import { Avatar, Icon, PopupMenu, type MenuItem, type RenderMarkdown } from './ui';
import type { TeamsWorkspace } from './workspace.js';
import { useTeamsText } from './i18n.js';

import type {InboxNoticeTarget} from '../inbox/contracts';
export interface FriendChatViewProps extends FriendsViewProps {
  notificationTarget?:InboxNoticeTarget;
  covered?: boolean;
  settingsInDialog?: boolean;
  renderMarkdown?: RenderMarkdown;
  /** The current time for "Today" and "Yesterday". Defaults to now. */
  now?: number | Date;
}

/**
 * A friend's chat (D9): the Team conversation view on the pair-pinned workspace, with the friend in the header and none of the
 * Team affordances. The header's Bots action opens the friendship's Bots (D21), whose Bot chats (D22) use the same view. An ended
 * friendship replaces all of it with `friends_chat_unavailable` and a Back action.
 */
export function FriendChatView(props: FriendChatViewProps): ReactElement | null {
  const { workspace, snapshot, locale } = props;
  const t = useTeamsText(locale);
  const hasTopbar = useContext(ChatTopbarTarget) !== undefined;
  const chat = snapshot.chat;
  if (!chat) return null;
  if (chat.ended) return <Unavailable locale={locale} onBack={() => workspace.show('home')} />;
  if (!chat.workspace) return <section className="tw-scope tw-conv tw-conv-empty">
    {hasTopbar ? <ChatPageHeading title={chat.name} /> : null}
    {snapshot.loadError ? <div className="tw-empty">
      <p role="alert">{friendsErrorText(snapshot.loadError, locale)}</p>
      <div className="tw-empty-actions">
        <button type="button" onClick={workspace.retry}>{t('common_retry')}</button>
        <button type="button" onClick={() => workspace.show('home')}>{t('remote_back')}</button>
      </div>
    </div> : <p className="tw-empty-line" role="status">{t('teams_loading')}</p>}
  </section>;
  // Another friend is another chat: what the view holds (the open panel, the welcome) is not carried over.
  return <PairChat key={chat.teamId ?? chat.uid} {...props} chat={chat} pair={chat.workspace} />;
}

function Unavailable({ locale, onBack }: { locale: string; onBack(): void }): ReactElement {
  const t = useTeamsText(locale);
  return <section className="tw-scope tw-conv tw-conv-empty">
    <div className="tw-empty">
      <h2>{t('friends_chat_unavailable')}</h2>
      <div className="tw-empty-actions"><button type="button" onClick={onBack}>{t('remote_back')}</button></div>
    </div>
  </section>;
}

function PairChat({ notificationTarget,workspace, snapshot, renderAvatar, renderMarkdown, locale, now, chat, pair, covered, settingsInDialog }: FriendChatViewProps & { chat: FriendChat; pair: TeamsWorkspace }): ReactElement {
  const t = useTeamsText(locale);
  const view = useSyncExternalStore(pair.subscribe, pair.getSnapshot);
  const hasTopbar = useContext(ChatTopbarTarget) !== undefined;
  const [welcome, setWelcome] = useState(chat.joined);
  const [panel, setPanel] = useState(false);
  const [profile, setProfile] = useState(false);
  const [settings, setSettings] = useState(false);
  const botsRef = useRef<HTMLButtonElement>(null), botsId = useId();
  // The friend's row menu asks for the Shared Bots with the chat (`FriendChat.botsRequest`).
  useEffect(() => { if (chat.botsRequest) setPanel(true); }, [chat.botsRequest]);
  useEffect(() => {
    if (!welcome) return;
    const timer = setTimeout(() => setWelcome(false), 6000);
    return () => clearTimeout(timer);
  }, [welcome]);
  const back = () => workspace.show('home');
  // D9, D25: a send, a reconnect or a Bot command that finds the friendship over, or a server-confirmed directory without the chat.
  const gone = chatEnded(view.messagingError) || chatEnded(view.actionError) || chatEnded(view.botsError)
    || view.creation?.error === 'CONVERSATION_REQUIRED'
    || (!view.conversations.some(value => value.id === FRIEND_CHAT) && !view.messagingConnecting && !view.offline);
  if (gone) return <Unavailable locale={locale} onBack={back} />;
  const conversation = view.conversation;
  const toChat = () => pair.selectConversation(FRIEND_CHAT);
  if (!conversation) {
    // A Bot chat being created is not in the directory yet, and one that was discarded or never appeared leaves a selection with nothing behind it.
    return <section className="tw-scope tw-conv tw-conv-empty">
      {hasTopbar ? <ChatTopbarHeader><header className="tw-conv-head">
        {view.selectedConversationId !== FRIEND_CHAT ? <button type="button" className="tw-icon-btn" aria-label={t('remote_back')} onClick={toChat}><Icon name="chevronLeft" /></button> : null}
        <div className="tw-conv-identity"><Avatar identity={{ kind: 'user', id: chat.uid, name: chat.name }} size={32} render={renderAvatar} />
          <div className="tw-conv-title"><h2>{chat.name}</h2></div></div>
        <TopbarConnection snapshot={view} workspace={pair} locale={locale} friend />
      </header></ChatTopbarHeader> : null}
      {view.creation ? <CreationBanner workspace={pair} snapshot={view} locale={locale} /> : <p className="tw-empty-line" role="status">{t('teams_loading')}</p>}
      {!hasTopbar && view.selectedConversationId !== FRIEND_CHAT ? <div className="tw-empty-actions"><button type="button" onClick={toChat}>{t('remote_back')}</button></div> : null}
    </section>;
  }
  const friendChat = conversation.id === FRIEND_CHAT;
  const targetMatches = notificationTarget
    && (!notificationTarget.key || notificationTarget.key === `team:${view.team?.id}:${conversation.id}`)
    && (notificationTarget.generation === undefined || notificationTarget.generation === view.team?.generation);
  const close = () => { setPanel(false); botsRef.current?.focus(); };
  // D22: the friend's header and menu belong to the friend chat alone; a Bot chat is the plain Teams view with a way back.
  const actions = <>
    <button ref={botsRef} type="button" className="tw-icon-btn" aria-expanded={panel} aria-controls={botsId} aria-label={t('friends_bots_title')} title={t('friends_bots_title')}
      onClick={() => setPanel(open => !open)}><Icon name="bot" /></button>
    {settingsInDialog ? <button type="button" className="tw-icon-btn" aria-haspopup="dialog" aria-label={t('tw_conversation_settings')}
      title={t('tw_conversation_settings')} onClick={() => setSettings(true)}><Icon name="more" /></button>
      : <FriendMenu onSettings={() => setSettings(true)} workspace={workspace} chat={chat} locale={locale} onProfile={() => setProfile(true)} />}
  </>;
  const friendCard = snapshot.cards.find(value => value.uid === chat.uid);
  return <div className="tw-friends-chat">
    <div className="tw-friends-thread">
      {welcome ? <p className="tw-banner" role="status">{nowFriends(chat.name, locale)}</p> : null}
      <TeamConversationView notificationTarget={targetMatches ? notificationTarget : undefined} workspace={pair} snapshot={view} renderAvatar={renderAvatar} renderMarkdown={renderMarkdown} locale={locale} now={now}
        covered={covered || profile || settings}
        friend={friendChat ? { uid: chat.uid, name: chat.name, handle: chat.handle, actions, onOpenProfile: () => setProfile(true) } : undefined}
        onBack={friendChat ? undefined : toChat} />
    </div>
    {panel && friendChat ? <FriendBotsPanel id={botsId} pair={pair} view={view} chat={chat} locale={locale} renderAvatar={renderAvatar} onClose={close} /> : null}
    {settings && friendChat ? <FriendConversationSettings link={chat.teamId ? conversationShareLink(chat.teamId, conversation) : null} workspace={workspace} chat={chat} locale={locale} renderAvatar={renderAvatar}
      onClose={() => setSettings(false)} onProfile={() => setProfile(true)} onBots={() => { setPanel(true); setSettings(false); }} /> : null}
    {profile && friendChat ? <FriendProfileDialog workspace={workspace} uid={chat.uid} name={chat.name} handle={chat.handle}
      since={friendCard?.since} photo={friendCard?.avatar} locale={locale} renderAvatar={renderAvatar} onClose={() => setProfile(false)} /> : null}
  </div>;
}

/** D10: View profile, Remove friend, Block. */
function FriendMenu({ workspace, chat, locale, onProfile, onSettings }: Pick<FriendsViewProps, 'workspace' | 'locale'> & { chat: FriendChat; onProfile(): void; onSettings(): void }): ReactElement {
  const t = useTeamsText(locale);
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<'remove' | 'block'>();
  const moreRef = useRef<HTMLButtonElement>(null);
  const items: MenuItem[] = [
    { id: 'profile', label: t('friends_menu_view_profile'), onSelect: onProfile },
    { id: 'settings', label: t('tw_conversation_settings'), onSelect: onSettings },
    { id: 'remove', label: t('friends_menu_remove'), danger: true, separated: true, onSelect: () => setDialog('remove') },
    { id: 'block', label: t('friends_menu_block'), danger: true, onSelect: () => setDialog('block') },
  ];
  const close = () => setDialog(undefined);
  return <div className="tw-switcher-wrap tw-friends-more">
    <button ref={moreRef} type="button" className="tw-icon-btn" aria-haspopup="menu" aria-expanded={menu} aria-label={t('tw_more')} title={t('tw_more')}
      onClick={() => setMenu(value => !value)}><Icon name="more" /></button>
    {menu ? <PopupMenu label={chat.name} items={items} anchor={moreRef} align="end" onClose={restore => { setMenu(false); if (restore) moreRef.current?.focus(); }} /> : null}
    {dialog === 'remove' || dialog === 'block' ? <FriendLeaveDialog workspace={workspace} locale={locale} uid={chat.uid} teamId={chat.teamId} name={chat.name} action={dialog} onClose={close} /> : null}
  </div>;
}
