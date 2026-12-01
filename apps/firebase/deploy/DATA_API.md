# LingXi Data API: Dataset v3 on Cloud Run

The Data API is the `lingxi-data` Core binary, running alone on Cloud Run as `lingxi-data dataset-service`. It listens on `$PORT` behind managed TLS, verifies each caller's Firebase ID token itself and reads and writes the default Firestore database with the attached workload identity. There is no Node adapter, no private TLS loopback and no actor file. `teamsApi` forwards to it; nothing else is in the image.

## What `teamsApi` forwards

`POST /v1/teams/datasets` (`src/dataset-product.mjs`) forwards every command except `share`, `page` and `render` to Core's `POST /v2/datasets` at protocol 3, with the caller's own bearer token. Core authenticates and authorizes; the gateway adds no permission and drops no field. `src/dataset-resource.mjs` (generated) pins the protocol and the contract hash, and each replica is checked against `GET /v2/contract` before it is used.

| Commands | Request shape | Timeout to Core |
|---|---|---|
| `registerProvider`, `updateProvider`, `removeProvider` | `dataset: ""`, no `via`, request `operation` required | 30 s |
| `listProviders` | `dataset: ""`, no `via`; Core answers only the caller's providers | 30 s |
| `openLive` | `dataset`, `via`; Core checks the requester's read access and the provider's heartbeat | 30 s |
| `liveHost` | `dataset: ""`; the host long-polls up to 20 s | **25 s** (only this command) |
| `liveAnswer`, `liveStatus`, `liveClose` | `dataset: ""` | 30 s |
| `create` with `backing` and `mode` | as any dataset command | 30 s |

Core's provider and live-session refusals keep their own code in the answer (`PROVIDER_OFFLINE` 503, `LIVE_GRANT_CHANGED`, `PROVIDER_IN_USE`, `LIVE_DATASET`, `NOT_LIVE_DATASET`, `LIVE_PARTITION_UNAVAILABLE`); every other refusal maps by status as before (`403` is `DATA_ACCESS_REQUIRED`, `503` is `DATA_UNAVAILABLE`). `teamsApi` allows a request 60 s, above both budgets.

`dataProviders/**` and `datasetV2LiveSessions/**` are written only by Core. The default database rules deny clients every read and write on both (`infra/firebase/firestore.default.rules`, tested in `apps/firebase/test/teams.rules.emulator.test.mjs`).

## Bot report review

A running Team Bot task reads a report through the same gateway: `POST /v1/teams/datasets` with `{ "action": "botDataOffers" | "botDataOperation", ... }` (`src/bot-report-data.mjs`). The product checks the running task (host, deployment, permit, Bot scope and Chat narrowing), then calls Core with the host user's token: `discover` for the task's conversation finds the report shares, and `openReport` reads one through its share. A report shared with a different projection per reader is never offered. `openReportReview` first checks that the report holds the group, then records an idempotent case under `teams/{team}/dataBotOperations`. There are no Bot dataset grants.

## Build and deploy

`deploy/core-revision.txt` holds the Core commit to ship. It must be the commit whose `/v2/contract` hash equals `DATA_CONTRACT_SHA256` in `src/dataset-resource.mjs`.

```sh
sh apps/firebase/deploy/prepare-product-data-build.sh /path/to/lingxi-data /path/to/new-context
gcloud builds submit /path/to/new-context --project "$project" --region us-central1 --tag "$image" --timeout=35m
```

Deploy the verified image digest to a private Cloud Run service in the Firebase project's region. The image command is `lingxi-data dataset-service` and the environment is:

| Variable | Value |
|---|---|
| `LINGXI_DATA_PROJECT` | the Firebase project ID |
| `LINGXI_FIREBASE_WEB_KEY` | that project's Firebase web API key |
| `PORT` | set by Cloud Run |

The runtime identity needs Firestore read/write on the default database and Firebase Authentication Viewer (revoked and disabled accounts). Grant Cloud Run Invoker to the Teams API runtime identity. Remove the old variables `LINGXI_DATA_FIREBASE_API_KEY`, `LINGXI_DATA_PREVIEW_KEY` and `LINGXI_DATA_RULES` from the service.

`teamsApi` environment (`.env.<project>` and `src/index.mjs`):

| Name | Needed for |
|---|---|
| `LINGXI_DATASET_ORIGIN` | the Data API origin; without it `/v1/teams/datasets`, pages, captures, runs, Bot report review and the Web agent are off |
| `LINGXI_DATASET_PRIVATE_RUN=1` | calls the Cloud Run service with the workload identity (`dataset-cloud-run.mjs`); the origin must be a `*.run.app` HTTPS origin without port |
| `LINGXI_DATASET_PAGES_BUCKET` | dataset pages and Team visualizations |
| `LINGXI_DATASET_BROWSER_ORIGIN` | the dataset browser bridge; unset keeps it off |
| `LINGXI_DATASET_RENDER_ORIGIN` and secret `LINGXI_DATASET_RENDER_KEY` | page rendering; the secret is declared only when the origin is set, so create it first |
| `LINGXI_TEAM_VISUALIZATION_CHANNELS` | visualization channel allow-list |
| `LINGXI_DATASET_WEB_AGENT=1` (`llmApi`) | the Web chat dataset agent; also uses `provider-vault-key` |

`LINGXI_DATA_PRODUCT_ORIGIN` and `LINGXI_DATA_PRODUCT_PRIVATE_RUN` are no longer read: remove them. `POST /v1/teams/data` no longer exists.

## Firestore

- TTL on the collection-group field `datasetV2LiveSessions.expiresAt` (a session lasts 300 s). The existing TTL on `datasetV2Operations.expiresAt` also reclaims provider receipts.
- No new composite index: provider and session queries are equality filters ordered by document name, served by the automatic single-field indexes. The two v2 composite indexes (`heads`, `datasetRenderPending`) are in `infra/firebase/firestore.teams.indexes.json`. Create indexes one at a time with gcloud and wait for `READY`. Never run `firebase deploy --only firestore:indexes --force`.
- The collections of the removed v1 sources and receipts (`lingxiManagedDataSources`, `lingxiDataSourceBindings`, `lingxiDataPersonalSessions`, `lingxiDataPreviewSessions`, `lingxiDataPreviewLeases`, `lingxiDataReceipts`, `lingxiReportSeries`, `lingxiDataBindings`) are empty in production and nothing reads them.

## Order and rollback

Every production step needs the owner's explicit approval.

1. Rehearse on the staging project `lingxi-dataset-v2-stg-261119`.
2. Deploy the Data API image, check `GET /v2/contract` through the public path, then deploy `teamsApi` (new contract hash and no v1 routes).
3. Deploy Hosting.
4. Release the signed Desktop package with step 2: an older Desktop's Data sources stop working at once.

Roll back by moving `teamsApi` and the Data API back to their prior Cloud Run revisions and rolling Hosting back. The v3 release only adds collections and commands; it changes no `datasetV2*` document shape.
