import { watchFirestoreMessages } from '../../../../packages/teams/firestore';
import type { MessageSnapshot } from '../../../../packages/teams/messages';

type Listener = { path: string; next(snapshot: unknown): void };
export function watchTeamDirectory(uid: string, scope: { teamId: string; generation: number }) {
  const listeners: Listener[] = [];
  const target = (kind: string, path: unknown[]) => ({ kind, path: path.filter(part => typeof part === 'string').join('/') });
  const sdk = {
    collection: (_db: unknown, ...path: string[]) => target('collection', path), doc: (_db: unknown, ...path: string[]) => target('doc', path),
    query: (source: { path: string }) => ({ ...source, kind: 'query' }), where: () => ({}), limit: () => ({}), orderBy: () => ({}),
    onSnapshot: (source: { kind: string; path: string }, _options: unknown, next: (snapshot: unknown) => void) => { listeners.push({ path: `${source.kind}:${source.path}`, next }); return () => {}; },
  } as unknown as typeof import('firebase/firestore');
  const received: MessageSnapshot[] = [];
  const stop = watchFirestoreMessages(sdk, {} as never, uid, scope, '', value => received.push(value), () => true);
  const on = (path: string) => listeners.find(value => value.path === path)!;
  on(`doc:teams/${scope.teamId}/members/${uid}`).next({ data: () => ({ generation: scope.generation }), metadata: { fromCache: false } });
  const document = (id: string, value: Record<string, unknown>) => ({ id, data: () => ({ kind: 'group', title: id, participants: [`user:${uid}`], lastSeq: 2, lastChangeSeq: 2, lastMessage: null, ...value }) });
  const directory = (docs: unknown[]) => on(`query:teams/${scope.teamId}/conversations`).next({ metadata: { fromCache: false }, docChanges: () => [], docs });
  return { received, directory, document, stop };
}
