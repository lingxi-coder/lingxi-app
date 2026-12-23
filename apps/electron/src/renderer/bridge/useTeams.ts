import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import { useEffect, useMemo } from 'react';
import { useTeamsWorkspace, type UseTeams } from '../../../../../packages/teams/useTeamsWorkspace';
import type { TeamsWorkspaceOptions } from '../../../../../packages/teams/workspace';
import { teamListCache } from '../../../../../packages/teams/team-list-cache';
import { useAccountState } from './useAccountState';
import { desktopTeamsApi, holdDesktopTeamsOutbox, type HostBackground } from './desktopTeamsApi';
export { desktopTeamsApi, registerDesktopInboxReads, type HostBackground } from './desktopTeamsApi';

const conversationPrefix = (project: string) => `lingxi.teams.last-conversation.v1:${project}:`;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(id);

function readLastConversation(key: string): TeamsWorkspaceOptions {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) {
      const { teamId, generation, conversationId } = JSON.parse(raw);
      if (validId(teamId) && Number.isSafeInteger(generation) && generation > 0 && validId(conversationId)) {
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
  const project = desktop?.inviteProjectId;
  const listCache = useMemo(() => {
    if (!project || typeof window === 'undefined') return;
    try { return teamListCache(project, uid ?? '', window.localStorage); } catch { return; }
  }, [project, uid]);
  useEffect(() => {
    // A null state is still restoring the account. Only a resolved sign-out clears the preview.
    if (!state || uid || !project) return;
    listCache?.clear();
    try {
      const prefix = conversationPrefix(project);
      for (const name of Object.keys(window.localStorage)) {
        if (name.startsWith(prefix)) window.localStorage.removeItem(name);
      }
    } catch { /* Optional storage may be unavailable. */ }
  }, [listCache, project, state, uid]);
  // The keep-awake switch is a setting the window holds, so the window's own writer is used; the login item is the system's and is asked directly.
  const background = useMemo<HostBackground | undefined>(() => setKeepAwake && loginItem
    ? { setKeepAwake, setOpenAtLogin: enabled => loginItem.set(enabled), openLoginItems: () => loginItem.openSettings() } : undefined, [setKeepAwake, loginItem]);
  const api = useMemo(() => desktop && uid ? desktopTeamsApi(desktop, uid, background) : undefined, [desktop, uid, background]);
  useEffect(() => { if (desktop && uid && api) return holdDesktopTeamsOutbox(desktop, uid, api); }, [desktop, uid, api]);
  const key = project && uid ? conversationPrefix(project) + uid : undefined;
  const initial = useMemo(() => {
    if (!key || !api || options.initialTeamId) return {};
    const saved = readLastConversation(key);
    // Switching teams without opening a chat must supersede the last conversation.
    const selected = listCache?.read()?.selectedTeamId;
    return selected && selected !== saved.initialTeamId ? {} : saved;
  }, [key, api, listCache, options.initialTeamId]);
  const teams = useTeamsWorkspace(api, uid, { listCache, ...initial, ...options });
  const teamId = teams.snapshot?.team?.id;
  const generation = teams.snapshot?.team?.generation;
  const conversationId = teams.snapshot?.conversation?.id;
  useEffect(() => {
    if (!key || !teamId || generation === undefined || !conversationId) return;
    try { window.localStorage.setItem(key, JSON.stringify({ teamId, generation, conversationId })); }
    catch { /* The workspace still remembers the selection in this window. */ }
  }, [key, teamId, generation, conversationId]);
  return teams;
}
