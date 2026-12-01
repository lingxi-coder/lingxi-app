import { useEffect, useState, type ReactNode } from 'react';
import { NotificationsContext } from '../../../../packages/inbox/notification-context';
import type { NotificationsController } from '../../../../packages/inbox/notifications';
import { auth } from '../app/firebase';
import { useAuthUser } from '../app/useAuthUser';

export default function WorkspaceNotifications({ children, httpOnly = false }: { children: ReactNode; httpOnly?: boolean }) {
  const user = useAuthUser();
  const [opened, setOpened] = useState<{ uid: string; controller: NotificationsController }>();
  useEffect(() => {
    if (!user) return;
    let live = true;
    let controller: NotificationsController | undefined;
    const watch = httpOnly ? Promise.resolve(undefined) : Promise.all([
      import('firebase/firestore'),
      import('../../../../packages/inbox/firestore'),
      import('../teams/firestore'),
    ]).then(([sdk, { watchNotifications }, { teamsDatabase }]) => {
      const db = teamsDatabase(auth.app);
      return (...callbacks: Parameters<NonNullable<ConstructorParameters<typeof NotificationsController>[2]>>) =>
        watchNotifications(sdk, db, user.uid, ...callbacks);
    });
    void Promise.all([
      import('../../../../packages/inbox/notifications'),
      import('./session'),
      watch,
    ]).then(([{ NotificationsController }, { webInboxRequest }, subscribe]) => {
      if (!live) return;
      controller = new NotificationsController(user.uid, webInboxRequest(user), subscribe);
      setOpened({ uid: user.uid, controller });
      void controller.start();
    }).catch(error => {
      if (live) console.warn('Notification workspace initialization failed', error);
    });
    return () => { live = false; controller?.close(); };
  }, [user, httpOnly]);
  return <NotificationsContext.Provider value={opened?.uid === user?.uid ? opened?.controller : undefined}>
    {children}
  </NotificationsContext.Provider>;
}
