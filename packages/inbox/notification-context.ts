import { createContext, useContext, useSyncExternalStore } from 'react';
import type { NotificationsController } from './notifications.js';

export const NotificationsContext = createContext<NotificationsController | undefined>(undefined);

const noop = () => () => {};
const zero = () => 0;

export function useNotificationCount(controller?: NotificationsController) {
  const current = useContext(NotificationsContext);
  const model = controller ?? current;
  return useSyncExternalStore(model?.subscribe ?? noop, model?.getCount ?? zero, zero);
}
