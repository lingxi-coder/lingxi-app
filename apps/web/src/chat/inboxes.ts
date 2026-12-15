import type { InboxRequest } from '../../../../packages/inbox/contracts';
import { InboxController, type InboxWatch } from '../../../../packages/inbox/controller';
import type { InboxStorage } from '../../../../packages/inbox/storage';

/** The navigation list has its own cursor. Only the Private chats page is restricted to friendships. */
export function createChatInboxes(uid: string, request: InboxRequest, watch: InboxWatch, storage?: InboxStorage) {
  return {
    inbox: new InboxController({ uid, request, watch, storage, scope: 'messages' }),
    navigation: new InboxController({ uid, request, watch, storage }),
  };
}
