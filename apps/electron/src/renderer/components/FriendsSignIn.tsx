import { tr } from '../i18n/locale';
import { WorkspaceSignIn } from './TeamsSignIn';

export function FriendsSignIn({ compact = false }: { compact?: boolean }) {
  return <WorkspaceSignIn compact={compact} title={tr('friends_title')} note={tr('friends_signin')} />;
}
