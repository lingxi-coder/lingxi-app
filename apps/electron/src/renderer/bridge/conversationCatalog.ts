import type { SessionRowDto } from '@lingxi/bridge-client';
import type { ConversationSpace, OwnedConversation } from '../../shared/conversationSpaces';

/** A catalog path is a workspace, not necessarily the conversation's project. */
export function groupSessionsByProject(
  catalogs: Record<string, { sessions: SessionRowDto[] }> | undefined,
  owners: readonly OwnedConversation[], mode: ConversationSpace,
) {
  const byId = new Map(owners.map((owner) => [owner.sessionId.toLowerCase(), owner]));
  const result = new Map<string | null, Array<{ projectPath: string; session: SessionRowDto }>>();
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
