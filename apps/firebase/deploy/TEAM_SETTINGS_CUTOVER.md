# Team and channel settings cutover

Run the rehearsal in the isolated Teams emulator before scheduling the release. The cleanup targets ordinary teams, their nested messages and attachment parts, and the corresponding user and invitation indexes. The inventory includes Inbox checkpoints, task marks, and tombstones for retired ordinary-team conversations even after a user has left and the Inbox row is gone. Friend pairs use the reserved `f_` prefix and `kind: "pair"`. Keep those teams, account records, and hosted Bot services.

1. Confirm the Firebase project and its deployed `LINGXI_DATASET_PAGES_BUCKET`. For a cloud cutover that uses `--bucket`, the CLI checks this setting in `apps/firebase/.env.PROJECT_ID` for the exact target project. Close the legacy Teams write paths and drain their workers before inventory. Include direct Firestore message writes, Teams and Friends mutations that create or join ordinary teams, Core writes that create Team-owned Datasets, and queued work that targets the cleared channels. Keep these writers stopped through verification.
2. From the repository root, inventory the target. Inspect the counts and the target project in the saved version 3 manifest. Include the configured bucket when the inventory contains Team Visualization or Dataset Page publications. The manifest lists each live or partially collected Dataset owned by an ordinary Team. Complete the approved Dataset disposition while the original Team can still authorize it. For approved retirement, use Core's delete and collection lifecycle and allow its retention interval to finish. Generate a fresh manifest after resolving ownership. Apply checks ownership again before deleting any records.

   ```sh
   node apps/firebase/scripts/team-settings-cutover.mjs \
     --project PROJECT_ID --bucket PUBLICATION_BUCKET --manifest /absolute/path/team-cutover.json
   ```

3. At the agreed cutover, apply that same manifest. The command verifies the target and the approved records, removes physical descendants and scoped indexes, then checks for remnants. It removes Team offer receipts, Dataset conversation indexes before their grants, queued deliveries, and page versions targeting the cleared teams. User-owned Datasets, collected Dataset identity tombstones, friendship receipts, and friend-chat publications are preserved. Inbox and notification clients refresh cached rows when the command advances the affected signal revisions. Leave the old writers stopped if the command fails during deletion. Reuse the same manifest to resume so the command can finish cleaning up descendants and badge history after their source records have been deleted.

   ```sh
   node apps/firebase/scripts/team-settings-cutover.mjs \
     --project PROJECT_ID --bucket PUBLICATION_BUCKET --manifest /absolute/path/team-cutover.json \
     --apply --old-writers-stopped
   ```

4. Verify ordinary teams are gone. Open an existing friend chat and download one of its existing attachments. Keep the manifest and the command result as release evidence.
5. Deploy the Firestore rules and indexes. Build and deploy `product-data` from the Core commit in `core-revision.txt` using the [Data API release procedure](DATA_API.md). Confirm the commit is reachable from the release Core checkout. Deploy this image before the Firebase Dataset delivery worker. New Channel deliveries carry both the queued posting mode and the issuer's Channel admission. The worker rejects pending Channel deliveries missing either field. Confirm the `sweepTeamMembershipCleanups` scheduled function is enabled when deploying Firebase.
6. Release and verify Desktop, Web, iOS, and Android after the indexes are ready and both services are deployed. Start with a newly created Team and Channel. Complete the four admission combinations, permission revocation, invitation revocation and expiration, and cross-client approvals. Verify scheduled Channel deliveries and an ordinary Team rejoin after a missed membership cleanup event.

For the isolated Inbox and Team Stage deployment, set `NOTIFICATIONS_START_AT` to the timestamp already deployed in Stage. Run `node apps/firebase/scripts/prepare-inbox-stage.mjs /absolute/path/to/new-stage-bundle` from the repository root. The generated bundle includes the default and Push Firestore databases and the exact selected functions.

Apply the indexes to `lxi-data-https-stg-261119-e3d7` and wait for the cutover preflight to report them ready. Deploy `--only functions:backend:inboxMaintenance` from the generated bundle before deploying the functions named in `functions-selection.txt` in batches. Enable the Inbox recovery and attachment cleanup schedules after their workers are deployed. Run the cutover check with `--phase after-functions` to verify the queues and schedules.

`sweepInboxWork` checks Bot deadlines every minute and starts the conversation, fold, read batch, and bootstrap recovery sweeps every five minutes. On its first pass the conversation recovery starts from the stored conversation heads and then follows new change receipts using a durable cursor. Keep the existing notification admission cutoff in the Stage bundle.
