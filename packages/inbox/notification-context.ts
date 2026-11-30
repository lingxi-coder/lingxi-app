import { createContext } from 'react';
import type { NotificationsController } from './notifications.js';

export const NotificationsContext = createContext<NotificationsController | undefined>(undefined);
