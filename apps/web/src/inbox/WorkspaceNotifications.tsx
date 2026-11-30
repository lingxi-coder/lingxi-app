import { useEffect, useState, type ReactNode } from 'react';
import * as sdk from 'firebase/firestore';
import { NotificationsContext } from '../../../../packages/inbox/NotificationCenter';
import { NotificationsController } from '../../../../packages/inbox/notifications';
import { watchNotifications } from '../../../../packages/inbox/firestore';
import { auth } from '../app/firebase';
import { useAuthUser } from '../app/useAuthUser';
import { teamsDatabase } from '../teams/firestore';
import { webInboxRequest } from './session';

export default function WorkspaceNotifications({ children }: { children: ReactNode }) {
  const user = useAuthUser();
  const [opened, setOpened] = useState<{ uid: string; controller: NotificationsController }>();
  useEffect(() => {
    if (!user) return;
    const controller = new NotificationsController(user.uid, webInboxRequest(user),
      change => watchNotifications(sdk, teamsDatabase(auth.app), user.uid, change));
    setOpened({ uid: user.uid, controller });
    void controller.start();
    return () => controller.close();
  }, [user]);
  return <NotificationsContext.Provider value={opened?.uid === user?.uid ? opened?.controller : undefined}>
    {children}
  </NotificationsContext.Provider>;
}
