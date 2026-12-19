# LingXi Release workflow acceptance

The test corpus has 120 synthetic orders with a stable key, three partitions, nullable notes, decimal amounts and integers near the JavaScript precision boundary. Run against an isolated `lx-release-qa-<run>.web.app` site in the product Stage Firebase project. Keep account, provider and PostgreSQL tunnel settings in local owner-only files.

| Area | Entry point | Assertions |
| --- | --- | --- |
| Cloud Runner | `probe.py` | Verify a dedicated CA and TLS for PostgreSQL, MySQL, MongoDB and Redis. Check anonymous GCS access is rejected. The job image needs the public `qa-ca.pem` certificate. |
| Provider and live Dataset | `providers.py` | Discover and describe SQL, MongoDB, Redis and S3-compatible tables. Check schema, Provider status, the 120-row seed across cursor pages, exact wide-integer ordering and cursors, credential redaction, disable and re-enable, and deletion while a Dataset references its Provider. The same driver supports installed Release Data binaries for SQLite and local files. |
| Team, channel, DM and Bot | `apps/electron/test/chat-schedules-stage.integration.ts` | Run the pinned Release Host and Worker on a loopback model. Submit `/schedule` in Bot DM, channel thread and friend Bot DM. Verify a natural clock tick, fresh context, correct delivery, pause, resume, revision fencing and coalescing offline ticks. |
| Live data and research | `workflow.py live-report` | Call the Local App report code with a deployed Dataset. Compare counts, decimal sums and review status to PostgreSQL through an independent IAP tunnel. Supply `referenceFixture` for deterministic research or use the ECB daily rate feed. |
| Scheduled report and writeback | `chat-schedules-stage.integration.ts` with `LINGXI_RELEASE_QA_REPORT_FIXTURE` | Generate and reopen two naturally scheduled cards using actual Local App reads. Confirm both bindings through the Stage API, check the SQL receipt and stored revision, observe the changed review count on the later card, and reject the revoked grant. The separate browser test drives the iframe and confirmation dialog. |
| Team Visualize and stored Dataset | `stage_visualize.py` | Publish the hashed report to a temporary channel, reopen it as an owner and members, exercise an editable and a live-only binding, reject cross-channel and outside access, and verify persistence, replay and recall. |
| Visualize confirmation | `visualization-ui-interaction.test.mjs` with the `Team report` test name | Drive the real guest iframe and host dialog. Assert that cancellation reaches no backend, both destinations require an affirmative action and a read-only view opens no confirmation. The fixture implements the backend. |
| PostgreSQL write and idempotency | `postgres_review_test.py` | Call the fixture MCP process with a dedicated PostgreSQL procedure credential and verify the actual row, one receipt, a rejected field, payload mismatch and stale revision. |
| Stage Visualize to Local App | `stage_visualize.py --database ...` | Use the real Release Local App store, grant and tools. Configure one action policy by channel, Dataset grant and application release digest. Read the PostgreSQL receipt independently and check the stored Dataset, restricted fields and revoked access. |
| Permission regression | `team-visualization-actions.emulator.test.mjs` and `local-app-mcp.test.ts` | Reject unscoped and wrong-release calls, enforce audience and field limits, isolate write-only tools, fence revocation before dispatch, and verify replay and lease replacement. |

## Stage runs

Use `cloud-fixtures.sh` as the startup script on a temporary GCE VM. The database ingress for the run can be restricted to the test runner VPC and the reserved backend egress IP. Use an isolated private fixture bucket for the objects Provider, with a read-only test HMAC key. Use the Python Provider test against the product HTTPS gateway, and use the certificate-only runner for network checks.

```sh
python3 scripts/tests/release-workflow/providers.py --config /private/path/provider.json --report provider-results.json
python3 scripts/tests/release-workflow/providers.py --config /private/path/provider.json --binary /path/to/release/lingxi-data --local-only
python3 scripts/tests/release-workflow/workflow.py --config /private/path/report.json live-report
python3 scripts/tests/release-workflow/postgres_review_test.py --database /private/path/database-tunnel.json
```

`stage_accounts.py` creates the four disposable Stage roles and writes a private receipt. Set `LINGXI_TEAM_VISUALIZATION_CHANNELS` on the QA gateway to `team_release_qa_<run>_<attempt>/chan_release_qa_<run>_<attempt>` for the selected attempt. Use an unused attempt on each run. The report input is the stdout JSON from `live-report`.

