import { getFunctions } from 'firebase-admin/functions';

export const inboxBootstrapID = 'bootstrap-v2';
const maintenance = new Set([
  'bootstrap', 'reconcile', 'scanMembers', 'scanConversations', 'botNotificationPolicy',
  'conversationMemberRemoval', 'notificationSourcePrune', 'assistantConsentPrune', 'invitationAuthoritySweep', 'friendOfferExpiry', 'visualizationSweep',
  'notificationRetention', 'notificationSweep', 'inboxRecovery'
]);

export function inboxTaskQueue(type) {
  return maintenance.has(type) ? 'inboxMaintenance' : 'inboxWork';
}

export function inboxBootstrapTask(uid, jobId) {
  if (jobId === inboxBootstrapID) return { type: 'bootstrap', uid, jobId };
  return null;
}

export const createInboxEnqueue = app => async (payload, id, delay = 0) => {
  const worker = inboxTaskQueue(payload.type);
  const opts = { scheduleDelaySeconds: delay, dispatchDeadlineSeconds: 540, ...(id ? { id } : {}) };
  try {
    await getFunctions(app).taskQueue(`locations/us-central1/functions/${worker}`).enqueue(payload, opts);
  } catch (e) {
    if (e.code !== 'functions/task-already-exists') throw e;
  }
};
