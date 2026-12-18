import type { PresenceUpdate } from '../../../../packages/teams';

type Event = { leaseId: string; snapshot: PresenceUpdate };
type Stop = () => void;

export function createPresenceRouter(attach: (dispatch: (event: Event) => void) => Stop) {
  const callbacks = new Map<string, (update: PresenceUpdate) => void>();
  let detach: Stop | undefined;
  return (id: string, next: (update: PresenceUpdate) => void) => {
    if (callbacks.has(id)) throw new Error('INVALID_INPUT');
    detach ??= attach(({ leaseId, snapshot }) => callbacks.get(leaseId)?.(snapshot));
    callbacks.set(id, next);
    return () => {
      if (!callbacks.delete(id) || callbacks.size) return;
      detach?.();
      detach = undefined;
    };
  };
}