```sh
python3 scripts/tests/release-workflow/stage_visualize.py \
  --accounts /private/path/accounts.json --origin https://lx-release-qa-1234567.web.app \
  --attempt 1 --report report.json
```

The action case also takes `--database /private/path/database-tunnel.json` and `LINGXI_LOCAL_APP_CORE_BIN` pointing to the Release `bridge-server`. The tunnel settings include the public certificate hostname and `oracleAddress` equal to `127.0.0.1`. The test publishes a scoped edit grant, then starts the Local App with the SQL writer credential in its private data directory. Its policy publishes only the test scope and release digest to the QA gateway, and is removed during teardown. The PostgreSQL procedure owns the compare-and-set and operation receipt.

```sh
cd apps/electron
LINGXI_SCHEDULE_STAGE=lxi-data-https-stg-261119-e3d7 \
LINGXI_SCHEDULE_STAGE_API=https://lx-release-qa-1234567.web.app \
TEAM_V3_HOST_BIN=/path/to/harness-team-host TEAM_V3_WORKER_BIN=/path/to/harness-team-worker \
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/chat-schedules-stage.integration.ts

node --test --test-name-pattern='Team report' test/visualization-ui-interaction.test.mjs
```

To run the isolated Hosting smoke with the fixed QA identities, set
`LINGXI_SCHEDULE_STAGE_SMOKE=hosting` and `LINGXI_SCHEDULE_STAGE_ACCOUNTS` to the owner-only account receipt.
The run cancels its schedules and deletes its temporary Team.

For the scheduled report case, set `LINGXI_RELEASE_QA_REPORT_FIXTURE` to an owner-only JSON file. Provide `run`, `host`, `ca` and the PostgreSQL read account in `postgres.user` and `postgres.secret`. Use `writeback` to point to the owner-only database tunnel configuration and keep the IAP tunnel open. Supply `referenceFixture` for a reproducible ECB response or omit it to read the live reference. Set `LINGXI_LOCAL_APP_CORE_BIN` to the Release `bridge-server` and both channel environment variables on the QA gateway to `team_sched_<run>/chan_sched_<run>`. The fixture uses the OpenAI Chat protocol to exercise the Release runtime's Local App continuation. Each attempt uses a new `run`. Only the non-secret action policy is set on the QA gateway, and the test removes it afterward.

To exercise real report authoring, also set `LINGXI_RELEASE_QA_REPORT_MODEL` to the model ID and `LINGXI_RELEASE_QA_REPORT_MODEL_ORIGIN` to an OpenAI-compatible server listening on `http://127.0.0.1:<port>`. Schedule creation still uses the predictable fixture. Every natural reporting run uses the selected model's streaming tool calls and verifies the data, approved bindings, and review form in the resulting card.

Set `LINGXI_RELEASE_QA_REPORT_STRUCTURED=1` to use the live model with the structured report step. The model calls the Local App, copies the report facts into a constrained response, and writes the headline and observation. The test checks the leading region and exact total in the observation, then renders the approved review form and publishes it through TeamVisualization. The Web review switch can run both confirmations on this card.

Set `LINGXI_RELEASE_QA_WEB_REVIEW=1` on the scheduled report run to exercise both approvals in the deployed Stage Web UI. The fixture needs the PostgreSQL writeback configuration and Playwright with Chromium. The test uses the scheduled channel member, checks that both cancellations send zero writes, and replays the two approved requests to verify idempotency. To save the browser screenshot, set `LINGXI_RELEASE_QA_WEB_SCREENSHOT`.

For the deployed Web report, seed an editable report via `mobile_stage.py setup`. Run `node scripts/tests/release-workflow/web_stage_review.mjs <accounts> <receipt> [screenshot]` with Playwright Chromium installed. Run `mobile_stage.py verify --expected-note web-release-reviewed` with the same account and fixture files to check the independent Dataset read, then run `mobile_stage.py cleanup`.

For Android Release, use the same Stage fixture with the signed QA APK. In Teams, open Mobile reports and expand the card. Open Save to Dataset, cancel, then reopen it and apply the status change. For a status-only review, run `mobile_stage.py verify --expected-note ""` with the same account and fixture files. The verifier requires revision 2 and the accepted status. Clean up the fixture after verifying.

