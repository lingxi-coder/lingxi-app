import { createTeamsHandler } from './teams.mjs';

export { createInboxEnqueue } from './inbox-queue.mjs';

export const createInboxHandler = ({ inbox, jobs, verifyToken, origins }) => createTeamsHandler({
  inbox: {
    execute: async (uid, p) => {
      if (p?.action === 'list' && !p.after) await jobs.bootstrap(uid);
      return inbox.execute(uid, p);
    }
  },
  verifyToken, origins
});
