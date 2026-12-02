import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import { useEffect, useMemo } from 'react';
import { FriendApiError, type DesktopFriendsApi, type FriendsApi, type FriendsCommand, type FriendsResult } from '../../../../../packages/teams/friends';
import { useFriendsWorkspace, type UseFriends } from '../../../../../packages/teams/useFriendsWorkspace';
import { useAccountState } from './useAccountState';
import { desktopTeamsApi, holdDesktopTeamsOutbox } from './desktopTeamsApi';

/** The renderer's `FriendsApi` over the preload bridge, for one account. */
export function desktopFriendsApi(desktop: DesktopFriendsApi, uid: string): FriendsApi {
  return {
    profile: () => desktop.profile(uid),
    async execute<C extends FriendsCommand>(command: C, signal?: AbortSignal): Promise<FriendsResult<C>> {
      if (!signal || command.action !== 'searchHandles' || !desktop.cancelSearch || !desktop.searchHandles) return desktop.execute(uid, command);
      signal.throwIfAborted();
      const requestId = crypto.randomUUID();
      const cancel = () => { void desktop.cancelSearch?.(uid, requestId).catch(() => undefined); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const outcome = await desktop.searchHandles(uid, command.query, requestId);
        if (outcome.error || !outcome.value) throw new FriendApiError(outcome.error ?? 'SERVICE_UNAVAILABLE', outcome.error === 'RATE_LIMITED' ? 429 : 503, outcome.retryAfterMs);
        return outcome.value as FriendsResult<C>;
      }
      finally { signal.removeEventListener('abort', cancel); }
    },
    watchCards: (next, failed) => desktop.watchCards(uid, next, failed),
    watchBlocks: (next, failed) => desktop.watchBlocks(uid, next, failed),
    watchOffers: (next, failed) => desktop.watchOffers(uid, next, failed),
    readProfile: friendUid => desktop.readProfile(uid, friendUid),
  };
}

/** The Friends workspace of the signed-in LingXi account on this Desktop. A friend's chat is carried by the same account's Teams bridge. */
export function useFriends(): UseFriends {
  const { state } = useAccountState();
  const bridge = typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL];
  const uid = state?.user?.uid;
  const api = useMemo(() => bridge?.friends && uid ? desktopFriendsApi(bridge.friends, uid) : undefined, [bridge, uid]);
  const teams = useMemo(() => bridge?.teams && uid ? desktopTeamsApi(bridge.teams, uid) : undefined, [bridge, uid]);
  useEffect(() => {
    if (bridge?.teams && uid && teams) return holdDesktopTeamsOutbox(bridge.teams, uid, teams);
  }, [bridge, uid, teams]);
  return useFriendsWorkspace(api, teams, uid);
}
