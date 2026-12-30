import type { SessionRowDto } from '@lingxi/bridge-client';
import type { ConversationSpace, OwnedConversation } from '../../shared/conversationSpaces';
import { sidebarSessionTimestamp } from './sessionPresentation';

export type SidebarSession = { projectPath: string; session: SessionRowDto };

/** A catalog path is a workspace, not necessarily the conversation's project. */
export function groupSessionsByProject(
  catalogs: Record<string, { sessions: SessionRowDto[] }> | undefined,
  owners: readonly OwnedConversation[], mode: ConversationSpace,
) {
  const byId = new Map(owners.map((owner) => [owner.sessionId.toLowerCase(), owner]));
  const result = new Map<string | null, SidebarSession[]>();
  const seen = new Set<string>();
  for (const [projectPath, catalog] of Object.entries(catalogs ?? {})) {
    for (const session of catalog.sessions) {
      const id = session.uuid.toLowerCase();
      if (seen.has(id) || session.mode !== mode) continue;
      const owner = byId.get(id);
      if (!owner || owner.mode !== mode || owner.projectPath !== projectPath) continue;
      seen.add(id);
      const group = result.get(owner.projectId);
      if (group) group.push({ projectPath, session });
      else result.set(owner.projectId, [{ projectPath, session }]);
    }
  }
  return result;
}

/** New rows precede a saved drag order. Until the first drag, all rows are new to the order. */
export function sortSidebarSessions(rows: readonly SidebarSession[], savedOrder: readonly string[] = []) {
  const rank = new Map(savedOrder.map((id, index) => [id, index]));
  return [...rows].sort(({ session: left }, { session: right }) => {
    const leftIndex = rank.get(left.uuid);
    const rightIndex = rank.get(right.uuid);
    if (leftIndex !== undefined || rightIndex !== undefined) return (leftIndex ?? -1) - (rightIndex ?? -1);
    // A draft may not have a timestamp until its first prompt is saved.
    return Number(right.path === '') - Number(left.path === '')
      || sidebarSessionTimestamp(right) - sidebarSessionTimestamp(left);
  });
}

/** Drag indices refer to the displayed rows. Leave hidden rows in their original slots. */
export function reorderedSessionIds(
  rows: readonly SidebarSession[], visible: readonly SidebarSession[], from: number, to: number,
) {
  if (from === to || !visible[from] || !visible[to]) return;
  const ids = visible.map(row => row.session.uuid);
  const moved = ids.splice(from, 1);
  ids.splice(to, 0, ...moved);
  const visibleIds = new Set(ids);
  let index = 0;
  return rows.map(({ session }) => visibleIds.has(session.uuid) ? ids[index++]! : session.uuid);
}
