import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import { useEffect, useMemo } from 'react';
import { useTeamsWorkspace, type UseTeams } from '../../../../../packages/teams/useTeamsWorkspace';
import type { TeamsWorkspaceOptions } from '../../../../../packages/teams/workspace';
import { teamListCache } from '../../../../../packages/teams/team-list-cache';
import { useAccountState } from './useAccountState';
import { desktopTeamsApi, holdDesktopTeamsOutbox, type HostBackground } from './desktopTeamsApi';
export { desktopTeamsApi, registerDesktopInboxReads, type HostBackground } from './desktopTeamsApi';

/** The Teams workspace of the signed-in LingXi account on this Desktop. */
export function useTeams(options: TeamsWorkspaceOptions = {}, setKeepAwake?: (enabled: boolean) => Promise<unknown>): UseTeams {
  const { state } = useAccountState();
  const bridge = typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL];
  const desktop = bridge?.teams, loginItem = bridge?.bots?.loginItem;
  const uid = state?.user?.uid;
  const project = desktop?.inviteProjectId;
  const listCache = useMemo(() => {
    if (!project || typeof window === 'undefined') return;
    try { return teamListCache(project, uid ?? '', window.localStorage); } catch { return; }
  }, [project, uid]);
  useEffect(() => {
    // A null state is still restoring the account. Only a resolved sign-out clears the preview.
    if (state && !uid) listCache?.clear();
  }, [listCache, state, uid]);
  // The keep-awake switch is a setting the window holds, so the window's own writer is used; the login item is the system's and is asked directly.
  const background = useMemo<HostBackground | undefined>(() => setKeepAwake && loginItem
    ? { setKeepAwake, setOpenAtLogin: enabled => loginItem.set(enabled), openLoginItems: () => loginItem.openSettings() } : undefined, [setKeepAwake, loginItem]);
  const api = useMemo(() => desktop && uid ? desktopTeamsApi(desktop, uid, background) : undefined, [desktop, uid, background]);
  useEffect(() => { if (desktop && uid && api) return holdDesktopTeamsOutbox(desktop, uid, api); }, [desktop, uid, api]);
  return useTeamsWorkspace(api, uid, { listCache, ...options });
}
