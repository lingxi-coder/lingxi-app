import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import { useEffect, useMemo } from 'react';
import { useTeamsWorkspace, type UseTeams } from '../../../../../packages/teams/useTeamsWorkspace';
import type { TeamsWorkspaceOptions } from '../../../../../packages/teams/workspace';
import { useAccountState } from './useAccountState';
import { desktopTeamsApi, holdDesktopTeamsOutbox, type HostBackground } from './desktopTeamsApi';
export { desktopTeamsApi, registerDesktopInboxReads, type HostBackground } from './desktopTeamsApi';

const conversationKey = (uid: string) => `lingxi.teams.last-conversation.v1:${uid}`;

function readLastConversation(uid: string): TeamsWorkspaceOptions {
  try {
    const raw = window.localStorage.getItem(conversationKey(uid));
    if (raw) {
      const { teamId, generation, conversationId } = JSON.parse(raw);
      if (typeof teamId === 'string' && teamId && Number.isSafeInteger(generation) && generation > 0 &&
          typeof conversationId === 'string' && conversationId) {
        return { initialTeamId: teamId, initialTeamGeneration: generation, initialConversationId: conversationId };
      }
    }
  } catch { /* The workspace can open without a saved selection. */ }
  return {};
}

/** The Teams workspace of the signed-in LingXi account on this Desktop. */
export function useTeams(options: TeamsWorkspaceOptions = {}, setKeepAwake?: (enabled: boolean) => Promise<unknown>): UseTeams {
  const { state } = useAccountState();
  const bridge = typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL];
  const desktop = bridge?.teams, loginItem = bridge?.bots?.loginItem;
  const uid = state?.user?.uid;
  // The keep-awake switch is a setting the window holds, so the window's own writer is used; the login item is the system's and is asked directly.
  const background = useMemo<HostBackground | undefined>(() => setKeepAwake && loginItem
    ? { setKeepAwake, setOpenAtLogin: enabled => loginItem.set(enabled), openLoginItems: () => loginItem.openSettings() } : undefined, [setKeepAwake, loginItem]);
  const api = useMemo(() => desktop && uid ? desktopTeamsApi(desktop, uid, background) : undefined, [desktop, uid, background]);
  useEffect(() => { if (desktop && uid && api) return holdDesktopTeamsOutbox(desktop, uid, api); }, [desktop, uid, api]);
  const initial = useMemo(() => uid ? readLastConversation(uid) : {}, [uid, api]);
  const teams = useTeamsWorkspace(api, uid, { ...initial, ...options });
  const teamId = teams.snapshot?.team?.id;
  const generation = teams.snapshot?.team?.generation;
  const conversationId = teams.snapshot?.conversation?.id;
  useEffect(() => {
    if (!uid || !teamId || generation === undefined || !conversationId) return;
    try { window.localStorage.setItem(conversationKey(uid), JSON.stringify({ teamId, generation, conversationId })); }
    catch { /* The workspace still remembers the selection in this window. */ }
  }, [uid, teamId, generation, conversationId]);
  return teams;
}
