import { getFunctions } from 'firebase-admin/functions';
import { inboxTaskQueue } from './inbox-jobs.mjs';
import { createTeamsHandler } from './teams.mjs';

export const createInboxEnqueue = app => async (payload, id, delay = 0) => {
  const worker = inboxTaskQueue(payload.type);
  const opts = { scheduleDelaySeconds: delay, dispatchDeadlineSeconds: 540, ...(id ? { id } : {}) };
  try {
    await getFunctions(app).taskQueue(`locations/us-central1/functions/${worker}`).enqueue(payload, opts);
  } catch (e) {
    if (e.code !== 'functions/task-already-exists') throw e;
  }
};

export const createInboxHandler = ({ inbox, jobs, verifyToken, origins }) => createTeamsHandler({
  inbox: {
    execute: async (uid, p) => {
      if (p?.action === 'list' && !p.after) await jobs.bootstrap(uid);
      return inbox.execute(uid, p);
    }
  },
  verifyToken, origins
});
