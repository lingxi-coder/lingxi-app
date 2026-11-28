# Product Data adapter: Data sources and reports

`POST /v1/teams/data` routes to the Product Data adapter. The adapter verifies the caller's Firebase ID token and uses the existing default Firestore database for access bindings and records. Each Cloud Run instance runs the pinned Data Core on a private TLS listener and projects authorized actors into that instance only. Both processes use the attached workload identity for Firestore.

## Build and deploy

From the product checkout, prepare an isolated build context. The script archives the exact Core revision pinned by `src/lingxi-data.mjs` from the separate Data repository.

```sh
sh apps/firebase/deploy/prepare-product-data-build.sh /path/to/lingxi-data /path/to/new-context
gcloud builds submit /path/to/new-context --project "$project" --region us-central1 --tag "$image" --timeout=35m
```

Deploy the verified image digest to a private Cloud Run service in the Firebase project's region. Supply `LINGXI_DATA_PROJECT` and `LINGXI_DATA_FIREBASE_API_KEY` from that project's Firebase app configuration. Assign the runtime identity Firestore read/write access scoped to the default database, plus Firebase Authentication Viewer for checking revoked and disabled accounts. Set Firestore TTL on `lingxiDataReceipts.expiresAt` and verify that the default database rules deny direct client access to the adapter's collections. Grant Cloud Run Invoker on the service to the Teams API runtime identity.

Set `LINGXI_DATA_PRODUCT_ORIGIN` to the service's default HTTPS origin and `LINGXI_DATA_PRODUCT_PRIVATE_RUN=1` in the Teams API deployment environment. Deploy only `teamsApi`. Send an authenticated `{ "scope": { "kind": "team", ... }, "command": { "action": "datasets" } }` request for a Team conversation through the public Teams endpoint to verify the connection (an unknown command, such as the removed personal `datasets`, answers 400 `INVALID_DATA_REQUEST`). Use the isolated staging project to verify Data sources, private previews and report review before directing production traffic to a new adapter image.

Roll back the Teams API traffic to the prior revision if the connection needs to be disabled. To roll back an adapter update, move traffic to its prior Cloud Run revision. Keep the Firestore data and bindings available during either rollback.

## What `/v1/teams/data` serves after D0

Plain (non-source-backed) v1 datasets are frozen: nothing reads or writes them through this adapter, and the personal and Team datasets themselves live in Dataset v2 (`/v1/teams/datasets`). The adapter keeps only what Data sources and reports (until D1) use:

| Request | Module |
|---|---|
| `dataSources`, `configureDataSource`, `privateSourceOffers`, `/v1/data/signaling`, `privatePreviewPermit` | `lingxi-data-source-management.mjs`, `lingxi-data-private-preview.mjs` |
| `datasets` (Team scope: the bindings of the conversation, the targets of a report), `reportContext`, `prepareReport`, `publishReport` (source origin only), `limitReportReader`, `getReport`, `openReportReview` | `lingxi-data.mjs`, `lingxi-data-reports.mjs` |
| `botDataOffers`, `botDataOperation` (`getReport`, `openReportReview` only) | `lingxi-data-bot-records.mjs` |
| `/v2/*` (pass-through to the pinned Core, see below) | `lingxi-data-product.mjs` |

Every other command, including `describe`, `get`, `latest`, `list`, `events`, `put`, `setView`, `create`, `schema`, `previewAudience`, `createTeam`, `publishPersonal`, `templateViews`, `setTemplateView`, `dataAutomation`, `setBotDataAccess`, `setDataRule`, `botDataHandoff`, and the personal `datasets`, answers `400 INVALID_DATA_REQUEST` like any unknown command. `POST /v1/teams/messages` no longer accepts `dataRef`; a v2 record share is `resourceRef` + `resourceGrant`.

## Dataset v2 cutover (D0)

Every production step below needs the owner's explicit approval first. Never run `firebase deploy --only firestore:indexes --force`, never create a Firebase project, database or Firestore database for this, and do not edit the production Functions env file until step 2.

### Environment, secrets and buckets

Dataset v2 reads these in `src/index.mjs` (`teamsApi`, the render and visualization pieces, `llmApi`) and `src/dataset-*.mjs`:

| Name | Where | Needed for |
|---|---|---|
| `LINGXI_DATASET_ORIGIN` | `teamsApi` env | The v2 Core origin. Set it to the product-data service origin (the same value as `LINGXI_DATA_PRODUCT_ORIGIN`). Without it `/v1/teams/datasets`, dataset pages, captures, runs and the Web agent are disabled. |
| `LINGXI_DATASET_PRIVATE_RUN=1` | `teamsApi` env | Calls the Cloud Run service with the workload identity (`dataset-cloud-run.mjs`); the origin must be a `*.run.app` HTTPS origin without port. |
| `LINGXI_DATASET_PAGES_BUCKET` | `teamsApi` env | GCS bucket for dataset pages and Team visualizations. Without it pages and visualizations are off. The `push-api` runtime identity needs object read/write on it; the bucket must already exist. |
| `LINGXI_DATASET_BROWSER_ORIGIN` | `teamsApi` env | Browser origin of the dataset browser bridge (`dataset-browser-bridge.mjs`); leave unset to keep it off. |
| `LINGXI_DATASET_RENDER_ORIGIN` and secret `LINGXI_DATASET_RENDER_KEY` | `teamsApi` env + Secret Manager | Page rendering. The code declares the secret only when `LINGXI_DATASET_RENDER_ORIGIN` is set (production declares none today, and firebase-tools refuses to deploy a declared secret that does not exist): create the secret first, then set the origin. |
| `LINGXI_TEAM_VISUALIZATION_CHANNELS` | `teamsApi` env | Visualization channel allow-list. |
| `LINGXI_DATASET_WEB_AGENT=1` | `llmApi` env | Web chat dataset agent (`dataset-agent-turn.mjs`); it also uses the existing `provider-vault-key` secret. |
| `LINGXI_DATA_PRODUCT_ORIGIN`, `LINGXI_DATA_PRODUCT_PRIVATE_RUN=1` | `teamsApi` env | Already set: Data sources and reports keep using `/v1/teams/data`. |

