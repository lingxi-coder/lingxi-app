import { useEffect, useState, type ReactNode } from 'react';
import { NotificationsContext } from '../../../../packages/inbox/notification-context';
import type { NotificationsController } from '../../../../packages/inbox/notifications';
import { auth } from '../app/firebase';
import { useAuthUser } from '../app/useAuthUser';

export default function WorkspaceNotifications({ children }: { children: ReactNode }) {
  const user = useAuthUser();
  const [opened, setOpened] = useState<{ uid: string; controller: NotificationsController }>();
  useEffect(() => {
    if (!user) return;
    let live = true;
    let controller: NotificationsController | undefined;
    void Promise.all([
      import('firebase/firestore'),
      import('../../../../packages/inbox/notifications'),
      import('../../../../packages/inbox/firestore'),
      import('../teams/firestore'),
      import('./session'),
    ]).then(([sdk, { NotificationsController }, { watchNotifications }, { teamsDatabase }, { webInboxRequest }]) => {
      if (!live) return;
      controller = new NotificationsController(user.uid, webInboxRequest(user),
        (change, error) => watchNotifications(sdk, teamsDatabase(auth.app), user.uid, change, error));
      setOpened({ uid: user.uid, controller });
      void controller.start();
    }).catch(error => {
      if (live) console.warn('Notification workspace initialization failed', error);
    });
    return () => { live = false; controller?.close(); };
  }, [user]);
  return <NotificationsContext.Provider value={opened?.uid === user?.uid ? opened?.controller : undefined}>
    {children}
  </NotificationsContext.Provider>;
}