For USB iPhone acceptance, build `LingxiCodeDataset` for testing with the `DatasetRelease` configuration and the QA Teams API origin. Run `mobile_stage.py setup` with an owner-only account receipt, a new hexadecimal attempt, and the Stage Visualize allowlist entry `team_mobile_<attempt>/chan_mobile_<attempt>`. Run `ReleaseWorkflowStageUITests` with the synthetic owner email, password, and receipt's `conversationId` in the test runner environment as `LINGXI_RELEASE_IOS_EMAIL`, `LINGXI_RELEASE_IOS_PASSWORD` and `LINGXI_RELEASE_IOS_CHANNEL`. The separate `mobile_stage.py verify` check requires exactly one persisted revision after cancel and confirm. Use `mobile_stage.py cleanup` and restore the QA allowlist after the run.

When the device runner exits before XCTest enters the case, open the signed QA app on the USB iPhone in Xcode Device Hub. Sign in, open the same channel report, cancel the first confirmation, and apply `iphone-release-reviewed` on the second confirmation. Restart the app, reopen the report, and sign out. Verify revision 1 after cancel and run `mobile_stage.py verify` after confirm and after reopening. Retain the runner error and the phone screenshots with the readback results.

For a prepared Bot-generated report card, `workflow.py` also accepts `schedule`, `report-card`, `permissions` and `writes`. Supply the Team, channel, schedule ID, card message and version, scoped accounts, report binding aliases and the PostgreSQL oracle settings. The schedule case waits for two distinct natural occurrences. The report case checks the downloaded package digest, region aggregates and research attribution. The write case verifies the confirmed operation and a single persisted PostgreSQL receipt.

## Release client matrix

Use the Stage Firebase profile and the same Stage gateway for each platform. Capture the artifact digest, actual identity, per-case outcome and evidence before recording a platform as passed.

- **Web** builds the Vite release assets for the isolated Hosting site.
- **Desktop** builds with `npm run package:mac:flare` and checks signatures, the running Host and the published Local App release.
- **Android** uses `:app:assemblePlayRelease` with `-PlingxiDatasetQa=true -PlingxiDatasetQaRelease=true -PlingxiTeamsApiOrigin=<origin>`. The dedicated `com.lingxi.code.datasetqa.release` app uses the Stage Firebase configuration and the QA signing identity.
- **iPhone** builds `LingxiCodeDataset` with `-configuration DatasetRelease`, the connected device destination and `LINGXI_TEAMS_API_ORIGIN=<origin>`. The dedicated `com.lingxi.code.datasetqa.release` target needs its Stage Firebase plist and a development signature.

End each device case by verifying sign-in, Team and DM visibility, reopening the report, confirming or cancelling a review, and checking its actual stored result with a different identity. Verify removal and rejoin against a previously opened report before recording permission coverage.

## Dataset-backed Channel and DM Visualize

The isolated Release test uses four fixed Stage accounts in an owner-readable receipt, a new Team,
a Channel, a friend DM, and a Bot DM. The Stage event index for `datasetV2Events` uses
`partition` and `committedAt` in ascending order. Wait for the index to be ready before
measuring projected updates.

Run `dataset_visualize_stage.py setup` and `seed` with the fixed account receipt and a new fixture
path. Build the actual Host and Worker and run the Electron integration driver
`test/dataset-visualize-stage.integration.ts` with the two Release executables, the Stage project,
the fixture path, the output directory, and the Runtime checkout. The model runs on loopback. The
driver verifies the selected Skill digests, checks the exact generated HTML in the shared sandbox,
and publishes the validated bytes through the Bot tool. The friend DM obtains its own binding to
the shared Dataset.

Use `dataset_visualize_stage.py contract` for a friend DM permission, update, and recall check.
Run `membership` to confirm that a readmitted Channel member cannot access a card or Dataset grant issued during a previous admission.
Use `verify` and `measure` with the publication receipt for the three deployed conversations.
The API timer measures commit acknowledgment to an authorized event. Run
`dataset_visualize_web.mjs` for Chromium and WebKit gesture, confirmation, and canvas timing.
Pass 30 as the final argument to collect 30 rendered samples in each direction.
Set `LINGXI_VISUALIZE_UI_MODE=same-channel` for two participants drawing in the same Channel.
Set `LINGXI_VISUALIZE_UI_MODE=review` for Bot DM cancellation, confirmation, and reload.
