import { info, warn } from 'firebase-functions/logger';
import { waitForWork } from './async-work.mjs';
import { wakeChatSchedulesOnTaskChange } from './chat-schedules.mjs';
import { HeldReplyJobs, becameHeld } from './held-reply-jobs.mjs';
import { InboxDelivery } from './inbox-delivery.mjs';
import { createInboxHandler } from './inbox-http.mjs';
import { InboxJobs } from './inbox-jobs.mjs';
import { InboxStore } from './inbox-store.mjs';
import { ReplyRoundJobs, becameCandidate, becameWinner } from './reply-round-jobs.mjs';
import { teamsHttpRequest } from './teams.mjs';

export function createInboxRuntime({ db, pushStore, messaging, enqueue, notificationsStartAt, verifyToken, origins }) {
  const inbox = new InboxStore(db, Date.now, enqueue, cost => info('inbox.fanout', cost), notificationsStartAt);
  const delivery = new InboxDelivery({ db, pushStore, messaging, enqueue,
    observeUnknown: data => warn('inbox.pushOutcomeUnknown', data) });
  const heldReplies = new HeldReplyJobs({ db, enqueue, notificationsStartAt });
  const replyRounds = new ReplyRoundJobs({ db, enqueue });
  const jobs = new InboxJobs(inbox, delivery, enqueue, heldReplies, replyRounds);
  const handle = createInboxHandler({ inbox, jobs, verifyToken, origins });

  async function serve(req, res) {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers))
      if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    const response = await handle(
      teamsHttpRequest(new URL(req.url, 'https://inbox.internal'), req.method, headers, req.rawBody)
    );
    response.headers.forEach((value, key) => res.set(key, value));
    res.status(response.status).send(Buffer.from(await response.arrayBuffer()));
  }

  async function taskChanged(kind, e) {
    const before = e.data.before.data(), after = e.data.after.data();
    const task = after ?? before;
    if (!task?.requester || !task.conversationId) return;
    const { sourceId, taskId } = e.params;
    const ref = { kind, sourceId, conversationId: task.conversationId, generation: task.requester.generation };
    const work = [jobs.run({ type: 'task', uid: task.requester.uid, ref, taskId })];
    if (kind === 'team') {
      work.push(wakeChatSchedulesOnTaskChange(db, sourceId, taskId, before, after, Date.now()));
      if (becameHeld(before, after) || (before?.state === 'awaiting_approval' && after?.state !== 'awaiting_approval'))
        work.push(heldReplies.held(sourceId, taskId, after?.heldAt ? after : before));
      // A task that opens a reply round, and one that wins it. Only a Team has rounds.
      if (becameCandidate(before, after)) work.push(replyRounds.candidate(sourceId, taskId, after.roundId));
      if (becameWinner(before, after)) work.push(replyRounds.winner(sourceId, taskId, after.roundId));
    }
    await waitForWork(work);
  }
  return { serve, taskChanged, inbox, delivery, jobs };
}
