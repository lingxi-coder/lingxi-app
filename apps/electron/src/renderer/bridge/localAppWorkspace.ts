import type { DesktopLocalApp, LocalAppAuthoringSession } from '../../shared/localApps';
import { isDesktopAuthoringRef } from '../../shared/localApps';
import type { SessionRef } from '../../shared/settings';
import type { SessionOpenSelection } from '../../shared/sessionWorkspace';

export interface AppDevelopmentChat extends SessionRef { title: string; selection?: SessionOpenSelection }
export interface AppWorkspaceGroup {
  key: string;
  name: string;
  projectPath?: string;
  app?: DesktopLocalApp;
  chats: AppDevelopmentChat[];
}

const ownerIndexes = new WeakMap<readonly SessionRef[], ReadonlyMap<string, SessionRef>>();

function indexOwners(owners: readonly SessionRef[]): ReadonlyMap<string, SessionRef> {
  const cached = ownerIndexes.get(owners);
  if (cached) return cached;
  const index = new Map<string, SessionRef>();
  for (const owner of owners) {
    const id = owner.sessionId;
    if (!index.has(id)) index.set(id, owner);
  }
  ownerIndexes.set(owners, index);
  return index;
}

/** Only native authoring records establish App ownership; a folder name never does. */
export function localAppWorkspaceGroups(apps: readonly DesktopLocalApp[], sources: readonly LocalAppAuthoringSession[],
  catalogs: Record<string, { sessions: readonly { uuid: string; title: string; path: string; mode?: string }[] }> = {},
  drafts: readonly SessionRef[] = [], owners: readonly SessionRef[] = []): AppWorkspaceGroup[] {
  type Group = { value: AppWorkspaceGroup; order: number; chats: Map<string, AppDevelopmentChat> };
  type Project = { groups: Group[]; firstOwner: Map<string, Group> };
  const groups = new Map<string, Group>();
  const projects = new Map<string, Project>();
  function bind(group: Group, path: string) {
    group.value.projectPath = path;
    let project = projects.get(path);
    if (!project) {
      project = { groups: [], firstOwner: new Map() };
      projects.set(path, project);
    }
    project.groups.push(group);
  }
  function addChat(group: Group, chat: AppDevelopmentChat) {
    group.chats.set(chat.sessionId, chat);
    group.value.chats.push(chat);
    // An installed app may acquire its path after a later one. Preserve the
    // original first-group precedence for a shared path + session.
    const owners = projects.get(group.value.projectPath ?? '')?.firstOwner;
    if (!owners) return;
    const owner = owners.get(chat.sessionId);
    if (!owner || group.order < owner.order) owners.set(chat.sessionId, group);
  }
  for (const app of apps) {
    groups.set(app.id, { value: { key: app.id, name: app.name, app, chats: [] }, order: groups.size, chats: new Map() });
  }
  for (const group of groups.values()) {
    const { authoring, name } = group.value.app!;
    if (authoring?.sourceDirectory) bind(group, authoring.sourceDirectory);
    if (isDesktopAuthoringRef(authoring)) {
      addChat(group, { projectPath: authoring.projectRef.path, sessionId: authoring.authoringSessionId, mode: 'code', title: name });
    }
  }
  for (let i = sources.length - 1; i >= 0; i--) {
    const source = sources[i]!;
    const { projectPath, sessionId, appId } = source;
    const project = projects.get(projectPath);
    let group = (appId ? groups.get(appId) : undefined)
      ?? project?.firstOwner.get(sessionId)
      ?? (project?.groups.length === 1 ? project.groups[0] : groups.get(projectPath));
    if (!group) {
      const name = source.name.trim() || projectPath.split(/[\\/]+/).at(-1) || 'App';
      group = { value: { key: projectPath, name, chats: [] }, order: groups.size, chats: new Map() };
      groups.set(projectPath, group);
    }
    if (!group.value.projectPath) bind(group, projectPath);
    const chat = group.chats.get(sessionId);
    if (chat) chat.selection = source.source;
    else addChat(group, { projectPath, sessionId, mode: 'code', title: source.name, selection: source.source });
  }

  let bySession: ReadonlyMap<string, SessionRef> | undefined;
  for (const [path, project] of projects) {
    const only = project.groups.length === 1 ? project.groups[0] : undefined;
    const titles = new Map<string, string>();
    for (const row of catalogs[path]?.sessions ?? []) {
      if (row.mode !== 'code' || (!only && !project.firstOwner.has(row.uuid))) continue;
      bySession ??= indexOwners(owners);
      const owner = bySession.get(row.uuid);
      if (owner && owner.projectId !== path) continue;
      if (only && !only.chats.has(row.uuid)) {
        addChat(only, { projectPath: path, sessionId: row.uuid, mode: 'code', title: row.title,
          selection: { scope: 'current', transcriptPath: row.path } });
      }
      if (row.title) titles.set(row.uuid, row.title);
    }
    if (titles.size > 0) {
      for (const group of project.groups) {
        for (const chat of group.value.chats) chat.title = titles.get(chat.sessionId) ?? chat.title;
      }
    }
  }
  for (const draft of drafts) {
    if (draft.mode !== 'code' || draft.projectId === null) continue;
    const candidates = projects.get(draft.projectPath)?.groups;
    const group = candidates?.length === 1 ? candidates[0] : undefined;
    if (group && !group.chats.has(draft.sessionId)) addChat(group, { ...draft, title: '' });
  }
  return Array.from(groups.values(), group => group.value);
}