On the product-data Cloud Run service keep `LINGXI_DATA_PROJECT`, `LINGXI_DATA_FIREBASE_API_KEY` and `LINGXI_DATA_PREVIEW_KEY` (source management, private previews and Bot report review need it). `LINGXI_DATA_RULES` is no longer read: remove it. The Core process the adapter starts must be the revision whose `/v2/contract` matches `src/dataset-resource.mjs` (`DATA_CONTRACT_SHA256`); `LINGXI_DATA_BASELINE` in `src/lingxi-data.mjs` pins it.

Cloud Run runs the Node adapter on `$PORT` and Core on a private loopback TLS listener, so the adapter forwards `/v2/*` to Core (`createProductDataListener({ core })`). Core verifies the caller's token itself. Check the contract through the public path before pointing `teamsApi` at it: `GET /v2/contract` must answer the pinned contract.

The v2 trigger `onDatasetTaskDelivery` (Firestore `datasetV2Deliveries`) and the Web agent collections live in the default database and deploy with the other backend functions; the default-database rules must deny direct client access to `datasetV2*` collections (verify with the rules tests).

### Indexes

Core `deploy/staging_runtime.py` `REQUIRED_INDEXES` lists the two v2 composite indexes. They are in `infra/firebase/firestore.teams.indexes.json` as well; create exactly these, one at a time, with a gcloud composite-index create against the default database, and wait for `READY` (never `firebase deploy --only firestore:indexes --force`, which would delete indexes that are not in the file):

- `heads`, collection scope: `archived ASC`, `partition ASC`.
- `datasetRenderPending`, collection scope: `status ASC`, `expiresAt ASC`.

### Ordered steps

1. **Staging rehearsal** (`lingxi-dataset-v2-stg-261119`): import a production export of `lingxiDataDatasets`, `lingxiDataBindings` and the Team messages; run steps 3 and 4 against it with the staging Core and clients; compare dataset counts and digests.
2. **Deploy the trimmed adapter and `teamsApi`.** Build the product-data image (`prepare-product-data-build.sh`, pinned to the new Core), deploy it, then deploy `teamsApi` with the environment above. From here v1 plain-dataset commands answer 400 and `dataRef` is refused, so no plain v1 data changes while it moves. Existing Desktop clients that still send them get an error until step 5.
3. **Migrate** (each command is its own approval, each result is reviewed first):
   1. `node apps/firebase/scripts/migrate-v1-data-refs.mjs --plan --project lingxi-5e4b2 > bindings.json` (read-only; stderr lists skipped messages and the count of leftovers).
   2. `lingxi-data migrate-v1 --config core.json --apply --bindings bindings.json > result.json` (core repository).
   3. `node apps/firebase/scripts/migrate-v1-data-refs.mjs --apply --grants result.json --project lingxi-5e4b2 --i-understand-this-writes-production > report.json`. It is idempotent; conflicts are reported and left alone.
4. **Verify**: dataset counts and digests from `result.json`; `report.json` has no `conflict`/`invalid`; open an old record card in Web, Desktop and mobile; a v2 share still reads through its grant; a report and a Bot report review still open; Data sources and private previews still work.
5. **Hosting and Desktop release** with the v2 workspace (the clients that no longer send v1 plain-dataset commands or `dataRef`).
6. **Final cleanup**, after an observation period and again with approval for each part:
   1. Export `lingxiDataDatasets` and the plain `lingxiDataBindings` to a GCS backup.
   2. Delete the `lingxiDataDatasets` documents and the `lingxiDataBindings` documents that have no `lingxiReportSeries/{dataset}` document (a binding with a report series is a report target and stays until D1; a plain dataset that was only ever a never-reported container goes with them).
   3. `node apps/firebase/scripts/migrate-v1-data-refs.mjs --drop-remaining --project lingxi-5e4b2 --i-understand-this-writes-production`, which deletes every v1 `dataRef` still left (Bot-authored messages and anything the core tool skipped) and prints each one. The `--plan` output of step 3.1 says how many there are.
   4. The receipt and task collections, and the v1 source parts, go with the Data sources in D1.

Roll back before step 3 by redeploying the prior `teamsApi` and product-data revisions. After step 3 nothing deletes the v1 data before step 6, so a rollback still has it; a message rewritten by `--apply` keeps its original `dataRef` only in `bindings.json` (the `reference` of each binding), so keep that file and the pre-migration Firestore export until step 6 is done.
