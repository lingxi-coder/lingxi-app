# Inbox cloud operations

Production: Firebase project `lingxi-5e4b2`, default Firestore database,
Cloud Functions/Cloud Tasks in `us-central1`. All Inbox runtime functions use
`push-api@lingxi-5e4b2.iam.gserviceaccount.com`.

## Deployment scope

Coordinate the notification cutoff with the client release. The checked-in
configuration starts with notification admission disabled. Set `NOTIFICATIONS_START_AT`
to the approved time in `apps/firebase/.env.<project-id>` in the release checkout.
Use an ISO 8601 UTC timestamp ending in `Z`, with seconds and optional milliseconds.
Admissions use the source event time. Use the same cutoff for all selected functions.
An unset cutoff keeps Messages and the source business records working while new
Notifications stay disabled. Set an explicit cutoff in `.env.local` when testing
admission with the Functions emulator.

1. Start in an explicitly selected development project. Deploy rules and indexes
   with `--only 'firestore:(default)'`. Wait for the unread candidate, history,
   scoped Teams unread, expiry, membership baseline, and invitation sweep indexes
   to finish building. The membership baseline uses the collection-scoped
   `messages` composite on ascending `createdAt` and `seq`. Keep the previous
   release's indexes available until its workers have been updated. Keep transactional
   retirement for notification history so unread badge decrements commit with
   deletion. Delivery keys and receipts have separate TTL policies.
2. Run `node apps/firebase/scripts/check-notification-cutover.mjs --project <project-id> --phase before-functions`.
   The command needs gcloud authentication with read access to Firestore Rules and indexes.
   `--phase local` checks the explicit cutoff without contacting the project.
3. Deploy `inboxUnreadBackfill` first and verify its queue and access. Then deploy
   `inboxApi`, `inboxWork`, all `onInbox*` functions, `onNotificationOfferRemoved`, `pruneNotifications`, `teamsApi`, and
   `prunePushRegistrations`. When `onInboxTeamConversation` is active, retire the
   old `onTeamMessage` trigger in that project. Both SDK rules and server writers
   commit the message and conversation change together, so the conversation
   trigger handles both creates and updates. Each conversation starts one fold
   task immediately. One worker owns each pass, and the completed source version
   absorbs redelivered events. The worker checks for newer commits before retiring
   the task.
   Deploy Firebase before publishing clients that use the bounded changed-key
   history on the existing `inboxSignals` shards, first-page signal versions,
   conditional `inboxItems` requests, and authorized notification route data.
   Track `signalReads` with committed signal writes when measuring Firestore cost.
   Keep the dedicated friend-card summary triggers in place.
4. Run the same command with `--phase after-functions`. It additionally checks
   deployed cutoff values, function state, the two queues and the sweep schedule.
   Verify the scoped IAM bindings below and use test accounts to check the route
   and delivery after the cutoff. Check that invitation removal and overdue
   pending actions update their notification and badge, and that previewing a
   notification still opens its business record.
5. Follow the development acceptance and cleanup steps in [Unified Inbox](../UNIFIED_INBOX.md#通知中心)
   after the new workers are active. Cleanup removes obsolete projections,
   retired retention slots, and Assistant records based on aggregate action
   revisions. Removing those Assistant records updates their badges in the
   same transaction. Complete development acceptance before scheduling the
   production cutoff and publishing client builds.

The `inboxWork` task queue uses concurrency 16 and 20 attempts with 2–120 second
backoff. `inboxUnreadBackfill` caps Messages backfill at two concurrent requests
and two dispatches per second with the same retry policy. Pages already queued
before deployment are moved by `inboxWork` using their original task IDs. Bring
up the backfill worker and grant its access before dispatching to it.
The runtime service account needs Enqueuer on each queue and actAs on itself.
Each task worker's Cloud Run invoker is the same service account.
Eventarc also needs that service account to have `roles/run.invoker` on each
individual Inbox event service. Keep all these bindings scoped to their resources;
never make the worker/event services public or grant project-wide Enqueuer.
The Firebase CLI does not automatically add the custom Eventarc identity's Cloud
Run invocation binding to newly created event services. Check the deployed policy
and request any required operator approval before changing IAM.

The public `/v1/inbox{,/**}` Hosting rewrite targets Cloud Run `inboxapi` in
`us-central1`. When only API routing changes, preserve the currently live Hosting
files instead of deploying a possibly unrelated web build. Record the old and new
Hosting versions, their file hashes and the previous configuration for rollback.

## Acceptance

From `apps/firebase`, run the script with the repository's tsx loader:

```sh
INBOX_LIVE_REPORT=/absolute/path/to/live-report.json \
  node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs \
  scripts/verify-inbox-live.mjs
```

The operator needs a current gcloud login with default-database fixture cleanup
access. The script creates disposable password accounts with random in-memory
passwords; it neither uses real contacts nor registers push tokens. Two independent
Firebase clients sign in as the reader, another as sender, and an outsider tests
ACLs. The shared Inbox subscriptions must observe real source-trigger/task fanout,
retry deduplication, no self unread, canonical watermark writes, cross-client
read/reminder propagation, stale-read protection and legacy SDK read reconciliation.
Only exact created accounts/documents are cleaned up, including friend/invite
lookup records. A passing SDK test is not physical Android/iOS/Desktop UI acceptance.

Use the isolated `npm run test:teams` emulator suite for backend and SDK rules
coverage. Failed production runs keep diagnostic reports and still clean up their
fixtures. Check task queue attempts and Cloud Run WARNING/ERROR request logs;
missing invocation IAM produces 403 warnings before handler execution.

Compare `inbox.taskLag` by task type, queue and retry count during the smoke test
and backfill. `inbox.notificationSweep` records the page count, scanned and
processed records, oldest scanned deadline, and whether the invocation queued
a continuation. Each sweep processes up to 20 pages of 200 records per task and
enqueues the next task as soon as it reaches its page or time budget. Watch
continued sweeps and the oldest scanned deadline for lag.

## Rollback

Releasing the saved previous Hosting version removes the new route without changing
website files. Restore only the selected function sources/configuration if needed.
Do not delete Inbox rows, canonical reads, manual reminders or personal settings:
rolling back the UI/API must preserve confirmed user state. Keep both queues
and their access in place until pending legitimate events have drained, and
remove only bindings and resources introduced by this deployment if retiring the service.
